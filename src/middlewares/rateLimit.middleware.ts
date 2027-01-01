import type { NextFunction, Request, RequestHandler, Response } from "express"; // 미들웨어 타입
import { ipKeyGenerator, rateLimit, type Options } from "express-rate-limit"; // IP별 요청 횟수 제한(서버 메모리에 셈)
import { env } from "../config/env"; // CLIENT_IP_HEADER — 터널 뒤에서 진짜 사용자 IP를 읽을 헤더
import { AppError } from "../lib/AppError"; // 429도 다른 에러와 같은 { error: { message } } 형식으로

// 요청 횟수 제한(2026-12-14). 예전엔 제한이 전혀 없어서 초대코드(8자리)를 무한정 대입하거나
// 프로필 사진을 계속 올려 맥북 디스크를 채울 수 있었음. 서버가 하나라 횟수는 메모리에 셈
// (재시작하면 초기화돼도 괜찮은 값들).

// 사용자 구분 기준 — Cloudflare 터널 뒤면 모든 요청의 req.ip가 터널 주소라 헤더에서 진짜 IP를 읽음.
// ipKeyGenerator는 IPv6를 /56 대역으로 묶음(IPv6는 한 사람이 주소를 무한히 바꿀 수 있어서).
export function clientKey(req: Request): string {
  const fromHeader = env.CLIENT_IP_HEADER ? req.get(env.CLIENT_IP_HEADER)?.trim() : undefined;
  return ipKeyGenerator(fromHeader || req.ip || "unknown");
}

function limiter(windowMs: number, limit: number, message: string, extra: Partial<Options> = {}): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    keyGenerator: clientKey,
    standardHeaders: "draft-8", // RateLimit / RateLimit-Policy 헤더로 남은 횟수 안내
    legacyHeaders: false,
    // 터널이 X-Forwarded-For를 붙여도 우리는 CLIENT_IP_HEADER로 구분하므로 그 경고는 끔
    validate: { xForwardedForHeader: false },
    handler: (_req: Request, _res: Response, next: NextFunction) => next(new AppError(429, message)),
    ...extra,
  });
}

export function createRateLimiters() {
  return {
    // API 전체 — 화면 하나에 요청 여러 개가 나가도 닿지 않을 만큼 넉넉하게. 디스코드 인터랙션은
    // 디스코드 서버(몇 안 되는 IP)가 모든 서버의 버튼 클릭을 대신 보내는 거라 제외(서명으로 검증함).
    api: limiter(60_000, 300, "요청이 너무 많아요. 잠시 후 다시 시도해 주세요.", {
      skip: (req) => req.originalUrl.startsWith("/api/discord/interactions"),
    }),
    // 구글 로그인 시작/콜백, 로그아웃. 로그인 한 번이 2번(시작+콜백)으로 세어지고 학교·PC방은 여러 명이
    // IP 하나를 같이 써서, 30번이면 15명에서 막혔음 → 100번(약 50명)으로 늘림(2027-01-02).
    auth: limiter(10 * 60_000, 100, "로그인 시도가 너무 많아요. 10분 뒤에 다시 시도해 주세요."),
    // 초대코드 참가 — 틀린 시도만 셈(제대로 들어간 건 안 셈). 15분에 10번 틀리면 막힘.
    groupJoin: limiter(15 * 60_000, 10, "초대코드를 너무 많이 틀렸어요. 15분 뒤에 다시 시도해 주세요.", {
      skipSuccessfulRequests: true,
    }),
    // 프로필 사진 업로드
    upload: limiter(10 * 60_000, 10, "사진을 너무 자주 올렸어요. 10분 뒤에 다시 시도해 주세요."),
    // 올라간 사진 불러오기(/uploads) — /api 밖이라 api 제한에 안 걸려서 따로 둠(횟수도 따로 셈).
    // 없는 파일 요청도 셈.
    uploadedFiles: limiter(60_000, 300, "요청이 너무 많아요. 잠시 후 다시 시도해 주세요."),
  };
}
