import { afterEach, describe, expect, it } from "vitest"; // 테스트 러너
import type { Server } from "node:http"; // 앱을 한 번만 띄워서 요청마다 재사용
import request from "supertest"; // 실제 HTTP 요청처럼 Express 앱 호출
import { createApp } from "../src/app"; // 앱마다 제한 횟수를 새로 셈
import { env } from "../src/config/env"; // CLIENT_IP_HEADER를 테스트에서 바꿔봄

// 요청 횟수 제한(2026-12-14) — DB 없이 확인하려고 인증 없는 요청(401/404)으로 횟수를 채움.
const original = env.CLIENT_IP_HEADER;
const servers: Server[] = [];
afterEach(async () => {
  env.CLIENT_IP_HEADER = original;
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
});

// request(app)은 요청마다 임시 서버를 새로 띄웠다 닫아서, 301번 보내는 테스트가 다른
// 테스트와 같이 돌 때 가끔 시간 초과로 실패했음(2026-12-14). 앱마다 서버를 한 번만 띄움.
function serve(): Server {
  const server = createApp().listen(0);
  servers.push(server);
  return server;
}

async function hit(times: number, send: () => request.Test): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < times; i++) statuses.push((await send()).status);
  return statuses;
}

describe("rate limit", () => {
  it("blocks the 11th wrong invite-code attempt with the usual error shape", async () => {
    const app = serve();
    const statuses = await hit(10, () => request(app).post("/api/groups/join").send({ inviteCode: "ABCDEF12" }));
    expect(new Set(statuses)).toEqual(new Set([401]));
    const blocked = await request(app).post("/api/groups/join").send({ inviteCode: "ABCDEF12" });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.message).toContain("15분");
    expect(blocked.headers["ratelimit-policy"]).toBeDefined();
  });

  it("counts each user separately behind the tunnel", async () => {
    env.CLIENT_IP_HEADER = "cf-connecting-ip";
    const app = serve();
    const join = (ip: string) => request(app).post("/api/groups/join").set("CF-Connecting-IP", ip).send({});
    await hit(10, () => join("203.0.113.1"));
    expect((await join("203.0.113.1")).status).toBe(429);
    expect((await join("203.0.113.2")).status).toBe(401); // 다른 사람은 그대로
  });

  it("limits the whole API but never discord interactions", async () => {
    const app = serve();
    const statuses = await hit(300, () => request(app).get("/api/nope"));
    expect([...new Set(statuses)]).toEqual([404]);
    expect((await request(app).get("/api/nope")).status).toBe(429);
    // 디스코드는 서명이 없으니 401 — 429가 아니라 서명 검증까지 갔다는 뜻
    expect((await request(app).post("/api/discord/interactions").send({ type: 1 })).status).toBe(401);
  }, 30_000); // 요청 301번 — 느린 CI 러너에서도 넉넉하게

  it("lets about 50 people on one network log in within 10 minutes", async () => {
    const app = serve();
    const start = () => request(app).get("/api/auth/google").redirects(0);
    const statuses = await hit(100, start);
    expect(statuses).not.toContain(429);
    const blocked = await start();
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.message).toContain("로그인 시도가 너무 많아요");
  }, 30_000);

  it("limits uploaded photos to 300 a minute per user, separately from the API", async () => {
    env.CLIENT_IP_HEADER = "cf-connecting-ip";
    const app = serve();
    const photo = (ip: string) => request(app).get("/uploads/none.webp").set("CF-Connecting-IP", ip);
    const statuses = await hit(300, () => photo("203.0.113.1"));
    expect([...new Set(statuses)]).toEqual([404]);
    const blocked = await photo("203.0.113.1");
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.message).toContain("요청이 너무 많아요");
    expect((await photo("203.0.113.2")).status).toBe(404); // 다른 사람은 그대로
    // 사진 제한에 걸려도 API는 그대로 쓸 수 있음
    expect((await request(app).get("/api/nope").set("CF-Connecting-IP", "203.0.113.1")).status).toBe(404);
  }, 30_000);

  it("leaves health checks alone", async () => {
    const app = serve();
    await hit(301, () => request(app).get("/api/nope"));
    expect((await request(app).get("/health")).status).toBe(200);
  }, 30_000);
});
