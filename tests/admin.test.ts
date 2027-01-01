import { beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너 + DB mock
import request from "supertest"; // express 앱에 HTTP 요청을 보내기 위해 사용
import jwt from "jsonwebtoken"; // 로그인 쿠키를 직접 만들기 위해 사용

vi.hoisted(() => {
  process.env.ADMIN_EMAILS = " Boss@example.com, second@example.com ";
});
const db = vi.hoisted(() => ({ findMany: vi.fn(), me: { id: 1, email: "", deletedAt: null } }));
vi.mock("../src/config/prisma", () => ({
  prisma: {
    revokedToken: { findUnique: vi.fn(async () => null) },
    user: {
      findUnique: vi.fn(async () => db.me),
      update: vi.fn(async () => db.me),
      count: vi.fn(async () => 1),
      findMany: db.findMany,
    },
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
