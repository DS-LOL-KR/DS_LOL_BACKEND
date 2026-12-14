import { afterEach, describe, expect, it } from "vitest"; // 테스트 러너
import request from "supertest"; // 실제 HTTP 요청처럼 Express 앱 호출
import { createApp } from "../src/app"; // 앱마다 제한 횟수를 새로 셈
import { env } from "../src/config/env"; // CLIENT_IP_HEADER를 테스트에서 바꿔봄

// 요청 횟수 제한(2026-12-14) — DB 없이 확인하려고 인증 없는 요청(401/404)으로 횟수를 채움.
const original = env.CLIENT_IP_HEADER;
afterEach(() => {
  env.CLIENT_IP_HEADER = original;
});

async function hit(times: number, send: () => request.Test): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < times; i++) statuses.push((await send()).status);
  return statuses;
}

describe("rate limit", () => {
  it("blocks the 11th wrong invite-code attempt with the usual error shape", async () => {
    const app = createApp();
    const statuses = await hit(10, () => request(app).post("/api/groups/join").send({ inviteCode: "ABCDEF12" }));
    expect(new Set(statuses)).toEqual(new Set([401]));
    const blocked = await request(app).post("/api/groups/join").send({ inviteCode: "ABCDEF12" });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.message).toContain("15분");
    expect(blocked.headers["ratelimit-policy"]).toBeDefined();
  });

  it("counts each user separately behind the tunnel", async () => {
    env.CLIENT_IP_HEADER = "cf-connecting-ip";
    const app = createApp();
    const join = (ip: string) => request(app).post("/api/groups/join").set("CF-Connecting-IP", ip).send({});
    await hit(10, () => join("203.0.113.1"));
    expect((await join("203.0.113.1")).status).toBe(429);
    expect((await join("203.0.113.2")).status).toBe(401); // 다른 사람은 그대로
  });

  it("limits the whole API but never discord interactions", async () => {
    const app = createApp();
    const statuses = await hit(300, () => request(app).get("/api/nope"));
    expect(statuses.every((s) => s === 404)).toBe(true);
    expect((await request(app).get("/api/nope")).status).toBe(429);
    // 디스코드는 서명이 없으니 401 — 429가 아니라 서명 검증까지 갔다는 뜻
    expect((await request(app).post("/api/discord/interactions").send({ type: 1 })).status).toBe(401);
  }, 30_000); // 요청 301번 — 다른 테스트와 같이 돌면 기본 5초를 넘길 수 있음

  it("leaves health checks alone", async () => {
    const app = createApp();
    await hit(301, () => request(app).get("/api/nope"));
    expect((await request(app).get("/health")).status).toBe(200);
  }, 30_000);
});
