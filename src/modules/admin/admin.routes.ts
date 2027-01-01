import { Router } from "express"; // 이 모듈만의 하위 라우터를 만들기 위해 사용
import { authMiddleware } from "../../middlewares/auth.middleware"; // 로그인 확인
import { requireAdmin } from "../../middlewares/admin.middleware"; // 관리자 확인
import * as adminController from "./admin.controller"; // 각 라우트에 연결할 요청 핸들러

export const adminRouter = Router();

// 여기 추가하는 라우트는 전부 관리자 전용이 되도록 라우터 전체에 걸어둠
adminRouter.use(authMiddleware, requireAdmin);

// API 명세서에 없음(2026-12-29) — GET /admin/users?limit=&before=
adminRouter.get("/users", adminController.listUsers);

// API 명세서에 없음(2027-01-01) — 관리자가 속하지 않은 그룹의 그룹원 보기
adminRouter.get("/groups/:id", adminController.getGroup);

export default adminRouter;
