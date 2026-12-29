import { describe, expect, it, vi } from "vitest"; // 테스트 러너 + 서비스 계층 mock
import request from "supertest"; // express 앱에 HTTP 요청을 보내기 위해 사용
import jwt from "jsonwebtoken"; // 로그인 쿠키를 직접 만들기 위해 사용
import { detectImageType } from "../src/lib/imageType"; // 매직 넘버 판별 단위 테스트

// DB 없이 돌리려고 저장 로직(서비스)만 가짜로 바꿈 — 업로드 검사는 그 앞 미들웨어에서 끝남
vi.mock("../src/modules/users/users.service", async (orig) => ({
  ...(await orig<typeof import("../src/modules/users/users.service")>()),
  updateProfileImage: vi.fn(async (_userId: number, file: Express.Multer.File) => ({
    email: "a@b.c",
    detected: file.detectedImageType,
  })),
}));

// 로그아웃한 토큰인지 확인하는 조회도 DB라서 가짜로
vi.mock("../src/modules/auth/revokedToken.service", async (orig) => ({
  ...(await orig<typeof import("../src/modules/auth/revokedToken.service")>()),
  isTokenRevoked: vi.fn(async () => false),
}));

const { app } = await import("../src/app");
const { env } = await import("../src/config/env");

const cookie = `token=${jwt.sign({ id: 1, email: "a@b.c" }, env.JWT_SECRET, { expiresIn: "10m" })}`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

// .html/.js를 image/png라고 속여 올리면 api 도메인에서 그대로 서빙돼 로그인 쿠키로
// API를 호출하는 스크립트를 돌릴 수 있던 구멍(2026-12-04) 회귀 방지.
describe("profile image upload", () => {
  it("rejects an HTML file disguised as image/png", async () => {
    const res = await request(app)
      .post("/api/users/me/profile-image")
      .set("Cookie", cookie)
      .attach("file", Buffer.from("<script>alert(1)</script>"), { filename: "evil.html", contentType: "image/png" });
    expect(res.status).toBe(400);
  });

  it("accepts a real PNG and uses the detected type, not the filename", async () => {
    const res = await request(app)
      .post("/api/users/me/profile-image")
      .set("Cookie", cookie)
      .attach("file", PNG, { filename: "evil.html", contentType: "text/html" });
    expect(res.status).toBe(200);
    expect(res.body.user.detected).toEqual({ mime: "image/png", ext: ".png" });
  });

  it("does not serve non-image paths from /uploads", async () => {
    const res = await request(app).get("/uploads/profile-images/x.html");
    expect(res.status).toBe(404);
  });
});

describe("detectImageType", () => {
  it("detects jpeg/png/webp and rejects others", () => {
    expect(detectImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.ext).toBe(".jpg");
    expect(detectImageType(PNG)?.ext).toBe(".png");
    expect(detectImageType(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))?.ext).toBe(".webp");
    expect(detectImageType(Buffer.from("GIF89a"))).toBeNull();
    expect(detectImageType(Buffer.from("<html>"))).toBeNull();
  });
});
