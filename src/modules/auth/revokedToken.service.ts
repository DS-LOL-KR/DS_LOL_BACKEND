import crypto from "node:crypto"; // 토큰 원문 대신 해시만 저장하기 위해 사용
import jwt from "jsonwebtoken"; // 로그아웃한 토큰의 만료 시각을 읽기 위해 사용
import { prisma } from "../../config/prisma"; // revoked_tokens 테이블
import { env } from "../../config/env"; // JWT_SECRET

// 로그아웃한 로그인 토큰 목록(2026-12-22). 예전엔 로그아웃이 브라우저 쿠키만 지워서, 그 전에 복사된
// 토큰은 최대 7일 동안 계속 쓸 수 있었음. 토큰 원문이 아니라 해시만 저장하고, 원래 만료 시각이 지나면
// 어차피 못 쓰는 토큰이라 다음 로그아웃 때 같이 지움. 다른 기기의 로그인은 그대로 유지됨.
export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export async function revokeToken(token: string): Promise<void> {
  let expiresAt: Date;
  try {
    const { exp } = jwt.verify(token, env.JWT_SECRET) as { exp?: number };
    if (!exp) return;
    expiresAt = new Date(exp * 1000);
  } catch {
    return; // 위조됐거나 이미 만료된 토큰 — 무효화할 것도 없고, 아무 값이나 저장되게 두지도 않음
  }

  await prisma.revokedToken.createMany({ data: [{ tokenHash: hashToken(token), expiresAt }], skipDuplicates: true });
  await prisma.revokedToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });
}

// 로그아웃했거나 탈퇴한 계정의 토큰이면 true. 탈퇴는 그 사람의 모든 기기에서 바로 풀려야 하는데 다른
// 기기의 토큰은 서버가 모르니까, 토큰 목록이 아니라 계정 상태로 확인함(2026-12-23).
export async function isTokenRevoked(token: string, userId: number): Promise<boolean> {
  const [row, user] = await Promise.all([
    prisma.revokedToken.findUnique({ where: { tokenHash: hashToken(token) }, select: { tokenHash: true } }),
    prisma.user.findUnique({ where: { id: userId }, select: { deletedAt: true } }),
  ]);
  return row !== null || user === null || user.deletedAt !== null;
}
