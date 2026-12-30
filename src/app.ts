import path from "node:path"; // 업로드 파일 정적 서빙 경로를 조합하기 위해 사용
import express, { type Application, type NextFunction, type Request, type Response } from "express"; // Express 앱 생성 및 라우트 핸들러 타입
import helmet from "helmet"; // 기본적인 보안 관련 HTTP 응답 헤더 설정
import cors from "cors"; // 다른 오리진(프론트엔드)에서의 요청을 허용하기 위한 CORS 설정
import cookieParser from "cookie-parser"; // 쿠키에 담긴 JWT 등을 req.cookies로 파싱

import { env } from "./config/env"; // CORS_ORIGIN 등 환경변수 값 사용
import { errorMiddleware } from "./middlewares/error.middleware"; // 모든 라우터 뒤에 붙여서 에러 응답 형식을 통일
import { AppError } from "./lib/AppError"; // 어느 라우트에도 안 걸린 요청을 JSON 404로 돌려주기 위해 사용
import { rejectForeignOrigin } from "./middlewares/origin.middleware"; // 다른 사이트가 로그인 쿠키로 보내는 요청 차단(CSRF)
import { createRateLimiters } from "./middlewares/rateLimit.middleware"; // 요청 횟수 제한(초대코드 대입·업로드 폭주 등)

// 명세서(API 명세서 데이터베이스) 기준 모듈 구성.
// tiers/matches의 /groups/:id/* 라우트, game-accounts/matches의 /users/me/* 라우트는
// groups.routes.ts / users.routes.ts 안에서 각 모듈 라우터를 하위 마운트하는 방식으로
// 합쳐져 있음 — 별도 최상위 모듈(구 ratings/mmr/riot/scrims)은 삭제하고 여기로 흡수했음.
import { authRouter } from "./modules/auth/auth.routes"; // API 명세서 "설정" 카테고리 (구글 로그인/로그아웃)
import { usersRouter } from "./modules/users/users.routes"; // API 명세서 "프로필 설정" + game-accounts/mmr-history 하위 라우트 포함
import { gameAccountsRouter, gamesRouter } from "./modules/game-accounts/game-accounts.routes"; // API 명세서 "게임 계정 / 전적"
import { groupsRouter } from "./modules/groups/groups.routes"; // API 명세서 "그룹" + tiers/matches 하위 라우트 포함
import { matchesRouter } from "./modules/matches/matches.routes"; // API 명세서 "내전"
import { adminRouter } from "./modules/admin/admin.routes"; // 서비스 관리자 전용
import { discordRouter } from "./modules/discord/discord.routes"; // 디스코드 슬래시 명령어(/티어표 등) — 인증 없이 서명으로만 검증

export function createApp(): Application {
  const app = express();

  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGIN, credentials: true }));
  app.use(cookieParser());

  // 요청 횟수 제한 — CORS 뒤에 둬야 429 응답도 프론트가 읽을 수 있음. 앱마다 새로 만들어서
  // 테스트끼리 횟수가 섞이지 않게 함.
  const limit = createRateLimiters();
  app.use("/api", limit.api);
  app.use("/api/auth", limit.auth);
  app.post("/api/groups/join", limit.groupJoin);
  app.post("/api/users/me/profile-image", limit.upload);
  app.use("/api", rejectForeignOrigin);
  // verify로 파싱 전 원본 바이트를 req.rawBody에 저장 — 디스코드 인터랙션 서명
  // 검증(discord.controller.ts)이 JSON.parse된 값이 아니라 정확히 그 바이트를
  // 요구해서 필요함. 다른 라우트엔 영향 없음(그냥 buf를 한 번 더 들고 있는 것뿐).
  app.use(
    express.json({
      limit: "100kb", // express 기본값을 명시. 프로필 이미지(multipart)는 여기 안 거치고 multer 5MB 한도
      verify: (req: Request, _res: Response, buf: Buffer) => {
        req.rawBody = buf;
      },
    }),
  );

  app.get("/health", (_req: Request, res: Response) => {
    res.status(200).json({ status: "ok" });
  });

  // 업로드된 프로필 이미지 등을 정적으로 서빙 (로컬 디스크 저장 방식).
  // helmet의 기본 Cross-Origin-Resource-Policy가 "same-origin"이라, 프론트엔드
  // (CORS_ORIGIN, 다른 포트)에서 <img src="...">로 이 파일을 불러오면 브라우저가
  // 차단함 — 이 경로에서만 cross-origin으로 허용하도록 헤더를 덮어씀.
  // 이 경로는 이미지 파일만 서빙하는 곳이라, 혹시 이미지가 아닌 파일이 섞여 들어와도
  // 브라우저가 페이지/스크립트로 실행하지 못하게 CSP를 가장 엄격하게(sandbox) 덮어씀 —
  // api 도메인과 같은 출처라 여기서 스크립트가 돌면 로그인 쿠키로 API를 호출할 수
  // 있기 때문(2026-12-04). 이미지 확장자가 아닌 파일은 아예 404.
  app.use(
    "/uploads",
    limit.uploadedFiles,
    (req: Request, res: Response, next: NextFunction) => {
      if (!/\.(jpe?g|png|webp)$/i.test(req.path)) {
        next(new AppError(404, "Not found"));
        return;
      }
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      next();
    },
    express.static(path.join(process.cwd(), "uploads"), { dotfiles: "deny", index: false }),
  );

  // Base URL: /api (API 명세서 상단 명시)
  app.use("/api/auth", authRouter);
  app.use("/api/users", usersRouter); // /me/game-accounts, /me/mmr-history 하위 라우트 포함
  app.use("/api/game-accounts", gameAccountsRouter);
  app.use("/api/games", gamesRouter);
  app.use("/api/groups", groupsRouter); // /:id/tiers, /:id/matches 하위 라우트 포함
  app.use("/api/matches", matchesRouter);
  app.use("/api/admin", adminRouter);
  // 디스코드가 직접 호출하는 엔드포인트라 authMiddleware를 안 씀 — 대신 컨트롤러
  // 안에서 Ed25519 서명을 검증함(디스코드 공식 요구사항).
  app.use("/api/discord", discordRouter);

  // 어느 라우트에도 안 걸린 요청 — 없으면 Express 기본 HTML 404가 나가서
  // 다른 에러들과 같은 { error: { message } } JSON 형식이 깨짐.
  app.use((req, _res, next) => {
    next(new AppError(404, `존재하지 않는 API입니다: ${req.method} ${req.path}`));
  });

  app.use(errorMiddleware);

  return app;
}

export const app = createApp();

export default app;
