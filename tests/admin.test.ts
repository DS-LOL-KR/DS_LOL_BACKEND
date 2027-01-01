import { beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너 + DB mock
import request from "supertest"; // express 앱에 HTTP 요청을 보내기 위해 사용
import jwt from "jsonwebtoken"; // 로그인 쿠키를 직접 만들기 위해 사용

vi.hoisted(() => {
  process.env.ADMIN_EMAILS = " Boss@example.com, second@example.com ";
});
const db = vi.hoisted(() => ({ findMany: vi.fn(), group: vi.fn(), me: { id: 1, email: "", deletedAt: null } }));
vi.mock("../src/config/prisma", () => ({
  prisma: {
    revokedToken: { findUnique: vi.fn(async () => null) },
    user: {
      findUnique: vi.fn(async () => db.me),
      update: vi.fn(async () => db.me),
      count: vi.fn(async () => 1),
      findMany: db.findMany,
    },
    group: { findUnique: db.group },
  },
}));

const { app } = await import("../src/app");
const { env } = await import("../src/config/env");
const cookie = (email: string) => {
  db.me.email = email;
  return `token=${jwt.sign({ id: 1, email }, env.JWT_SECRET, { expiresIn: "10m" })}`;
};

beforeEach(() => {
  db.findMany.mockReset().mockResolvedValue([
    {
      id: 7,
      nickname: "새 유저",
      profileImageUrl: null,
      createdAt: new Date(),
      discordUserId: "123456789",
      groupMemberships: [{ group: { id: 5, name: "금요 내전" } }],
      _count: { gameAccounts: 1, matchParticipations: 3 },
    },
  ]);
});

describe("GET /admin/users", () => {
  it("rejects logged-out and non-admin users without reading the list", async () => {
    expect((await request(app).get("/api/admin/users")).status).toBe(401);
    const res = await request(app).get("/api/admin/users").set("Cookie", cookie("boss@example.com.evil.com"));
    expect(res.status).toBe(403);
    expect(db.findMany).not.toHaveBeenCalled();
  });

  it("lists users for an admin without exposing the discord id", async () => {
    const res = await request(app).get("/api/admin/users?limit=10&before=20").set("Cookie", cookie("boss@example.com"));
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.users[0]).toMatchObject({ id: 7, discordLinked: true, gameAccountCount: 1, matchCount: 3, groups: [{ id: 5 }] });
    expect(JSON.stringify(res.body)).not.toContain("123456789");
    expect(db.findMany.mock.calls[0][0]).toMatchObject({ take: 10, where: { deletedAt: null, id: { lt: 20 } } });
  });

  it("rejects an oversized limit", async () => {
    const res = await request(app).get("/api/admin/users?limit=1000").set("Cookie", cookie("boss@example.com"));
    expect(res.status).toBe(400);
  });
});

describe("GET /admin/groups/:id", () => {
  const joinedAt = new Date("2026-12-31T00:00:00Z");
  const member = (id: number, role: string, gameAccounts: number) => ({
    role,
    joinedAt,
    user: { id, nickname: `유저${id}`, profileImageUrl: null, _count: { gameAccounts } },
  });
  beforeEach(() => {
    db.group.mockReset().mockResolvedValue({
      id: 13,
      name: "남의 그룹",
      createdAt: joinedAt,
      _count: { matches: 2 },
      members: [member(7, "OWNER", 1), member(8, "MEMBER", 0)],
    });
  });

  it("rejects logged-out and non-admin users without reading the group", async () => {
    expect((await request(app).get("/api/admin/groups/13")).status).toBe(401);
    expect((await request(app).get("/api/admin/groups/13").set("Cookie", cookie("user@example.com"))).status).toBe(403);
    expect(db.group).not.toHaveBeenCalled();
  });

  it("shows an admin the members of a group they are not in", async () => {
    const res = await request(app).get("/api/admin/groups/13").set("Cookie", cookie("boss@example.com"));
    expect(res.status).toBe(200);
    const at = joinedAt.toISOString();
    expect(res.body.group).toEqual({
      id: 13,
      name: "남의 그룹",
      createdAt: at,
      matchCount: 2,
      members: [
        { id: 7, nickname: "유저7", profileImageUrl: null, role: "OWNER", joinedAt: at, gameAccountCount: 1 },
        { id: 8, nickname: "유저8", profileImageUrl: null, role: "MEMBER", joinedAt: at, gameAccountCount: 0 },
      ],
    });
  });

  it("never reads emails, the invite code or discord ids", async () => {
    await request(app).get("/api/admin/groups/13").set("Cookie", cookie("boss@example.com"));
    expect(JSON.stringify(db.group.mock.calls[0][0])).not.toMatch(/email|inviteCode|discord/i);
  });

  it("answers 404 for an unknown group and 400 for a bad id", async () => {
    db.group.mockResolvedValue(null);
    const auth = cookie("boss@example.com");
    expect((await request(app).get("/api/admin/groups/999").set("Cookie", auth)).status).toBe(404);
    expect((await request(app).get("/api/admin/groups/abc").set("Cookie", auth)).status).toBe(400);
  });
});

describe("isAdmin on my profile", () => {
  it.each([
    ["Second@example.com", true],
    ["user@example.com", false],
  ])("%s -> %s", async (email, isAdmin) => {
    const auth = cookie(email);
    expect((await request(app).get("/api/users/me").set("Cookie", auth)).body.user.isAdmin).toBe(isAdmin);
    const patched = await request(app).patch("/api/users/me").set("Cookie", auth).send({ nickname: "a" });
    expect(patched.body.user.isAdmin).toBe(isAdmin);
  });
});
