import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너 + DB 조회 mock
import request from "supertest"; // express 앱에 HTTP 요청을 보내기 위해 사용
import jwt from "jsonwebtoken"; // 로그인 쿠키를 직접 만들기 위해 사용
import nacl from "tweetnacl"; // 디스코드처럼 서명한 요청을 만들기 위해 사용
import { Prisma } from "@prisma/client"; // Prisma 에러를 직접 만들어 변환 확인

// 2026-12-22에 고친 것들 회귀 방지. DB 없이 돌리려고 로그아웃 목록만 메모리로 바꿈.
const revoked = vi.hoisted(() => new Set<string>());
vi.mock("../src/modules/auth/revokedToken.service", () => ({
  isTokenRevoked: vi.fn(async (token: string) => revoked.has(token)),
  revokeToken: vi.fn(async (token: string) => void revoked.add(token)),
}));

const { app } = await import("../src/app");
const { env } = await import("../src/config/env");
const { AppError } = await import("../src/lib/AppError");
const { toId, MAX_ID } = await import("../src/lib/ids");
const { toPrismaAppError } = await import("../src/lib/prismaError");
const { isFreshTimestamp } = await import("../src/modules/discord/discord.controller");
const { formatKstDate } = await import("../src/modules/discord/discord.service");
const { hideWebhookFromMembers } = await import("../src/modules/groups/groups.service");
const { claimManualRiotCall, releaseClaimOnFailure } = await import("../src/modules/game-accounts/game-accounts.service");

const token = jwt.sign({ id: 1, email: "a@b.c" }, env.JWT_SECRET, { expiresIn: "10m" });
const saved = { ...env };
beforeEach(() => revoked.clear());
afterEach(() => void Object.assign(env, saved));

describe("logout", () => {
  it("makes a copied token stop working", async () => {
    const send = () => request(app).get("/api/groups/abc").set("Cookie", `token=${token}`);
    expect((await send()).status).toBe(400); // 인증은 통과하고 잘못된 id에서 막힘
    expect((await request(app).post("/api/auth/logout").set("Cookie", `token=${token}`)).status).toBe(204);
    expect((await send()).status).toBe(401);
  });
});

describe("cross-site requests", () => {
  const post = (origin?: string) => {
    const req = request(app).post("/api/groups/abc/tiers/refresh");
    return origin ? req.set("Origin", origin) : req;
  };

  it("blocks writes from other sites but not from our frontend or non-browsers", async () => {
    Object.assign(env, { CORS_ORIGIN: "https://ds-lol.com", isCrossSiteDeployment: true });
    expect((await post("https://evil.example")).status).toBe(403);
    expect((await post("null")).status).toBe(403); // sandbox iframe
    expect((await post("https://ds-lol.com")).status).toBe(401); // 통과 → 로그인 안 됨
    expect((await post()).status).toBe(401);
    const read = await request(app).get("/api/groups").set("Origin", "https://evil.example");
    expect(read.status).toBe(401);
  });
});

describe("bad input", () => {
  it("returns 4xx instead of 500 for ids that do not fit the DB and broken URLs", async () => {
    expect(toId(String(MAX_ID))).toBe(MAX_ID);
    for (const raw of [String(MAX_ID + 1), "0", "-1", "1.5", "1e3", ""]) expect(toId(raw)).toBeNull();
    const huge = await request(app).get("/api/users/99999999999").set("Cookie", `token=${token}`);
    expect(huge.status).toBe(400);
    const broken = await request(app).get("/api/users/%E0%A4%A").set("Cookie", `token=${token}`);
    expect(broken.status).toBe(400);
  });

  it("maps known prisma errors and leaves unknown ones as 500", () => {
    const known = (code: string) => new Prisma.PrismaClientKnownRequestError("x", { code, clientVersion: "5" });
    expect(toPrismaAppError(known("P2002"))?.statusCode).toBe(409);
    expect(toPrismaAppError(known("P2003"))?.statusCode).toBe(400);
    expect(toPrismaAppError(known("P2025"))?.statusCode).toBe(404);
    expect(toPrismaAppError(known("P2024"))?.statusCode).toBe(503);
    expect(toPrismaAppError(known("P2010"))).toBeNull();
    expect(toPrismaAppError(new Error("bug"))).toBeNull();
  });
});

describe("discord", () => {
  it("rejects a correctly signed request once it is old", async () => {
    const keys = nacl.sign.keyPair();
    env.DISCORD_PUBLIC_KEY = Buffer.from(keys.publicKey).toString("hex");
    const send = (timestamp: number) => {
      const body = JSON.stringify({ type: 1 });
      const signature = nacl.sign.detached(Buffer.from(`${timestamp}${body}`), keys.secretKey);
      return request(app)
        .post("/api/discord/interactions")
        .set("Content-Type", "application/json")
        .set("X-Signature-Timestamp", String(timestamp))
        .set("X-Signature-Ed25519", Buffer.from(signature).toString("hex"))
        .send(body);
    };
    const now = Math.floor(Date.now() / 1000);
    expect((await send(now)).status).toBe(200);
    expect((await send(now - 600)).status).toBe(401);
    expect(isFreshTimestamp("not-a-number")).toBe(false);
  });

  it("shows match dates in Korean time", () => {
    expect(formatKstDate(new Date("2026-12-21T16:00:00Z"))).toBe("12/22"); // 한국 22일 01시
    expect(formatKstDate(new Date("2026-12-22T14:59:00Z"))).toBe("12/22");
  });
});

describe("group webhook url", () => {
  it("is only visible to the owner", () => {
    const group = { ownerId: 1, discordWebhookUrl: "https://discord.com/api/webhooks/x" };
    expect(hideWebhookFromMembers(group, 1).discordWebhookUrl).toBe(group.discordWebhookUrl);
    expect(hideWebhookFromMembers(group, 2).discordWebhookUrl).toBeNull();
  });
});

describe("refresh cooldown", () => {
  it("is released after a failure, except when riot is rate limiting us", async () => {
    const fail = (err: Error) => () => Promise.reject(err);
    claimManualRiotCall("refresh", 9101);
    await expect(releaseClaimOnFailure("refresh", 9101, fail(new AppError(502, "down")))).rejects.toThrow();
    expect(claimManualRiotCall("refresh", 9101)).toBe(true);
    await expect(releaseClaimOnFailure("refresh", 9101, fail(new AppError(429, "limit")))).rejects.toThrow();
    expect(claimManualRiotCall("refresh", 9101)).toBe(false);
  });
});
