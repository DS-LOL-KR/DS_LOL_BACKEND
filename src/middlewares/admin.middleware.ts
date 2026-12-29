import type { NextFunction, Request, Response } from "express"; // Express 미들웨어 함수 시그니처에 필요한 타입
import { env } from "../config/env"; // ADMIN_EMAILS
import { AppError } from "../lib/AppError"; // 관리자가 아니면 403

export function isAdminEmail(email: string): boolean {
  return env.ADMIN_EMAILS.includes(email.toLowerCase());
}

// 서비스 전체 관리자만 통과. 그룹장(OWNER)과는 별개 권한이고, 관리자라고 남의 그룹 API가 열리지는 않음
// (예외: 게임 계정의 MMR·전적 조회 — game-accounts.service.ts의 assertCanViewGameAccount).
// authMiddleware 뒤에 붙여야 함 — req.user.email은 로그인할 때 서버가 서명한 값이라 꾸며낼 수 없음.
export function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) {
    next(new AppError(401, "Unauthorized"));
    return;
  }
  next(isAdminEmail(req.user.email) ? undefined : new AppError(403, "관리자만 할 수 있는 작업입니다."));
}
