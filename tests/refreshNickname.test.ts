import { beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너의 기본 함수들
import { AppError } from "../src/lib/AppError"; // 라이엇 호출 실패를 흉내 내기 위해 사용

// "지금 갱신"을 눌러도 롤 닉네임은 연동 당시 값 그대로던 문제(2026-12-30) 방지
const db = vi.hoisted(() => ({
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  upsert: vi.fn(),
}));
const riot = vi.hoisted(() => ({
  fetchRiotAccountByPuuid: vi.fn(),
  fetchLeagueEntriesByPuuid: vi.fn(),
}));

vi.mock("../src/config/prisma", () => {
  const tx = {
    $queryRaw: vi.fn(async () => []),
    gameAccount: { findUnique: db.findUnique, updateMany: db.updateMany },
    userEvaluation: { aggregate: vi.fn(async () => ({ _avg: { score: null } })) },
    customMatchParticipant: {
      aggregate: vi.fn(async () => ({ _sum: { mmrChange: null } })),
      findMany: vi.fn(async () => []),
    },
    matchHistoryParticipant: { findMany: vi.fn(async () => []) },
    userGameStat: { upsert: db.upsert, findUnique: vi.fn(async () => null) },
    userPositionStat: { deleteMany: vi.fn(), createManyAndReturn: vi.fn(async () => []) },
    championMastery: { deleteMany: vi.fn(), create: vi.fn() },
  };
  return {
    prisma: {
      ...tx,
      $transaction: (work: unknown) => (typeof work === "function" ? work(tx) : Promise.all(work as unknown[])),
    },
  };
});

vi.mock("../src/modules/game-accounts/riot.client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchRiotAccountByPuuid: riot.fetchRiotAccountByPuuid,
  fetchLeagueEntriesByPuuid: riot.fetchLeagueEntriesByPuuid,
  fetchSummonerByPuuid: vi.fn(async () => ({ summonerLevel: 100, profileIconId: 1 })),
  fetchChampionMasteriesByPuuid: vi.fn(async () => []),
}));

import { refreshGameAccountStats } from "../src/modules/game-accounts/game-accounts.service"; // 테스트 대상

let nextId = 5000; // 1분 쿨다운이 계정별이라 테스트마다 다른 계정을 씀
let id: number;

beforeEach(() => {
  vi.clearAllMocks();
  id = nextId++;
  db.findUnique.mockImplementation(async () => ({
    id,
    userId: 1,
    gameId: 1,
    puuid: "puuid-1",
    gameNickname: "옛닉네임#KR1",
    game: { code: "LOL" },
    stats: null,
  }));
  db.upsert.mockImplementation(async (args: { update: object }) => ({ internalMmr: 1000, ...args.update }));
  db.updateMany.mockResolvedValue({ count: 1 });
  riot.fetchLeagueEntriesByPuuid.mockResolvedValue([{ queueType: "RANKED_SOLO_5x5", tier: "GOLD", rank: "II" }]);
});

describe("refreshGameAccountStats nickname", () => {
  it("saves the new Riot ID when the player renamed", async () => {
    riot.fetchRiotAccountByPuuid.mockResolvedValue({ puuid: "puuid-1", gameName: "새닉네임", tagLine: "KR2" });
    const stats = await refreshGameAccountStats(1, id);
    expect(riot.fetchRiotAccountByPuuid).toHaveBeenCalledWith("puuid-1");
    expect(db.updateMany).toHaveBeenCalledWith({ where: { id }, data: { gameNickname: "새닉네임#KR2" } });
    expect(stats).toMatchObject({ officialTier: "GOLD II" });
  });

  it("does not write when the Riot ID is unchanged or incomplete", async () => {
    riot.fetchRiotAccountByPuuid.mockResolvedValue({ puuid: "puuid-1", gameName: "옛닉네임", tagLine: "KR1" });
    await refreshGameAccountStats(1, id);
    id = nextId++;
    riot.fetchRiotAccountByPuuid.mockResolvedValue({ puuid: "puuid-1" });
    await refreshGameAccountStats(1, id);
    expect(riot.fetchRiotAccountByPuuid).toHaveBeenCalledTimes(2);
    expect(db.updateMany).not.toHaveBeenCalled();
  });

  it("still refreshes the tier when the nickname lookup fails", async () => {
    riot.fetchRiotAccountByPuuid.mockRejectedValue(new AppError(502, "라이엇 서버가 응답하지 않습니다."));
    await expect(refreshGameAccountStats(1, id)).resolves.toMatchObject({ officialTier: "GOLD II" });
    expect(db.updateMany).not.toHaveBeenCalled();
  });
});
