import type { Prisma } from "@prisma/client"; // 트랜잭션 클라이언트 타입(결과 입력 안에서 부를 때)
import { prisma } from "../../config/prisma"; // game_accounts·user_position_stats·내전 기록 조회
import { calculatePositionMmr, unplayedPositionMmr } from "../../lib/mmr"; // 라인 MMR 공식(계정 전체 기준과 같은 공식)

// 그룹별 MMR(2026-12-14). 예전엔 MMR이 계정에 하나뿐이라 A그룹 내전 결과가 B그룹 티어표·팀
// 구성에도 그대로 들어갔음. 이제 그룹 화면은 "라이엇 티어·전적 + 매너 + 그 그룹 내전"만으로 계산함.
//   그룹 MMR     = 계정 전체 internal_mmr − 다른 그룹 내전 MMR 변동 합
//   그룹 라인 MMR = 라이엇 매치(riot_*) + 그 그룹 내전에서 맡은 라인 승패로 같은 공식(calculatePositionMmr)
// 내전 결과는 판마다 그룹이 기록돼 있어서 데이터 이전 없이 바로 나뉨. 프로필처럼 그룹이 없는 화면은
// 지금처럼 계정 전체 값(internal_mmr, position_mmr)을 씀.
// 참가자마다 따로 조회하던 것(N+1)도 여기서 한 번에 묶어 읽음 — 인원과 무관하게 쿼리 4개.

export interface GroupLine {
  position: string;
  gamesPlayed: number;
  wins: number;
  winRate: number;
  positionMmr: number;
}

export interface GroupRating {
  userId: number;
  linked: boolean; // 이 게임 계정을 연동했는지
  officialTier: string | null;
  mainPosition: string | null; // 직접 지정한 주 라인
  statsUpdatedAt: Date | null;
  mmr: number; // 그룹 MMR(라인 무관)
  lines: Map<string, GroupLine>; // 이 그룹 기준으로 기록이 있는 라인만
  preferredPosition: string | null; // 주 라인 지정값, 없으면 이 그룹 기준 판수가 가장 많은 라인
}

const DEFAULT_MMR = 1000;
const POSITIONS = new Set(["TOP", "JUG", "MID", "ADC", "SUP"]);

type Db = Prisma.TransactionClient | typeof prisma;

export async function loadGroupRatings(
  groupId: number,
  gameId: number,
  userIds: number[],
  db: Db = prisma,
  // 결과 입력 중인 판 — 트랜잭션 안에서 이미 FINISHED로 선점돼 있어서, 빼지 않으면 방금 입력한
  // 승패가 Elo 계산 기준(라인 기록)에 미리 들어감
  excludeMatchId?: number,
): Promise<Map<number, GroupRating>> {
  const ids = [...new Set(userIds)];
  const result = new Map<number, GroupRating>();
  if (ids.length === 0) return result;

  const finishedIn = (where: Prisma.CustomMatchWhereInput): Prisma.CustomMatchWhereInput => ({
    gameId,
    status: "FINISHED",
    ...(excludeMatchId !== undefined ? { id: { not: excludeMatchId } } : {}),
    ...where,
  });
  const lineWhere = (winningTeam: "TEAM_A" | "TEAM_B") => ({
    userId: { in: ids },
    assignedPosition: { not: null },
    assignedTeam: { not: null },
    match: finishedIn({ groupId, winningTeam }),
  });

  const [accounts, otherGroupSums, linesWhenAWon, linesWhenBWon] = await Promise.all([
    db.gameAccount.findMany({
      where: { gameId, userId: { in: ids } },
      include: { stats: true, positionStats: true },
    }),
    // 다른 그룹 내전에서 받은 MMR 변동 — 계정 전체 internal_mmr에서 빼면 이 그룹 MMR
    db.customMatchParticipant.groupBy({
      by: ["userId"],
      where: { userId: { in: ids }, match: finishedIn({ groupId: { not: groupId } }) },
      _sum: { mmrChange: true },
    }),
    // 이 그룹 내전에서 맡은 라인 승패 — 이긴 팀별로 나눠 세서 맡은 팀과 비교
    db.customMatchParticipant.groupBy({
      by: ["userId", "assignedPosition", "assignedTeam"],
      where: lineWhere("TEAM_A"),
      _count: { _all: true },
    }),
    db.customMatchParticipant.groupBy({
      by: ["userId", "assignedPosition", "assignedTeam"],
      where: lineWhere("TEAM_B"),
      _count: { _all: true },
    }),
  ]);

  const otherSumByUser = new Map(otherGroupSums.map((g) => [g.userId, g._sum.mmrChange ?? 0]));
  const customLines = new Map<string, { games: number; wins: number }>(); // key: userId:position
  for (const [rows, winningTeam] of [
    [linesWhenAWon, "TEAM_A"],
    [linesWhenBWon, "TEAM_B"],
  ] as const) {
    for (const row of rows) {
      if (!row.assignedPosition || !POSITIONS.has(row.assignedPosition)) continue;
      const key = `${row.userId}:${row.assignedPosition}`;
      const line = customLines.get(key) ?? { games: 0, wins: 0 };
      line.games += row._count._all;
      if (row.assignedTeam === winningTeam) line.wins += row._count._all;
      customLines.set(key, line);
    }
  }

  const accountByUser = new Map(accounts.map((a) => [a.userId, a]));
  for (const userId of ids) {
    const account = accountByUser.get(userId);
    if (!account) {
      result.set(userId, {
        userId,
        linked: false,
        officialTier: null,
        mainPosition: null,
        statsUpdatedAt: null,
        mmr: DEFAULT_MMR,
        lines: new Map(),
        preferredPosition: null,
      });
      continue;
    }

    const mmr = (account.stats?.internalMmr ?? DEFAULT_MMR) - (otherSumByUser.get(userId) ?? 0);
    const riotByPosition = new Map(account.positionStats.map((s) => [s.position, s]));
    const positions = new Set([
      ...account.positionStats.filter((s) => s.riotGamesPlayed > 0).map((s) => s.position),
      ...[...POSITIONS].filter((p) => customLines.has(`${userId}:${p}`)),
    ]);

    const lines = new Map<string, GroupLine>();
    for (const position of positions) {
      const riot = riotByPosition.get(position);
      const custom = customLines.get(`${userId}:${position}`) ?? { games: 0, wins: 0 };
      const gamesPlayed = (riot?.riotGamesPlayed ?? 0) + custom.games;
      const wins = (riot?.riotWins ?? 0) + custom.wins;
      const winRate = gamesPlayed > 0 ? wins / gamesPlayed : 0;
      lines.set(position, {
        position,
        gamesPlayed,
        wins,
        winRate,
        positionMmr: calculatePositionMmr({
          baselineMmr: mmr,
          gamesPlayed,
          winRate,
          avgPerformanceScore: riot?.riotPerformanceAvg ?? 0,
        }),
      });
    }

    const mainPosition = account.stats?.mainPosition ?? null;
    const mostPlayed = [...lines.values()].sort((a, b) => b.gamesPlayed - a.gamesPlayed)[0]?.position ?? null;
    result.set(userId, {
      userId,
      linked: true,
      officialTier: account.stats?.officialTier ?? null,
      mainPosition,
      statsUpdatedAt: account.stats?.updatedAt ?? null,
      mmr,
      lines,
      preferredPosition: mainPosition ?? mostPlayed,
    });
  }

  return result;
}

// 그 라인 기준 MMR — 팀 구성·팀 분석·결과 입력(Elo)이 모두 이 값을 씀. 라인 기록이 하나도 없으면
// (라이엇 동기화도 내전 라인도 없음) 그룹 MMR 그대로, 다른 라인 기록은 있는데 이 라인만 없으면
// "안 해본 라인" 페널티.
export function lineMmr(rating: GroupRating | undefined, position: string | null): number {
  if (!rating) return DEFAULT_MMR;
  if (!position || rating.lines.size === 0) return rating.mmr;
  return rating.lines.get(position)?.positionMmr ?? unplayedPositionMmr(rating.mmr);
}
