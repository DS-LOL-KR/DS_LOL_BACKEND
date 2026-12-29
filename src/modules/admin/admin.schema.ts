import { z } from "zod"; // 쿼리 검증 스키마를 정의하기 위해 사용
import { idQuerySchema } from "../../lib/ids"; // before(유저 id) 검사

// GET /admin/users — before는 앞 페이지 마지막 유저의 id
export const listUsersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: idQuerySchema.optional(),
});

export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;
