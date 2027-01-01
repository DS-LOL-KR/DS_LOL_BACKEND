import { beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너 + DB mock
import request from "supertest"; // express 앱에 HTTP 요청을 보내기 위해 사용
import jwt from "jsonwebtoken"; // 로그인 쿠키를 직접 만들기 위해 사용

vi.hoisted(() => {
  process.env.ADMIN_EMAILS = "boss@example.com";
});
const db = vi.hoisted(() => ({ membership: vi.fn(), write: vi.fn() }));
vi.mock("../src/config/prisma", () => {
  const writes = { create: db.write, update: db.write, updateMany: db.write, delete: db.write, deleteMany: db.write };
  const match = { id: 78, groupId: 13, gameId: 1, createdBy: 2, status: "FINISHED", winningTeam: "TEAM_A", participants: [] };
  const members = [{ userId: 2, role: "OWNER", user: { id: 2, nickname: "그룹장", profileImageUrl: null } }];
  return {
    prisma: {
      $transaction: db.write,
      revokedToken: { findUnique: vi.fn(async () => null) },
      user: { findUnique: vi.fn(async () => ({ deletedAt: null })), findMany: vi.fn(async () => []) },
      group: {
        ...writes,
        findUnique: vi.fn(async () => ({ id: 13, name: "남의 그룹", ownerId: 2, gameId: 1, inviteCode: "SECRET12", members })),
      },
      groupMember: { ...writes, findUnique: db.membership, findMany: vi.fn(async () => []) },
      customMatch: { ...writes, findUnique: vi.fn(async () => match), findMany: vi.fn(async () => [match]) },
      customMatchParticipant: { ...writes, findMany: vi.fn(async () => []), groupBy: vi.fn(async () => []) },
      userEvaluation: { ...writes, findMany: vi.fn(async () => []) },
      gameAccount: { ...writes, findMany: vi.fn(async () => []) },
    },
  };
});

const { app } = await import("../src/app");
const { env } = await import("../src/config/env");
const cookie = (email: string, id = 1) => `token=${jwt.sign({ id, email }, env.JWT_SECRET, { expiresIn: "10m" })}`;
const ADMIN = cookie("boss@example.com");

beforeEach(() => {
  db.membership.mockReset().mockResolvedValue(null); // 요청한 사람은 이 그룹의 멤버가 아님
  db.write.mockReset().mockRejectedValue(new Error("must not write"));
});

describe("a group the viewer is not in", () => {
  it.each([
    "/api/groups/13",
    "/api/groups/13/tiers",
    "/api/groups/13/matches",
    "/api/matches/78",
    "/api/matches/78/mmr-changes",
    "/api/matches/78/evaluations/me",
  ])("GET %s: admin 200, everyone else 403", async (url) => {
    const res = await request(app).get(url).set("Cookie", ADMIN);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain("SECRET12");
    expect((await request(app).get(url).set("Cookie", cookie("user@example.com"))).status).toBe(403);
    expect((await request(app).get(url)).status).toBe(401);
  });

  it.each([
    ["post", "/api/groups/13/matches", {}],
    ["post", "/api/groups/13/tiers/refresh", {}],
    ["post", "/api/groups/13/tiers/recalculate", {}],
    ["delete", "/api/groups/13", {}],
    ["patch", "/api/groups/13/owner", { newOwnerId: 1 }],
    ["patch", "/api/groups/13/discord-guild", { guildId: null }],
    ["post", "/api/groups/13/invite-code/refresh", {}],
    ["get", "/api/groups/13/discord-guild/invite-url", {}],
    ["delete", "/api/groups/13/members/2", {}],
    ["delete", "/api/matches/78", {}],
    ["post", "/api/matches/78/teams/generate", { participantUserIds: [1, 2] }],
    ["patch", "/api/matches/78/teams", { assignments: [] }],
    ["post", "/api/matches/78/finish", { winningTeam: "TEAM_A" }],
    ["post", "/api/matches/78/duplicate-teams", {}],
    ["post", "/api/matches/78/evaluations", { targetId: 2, score: 5 }],
  ] as const)("admin cannot %s %s", async (method, url, body) => {
    const res = await request(app)[method](url).set("Cookie", ADMIN).send(body);
    expect(res.status).toBe(403);
    expect(db.write).not.toHaveBeenCalled();
  });
});

it("still gives members the invite code", async () => {
  db.membership.mockResolvedValue({ role: "OWNER" });
  const res = await request(app).get("/api/groups/13").set("Cookie", cookie("owner@example.com", 2));
  expect(res.body.group.inviteCode).toBe("SECRET12");
});
