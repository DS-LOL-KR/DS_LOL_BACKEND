import { app } from "./app"; // 라우터/미들웨어가 다 붙어있는 완성된 Express 앱 인스턴스
import { env } from "./config/env"; // 실행에 필요한 PORT, NODE_ENV 등 환경변수
import { backfillOutdatedMmr } from "./modules/game-accounts/game-accounts.service"; // MMR 공식이 바뀌었으면 예전 버전 계정을 DB 기록으로 다시 계산
import { syncDiscordCommandsOnStartup } from "./modules/discord/discordCommands"; // 디스코드 슬래시 명령어 목록을 코드와 자동으로 맞춤
import { logger } from "./lib/logger"; // 놓친 비동기 에러(unhandled rejection)를 남기기 위해 사용

// MMR 재계산을 끝낸 뒤에 요청을 받기 시작함 — 예전엔 listen 후 백그라운드로 돌아서
// 배포 직후 잠깐 예전 공식 값이 보이고, 그 사이 들어온 내전 결과 입력과 재계산이
// 겹칠 수 있었음(2026-11-23). 계정 단위 실패는 backfill 안에서 로그만 남기고, 전체가
// 터져도 서버는 띄움.
// await 없이(void) 부른 비동기 작업이 실패하면 Node 15+는 기본으로 프로세스를 종료함 —
// 알림 같은 부수 작업 하나 때문에 진행 중인 요청까지 다 끊기지 않게, 로그만 남기고 계속 돎
// (2026-12-14). 각 호출부에서 잡는 게 원칙이고 이건 놓친 경우를 위한 마지막 안전망.
process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled promise rejection", {
    message: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
});

async function start(): Promise<void> {
  try {
    await backfillOutdatedMmr();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("MMR backfill crashed", err);
  }

  app.listen(env.PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`DS_LOL backend listening on port ${env.PORT} (${env.NODE_ENV})`);
  });

  void syncDiscordCommandsOnStartup();
}

void start();
