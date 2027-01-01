import { beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너의 기본 함수들
import { AppError } from "../src/lib/AppError"; // 라이엇 한도 초과 흉내

const db = vi.hoisted(() => ({ findUnique: vi.fn(), findMany: vi.fn() }));
const riot = vi.hoisted(() => ({ league: vi.fn(), matchIds: vi.fn() }));
const queue = vi.hoisted(() => ({ add: vi.fn() }));

vi.mock("../src/config/prisma", () => ({
  prisma: { gameAccount: { findUnique: db.findUnique, findMany: db.findMany } },
}));
vi.mock("../src/modules/game-accounts/riotResumeQueue", () => ({ createRiotResumeQueue: () => queue }));
vi.mock("../src/modules/game-accounts/riot.client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchLeagueEntriesByPuuid: riot.league,
  fetchSummonerByPuuid: vi.fn(async () => ({ summonerLevel: 1, profileIconId: 1 })),
  fetchChampionMasteriesByPuuid: vi.fn(async () => []),
  fetchRiotAccountByPuuid: vi.fn(async () => ({})),
  fetchMatchIdsByPuuid: riot.matchIds,
}));

import {
  refreshGameAccountStats,
  refreshGroupGameAccounts,
  resumeUnfinishedAccounts,
  syncMatchHistory,
} from "../src/modules/game-accounts/game-accounts.service"; // 테스트 대상

const limited = () => new AppError(429, "limit", { retryAfterSeconds: 40 });
let id = 7000; // 1분 쿨다운이 계정별이라 테스트마다 다른 계정을 씀

beforeEach(() => {
  vi.clearAllMocks();
  id += 1;
  db.findUnique.mockImplementation(async () => ({ id, userId: 1, gameId: 1, puuid: "p", gameNickname: "a#b", game: { code: "LOL" } }));
});

describe("riot rate limit resume", () => {
  it("queues the account and tells the user it will continue when the tier or matches hit the limit", async () => {
    riot.league.mockRejectedValue(limited());
    riot.matchIds.mockRejectedValue(limited());
    const expected = { statusCode: 429, details: { retryAfterSeconds: 40, queued: true } };
    await expect(refreshGameAccountStats(1, id)).rejects.toMatchObject(expected);
    await expect(syncMatchHistory(1, id, { count: 20 })).rejects.toMatchObject(expected);
    expect(queue.add.mock.calls.map(([account, count]) => [account, count])).toEqual([[id, 20], [id, 20]]);
  });

  it("does not queue when Riot is down", async () => {
    riot.league.mockRejectedValue(new AppError(502, "down"));
    await expect(refreshGameAccountStats(1, id)).rejects.toMatchObject({ statusCode: 502 });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("queues every remaining group member instead of reporting them as failed", async () => {
    db.findMany.mockResolvedValue([1, 2, 3, 4, 5].map((n) => ({ id: n, gameId: 1, puuid: `p${n}`, stats: null })));
    riot.matchIds.mockRejectedValue(limited());
    const result = await refreshGroupGameAccounts(1, 1);
    expect(result).toEqual({ total: 5, succeeded: 0, skipped: 0, queued: 5, failed: 0, errors: [] });
    expect(queue.add.mock.calls.map(([account]) => account).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("puts unfinished accounts back in line after a restart", async () => {
    db.findMany.mockResolvedValue([{ id: 11 }, { id: 12 }]);
    expect(await resumeUnfinishedAccounts()).toBe(2);
    expect(queue.add.mock.calls).toEqual([[11, 20], [12, 20]]);
  });
});
