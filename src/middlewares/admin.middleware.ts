import type { NextFunction, Request, Response } from "express"; // Express 미들웨어 함수 시그니처에 필요한 타입
import { env } from "../config/env"; // ADMIN_EMAILS
import { AppError } from "../lib/AppError"; // 관리자가 아니면 403

export function isAdminEmail(email: string): boolean {
  return env.ADMIN_EMAILS.includes(email.toLowerCase());
}

// 관리자는 속하지 않은 그룹도 조회(GET)만 가능 — 내전·팀 구성·티어표·그룹원(2027-01-01). 내전 만들기,
// 결과 입력, 추방 같은 쓰기 요청은 다른 사람과 똑같이 그룹 멤버 확인을 거쳐 막힘.
export function isAdminView(req: Request): boolean {
  return req.method === "GET" && req.user !== undefined && isAdminEmail(req.user.email);
}

// 서비스 전체 관리자만 통과. 그룹장(OWNER)과는 별개 권한.
// authMiddleware 뒤에 붙여야 함 — req.user.email은 로그인할 때 서버가 서명한 값이라 꾸며낼 수 없음.
export function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) {
    next(new AppError(401, "Unauthorized"));
    return;
  }
  next(isAdminEmail(req.user.email) ? undefined : new AppError(403, "관리자만 할 수 있는 작업입니다."));
}
