import { describe, expect, it, vi } from "vitest"; // 테스트 러너 + 서비스 계층 mock
import request from "supertest"; // express 앱에 HTTP 요청을 보내기 위해 사용
import jwt from "jsonwebtoken"; // 로그인 쿠키를 직접 만들기 위해 사용
import sharp from "sharp"; // 테스트용 진짜 사진 만들기 + 결과 확인
import { detectImageType } from "../src/lib/imageType"; // 매직 넘버 판별 단위 테스트

// DB 없이 돌리려고 저장 로직(서비스)만 가짜로 바꿈 — 업로드 검사는 그 앞 미들웨어에서 끝남
vi.mock("../src/modules/users/users.service", async (orig) => ({
  ...(await orig<typeof import("../src/modules/users/users.service")>()),
  updateProfileImage: vi.fn(async (_userId: number, file: Express.Multer.File) => ({
    email: "a@b.c",
    detected: file.detectedImageType,
    saved: file.buffer.toString("base64"),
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

  const upload = (file: Buffer, filename = "evil.html", contentType = "text/html") =>
    request(app).post("/api/users/me/profile-image").set("Cookie", cookie).attach("file", file, { filename, contentType });

  it.each(["jpeg", "png", "webp"] as const)("shrinks a real %s to a 256px webp, ignoring the filename", async (format) => {
    // 노이즈 사진 — 단색이면 원본도 작아서 줄었는지 알 수 없음
    const original = await sharp({
      create: { width: 1200, height: 900, channels: 3, background: "#888", noise: { type: "gaussian", mean: 128, sigma: 30 } },
    })
      .toFormat(format)
      .toBuffer();
    const res = await upload(original);
    expect(res.status).toBe(200);
    expect(res.body.user.detected).toEqual({ mime: "image/webp", ext: ".webp" });
    const saved = Buffer.from(res.body.user.saved, "base64");
    expect(await sharp(saved).metadata()).toMatchObject({ format: "webp", width: 256, height: 256 });
    expect(saved.length).toBeLessThan(original.length / 5);
  });

  it("applies the phone's rotation and drops EXIF", async () => {
    // 왼쪽 빨강·오른쪽 파랑에 "시계 방향 90도" 표시(6) → 돌리면 위가 빨강, 아래가 파랑
    const half = (background: string) => sharp({ create: { width: 200, height: 400, channels: 3, background } }).png().toBuffer();
    const photo = await sharp({ create: { width: 400, height: 400, channels: 3, background: "#000" } })
      .composite([{ input: await half("#f00"), left: 0, top: 0 }, { input: await half("#00f"), left: 200, top: 0 }])
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const saved = Buffer.from((await upload(photo)).body.user.saved, "base64");
    const meta = await sharp(saved).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.orientation).toBeUndefined();
    const { data, info } = await sharp(saved).raw().toBuffer({ resolveWithObject: true });
    const pixel = (x: number, y: number) => data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3);
    expect(pixel(200, 40)[0]).toBeGreaterThan(200); // 위 = 빨강
    expect(pixel(40, 220)[2]).toBeGreaterThan(200); // 아래 = 파랑
  });

  it("does not enlarge a small photo", async () => {
    const small = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#0f0" } }).png().toBuffer();
    const saved = Buffer.from((await upload(small)).body.user.saved, "base64");
    expect((await sharp(saved).metadata()).width).toBe(64);
  });

  it("rejects a file that only has an image header", async () => {
    expect((await upload(PNG)).status).toBe(400);
  });

  it("rejects a small file that unpacks to a huge image", async () => {
    const bomb = await sharp({ create: { width: 8000, height: 8000, channels: 3, background: "#fff" } }).png().toBuffer();
    expect(bomb.length).toBeLessThan(5 * 1024 * 1024);
    expect((await upload(bomb)).status).toBe(400);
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
