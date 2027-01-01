import type { NextFunction, Request, Response } from "express"; // Express 컨트롤러 함수 시그니처에 필요한 타입
import { AppError } from "../../lib/AppError"; // 잘못된 쿼리는 400
import { parseId } from "../../lib/ids"; // URL의 :id 검사
import { listUsersQuerySchema } from "./admin.schema"; // 쿼리 검증
import * as adminService from "./admin.service"; // 실제 조회 로직

// GET /admin/users
export async function listUsers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const query = listUsersQuerySchema.safeParse(req.query);
    if (!query.success) {
      next(new AppError(400, "limit은 1~100, before는 유저 id여야 합니다."));
      return;
    }
    res.status(200).json(await adminService.listUsers(query.data));
  } catch (err) {
    next(err);
  }
}

// GET /admin/groups/:id
export async function getGroup(req: Request, res: Response, next: NextFunction): Promise<void> {
  const id = parseId(req.params.id, next, "Invalid group id");
  if (id === null) return;
  try {
    res.status(200).json({ group: await adminService.getGroup(id) });
  } catch (err) {
    next(err);
  }
}
