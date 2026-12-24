import type { Request, Response, NextFunction } from "express"; // Express 컨트롤러 함수 시그니처에 필요한 타입
import * as matchesService from "./matches.service"; // 실제 내전 생성/팀 구성/평가/MMR 로직은 서비스 계층에 위임
import { AppError } from "../../lib/AppError"; // :id가 숫자가 아닐 때 400으로 명확하게 막기 위해 사용
import { parseId } from "../../lib/ids"; // URL의 :id 검사(숫자가 아니거나 범위를 넘으면 400)
import { listMatchesQuerySchema, myMmrHistoryQuerySchema } from "./matches.schema"; // 목록 조회의 쿼리(limit/before/groupId) 검증용
import { buildMatchResultEmbed, buildTeamsEmbed } from "../../lib/discordEmbeds"; // 디스코드 카드가 없을 때 웹후크 알림 내용
import { announceMatchChange, getMatchCardRef, markMatchCardDeleted, refreshCardSoon } from "../discord/discordCardSync"; // 디스코드에서 만든 내전이면 그 카드도 같이 고침

// POST /groups/:id/matches
export async function createMatch(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const groupId = parseId(req.params.id, next); // URL에 입력된 값이 들어옴(params가)
    if (groupId === null) return;

    const match = await matchesService.createMatch(groupId, req.user!.id, req.body);
    res.status(201).json({ match });
  } catch (err) {
    next(err);
  }
}

// GET /groups/:id/matches
export async function listMatchesForGroup(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const groupId = parseId(req.params.id, next);
    if (groupId === null) return;

    const parsed = listMatchesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      next(new AppError(400, "Validation failed", parsed.error.flatten()));
      return;
    }

    const matches = await matchesService.listMatchesForGroup(groupId, parsed.data);
    res.status(200).json({ matches });
  } catch (err) {
    next(err);
  }
}

// GET /matches/:id
export async function getMatch(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = parseId(req.params.id, next);
    if (id === null) return;

    const match = await matchesService.getMatchById(id);
    res.status(200).json({ match });
  } catch (err) {
    next(err);
  }
}

// POST /matches/:id/teams/generate
export async function generateTeams(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = parseId(req.params.id, next);
    if (id === null) return;

    // 디스코드 알림은 여기서 — 디스코드 카드가 있으면 카드를 고치고, 없으면 웹후크로 알림
    const match = await matchesService.generateTeams(id, req.body, { notifyDiscord: false });
    res.status(200).json({ match });
    void announceMatchChange(match.id, match.groupId, buildTeamsEmbed(match.id, match.participants, match.teamAnalysis));
  } catch (err) {
    next(err);
  }
}

// PATCH /matches/:id/teams
export async function updateTeams(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = parseId(req.params.id, next);
    if (id === null) return;

    const match = await matchesService.updateTeams(id, req.body);
    res.status(200).json({ match });
    void announceMatchChange(match.id, match.groupId); // 수동 조정은 웹후크 알림 없이 카드만
  } catch (err) {
    next(err);
  }
}

// POST /matches/:id/finish
export async function finishMatch(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = parseId(req.params.id, next);
    if (id === null) return;

    const match = await matchesService.finishMatch(id, req.body, { notifyDiscord: false });
    res.status(200).json({ match });
    void announceMatchChange(
      match.id,
      match.groupId,
      buildMatchResultEmbed(match.id, req.body.winningTeam, match.participants, new Date()),
      { postNewCard: true }, // 웹에서 만든 판도 디스코드에서 매너 평가를 할 수 있게 결과 카드를 올림
    );
  } catch (err) {
    next(err);
  }
}

// POST /matches/:id/duplicate-teams
export async function duplicateMatchTeams(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = parseId(req.params.id, next);
    if (id === null) return;

    const match = await matchesService.duplicateMatchTeams(id);
    res.status(201).json({ match });
  } catch (err) {
    next(err);
  }
}

// POST /matches/:id/evaluations
export async function createEvaluation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = parseId(req.params.id, next);
    if (id === null) return;

    const evaluation = await matchesService.createEvaluation(id, req.user!.id, req.body);
    res.status(201).json({ evaluation });
    refreshCardSoon(id); // 결과 카드의 평가 인원
  } catch (err) {
    next(err);
  }
}

// GET /matches/:id/evaluations/me
export async function getMyEvaluatedTargetIds(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = parseId(req.params.id, next);
    if (id === null) return;

    const targetIds = await matchesService.getMyEvaluatedTargetIds(id, req.user!.id);
    res.status(200).json({ targetIds });
  } catch (err) {
    next(err);
  }
}

// DELETE /matches/:id
export async function deleteMatch(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = parseId(req.params.id, next);
    if (id === null) return;

    const cardRef = await getMatchCardRef(id); // 지우고 나면 위치를 못 읽어서 먼저
    await matchesService.deleteMatch(id, req.user!.id);
    res.status(204).send();
    void markMatchCardDeleted(id, cardRef);
  } catch (err) {
    next(err);
  }
}

// GET /matches/:id/mmr-changes
export async function getMmrChangesForMatch(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = parseId(req.params.id, next);
    if (id === null) return;

    const changes = await matchesService.getMmrChangesForMatch(id);
    res.status(200).json({ changes });
  } catch (err) {
    next(err);
  }
}

// GET /users/me/mmr-history
export async function getMyMmrHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const parsed = myMmrHistoryQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      next(new AppError(400, "Validation failed", parsed.error.flatten()));
      return;
    }

    const history = await matchesService.getMyMmrHistory(req.user!.id, parsed.data);
    res.status(200).json({ history });
  } catch (err) {
    next(err);
  }
}
