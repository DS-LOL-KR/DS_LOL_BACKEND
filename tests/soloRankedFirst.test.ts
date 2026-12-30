import { beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너의 기본 함수들 (테스트 그룹/케이스/검증)

// 전체 MMR의 퍼포먼스에 일반·자유랭크·봇전까지 솔로랭크와 같은 비중으로 더해지던 문제(2026-12-31) 방지.
const { findMany, upsert } = vi.hoisted(() => ({ findMany: vi.fn(), upsert: vi.fn() }));
vi.mock("../src/config/prisma", () => ({ prisma: {} }));

import { preferSoloRanked } from "../src/lib/mmr"; // 솔로랭크 우선 규칙
import { recomputeAccountMmr } from "../src/modules/game-accounts/game-accounts.service"; // 저장된 기록으로 MMR 다시 계산

const game = (queueType: string | null, performanceScore: number | null, championId = 1) => ({
  position: "MIDDLE",
  win: true,
  performanceScore,
  championId,
  match: { queueType },
});

// recomputeAccountMmr가 쓰는 조회만 흉내낸 트랜잭션 클라이언트
const tx = {
  $queryRaw: vi.fn(),
  gameAccount: { findUnique: vi.fn().mockResolvedValue({ id: 1, userId: 1, gameId: 1, stats: null }) },
  userEvaluation: { aggregate: vi.fn().mockResolvedValue({ _avg: { score: null } }) },
  customMatchParticipant: {
    aggregate: vi.fn().mockResolvedValue({ _sum: { mmrChange: null } }),
    findMany: vi.fn().mockResolvedValue([]),
  },
  matchHistoryParticipant: { findMany },
  userGameStat: { upsert },
  userPositionStat: { deleteMany: vi.fn(), createManyAndReturn: vi.fn().mockResolvedValue([]) },
};

async function mmrOf(games: ReturnType<typeof game>[]): Promise<number> {
  findMany.mockResolvedValue(games);
  const result = await recomputeAccountMmr(1, tx as never);
  return result!.stats.internalMmr;
}

beforeEach(() => {
  upsert.mockImplementation(({ create }) => Promise.resolve(create));
});

describe("preferSoloRanked", () => {
  const queueOf = (g: { match: { queueType: string | null } }) => g.match.queueType;

  it("keeps only solo ranked games once there is at least one", () => {
    const solo = game("RANKED_SOLO_5x5", 10);
    expect(preferSoloRanked([game("NORMAL_DRAFT", 50), solo, game("RANKED_FLEX_SR", 50)], queueOf)).toEqual([solo]);
  });

  it("falls back to every game when there is no solo ranked game", () => {
    const games = [game("NORMAL_DRAFT", 50), game("RANKED_FLEX_SR", 20), game(null, 0)];
    expect(preferSoloRanked(games, queueOf)).toEqual(games);
    expect(preferSoloRanked([], queueOf)).toEqual([]);
  });
});

describe("overall MMR performance", () => {
  it("ignores normal, flex and bot games when solo ranked games exist", async () => {
    const solo = [game("RANKED_SOLO_5x5", 20), game("RANKED_SOLO_5x5", -10)]; // +4, -2
    const others = [game("NORMAL_DRAFT", 50), game("RANKED_FLEX_SR", 50), game("QUEUE_870", 50)]; // +30
    // 챔프 폭도 판수에 따라 달라지므로, 퍼포먼스가 0인 같은 판들과 비교해서 퍼포먼스 몫만 봄
    const flat = [...solo, ...others].map((g) => ({ ...g, performanceScore: 0 }));
    expect((await mmrOf([...solo, ...others])) - (await mmrOf(flat))).toBe(2);
  });

  it("still uses the other games for someone without solo ranked games", async () => {
    const others = [game("NORMAL_DRAFT", 50), game("RANKED_FLEX_SR", -20)]; // +10, -4
    const flat = others.map((g) => ({ ...g, performanceScore: 0 }));
    expect((await mmrOf(others)) - (await mmrOf(flat))).toBe(6);
  });

  it("adds up only the most recent 30 solo ranked games", async () => {
    // 최근 30판은 +2씩, 그 전 판은 +10씩 — 예전 판과 그 사이에 낀 일반 게임은 안 더해져야 함
    const recent = Array.from({ length: 30 }, () => [game("RANKED_SOLO_5x5", 10), game("NORMAL_DRAFT", 50)]).flat();
    const old = Array.from({ length: 50 }, () => game("RANKED_SOLO_5x5", 50));
    const flat = [...recent, ...old].map((g) => ({ ...g, performanceScore: 0 }));
    expect((await mmrOf([...recent, ...old])) - (await mmrOf(flat))).toBe(60);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { match: { playedAt: "desc" } } }));
  });

  it("counts champions from every queue for the champion pool", async () => {
    const solo = Array.from({ length: 15 }, () => game("RANKED_SOLO_5x5", 0, 1));
    const normals = Array.from({ length: 15 }, (_, i) => game("NORMAL_DRAFT", 0, i + 2));
    expect(await mmrOf([...solo, ...normals])).toBeGreaterThan(await mmrOf(solo.concat(solo)));
  });
});
