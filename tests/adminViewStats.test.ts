import { beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너 + DB mock
import request from "supertest"; // express 앱에 HTTP 요청을 보내기 위해 사용
import jwt from "jsonwebtoken"; // 로그인 쿠키를 직접 만들기 위해 사용

vi.hoisted(() => {
  process.env.ADMIN_EMAILS = "boss@example.com";
});
const db = vi.hoisted(() => ({ account: vi.fn(), sharedGroup: vi.fn() }));
vi.mock("../src/config/prisma", () => ({
  prisma: {
    revokedToken: { findUnique: vi.fn(async () => null) },
    user: { findUnique: vi.fn(async () => ({ deletedAt: null })) },
    gameAccount: { findUnique: db.account },
    groupMember: { findFirst: db.sharedGroup },
    userGameStat: { findUnique: vi.fn(async () => ({ internalMmr: 1500 })) },
    userPositionStat: { findMany: vi.fn(async () => []) },
    matchHistoryParticipant: { findMany: vi.fn(async () => []) },
    championMastery: { findMany: vi.fn(async () => []) },
  },
}));

const { app } = await import("../src/app");
const { env } = await import("../src/config/env");
const cookie = (email: string) => `token=${jwt.sign({ id: 1, email }, env.JWT_SECRET, { expiresIn: "10m" })}`;
const VIEWS = ["stats", "match-history", "champion-masteries", "champion-stats"];

beforeEach(() => {
  // 요청한 사람(id 1)과 같은 그룹이 아닌 유저의 계정
  db.account.mockReset().mockResolvedValue({ id: 9, userId: 2, game: { code: "LOL" } });
  db.sharedGroup.mockReset().mockResolvedValue(null);
});

describe("viewing the stats of someone in no shared group", () => {
  it.each(VIEWS)("GET %s: admin 200, everyone else 403", async (view) => {
    const url = `/api/game-accounts/9/${view}`;
    expect((await request(app).get(url).set("Cookie", cookie("boss@example.com"))).status).toBe(200);
    expect((await request(app).get(url).set("Cookie", cookie("user@example.com"))).status).toBe(403);
    expect((await request(app).get(url)).status).toBe(401);
  });

  it("returns the MMR to an admin", async () => {
    const res = await request(app).get("/api/game-accounts/9/stats").set("Cookie", cookie("boss@example.com"));
    expect(JSON.stringify(res.body)).toContain("1500");
  });

  it("answers 404 to an admin for an unknown account", async () => {
    db.account.mockResolvedValue(null);
    const res = await request(app).get("/api/game-accounts/9/stats").set("Cookie", cookie("boss@example.com"));
    expect(res.status).toBe(404);
  });

  it.each(["refresh", "match-history/sync"])("does not let an admin POST %s", async (action) => {
    const res = await request(app).post(`/api/game-accounts/9/${action}`).set("Cookie", cookie("boss@example.com"));
    expect(res.status).toBe(403);
  });
});
