import type { Server } from "node:http"; // 종료할 때 닫을 HTTP 서버 타입
import { app } from "./app"; // 라우터/미들웨어가 다 붙어있는 완성된 Express 앱 인스턴스
import { env } from "./config/env"; // 실행에 필요한 PORT, NODE_ENV 등 환경변수
import { prisma } from "./config/prisma"; // 종료할 때 DB 연결을 닫기 위해 사용
import { backfillOutdatedMmr, resumeUnfinishedAccounts } from "./modules/game-accounts/game-accounts.service"; // MMR 공식이 바뀐 계정 재계산 + 라이엇 한도로 덜 받은 계정 이어받기
import { syncDiscordCommandsOnStartup } from "./modules/discord/discordCommands"; // 디스코드 슬래시 명령어 목록을 코드와 자동으로 맞춤
import { scheduleNightlyMatchSync } from "./jobs/nightlyMatchSync"; // 매일 밤 12시 새 전적 자동 불러오기
import { logger } from "./lib/logger"; // 시작/종료와 놓친 비동기 에러(unhandled rejection)를 남기기 위해 사용

// await 없이(void) 부른 비동기 작업이 실패하면 Node 15+는 기본으로 프로세스를 종료함 —
// 알림 같은 부수 작업 하나 때문에 진행 중인 요청까지 다 끊기지 않게, 로그만 남기고 계속 돎
// (2026-12-14). 각 호출부에서 잡는 게 원칙이고 이건 놓친 경우를 위한 마지막 안전망.
process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled promise rejection", {
    message: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
});

let server: Server | undefined;
let shuttingDown = false;

// 배포(docker compose up)로 컨테이너를 바꿀 때 SIGTERM이 옴. 컨테이너의 1번 프로세스는 핸들러가 없으면
// SIGTERM을 무시해서, 예전엔 도커가 10초를 기다렸다가 강제로 죽였고 처리 중이던 요청도 끊겼음
// (2026-12-22). 새 요청은 그만 받고, 하던 요청을 마친 뒤 DB 연결을 닫고 끝냄.
const SHUTDOWN_TIMEOUT_MS = 8_000; // 도커 기본 유예 10초보다 짧게

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("Shutting down", { signal });

  setTimeout(() => {
    logger.error("Shutdown timed out, forcing exit");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();

  const finish = () => {
    void prisma.$disconnect().finally(() => process.exit(0));
  };
  if (!server) {
    finish();
    return;
  }
  server.close(finish);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// MMR 재계산을 끝낸 뒤에 요청을 받기 시작함 — 예전엔 listen 후 백그라운드로 돌아서
// 배포 직후 잠깐 예전 공식 값이 보이고, 그 사이 들어온 내전 결과 입력과 재계산이
// 겹칠 수 있었음(2026-11-23). 계정 단위 실패는 backfill 안에서 로그만 남기고, 전체가
// 터져도 서버는 띄움.
async function start(): Promise<void> {
  try {
    await backfillOutdatedMmr();
  } catch (err) {
    logger.error("MMR backfill crashed", { message: err instanceof Error ? err.message : String(err) });
  }
  if (shuttingDown) return;

  server = app.listen(env.PORT, () => {
    logger.info(`DS_LOL backend listening on port ${env.PORT} (${env.NODE_ENV})`);
  });

  void syncDiscordCommandsOnStartup();
  // 운영에서만 — 개발 서버까지 돌면 같은 라이엇 키 한도를 두 배로 씀
  if (env.NODE_ENV === "production") {
    scheduleNightlyMatchSync();
    resumeUnfinishedAccounts().catch((err) =>
      logger.error("Riot resume on startup failed", { message: err instanceof Error ? err.message : String(err) }),
    );
  }
}

void start();
