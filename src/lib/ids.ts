import { z } from "zod"; // 요청 바디/쿼리 안의 id 검증 스키마
import type { NextFunction } from "express"; // parseId가 400을 넘길 next 타입
import { AppError } from "./AppError"; // 잘못된 id를 400으로 표현하기 위해 사용

// DB id 컬럼은 전부 int4 — 더 큰 숫자를 그대로 넘기면 Prisma가 던져서 500이 났음(2026-12-22).
export const MAX_ID = 2_147_483_647;

export const idSchema = z.number().int().positive().max(MAX_ID);
export const idQuerySchema = z.coerce.number().int().positive().max(MAX_ID); // 쿼리는 문자열로 옴

export function toId(raw: string): number | null {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(id) && id > 0 && id <= MAX_ID ? id : null;
}

// URL의 :id — 잘못됐으면 next(400)을 부르고 null
export function parseId(raw: string, next: NextFunction, message = "Invalid id"): number | null {
  const id = toId(raw);
  if (id === null) next(new AppError(400, message));
  return id;
}
