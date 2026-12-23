import crypto from "node:crypto"; // OAuth state 랜덤 값 생성 + 타이밍 공격 없는 비교
import type { Request, Response, NextFunction } from "express"; // Express 컨트롤러 함수 시그니처에 필요한 타입
import * as authService from "./auth.service"; // 실제 구글 인증/JWT 발급 로직은 서비스 계층에 위임
import { revokeToken } from "./revokedToken.service"; // 로그아웃한 토큰을 서버에서도 못 쓰게 함
import { env } from "../../config/env"; // 쿠키 secure 옵션, 로그인 후 리다이렉트할 프론트엔드 주소
import { googleCallbackQuerySchema } from "./auth.schema"; // 콜백 쿼리(code)가 실제로 있는지 검증
import { logger } from "../../lib/logger"; // 로그인 실패 원인(어느 단계에서 멈췄는지)을 남기기 위해 사용
import { TimeoutError } from "../../lib/withTimeout"; // 구글/DB 단계가 시간 제한에 걸렸는지 구분

const AUTH_COOKIE_NAME = "token";
// JWT_EXPIRES_IN(기본 7d)과 눈대중으로 맞춰둔 쿠키 수명. 실제 인증 여부는 서버가
// jwt.verify()로 매번 다시 검증하므로 이 값 자체가 보안에 영향을 주진 않고, 그냥
// "만료된 토큰을 브라우저가 계속 들고 있지 않게" 하는 정도의 UX용 설정임.
// TODO: JWT_EXPIRES_IN을 바꾸면 이 값도 같이 맞춰줘야 함 — 지금은 수동 동기화.
const AUTH_COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// 프론트/백엔드가 서로 다른 도메인(예: Vercel + ngrok)이면 쿠키 관점에서
// cross-site라, SameSite=None + Secure가 아니면 브라우저가 로그인 직후
// /api/users/me 같은 fetch 요청에 쿠키를 안 실어 보내서 계속 401이 남
// (localhost 프록시로 같은 origin처럼 보이는 로컬 개발 환경만 lax로 충분).
// set/clearCookie 양쪽에서 옵션이 어긋나면 로그아웃 시 쿠키가 실제로는 안
// 지워지는 문제가 생겨서, 옵션을 여기 한 곳에서만 정의해 공유함.
function getAuthCookieOptions() {
  return {
    httpOnly: true, // JS에서 document.cookie로 못 읽게 — XSS로 토큰 탈취 방지
    secure: env.NODE_ENV === "production" || env.isCrossSiteDeployment,
    sameSite: (env.isCrossSiteDeployment ? "none" : "lax") as "none" | "lax",
  };
}

// 로그아웃과 회원 탈퇴가 같이 씀
export function clearAuthCookie(res: Response): void {
  res.clearCookie(AUTH_COOKIE_NAME, getAuthCookieOptions());
}

// 구글 로그인 state(2026-12-14). state 없이는 공격자가 "자기 구글 계정으로 받은 code"가 담긴
// 콜백 링크를 피해자에게 열게 해서, 피해자 브라우저를 공격자 계정으로 로그인시킬 수 있었음
// (login CSRF — 피해자가 모르고 공격자 계정에 디스코드를 연결하거나 정보를 입력하게 됨).
// 로그인 시작 때 랜덤 state를 이 브라우저 쿠키에도 넣고, 콜백의 state와 같을 때만 통과.
// 콜백은 구글에서 오는 최상위 GET 이동이라 SameSite=Lax 쿠키도 같이 옴.
export const OAUTH_STATE_COOKIE_NAME = "oauth_state";
const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;

function getOAuthStateCookieOptions() {
  return {
    httpOnly: true,
    secure: env.NODE_ENV === "production" || env.isCrossSiteDeployment,
    sameSite: "lax" as const,
    path: "/api/auth/google", // /api/auth/google/callback까지만 실려 감
  };
}

export function isValidOAuthState(received: string, expected: string | undefined): boolean {
  if (!expected) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// GET /auth/google
export async function googleAuth(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const state = crypto.randomBytes(32).toString("base64url");
    res.cookie(OAUTH_STATE_COOKIE_NAME, state, { ...getOAuthStateCookieOptions(), maxAge: OAUTH_STATE_MAX_AGE_MS });
    const url = await authService.buildGoogleAuthUrl(state);
    res.redirect(url);
  } catch (err) {
    next(err);
  }
}

// GET /auth/google/callback
// 사용자의 브라우저가 구글에서 리다이렉트되어 오는 곳이라, 실패해도 JSON을 보여주면
// 화면에 에러 텍스트만 뜨거나(구글 인증 실패, 콜백 새로고침 등) 응답이 없으면 무한 로딩이
// 됨(2026-10-04). 실패하면 원인을 로그로 남기고 프론트 로그인 페이지로 돌려보냄 —
// 프론트는 ?loginError=1을 보고 "다시 시도해 주세요"를 띄움.
export async function googleCallback(req: Request, res: Response): Promise<void> {
  // 한 번 쓴 state는 성공/실패와 무관하게 바로 지움(재사용 방지)
  const expectedState = req.cookies?.[OAUTH_STATE_COOKIE_NAME] as string | undefined;
  res.clearCookie(OAUTH_STATE_COOKIE_NAME, getOAuthStateCookieOptions());

  try {
    const parsed = googleCallbackQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new Error("missing code/state (user cancelled or invalid callback)");
    }
    if (!isValidOAuthState(parsed.data.state, expectedState)) {
      throw new Error("oauth state mismatch (login CSRF attempt or state cookie expired)");
    }

    const { token } = await authService.handleGoogleCallback(parsed.data);

    res.cookie(AUTH_COOKIE_NAME, token, {
      ...getAuthCookieOptions(),
      maxAge: AUTH_COOKIE_MAX_AGE_MS,
    });

    // 브라우저가 구글에서 리다이렉트되어 GET으로 여기 도착한 상태라, JSON을
    // 그대로 응답하면 화면에 텍스트만 뜸 — 로그인 완료 후 프론트엔드로 돌려보냄.
    res.redirect(env.CORS_ORIGIN);
  } catch (err) {
    logger.error("Google login callback failed", {
      step: err instanceof TimeoutError ? err.step : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
    res.redirect(`${env.CORS_ORIGIN}/login?loginError=1`);
  }
}

// POST /auth/logout
// 쿠키를 지우고, 그 토큰을 무효 목록에 넣어서 복사해 둔 토큰으로도 더는 못 들어오게 함.
// 목록 저장이 실패해도 이 브라우저의 로그아웃은 되게 쿠키는 항상 지움.
export async function logout(req: Request, res: Response): Promise<void> {
  clearAuthCookie(res);
  const token = req.cookies?.[AUTH_COOKIE_NAME] as string | undefined;
  if (token) {
    try {
      await revokeToken(token);
    } catch (err) {
      logger.error("Token revocation failed", { message: err instanceof Error ? err.message : String(err) });
    }
  }
  res.status(204).send();
}
