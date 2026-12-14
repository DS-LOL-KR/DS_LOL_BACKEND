import { describe, expect, it } from "vitest"; // 테스트 러너의 기본 함수들 (테스트 그룹/케이스/검증)
import request from "supertest"; // 실제 서버를 띄우지 않고 express 앱에 HTTP 요청을 보내기 위해 사용
import { app } from "../src/app"; // 테스트 대상이 되는 Express 앱 인스턴스
import { env } from "../src/config/env"; // 로그인 실패 시 돌려보낼 프론트 주소
import { TimeoutError, withTimeout } from "../src/lib/withTimeout"; // 테스트 대상 시간 제한 헬퍼
import { OAUTH_STATE_COOKIE_NAME, isValidOAuthState } from "../src/modules/auth/auth.controller"; // 구글 로그인 state

describe("withTimeout", () => {
  it("returns the result when it finishes in time", async () => {
    await expect(withTimeout(Promise.resolve("ok"), 50, "fast")).resolves.toBe("ok");
  });

  it("fails with the step name when it hangs", async () => {
    const hanging = new Promise<never>(() => {});
    await expect(withTimeout(hanging, 20, "google id_token verification")).rejects.toMatchObject({
      name: "TimeoutError",
      step: "google id_token verification",
    });
  });

  it("passes through the original error", async () => {
    const err = await withTimeout(Promise.reject(new Error("boom")), 50, "x").catch((e) => e);
    expect(err).not.toBeInstanceOf(TimeoutError);
    expect(err.message).toBe("boom");
  });
});

describe("GET /api/auth/google/callback", () => {
  it("sends the browser back to the login page instead of showing JSON when it fails", async () => {
    // 사용자가 구글 화면에서 취소하면 code 없이 ?error=access_denied로 돌아옴
    const res = await request(app).get("/api/auth/google/callback?error=access_denied");
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${env.CORS_ORIGIN}/login?loginError=1`);
  });
});

// 구글 로그인 state — login CSRF 방지(2026-12-14)
describe("google login state", () => {
  const stateCookieFrom = (res: request.Response): string | undefined => {
    const cookies = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
    const raw = cookies.find((c) => c.startsWith(`${OAUTH_STATE_COOKIE_NAME}=`));
    return raw?.split(";")[0].split("=")[1];
  };

  it("puts the same random state in the google URL and an httpOnly cookie", async () => {
    const res = await request(app).get("/api/auth/google");
    expect(res.status).toBe(302);
    const state = new URL(res.headers.location).searchParams.get("state");
    expect(state).toBeTruthy();
    expect(stateCookieFrom(res)).toBe(state);
    const cookie = ([] as string[]).concat(res.headers["set-cookie"]).find((c) => c.startsWith(OAUTH_STATE_COOKIE_NAME))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Path=\/api\/auth\/google/);

    const again = await request(app).get("/api/auth/google");
    expect(new URL(again.headers.location).searchParams.get("state")).not.toBe(state);
  });

  it("rejects a callback whose state does not match this browser's cookie", async () => {
    const res = await request(app)
      .get("/api/auth/google/callback?code=attacker-code&state=attacker-state")
      .set("Cookie", `${OAUTH_STATE_COOKIE_NAME}=victim-state`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${env.CORS_ORIGIN}/login?loginError=1`);
    expect(([] as string[]).concat(res.headers["set-cookie"] ?? []).some((c) => c.startsWith("token="))).toBe(false);
  });

  it("rejects a callback when the browser never started a login", async () => {
    const res = await request(app).get("/api/auth/google/callback?code=attacker-code&state=anything");
    expect(res.headers.location).toBe(`${env.CORS_ORIGIN}/login?loginError=1`);
  });

  it("compares states exactly", () => {
    expect(isValidOAuthState("abc", "abc")).toBe(true);
    expect(isValidOAuthState("abc", "abd")).toBe(false);
    expect(isValidOAuthState("abc", "abcd")).toBe(false);
    expect(isValidOAuthState("abc", undefined)).toBe(false);
  });
});
