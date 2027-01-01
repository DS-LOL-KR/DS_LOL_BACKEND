import type { NextFunction, Request, Response } from "express"; // Express 미들웨어 함수 시그니처에 필요한 타입
import { AppError } from "../lib/AppError"; // 권한 없음(401/403)/찾을 수 없음(404) 에러를 던지기 위해 사용
import { parseId } from "../lib/ids"; // URL의 :id 검사
import { isAdminView } from "./admin.middleware"; // 서비스 관리자는 남의 내전도 조회만 가능
import { prisma } from "../config/prisma"; // custom_matches, group_members 테이블 접근

/**
 * GET/POST/PATCH /matches/:id... 는 groupId가 URL에 없어서(matchId만 있음)
 * group.middleware.ts의 requireGroupMember를 그대로 못 씀 — 매치를 먼저 찾아서
 * 그 매치가 속한 그룹의 멤버인지 확인함. authMiddleware만으로는 로그인한 아무나
 * 남의 내전 상세/팀 구성/평가를 다 볼 수 있는 구멍이 있었음(2026-08-27 발견).
 * 서비스 관리자는 멤버가 아니어도 조회(GET)만 통과(isAdminView).
 */
export async function requireMatchGroupMember(
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  if (!req.user) {
    next(new AppError(401, "Unauthorized"));
    return;
  }

  const matchId = parseId(req.params.id, next, "Invalid match id");
  if (matchId === null) return;

  try {
    const match = await prisma.customMatch.findUnique({ where: { id: matchId } });
    if (!match) {
      next(new AppError(404, "내전을 찾을 수 없습니다."));
      return;
    }

    const membership = await prisma.groupMember.findUnique({
      where: { groupId_userId: { groupId: match.groupId, userId: req.user.id } },
    });

    if (!membership && !isAdminView(req)) {
      next(new AppError(403, "그룹 멤버만 볼 수 있습니다."));
      return;
    }

    next();
  } catch (err) {
    next(err);
  }
}

/**
 * 결과 입력·팀 구성/수정·같은 팀으로 다음 판처럼 내전 상태와 MMR을 바꾸는 요청은
 * 이 판 참가자, 그룹장, 내전을 만든 사람만 허용. 예전엔 그룹 멤버면 누구나 남의 판
 * 결과를 입력할 수 있어서, 디스코드 버튼("참가자나 그룹장만")과 기준이 달랐음(2026-12-14).
 * 만든 사람이 들어가는 이유: 웹에서 내전을 만들면 팀 구성 전까지 참가자가 0명이라,
 * 만든 사람도 못 하면 그룹장 말고는 아무도 첫 팀 구성을 못 함(디스코드 [확정]도 만든 사람 허용).
 * requireMatchGroupMember 뒤에 붙여서 씀(내전 존재 확인은 거기서 끝남).
 */
export async function requireMatchManager(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (!req.user) {
    next(new AppError(401, "Unauthorized"));
    return;
  }

  const matchId = parseId(req.params.id, next, "Invalid match id");
  if (matchId === null) return;

  try {
    const match = await prisma.customMatch.findUnique({
      where: { id: matchId },
      select: {
        createdBy: true,
        group: { select: { ownerId: true } },
        participants: { where: { userId: req.user.id }, select: { id: true } },
      },
    });
    if (!match) {
      next(new AppError(404, "내전을 찾을 수 없습니다."));
      return;
    }

    const userId = req.user.id;
    if (match.participants.length === 0 && match.group.ownerId !== userId && match.createdBy !== userId) {
      next(new AppError(403, "이 판 참가자나 그룹장만 할 수 있습니다."));
      return;
    }

    next();
  } catch (err) {
    next(err);
  }
}

export default requireMatchGroupMember;
