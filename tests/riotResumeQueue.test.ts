import { beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너의 기본 함수들
import { AppError } from "../src/lib/AppError"; // 라이엇 한도 초과·장애·키 만료 흉내
import { claimLongWindow, learnLongWindow } from "../src/modules/game-accounts/riot.client"; // 2분당 한도 나눠 쓰기
import { createRiotResumeQueue, type ResumeJob } from "../src/modules/game-accounts/riotResumeQueue"; // 테스트 대상: 이어받기 줄

const limited = (retryAfterSeconds: number | null = 30) => new AppError(429, "limit", { retryAfterSeconds });
const sleep = vi.fn();
const run = vi.fn<(job: ResumeJob) => Promise<void>>();
const ids = () => run.mock.calls.map(([job]) => job.gameAccountId);

beforeEach(() => {
  vi.resetAllMocks();
  sleep.mockResolvedValue(undefined);
  run.mockResolvedValue(undefined);
});

describe("createRiotResumeQueue", () => {
  it("waits as long as Riot asks, then finishes accounts in order", async () => {
    const queue = createRiotResumeQueue(run, sleep);
    queue.add(1, 20, limited(30));
    queue.add(2, 20, limited(30));
    expect(run).not.toHaveBeenCalled();
    await queue.idle();
    expect(sleep.mock.calls).toEqual([[31_000]]);
    expect(ids()).toEqual([1, 2]);
    expect(queue.size()).toBe(0);
  });

  it("retries the same account after another rate limit before moving on", async () => {
    run.mockRejectedValueOnce(limited(null));
    const queue = createRiotResumeQueue(run, sleep);
    queue.add(1, 20, limited(10));
    queue.add(2, 20);
    await queue.idle();
    expect(ids()).toEqual([1, 1, 2]);
    expect(sleep.mock.calls).toEqual([[11_000], [121_000]]);
  });

  it("keeps one entry per account with the larger match count", async () => {
    const queue = createRiotResumeQueue(run, sleep);
    queue.add(1, 5, limited());
    queue.add(1, 20, limited());
    queue.add(1, 5, limited());
    await queue.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].matchCount).toBe(20);
  });

  it("skips a broken account but drops everything when Riot rejects the key", async () => {
    run.mockRejectedValueOnce(new AppError(404, "gone")).mockRejectedValueOnce(new AppError(503, "key"));
    const queue = createRiotResumeQueue(run, sleep);
    for (const id of [1, 2, 3]) queue.add(id, 20, limited());
    await queue.idle();
    expect(ids()).toEqual([1, 2]);
    expect(queue.size()).toBe(0);
    queue.add(4, 20); // 줄은 계속 쓸 수 있음
    await queue.idle();
    expect(ids()).toEqual([1, 2, 4]);
  });

  it("gives up on an account that never gets through", async () => {
    run.mockImplementation(async (job) => {
      if (job.gameAccountId === 1) throw limited();
    });
    const queue = createRiotResumeQueue(run, sleep);
    queue.add(1, 20);
    queue.add(2, 20);
    await queue.idle();
    expect(ids().filter((id) => id === 1)).toHaveLength(15);
    expect(ids().at(-1)).toBe(2);
  });
});

describe("claimLongWindow", () => {
  const match = (host: string) => `https://${host}/lol/match/v5/matches/KR_1`;
  const account = (host: string) => `https://${host}/riot/account/v1/accounts/by-puuid/p`;
  const claimMany = (url: string, times: number, now: number) => {
    for (let i = 0; i < times; i++) claimLongWindow(url, now + i);
  };

  it("leaves a fifth of the limit for linking when matches use up their share", () => {
    claimMany(match("a.test"), 80, 0);
    expect(() => claimLongWindow(match("a.test"), 1_000)).toThrow(AppError);
    expect(() => claimMany(account("a.test"), 20, 1_000)).not.toThrow();
    expect(() => claimLongWindow(match("b.test"), 1_000)).not.toThrow(); // 서버 주소마다 따로 셈
  });

  it("asks to come back when a whole account fits again", () => {
    claimMany(match("c.test"), 80, 0);
    let details: unknown;
    try {
      claimLongWindow(match("c.test"), 60_000);
    } catch (err) {
      details = (err as AppError).details;
    }
    expect(details).toEqual({ retryAfterSeconds: 61 });
    expect(() => claimMany(match("c.test"), 21, 121_000)).not.toThrow();
  });

  it("follows the limit Riot reports, so a production key needs no code change", () => {
    learnLongWindow("500:10,30000:600");
    expect(() => claimMany(match("d.test"), 1_000, 0)).not.toThrow();
    learnLongWindow(undefined);
    expect(() => claimLongWindow(match("d.test"), 1_000)).not.toThrow();
    learnLongWindow("20:1,100:120");
    expect(() => claimLongWindow(match("d.test"), 1_000)).toThrow(AppError);
  });
});
