import type { NextFunction, Request, Response } from "express"; // Express 미들웨어 시그니처 타입
import { AppError } from "../lib/AppError"; // 다른 사이트에서 온 요청을 403으로 막기 위해 사용
import { env } from "../config/env"; // CORS_ORIGIN(우리 프론트 주소)

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// CSRF 방지(2026-12-22). 프론트(ds-lol.com)와 API(api.dslol.xyz) 도메인이 달라서 로그인 쿠키가
// SameSite=None이고, 그래서 아무 사이트나 숨긴 폼으로 우리 API에 POST하면 쿠키가 같이 실려 옴.
// CORS는 응답을 못 읽게만 하고 요청 자체는 막지 않아서, 바디 없는 POST(초대코드 재발급, 같은 팀으로
// 다음 판 등)나 사진 업로드(multipart)가 그대로 실행될 수 있었음. 브라우저는 다른 출처로 보내는
// POST에 항상 Origin을 붙이므로 우리 프론트가 아니면 거절함. Origin이 없는 요청(디스코드 서버, curl)은
// 브라우저가 아니라 남의 쿠키가 실릴 일이 없어서 통과.
export function rejectForeignOrigin(req: Request, _res: Response, next: NextFunction): void {
  const origin = req.get("origin");
  // 로컬 개발(CORS_ORIGIN이 localhost)은 포트가 자주 바뀌어서 검사하지 않음
  if (SAFE_METHODS.has(req.method) || !origin || !env.isCrossSiteDeployment || origin === env.CORS_ORIGIN) {
    next();
    return;
  }
  next(new AppError(403, "허용되지 않은 사이트에서 온 요청입니다."));
}

export default rejectForeignOrigin;
