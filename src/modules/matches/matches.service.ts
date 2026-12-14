import type { Prisma } from "@prisma/client"; // 트랜잭션 클라이언트 타입(내전 결과 반영/삭제를 한 트랜잭션으로 묶음)
import { prisma } from "../../config/prisma"; // custom_matches, custom_match_participants 등 테이블 접근
import { AppError } from "../../lib/AppError"; // 400/403/404/409 등 의도된 에러를 명확하게 표현하기 위해 사용
import { balanceTeams, type TeamBalancerParticipant } from "../../lib/teamBalancer"; // 실제 팀 배정 알고리즘
import { CURRENT_MMR_VERSION, unplayedPositionMmr } from "../../lib/mmr"; // internal_mmr을 계산한 공식 버전 기록용 + 0판 라인의 라인 MMR
import { rebuildInternalMmr, recomputePositionStats } from "../game-accounts/game-accounts.service"; // internal_mmr을 기록 기준으로 다시 계산 + 그걸 기준점으로 쓰는 라인 MMR 갱신
import { sendDiscordNotification } from "../../lib/discord"; // 팀 구성/내전 종료를 그룹 디스코드 채널에 알리기 위해 사용
import { buildMatchResultEmbed, buildTeamsEmbed, type DiscordEmbed } from "../../lib/discordEmbeds"; // 알림 임베드 디자인(봇 답장과 공용)
import { logger } from "../../lib/logger"; // 디스코드 알림 실패를 서버를 죽이지 않고 로그로만 남기기 위해 사용
// 아래 각 요청의 바디 형태를 명시하기 위해 사용 (평가 생성 / 내전 생성 / 내전 종료 /
// 팀 자동 구성 / 팀 수동 조정)
import type {
  CreateEvaluationInput,
  CreateMatchInput,
  FinishMatchInput,
  GenerateTeamsInput,
  UpdateTeamsInput,
} from "./matches.schema";

// 내전 결과 입력/삭제 트랜잭션 타임아웃. 참가자 10명마다 internal_mmr 반영 + 라인 MMR
// 재계산(전적 조회 + 라인별 upsert)을 순서대로 돌려서 왕복이 70번 안팎 — Prisma 기본
// 5초는 DB 지연이 크면 넘길 수 있음(2026-11-23).
const MATCH_MMR_TX_TIMEOUT_MS = 20_000;

async function findGroupOrThrow(groupId: number) {
  const group = await prisma.group.findUnique({ where: { id: groupId } });
  if (!group) {
    throw new AppError(404, "그룹을 찾을 수 없습니다.");
  }
  return group;
}

// 그룹장이 PATCH /groups/:id/discord-webhook로 등록해둔 채널에 팀 구성/내전 종료를
// 알림(2026-09-12 도입) — 등록 안 해뒀으면 조용히 아무 것도 안 함. 호출부에서
// await 없이(void) 불러서, 디스코드가 느리거나 안 되는 것 때문에 실제 응답이
// 늦어지지 않게 함 — sendDiscordNotification 자체도 내부에서 실패를 삼킴.
// 호출부가 void로 부르기 때문에 여기서 던지면 unhandled rejection이 돼서 Node가 프로세스를
// 종료함 — 웹후크 URL 조회(DB)까지 통째로 감싸서 알림 실패가 서버를 못 죽이게 함(2026-12-14).
export async function notifyGroupDiscord(groupId: number, embed: DiscordEmbed): Promise<void> {
  try {
    const group = await prisma.group.findUnique({
      where: { id: groupId },
      select: { discordWebhookUrl: true },
    });
    if (!group?.discordWebhookUrl) return;
    await sendDiscordNotification(group.discordWebhookUrl, embed);
  } catch (err) {
    logger.error("Discord group notification failed", {
      groupId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

// 팀 구성/수정 전에 내전 행을 잠그고(FOR UPDATE) 상태를 다시 확인함. finishMatch의 선점
// (updateMany)도 같은 행 잠금을 잡기 때문에, [다시 섞기]와 [승리팀]이 동시에 와도 한쪽이
// 커밋될 때까지 기다린 뒤 바뀐 상태로 판단함 — 예전엔 트랜잭션 밖에서 읽은 상태로 확인해서,
// 결과 입력 직후 다시 섞기가 mmr_change가 담긴 참가자 행을 지우고 FINISHED를 MATCHED로
// 되돌려 결과를 한 번 더 입력할 수 있었음(2026-12-14).
async function lockEditableMatch(
  tx: Prisma.TransactionClient,
  matchId: number,
  finishedMessage: string,
): Promise<void> {
  const rows = await tx.$queryRaw<{ status: string }[]>`
    SELECT status::text AS status FROM custom_matches WHERE id = ${matchId} FOR UPDATE`;
  if (rows.length === 0) {
    throw new AppError(404, "내전을 찾을 수 없습니다.");
  }
  if (rows[0].status === "FINISHED") {
    throw new AppError(409, finishedMessage);
  }
}

// 결과 입력/복제는 모든 참가자의 팀이 정해져 있고 양 팀에 한 명 이상 있어야 의미가 있음 —
// 팀 없는 참가자는 Elo 계산에서 전부 TEAM_B로 취급돼 같이 이기거나 같이 졌음(2026-12-14).
function assertTeamsAssigned(participants: { assignedTeam: string | null }[], message: string): void {
  const hasUnassigned = participants.some((p) => p.assignedTeam === null);
  const hasTeamA = participants.some((p) => p.assignedTeam === "TEAM_A");
  const hasTeamB = participants.some((p) => p.assignedTeam === "TEAM_B");
  if (hasUnassigned || !hasTeamA || !hasTeamB) {
    throw new AppError(409, message);
  }
}

async function findMatchOrThrow(matchId: number) {
  const match = await prisma.customMatch.findUnique({
    where: { id: matchId },
    include: { participants: true },
  });
  if (!match) {
    throw new AppError(404, "내전을 찾을 수 없습니다.");
  }
  return match;
}

// 내전 참가자로 등록하려는 유저가 실제로 그 그룹의 멤버인지 확인.
async function assertGroupMembers(groupId: number, userIds: number[]): Promise<void> {
  const members = await prisma.groupMember.findMany({
    where: { groupId, userId: { in: userIds } },
    select: { userId: true },
  });
  const memberIds = new Set(members.map((m) => m.userId));
  const notMembers = userIds.filter((id) => !memberIds.has(id));
  if (notMembers.length > 0) {
    throw new AppError(400, `그룹 멤버가 아닌 유저가 포함되어 있습니다: ${notMembers.join(", ")}`);
  }
}

// 내전 생성 자체 (그룹 안에서 진행할 새 custom_matches 행 생성)
// API 명세서: POST /groups/:id/matches
export async function createMatch(groupId: number, createdBy: number, _input: CreateMatchInput) {
  const group = await findGroupOrThrow(groupId);
  await assertGroupMembers(groupId, [createdBy]);

  return prisma.customMatch.create({
    data: { groupId, gameId: group.gameId, createdBy },
  });
}

// API 명세서: GET /groups/:id/matches
// 기능명세서: "내전 기록 조회" — "내전에서 이겼는지 졌는지 확인 가능"
export async function listMatchesForGroup(groupId: number) {
  await findGroupOrThrow(groupId);

  return prisma.customMatch.findMany({
    where: { groupId },
    orderBy: { createdAt: "desc" },
    include: { participants: true },
  });
}

// API 명세서: GET /matches/:id
export async function getMatchById(matchId: number) {
  return buildMatchDetail(await findMatchOrThrow(matchId));
}

// 선호 라인을 정함 — 유저가 game-accounts.service.ts의
// PATCH /game-accounts/:id/preferred-position로 직접 지정해둔 main_position이
// 있으면 그걸 최우선으로 쓰고(2026-09-09 도입), 없으면 지금까지처럼 판수가 가장
// 많은 라인으로 자동 추론함. 직접 지정한 라인을 실제로 뛴 기록이 없으면(신규
// 라인 도전 등) positionMmr을 못 찾으므로 undefined를 반환 — 호출부에서 다른
// 값으로 폴백함.
function resolvePreferredPosition(
  stats: { mainPosition: string | null } | null | undefined,
  positionStats: { position: string; gamesPlayed: number; positionMmr: number }[],
): { position: string | null; positionMmr: number | undefined } {
  if (stats?.mainPosition) {
    const mainStat = positionStats.find((p) => p.position === stats.mainPosition);
    return { position: stats.mainPosition, positionMmr: mainStat?.positionMmr };
  }

  const topPosition = [...positionStats].sort((a, b) => b.gamesPlayed - a.gamesPlayed)[0];
  return { position: topPosition?.position ?? null, positionMmr: topPosition?.positionMmr };
}

// 그 라인 기준 MMR. 라인 기록이 있으면 그 라인 MMR, 다른 라인 기록은 있는데 이 라인만
// 0판이면 unplayedPositionMmr(전체 MMR - 150)로 — 예전엔 전체 MMR로 폴백해서 0판
// 라인이 1판 해본 라인(-140 안팎)보다 높게 잡혔음(2026-11-23 수정). 매치 기록이
// 아예 없거나(동기화 전) 라인이 안 정해졌으면 비교할 근거가 없으니 전체 MMR 그대로.
function positionMmrOrFallback(
  gameAccount: {
    stats: { internalMmr: number } | null;
    positionStats: { position: string; positionMmr: number }[];
  } | null,
  position: string | null,
): number {
  if (!gameAccount) return 1000;
  const internalMmr = gameAccount.stats?.internalMmr ?? 1000;
  if (!position || gameAccount.positionStats.length === 0) return internalMmr;
  const stat = gameAccount.positionStats.find((p) => p.position === position);
  return stat ? stat.positionMmr : unplayedPositionMmr(internalMmr);
}

// 그룹의 게임 종목 기준으로 이 유저의 mmr/선호 포지션을 조회.
// 연결된 계정이 없으면 기본값(mmr 1000, 포지션 없음)으로 취급.
// mmr은 "라인별 MMR"(user_position_stats.position_mmr)을 우선 사용 — 선호 라인이
// 없으면(매치 동기화 이력 없음) 계정 전체 internal_mmr로 대체함. position_mmr은
// game-accounts.service.ts의 recomputePositionStats()에서 계산됨(2026-08-25 도입).
async function resolveParticipantStats(userId: number, gameId: number): Promise<TeamBalancerParticipant> {
  const gameAccount = await prisma.gameAccount.findUnique({
    where: { userId_gameId: { userId, gameId } },
    include: { stats: true, positionStats: true },
  });

  if (!gameAccount) {
    return { userId, mmr: 1000, preferredPosition: null };
  }

  const preferred = resolvePreferredPosition(gameAccount.stats, gameAccount.positionStats);

  return {
    userId,
    mmr: positionMmrOrFallback(gameAccount, preferred.position),
    preferredPosition: preferred.position,
  };
}

// 라이엇이 정식 랭크 점수(LP)를 안 주는 것처럼 우리도 별도 랭크 점수가 없어서,
// 간단한 Elo 방식으로 기대 승률/mmr 변동폭을 계산함. 팀 평균 mmr 차이가 클수록
// 기대 승률이 한쪽으로 쏠림.
function calculateExpectedWinRate(ownAvgMmr: number, opponentAvgMmr: number): number {
  return 1 / (1 + 10 ** ((opponentAvgMmr - ownAvgMmr) / 400));
}

type MatchParticipantRow = {
  id: number;
  matchId: number;
  userId: number;
  assignedTeam: string | null;
  assignedPosition: string | null;
  mmrChange: number;
};

interface ParticipantDetail {
  id: number;
  matchId: number;
  userId: number;
  nickname: string;
  profileImageUrl: string | null;
  assignedTeam: "TEAM_A" | "TEAM_B" | null;
  assignedPosition: string | null;
  mmrChange: number;
  tier: string | null;
  mmr: number;
  hasLinkedAccount: boolean;
  preferredPosition: string | null;
}

// GET /matches/:id, teams/generate, teams(PATCH), finish 응답에 프론트가 바로 쓸 수
// 있는 닉네임/티어/MMR을 붙임 — 지금까지 이 값들이 응답에 전혀 없어서 프론트가
// mock으로 채워야 했던 부분.
async function buildParticipantDetail(
  participant: MatchParticipantRow,
  gameId: number,
): Promise<ParticipantDetail> {
  const [user, gameAccount] = await Promise.all([
    prisma.user.findUnique({
      where: { id: participant.userId },
      select: { nickname: true, profileImageUrl: true },
    }),
    prisma.gameAccount.findUnique({
      where: { userId_gameId: { userId: participant.userId, gameId } },
      include: { stats: true, positionStats: true },
    }),
  ]);

  const preferred = gameAccount
    ? resolvePreferredPosition(gameAccount.stats, gameAccount.positionStats)
    : { position: null, positionMmr: undefined };
  // 실제로 배정된 라인이 있으면 그 라인 기준(0판이면 페널티 포함), 아직 배정 전이면
  // 선호 라인 기준.
  const mmr = positionMmrOrFallback(gameAccount, participant.assignedPosition ?? preferred.position);

  return {
    id: participant.id,
    matchId: participant.matchId,
    userId: participant.userId,
    nickname: user?.nickname ?? "알 수 없음",
    profileImageUrl: user?.profileImageUrl ?? null,
    assignedTeam: participant.assignedTeam as "TEAM_A" | "TEAM_B" | null,
    assignedPosition: participant.assignedPosition,
    mmrChange: participant.mmrChange,
    tier: gameAccount?.stats?.officialTier ?? null,
    mmr,
    hasLinkedAccount: gameAccount !== null,
    preferredPosition: preferred.position,
  };
}

interface TeamSummary {
  totalMmr: number;
  averageMmr: number;
  expectedWinRate: number;
}

interface TeamAnalysis {
  teamA: TeamSummary;
  teamB: TeamSummary;
  balancePercent: number;
  reasoning: string[];
}

// 팀 밸런스%/예상 승률/구성 근거 — 새 컬럼을 저장하는 게 아니라, 지금 배정 상태를
// 그때그때 분석해서 만듦. 그래서 PATCH로 수동 조정해도 다음 조회 때 항상 현재
// 상태 기준으로 다시 계산되고, teams/generate 당시 로그랑 어긋날 일이 없음.
function buildTeamAnalysis(participants: ParticipantDetail[]): TeamAnalysis | null {
  const teamA = participants.filter((p) => p.assignedTeam === "TEAM_A");
  const teamB = participants.filter((p) => p.assignedTeam === "TEAM_B");

  if (teamA.length === 0 || teamB.length === 0) {
    return null; // 아직 팀이 안 나뉜 상태(WAITING)면 분석할 게 없음
  }

  const sumMmr = (list: ParticipantDetail[]) => list.reduce((acc, p) => acc + p.mmr, 0);
  const totalA = sumMmr(teamA);
  const totalB = sumMmr(teamB);
  const avgA = totalA / teamA.length;
  const avgB = totalB / teamB.length;
  const balancePercent =
    Math.round((Math.min(totalA, totalB) / Math.max(totalA, totalB)) * 1000) / 10;

  const reasoning: string[] = [
    `TEAM_A 합계 ${totalA} vs TEAM_B 합계 ${totalB} (차이 ${Math.abs(totalA - totalB)}, 밸런스 ${balancePercent}%)`,
  ];

  for (const [teamName, team] of [
    ["TEAM_A", teamA],
    ["TEAM_B", teamB],
  ] as const) {
    const positionCounts = new Map<string, number>();
    for (const p of team) {
      if (!p.assignedPosition) continue;
      positionCounts.set(p.assignedPosition, (positionCounts.get(p.assignedPosition) ?? 0) + 1);
    }
    for (const [position, count] of positionCounts) {
      if (count > 1) {
        reasoning.push(`${teamName}에 ${position} 포지션이 ${count}명 있습니다 (라인 중복).`);
      }
    }
  }

  for (const p of participants) {
    if (!p.hasLinkedAccount) {
      reasoning.push(`${p.nickname}님은 연동된 게임 계정이 없어 기본 MMR(1000)로 계산됐습니다.`);
    } else if (p.preferredPosition && p.assignedPosition && p.preferredPosition !== p.assignedPosition) {
      reasoning.push(
        `${p.nickname}님은 주로 하는 라인(${p.preferredPosition})이 아닌 ${p.assignedPosition}로 배정됐습니다.`,
      );
    }
  }

  return {
    teamA: {
      totalMmr: totalA,
      averageMmr: Math.round(avgA),
      expectedWinRate: Math.round(calculateExpectedWinRate(avgA, avgB) * 1000) / 1000,
    },
    teamB: {
      totalMmr: totalB,
      averageMmr: Math.round(avgB),
      expectedWinRate: Math.round(calculateExpectedWinRate(avgB, avgA) * 1000) / 1000,
    },
    balancePercent,
    reasoning,
  };
}

async function buildMatchDetail(match: Awaited<ReturnType<typeof findMatchOrThrow>>) {
  const participants = await Promise.all(
    match.participants.map((p) => buildParticipantDetail(p, match.gameId)),
  );

  return {
    ...match,
    participants,
    teamAnalysis: buildTeamAnalysis(participants),
  };
}

// 기능명세서: "팀 구성" — "티어별 비슷한 사람끼리 팀을 구성함, AI가 라인도 고려해서 팀을 짜줌"
// API 명세서: POST /matches/:id/teams/generate
// FINISHED된 내전은 재구성 불가. WAITING/MATCHED 상태면 (재추첨 포함) 허용 —
// 기존 참가자 배정을 지우고 새로 계산해서 덮어씀.
// options.notifyDiscord: 디스코드 /내전모집의 [확정]으로 호출될 때는 모집 메시지
// 자체가 팀 결과로 바뀌어서, 같은 채널에 웹후크 알림까지 가면 중복이라 끔.
export async function generateTeams(
  matchId: number,
  input: GenerateTeamsInput,
  options: { notifyDiscord?: boolean } = {},
) {
  const match = await findMatchOrThrow(matchId);
  if (match.status === "FINISHED") {
    throw new AppError(409, "이미 종료된 내전은 팀을 다시 구성할 수 없습니다.");
  }

  // 같은 유저가 두 번 들어오면 (match_id, user_id) unique에 걸려 500이 났음
  const participantUserIds = [...new Set(input.participantUserIds)];
  await assertGroupMembers(match.groupId, participantUserIds);

  const participantStats = await Promise.all(
    participantUserIds.map((userId) => resolveParticipantStats(userId, match.gameId)),
  );
  const assignments = balanceTeams(participantStats);

  await prisma.$transaction(async (tx) => {
    await lockEditableMatch(tx, matchId, "이미 종료된 내전은 팀을 다시 구성할 수 없습니다.");
    await tx.customMatchParticipant.deleteMany({ where: { matchId } });
    await tx.customMatchParticipant.createMany({
      data: assignments.map((assignment) => ({
        matchId,
        userId: assignment.userId,
        assignedTeam: assignment.assignedTeam,
        assignedPosition: assignment.assignedPosition,
      })),
    });
    await tx.customMatch.update({ where: { id: matchId }, data: { status: "MATCHED" } });
  });

  const detail = await buildMatchDetail(await findMatchOrThrow(matchId));

  if (options.notifyDiscord !== false) {
    void notifyGroupDiscord(match.groupId, buildTeamsEmbed(detail.id, detail.participants, detail.teamAnalysis));
  }

  return detail;
}

// 기능명세서: "팀 구성 재추첨/수동 조정" — "팀이 맘에 안 들면 변경 가능"
// API 명세서: PATCH /matches/:id/teams
// 이미 참가자로 등록된 유저의 배정만 바꿀 수 있음 — 새 참가자를 추가하려면
// teams/generate로 다시 구성해야 함.
export async function updateTeams(matchId: number, input: UpdateTeamsInput) {
  const match = await findMatchOrThrow(matchId);
  if (match.status === "FINISHED") {
    throw new AppError(409, "이미 종료된 내전의 팀은 조정할 수 없습니다.");
  }

  const participantUserIds = new Set(match.participants.map((p) => p.userId));
  const unknownUserIds = input.assignments
    .map((a) => a.userId)
    .filter((userId) => !participantUserIds.has(userId));
  if (unknownUserIds.length > 0) {
    throw new AppError(
      400,
      `이 내전의 참가자가 아닌 유저입니다: ${unknownUserIds.join(", ")}`,
    );
  }

  await prisma.$transaction(async (tx) => {
    await lockEditableMatch(tx, matchId, "이미 종료된 내전의 팀은 조정할 수 없습니다.");
    for (const assignment of input.assignments) {
      await tx.customMatchParticipant.update({
        where: { matchId_userId: { matchId, userId: assignment.userId } },
        data: {
          assignedTeam: assignment.assignedTeam,
          assignedPosition: assignment.assignedPosition,
        },
      });
    }
  });

  return buildMatchDetail(await findMatchOrThrow(matchId));
}

// 이변일수록(팀 평균 mmr 차이가 클수록) 변동폭이 커짐 — K=32는 체스 Elo에서
// 흔히 쓰는 값을 그대로 사용. 기대 승률 자체는 calculateExpectedWinRate() 재사용.
const ELO_K_FACTOR = 32;

function calculateMmrChange(ownTeamAvgMmr: number, opponentTeamAvgMmr: number, won: boolean): number {
  const expectedScore = calculateExpectedWinRate(ownTeamAvgMmr, opponentTeamAvgMmr);
  const actualScore = won ? 1 : 0;
  return Math.round(ELO_K_FACTOR * (actualScore - expectedScore));
}

// API 명세서: POST /matches/:id/finish
// status를 FINISHED로, winning_team을 기록. 이 시점에 참가자별 mmr 변동을 계산해서
// custom_match_participants.mmr_change와 user_game_stats.internal_mmr에 반영함.
// options.notifyDiscord: 디스코드 팀 카드의 [승리팀] 버튼으로 호출될 때는 그 카드 자체가
// 결과로 바뀌어서, 같은 채널에 웹후크 알림까지 가면 중복이라 끔.
export async function finishMatch(
  matchId: number,
  input: FinishMatchInput,
  options: { notifyDiscord?: boolean } = {},
) {
  const match = await findMatchOrThrow(matchId);
  if (match.status !== "MATCHED") {
    throw new AppError(409, "팀이 구성된(MATCHED) 내전만 종료할 수 있습니다.");
  }

  // 상태 확인과 MMR 반영이 따로 떨어져 있으면, 두 사람이 [레드 승]을 동시에 눌렀을 때
  // 둘 다 위 확인을 통과해서 MMR이 두 번 반영될 수 있음(디스코드 버튼으로 결과를 받게
  // 되면서 현실적인 문제가 됨, 2026-09-30). MATCHED → FINISHED 전환을 조건부 업데이트
  // 한 번으로 먼저 "선점"하고, 선점에 성공한 요청만 MMR을 반영함.
  // 선점과 MMR 반영은 한 트랜잭션 — 따로 하면 중간에 실패했을 때 "FINISHED인데 MMR은
  // 일부만 반영된" 내전이 남고, 상태가 이미 FINISHED라 다시 입력할 수도 없었음(2026-10-10).
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.customMatch.updateMany({
      where: { id: matchId, status: "MATCHED" },
      data: { status: "FINISHED", winningTeam: input.winningTeam },
    });
    if (claimed.count === 0) {
      throw new AppError(409, "이미 결과가 입력된 내전입니다.");
    }

    // 선점한 뒤에 다시 읽음 — 선점 전에 읽은 참가자 명단은 그 사이 [다시 섞기]로 바뀌었을 수 있음
    const participants = await tx.customMatchParticipant.findMany({ where: { matchId } });
    // 여기서 던지면 트랜잭션째 롤백돼서 선점(FINISHED)도 취소됨 — 팀을 고친 뒤 다시 입력 가능
    assertTeamsAssigned(
      participants,
      "모든 참가자의 팀이 정해져 있고 양 팀에 한 명 이상 있어야 결과를 입력할 수 있습니다.",
    );

    const gameAccountByUserId = new Map<number, { id: number; internalMmr: number } | null>();
    for (const p of participants) {
      const gameAccount = await tx.gameAccount.findUnique({
        where: { userId_gameId: { userId: p.userId, gameId: match.gameId } },
        include: { stats: true },
      });
      gameAccountByUserId.set(
        p.userId,
        gameAccount ? { id: gameAccount.id, internalMmr: gameAccount.stats?.internalMmr ?? 1000 } : null,
      );
    }

    const averageMmr = (team: typeof participants): number => {
      if (team.length === 0) return 1000;
      const sum = team.reduce((acc, p) => acc + (gameAccountByUserId.get(p.userId)?.internalMmr ?? 1000), 0);
      return sum / team.length;
    };

    const avgA = averageMmr(participants.filter((p) => p.assignedTeam === "TEAM_A"));
    const avgB = averageMmr(participants.filter((p) => p.assignedTeam === "TEAM_B"));

    for (const p of participants) {
      const isTeamA = p.assignedTeam === "TEAM_A";
      const ownAvg = isTeamA ? avgA : avgB;
      const opponentAvg = isTeamA ? avgB : avgA;
      const won =
        (isTeamA && input.winningTeam === "TEAM_A") || (!isTeamA && input.winningTeam === "TEAM_B");
      const mmrChange = calculateMmrChange(ownAvg, opponentAvg, won);

      await tx.customMatchParticipant.update({
        where: { id: p.id },
        data: { mmrChange },
      });

      const gameAccount = gameAccountByUserId.get(p.userId);
      if (gameAccount) {
        await tx.userGameStat.upsert({
          where: { gameAccountId: gameAccount.id },
          update: { internalMmr: { increment: mmrChange } },
          create: { gameAccountId: gameAccount.id, internalMmr: 1000 + mmrChange, mmrVersion: CURRENT_MMR_VERSION },
        });
        // 라인 MMR도 바뀐 internal_mmr 기준으로 — 팀 구성/라인 티어표가 라인 MMR을 씀
        await recomputePositionStats(gameAccount.id, tx);
      }
    }
  }, { timeout: MATCH_MMR_TX_TIMEOUT_MS });

  const detail = await buildMatchDetail(await findMatchOrThrow(matchId));

  if (options.notifyDiscord !== false) {
    void notifyGroupDiscord(
      match.groupId,
      buildMatchResultEmbed(detail.id, input.winningTeam, detail.participants, new Date()),
    );
  }

  return detail;
}

// API 명세서: POST /matches/:id/duplicate-teams ("이 팀 그대로 다음 판 만들기")
// 매번 끝날 때마다 자동으로 다음 판을 만드는 대신(2026-08-30에 시도했다가, 자동
// 으로 계속 이어지는 것보다 필요할 때만 누르는 버튼을 원하셔서 되돌림), 사용자가
// 직접 눌렀을 때만 같은 그룹·같은 팀 배정으로 새 내전을 MATCHED 상태로 하나 더 만듦.
export async function duplicateMatchTeams(matchId: number) {
  const match = await findMatchOrThrow(matchId);
  // 팀이 안 짜인 모집(WAITING) 내전을 복제하면 팀 없는 참가자로 MATCHED 내전이 생겨서,
  // 결과 입력 때 전원이 같은 팀으로 계산됐음(2026-12-14).
  assertTeamsAssigned(match.participants, "팀이 구성된 내전만 같은 팀으로 다음 판을 만들 수 있습니다.");

  // 내전 생성과 참가자 복사를 한 번에 — 따로 하면 중간 실패 시 참가자 없는 MATCHED 내전이 남음
  const nextMatch = await prisma.customMatch.create({
    data: {
      groupId: match.groupId,
      gameId: match.gameId,
      createdBy: match.createdBy,
      status: "MATCHED",
      participants: {
        create: match.participants.map((p) => ({
          userId: p.userId,
          assignedTeam: p.assignedTeam,
          assignedPosition: p.assignedPosition,
        })),
      },
    },
  });

  return getMatchById(nextMatch.id);
}

// 대상 유저가 이 게임(gameId)에서 받은 모든 평가의 평균을 user_game_stats.manner_score에 반영.
// internal_mmr도 여기서 같이 반영함 — v1 공식(현재 값에 70% 섞기)은 평가가 한 건
// 들어올 때마다 값이 10%씩 깎였는데(2026-09-28 발견), v2는 기록 전체 재합산
// (rebuildInternalMmr)이라 매너 점수가 바뀐 만큼만 움직임.
// 평가가 하나도 안 남았으면(내전 삭제로 지워진 경우) 기본값 3.5로 되돌림. 내전 기록도
// 같이 재합산하므로 내전 삭제 후 MMR 되돌리기에도 그대로 씀(purgeMatches).
const DEFAULT_MANNER_SCORE = 3.5;

async function recomputeMannerScore(
  targetUserId: number,
  gameId: number,
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  const evaluations = await db.userEvaluation.findMany({
    where: { targetId: targetUserId, match: { gameId } },
    select: { score: true },
  });

  const average =
    evaluations.length > 0
      ? evaluations.reduce((sum, e) => sum + e.score, 0) / evaluations.length
      : DEFAULT_MANNER_SCORE;

  const gameAccount = await db.gameAccount.findUnique({
    where: { userId_gameId: { userId: targetUserId, gameId } },
    include: { stats: true },
  });
  if (!gameAccount) return;

  const internalMmr = await rebuildInternalMmr(gameAccount, gameAccount.stats?.officialTier ?? null, average, db);

  await db.userGameStat.upsert({
    where: { gameAccountId: gameAccount.id },
    update: { mannerScore: average, internalMmr, mmrVersion: CURRENT_MMR_VERSION },
    create: { gameAccountId: gameAccount.id, mannerScore: average, internalMmr, mmrVersion: CURRENT_MMR_VERSION },
  });
  await recomputePositionStats(gameAccount.id, db);
}

// 내전들을 평가·참가자 행까지 지우고, 거기 참가했거나 평가받은 유저의 manner_score/
// internal_mmr을 남은 기록 기준으로 다시 계산함. 내전 삭제(deleteMatch)와 그룹 삭제
// (groups.service.ts)가 같이 씀 — 반드시 호출하는 쪽의 트랜잭션(tx) 안에서 불러야
// 삭제와 재계산이 한 번에 반영됨.
export async function purgeMatches(tx: Prisma.TransactionClient, matchIds: number[], gameId: number): Promise<void> {
  if (matchIds.length === 0) return;

  const [participants, evaluations] = await Promise.all([
    tx.customMatchParticipant.findMany({ where: { matchId: { in: matchIds } }, select: { userId: true } }),
    tx.userEvaluation.findMany({ where: { matchId: { in: matchIds } }, select: { targetId: true } }),
  ]);

  await tx.userEvaluation.deleteMany({ where: { matchId: { in: matchIds } } });
  await tx.customMatchParticipant.deleteMany({ where: { matchId: { in: matchIds } } });
  await tx.customMatch.deleteMany({ where: { id: { in: matchIds } } });

  const affectedUserIds = new Set([...participants.map((p) => p.userId), ...evaluations.map((e) => e.targetId)]);
  for (const userId of affectedUserIds) {
    await recomputeMannerScore(userId, gameId, tx);
  }
}

// API 명세서: POST /matches/:id/evaluations
export async function createEvaluation(
  matchId: number,
  evaluatorId: number,
  input: CreateEvaluationInput,
) {
  const match = await findMatchOrThrow(matchId);
  if (match.status !== "FINISHED") {
    throw new AppError(409, "종료된 내전에서만 평가를 남길 수 있습니다.");
  }
  if (evaluatorId === input.targetId) {
    throw new AppError(400, "본인을 평가할 수 없습니다.");
  }

  const participantUserIds = new Set(match.participants.map((p) => p.userId));
  if (!participantUserIds.has(evaluatorId) || !participantUserIds.has(input.targetId)) {
    throw new AppError(400, "이 내전의 참가자만 서로 평가할 수 있습니다.");
  }

  try {
    const evaluation = await prisma.userEvaluation.create({
      data: {
        matchId,
        evaluatorId,
        targetId: input.targetId,
        score: input.score,
        comment: input.comment,
      },
    });

    await recomputeMannerScore(input.targetId, match.gameId);

    return evaluation;
  } catch (err) {
    if (
      err instanceof Error &&
      "code" in err &&
      (err as { code?: string }).code === "P2002"
    ) {
      throw new AppError(409, "이 내전에서 이미 이 유저를 평가했습니다.");
    }
    throw err;
  }
}

// 프론트가 "이 매치에서 내가 이미 평가한 팀원" 목록을 서버에 물어볼 방법이
// 없어서, 매치 상세를 새로고침/재방문할 때마다 이미 평가한 사람한테도 평가
// 모달이 다시 뜨던 문제 수정용(2026-09-13, 문의로 확인됨 — 프론트가 그동안
// 세션 안 로컬 state로만 "제출 완료"를 추적해서 새로고침하면 초기화됐음).
// API 명세서: GET /matches/:id/evaluations/me
export async function getMyEvaluatedTargetIds(matchId: number, evaluatorId: number): Promise<number[]> {
  const evaluations = await prisma.userEvaluation.findMany({
    where: { matchId, evaluatorId },
    select: { targetId: true },
  });
  return evaluations.map((e) => e.targetId);
}

// API 명세서: DELETE /matches/:id
// 내전을 만든 사람이나 그룹장만 삭제 가능(요청한 유저는 컨트롤러에서 넘겨받음).
// FINISHED된 내전이었으면 그 내전으로 오르내린 internal_mmr과, 그 내전에서 받은 매너
// 평가까지 되돌림 — 예전엔 mmr_change만 따로 빼고(트랜잭션 밖에서) 매너 점수는 그대로
// 둬서, 중간 실패 시 MMR이 반쯤 되돌아가거나 지워진 평가가 매너 점수에 계속 남았음
// (2026-10-10). 이제 purgeMatches가 삭제 후 남은 기록으로 한 트랜잭션 안에서 재계산함.
export async function deleteMatch(matchId: number, userId: number): Promise<void> {
  const match = await findMatchOrThrow(matchId);
  const group = await findGroupOrThrow(match.groupId);

  if (match.createdBy !== userId && group.ownerId !== userId) {
    throw new AppError(403, "이 내전을 만든 사람이나 그룹장만 삭제할 수 있습니다.");
  }

  await prisma.$transaction((tx) => purgeMatches(tx, [matchId], match.gameId), {
    timeout: MATCH_MMR_TX_TIMEOUT_MS,
  });
}

// 기능명세서: "MMR 변동 내역 확인" — "내 점수가 왜 올랐는지/내렸는지 확인 가능"
// API 명세서: GET /matches/:id/mmr-changes
export async function getMmrChangesForMatch(matchId: number) {
  const match = await findMatchOrThrow(matchId);

  return match.participants.map((p) => ({
    userId: p.userId,
    assignedTeam: p.assignedTeam,
    mmrChange: p.mmrChange,
  }));
}

// API 명세서: GET /users/me/mmr-history
// groupId를 주면 그 그룹의 내전만(2026-09-13 추가) — 안 주면 유저가 속한 모든
// 그룹의 내전이 합쳐져서 나온다. 그룹 티어 화면에서 "이 그룹에서의 MMR추이"를
// 보여줄 땐 groupId를 반드시 넘겨야, 다른 그룹에서 뛴 내전 결과가 섞여 들어오지 않음.
export async function getMyMmrHistory(userId: number, groupId?: number) {
  const participations = await prisma.customMatchParticipant.findMany({
    where: {
      userId,
      match: { status: "FINISHED", ...(groupId !== undefined && { groupId }) },
    },
    include: { match: true },
    orderBy: { match: { createdAt: "desc" } },
  });

  return participations.map((p) => ({
    matchId: p.matchId,
    groupId: p.match.groupId,
    mmrChange: p.mmrChange,
    playedAt: p.match.createdAt,
  }));
}
