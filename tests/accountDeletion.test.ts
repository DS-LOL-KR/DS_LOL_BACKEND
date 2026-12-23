import { beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너 + DB mock
import request from "supertest"; // express 앱에 HTTP 요청을 보내기 위해 사용
import jwt from "jsonwebtoken"; // 로그인 쿠키를 직접 만들기 위해 사용

// DB 없이 돌리려고 탈퇴가 읽는 값만 흉내 냄 — 실제 삭제 쿼리는 부르지 않는 경로만 확인함
const db = vi.hoisted(() => ({
  account: null as null | { deletedAt: Date | null; profileImageUrl: null; ownedGroups: { name: string }[] },
  update: vi.fn(),
}));
vi.mock("../src/config/prisma", () => {
  const tx = {
    $queryRaw: vi.fn(async () => []),
    user: { findUnique: vi.fn(async () => db.account), update: db.update },
    revokedToken: { findUnique: vi.fn(async () => null) },
  };
  return { prisma: { ...tx, $transaction: (run: (t: typeof tx) => unknown) => run(tx) } };
});

const { app } = await import("../src/app");
const { env } = await import("../src/config/env");
const cookie = `token=${jwt.sign({ id: 1, email: "a@b.c" }, env.JWT_SECRET, { expiresIn: "10m" })}`;
const withdraw = () => request(app).delete("/api/users/me").set("Cookie", cookie);

beforeEach(() => db.update.mockClear());

describe("DELETE /users/me", () => {
  it("refuses while the user still owns a group, and names the group", async () => {
    db.account = { deletedAt: null, profileImageUrl: null, ownedGroups: [{ name: "금요 내전" }] };
    const res = await withdraw();
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain("금요 내전");
    expect(db.update).not.toHaveBeenCalled();
  });

  it("logs out every device of a deleted account", async () => {
    db.account = { deletedAt: new Date(), profileImageUrl: null, ownedGroups: [] };
    expect((await withdraw()).status).toBe(401);
    db.account = null;
    expect((await withdraw()).status).toBe(401);
  });
});
