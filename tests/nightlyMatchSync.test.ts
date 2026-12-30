import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너의 기본 함수들 (테스트 그룹/케이스/검증)

const { findMany, sync, refresh } = vi.hoisted(() => ({ findMany: vi.fn(), sync: vi.fn(), refresh: vi.fn() }));
vi.mock("../src/config/prisma", () => ({ prisma: { gameAccount: { findMany } } }));
vi.mock("../src/modules/game-accounts/game-accounts.service", () => ({
  performMatchHistorySync: sync,
  performRefresh: refresh,
}));

import { runNightlyMatchSync, scheduleNightlyMatchSync } from "../src/jobs/nightlyMatchSync"; // 테스트 대상: 밤 12시 자동 전적 불러오기
import { AppError } from "../src/lib/AppError"; // 라이엇 한도 초과·키 만료 흉내

const account = (id: number, refreshedAt: Date | null = null) => ({ id, gameId: 1, puuid: `p${id}`, stats: { refreshedAt } });
const sleep = vi.fn().mockResolvedValue(undefined);

beforeEach(() => vi.resetAllMocks());

describe("runNightlyMatchSync", () => {
  it("refreshes the tier only for accounts that played new matches", async () => {
    findMany.mockResolvedValue([account(1), account(2)]);
    sync.mockImplementation(async (a: { id: number }) => ({ syncedCount: a.id === 1 ? 3 : 0 }));

    const result = await runNightlyMatchSync(sleep);

    expect(refresh.mock.calls.map(([a]) => a.id)).toEqual([1]);
    expect(result).toEqual({ total: 2, updated: 1, noNewMatches: 1, failed: 0, newMatches: 3, aborted: false });
  });

  it("never calls Riot for demo accounts marked as refreshed in the future", async () => {
    findMany.mockResolvedValue([account(1, new Date("2099-01-01"))]);
    expect((await runNightlyMatchSync(sleep)).total).toBe(0);
    expect(sync).not.toHaveBeenCalled();
  });

  it("waits as long as Riot asks and continues after a rate limit", async () => {
    findMany.mockResolvedValue([account(1)]);
    sync.mockRejectedValueOnce(new AppError(429, "limit", { retryAfterSeconds: 30 })).mockResolvedValue({ syncedCount: 1 });
    refresh.mockRejectedValueOnce(new AppError(429, "limit", { retryAfterSeconds: null })).mockResolvedValue({});

    const result = await runNightlyMatchSync(sleep);

    expect(result.updated).toBe(1);
    expect(sync).toHaveBeenCalledTimes(2); // 티어 쪽 한도 초과로 전적까지 다시 받지는 않음
    expect(sleep.mock.calls.map(([ms]) => ms).slice(0, 2)).toEqual([31_000, 121_000]);
  });

  it("keeps going after one account fails but stops when Riot rejects the key", async () => {
    findMany.mockResolvedValue([account(1), account(2), account(3)]);
    sync.mockRejectedValueOnce(new AppError(502, "down")).mockRejectedValueOnce(new AppError(503, "key"));

    const result = await runNightlyMatchSync(sleep);

    expect(sync).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ failed: 2, aborted: true });
  });
});

describe("scheduleNightlyMatchSync", () => {
  const run = vi.fn();
  let timer: NodeJS.Timeout | undefined;
  const startAt = (iso: string) => {
    vi.useFakeTimers({ now: new Date(iso) });
    run.mockResolvedValue({});
    timer = scheduleNightlyMatchSync(run);
  };
  afterEach(() => {
    clearInterval(timer);
    vi.useRealTimers();
  });

  it("runs once at midnight Korean time, every day", async () => {
    startAt("2026-12-31T23:50:00+09:00");
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(23 * 60 * 60_000);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not run right after a daytime restart", async () => {
    startAt("2026-12-31T14:00:00+09:00");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(run).not.toHaveBeenCalled();
  });

  it("runs shortly after a restart just past midnight", async () => {
    startAt("2027-01-01T00:05:00+09:00");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
