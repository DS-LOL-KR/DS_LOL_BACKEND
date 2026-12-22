import { describe, expect, it } from "vitest"; // 테스트 러너의 기본 함수들 (테스트 그룹/케이스/검증)
import {
  calculateInternalMmr,
  calculatePositionMmr,
  championPoolAdjustment,
  effectiveChampionCount,
  officialTierToScore,
  unplayedPositionMmr,
  performanceScoreToMmrDelta,
  summarizePositionGames,
} from "../src/lib/mmr"; // 테스트 대상 MMR 공식

const noHistory = { mannerScore: 3.5, customMatchMmrChangeSum: 0, performanceMmrDeltaSum: 0, championPoolAdjustment: 0 };

describe("officialTierToScore", () => {
  it("maps SILVER II and unranked to the 1000 baseline", () => {
    expect(officialTierToScore("SILVER II")).toBe(1000);
    expect(officialTierToScore(null)).toBe(1000);
  });

  it("treats MASTER and above as the top division", () => {
    expect(officialTierToScore("CHALLENGER I")).toBe(3900);
  });
});

describe("calculateInternalMmr", () => {
  it("does not push a newly linked account below 1000 for an above-baseline tier", () => {
    // v1에서는 골드 IV가 연동하자마자 1000 → 940으로 떨어졌음
    expect(calculateInternalMmr({ officialTier: "GOLD IV", ...noHistory })).toBe(1040);
    expect(calculateInternalMmr({ officialTier: null, ...noHistory })).toBe(1000);
  });

  it("pulls the starting point 20% toward the official tier", () => {
    expect(calculateInternalMmr({ officialTier: "CHALLENGER I", ...noHistory })).toBe(1580);
    expect(calculateInternalMmr({ officialTier: "IRON IV", ...noHistory })).toBe(800);
  });

  it("keeps custom match and performance history in full", () => {
    const mmr = calculateInternalMmr({
      officialTier: "SILVER II",
      mannerScore: 3.5,
      customMatchMmrChangeSum: 200,
      performanceMmrDeltaSum: -15,
      championPoolAdjustment: 0,
    });
    expect(mmr).toBe(1185);
  });

  it("moves only by the manner score difference, not on every evaluation", () => {
    const base = {
      officialTier: "SILVER II",
      customMatchMmrChangeSum: 200,
      performanceMmrDeltaSum: 0,
      championPoolAdjustment: 0,
    };
    expect(calculateInternalMmr({ ...base, mannerScore: 3.5 })).toBe(1200);
    expect(calculateInternalMmr({ ...base, mannerScore: 5 })).toBe(1215);
    expect(calculateInternalMmr({ ...base, mannerScore: 1 })).toBe(1175);
  });
});

describe("championPoolAdjustment", () => {
  // [챔프별 판수] → 판마다 쓴 챔피언 ID 목록
  const played = (...games: number[]) => games.flatMap((n, id) => Array<number>(n).fill(id + 1));

  it("counts champions by how much they are actually played", () => {
    expect(effectiveChampionCount([50])).toBe(1);
    expect(effectiveChampionCount([10, 10, 10, 10])).toBeCloseTo(4);
    // 80%가 한 챔프면 나머지 10챔프를 한 판씩 찍먹해도 원챔
    expect(effectiveChampionCount([40, ...Array<number>(10).fill(1)])).toBeLessThan(2);
    expect(effectiveChampionCount([])).toBe(0);
  });

  it("drops a one-trick by exactly one tier (platinum → gold)", () => {
    const platinumOneTrick = calculateInternalMmr({
      officialTier: "PLATINUM IV",
      ...noHistory,
      championPoolAdjustment: championPoolAdjustment(played(50)),
    });
    expect(platinumOneTrick).toBe(calculateInternalMmr({ officialTier: "GOLD IV", ...noHistory }));
  });

  it("leaves a 5-champion pool alone and raises wider pools up to +40", () => {
    expect(championPoolAdjustment(played(10, 10, 10, 10, 10))).toBeCloseTo(0);
    expect(championPoolAdjustment(played(...Array<number>(7).fill(10)))).toBeCloseTo(16);
    expect(championPoolAdjustment(played(...Array<number>(40).fill(2)))).toBeCloseTo(40);
  });

  it("applies only partly when there are few games", () => {
    expect(championPoolAdjustment([])).toBe(0);
    expect(championPoolAdjustment(played(3))).toBeCloseTo(-8);
    expect(championPoolAdjustment(played(15))).toBeCloseTo(-40);
  });
});

describe("performanceScoreToMmrDelta", () => {
  it("caps a single match at about ±10", () => {
    expect(performanceScoreToMmrDelta(50)).toBe(10);
    expect(performanceScoreToMmrDelta(-50)).toBe(-10);
  });
});

describe("calculatePositionMmr", () => {
  const line = (gamesPlayed: number, winRate: number, baselineMmr = 1000, avgPerformanceScore = 0) =>
    calculatePositionMmr({ baselineMmr, gamesPlayed, winRate, avgPerformanceScore });

  it("puts a barely-played line well below the account's overall MMR", () => {
    expect(line(1, 1)).toBeLessThan(900);
    expect(line(1, 0)).toBeLessThan(line(1, 1));
  });

  it("ranks a line main with a good record above someone who touched the line once and won", () => {
    // 2026-11-18 지적: 적게 하고 승률 높은 사람이 라인 탭 맨 위에 오던 문제
    expect(line(20, 0.6)).toBeGreaterThan(line(2, 1));
    expect(line(8, 0.75)).toBeGreaterThan(line(1, 1));
  });

  it("puts a main line with a 50% record exactly at the overall MMR", () => {
    // v3에선 페널티가 끝까지 남아 30판 50%도 -38이었음
    expect(line(20, 0.5)).toBe(1000);
    expect(line(30, 0.5)).toBe(1000);
    expect(line(90, 0.5)).toBe(1000);
    expect(line(30, 0.6)).toBeGreaterThan(1000);
  });

  it("never ranks an unplayed line above a line played once", () => {
    expect(unplayedPositionMmr(1000)).toBe(850);
    expect(unplayedPositionMmr(1000)).toBeLessThan(line(1, 1));
    // 1판 지면 0판보다 약간 아래(-11)까지만 — 예전 폴백처럼 150 가까이 벌어지지 않음
    expect(Math.abs(unplayedPositionMmr(1000) - line(1, 0))).toBeLessThan(20);
  });

  it("moves meaningfully with win rate once there is a real sample", () => {
    expect(line(30, 0.6) - line(30, 0.4)).toBeGreaterThanOrEqual(55);
  });

  it("matches the ADC example from the production data", () => {
    // 플래티넘 4판 25%는 여전히 브론즈 6판 83%보다 위(전체 MMR 차이 195), 1판 0%는 아래
    expect(line(4, 0.25, 1254)).toBe(1105);
    expect(line(6, 0.83, 1059)).toBe(1004);
    expect(line(8, 0.75, 1048)).toBe(1002);
    expect(line(1, 0, 1139)).toBe(978);
  });
});

describe("summarizePositionGames (솔랭 + 내전 라인 기록 합산)", () => {
  const riot = (win: boolean, performanceScore: number | null) => ({ win, performanceScore });
  const custom = (win: boolean) => ({ win, performanceScore: null });

  it("returns zero games for an empty record", () => {
    expect(summarizePositionGames([])).toEqual({ gamesPlayed: 0, winRate: 0, avgPerformanceScore: 0 });
  });

  it("counts custom games in games/win rate but not in average performance", () => {
    const summary = summarizePositionGames([riot(true, 20), riot(false, -10), custom(true), custom(true)]);
    expect(summary.gamesPlayed).toBe(4);
    expect(summary.winRate).toBe(0.75);
    expect(summary.avgPerformanceScore).toBe(5);
  });

  it("makes a line won in custom matches rank above an unplayed line", () => {
    const s = summarizePositionGames([custom(true)]);
    expect(calculatePositionMmr({ baselineMmr: 1200, ...s })).toBeGreaterThan(unplayedPositionMmr(1200));
  });

  it("moves only the line that was played in custom matches", () => {
    const solo = [riot(true, 0), riot(false, 0), riot(true, 0), riot(false, 0)];
    const before = calculatePositionMmr({ baselineMmr: 1200, ...summarizePositionGames(solo) });
    const afterWins = calculatePositionMmr({
      baselineMmr: 1200,
      ...summarizePositionGames([...solo, custom(true), custom(true)]),
    });
    const afterLosses = calculatePositionMmr({
      baselineMmr: 1200,
      ...summarizePositionGames([...solo, custom(false), custom(false)]),
    });
    expect(afterWins).toBeGreaterThan(before);
    expect(afterLosses).toBeLessThan(afterWins);
  });
});
