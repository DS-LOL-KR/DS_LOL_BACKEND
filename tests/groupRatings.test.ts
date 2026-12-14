import { describe, expect, it } from "vitest"; // 테스트 러너
import { lineMmr, type GroupRating } from "../src/modules/matches/groupRatings"; // 그룹 기준 라인 MMR 고르기
import { unplayedPositionMmr } from "../src/lib/mmr"; // 안 해본 라인 페널티

// 그룹별 MMR(2026-12-14) — 팀 구성·예상 승률·Elo가 모두 이 값을 씀.
const rating = (lines: [string, number][], mmr = 1100): GroupRating => ({
  userId: 1,
  linked: true,
  officialTier: null,
  mainPosition: null,
  statsUpdatedAt: null,
  mmr,
  lines: new Map(lines.map(([position, positionMmr]) => [position, { position, gamesPlayed: 5, wins: 3, winRate: 0.6, positionMmr }])),
  preferredPosition: lines[0]?.[0] ?? null,
});

describe("lineMmr", () => {
  it("uses the line's MMR in this group", () => {
    expect(lineMmr(rating([["TOP", 1180], ["MID", 1050]]), "MID")).toBe(1050);
  });

  it("penalizes a line never played when other lines have records", () => {
    expect(lineMmr(rating([["TOP", 1180]]), "SUP")).toBe(unplayedPositionMmr(1100));
  });

  it("falls back to the group MMR without any line records or position", () => {
    expect(lineMmr(rating([]), "SUP")).toBe(1100);
    expect(lineMmr(rating([["TOP", 1180]]), null)).toBe(1100);
  });

  it("treats someone without a linked account as 1000", () => {
    expect(lineMmr(undefined, "TOP")).toBe(1000);
  });
});
