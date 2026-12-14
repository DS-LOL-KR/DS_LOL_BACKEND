import { describe, expect, it } from "vitest"; // 테스트 러너의 기본 함수들 (테스트 그룹/케이스/검증)
import { claimManualRiotCall } from "../src/modules/game-accounts/game-accounts.service"; // 개인 갱신/동기화 쿨다운
import { MAX_SYNC_MATCH_COUNT, syncMatchHistorySchema } from "../src/modules/game-accounts/game-accounts.schema"; // 동기화 매치 수 상한

// 요청 하나로 라이엇 개발 키 한도(2분당 100건)를 다 쓰던 문제(2026-12-14) 방지 장치들.
describe("syncMatchHistorySchema", () => {
  it("caps count at the max instead of rejecting larger values", () => {
    expect(syncMatchHistorySchema.parse({ count: 100 }).count).toBe(MAX_SYNC_MATCH_COUNT);
    expect(syncMatchHistorySchema.parse({ count: 5 }).count).toBe(5);
    expect(syncMatchHistorySchema.parse({}).count).toBe(MAX_SYNC_MATCH_COUNT);
  });

  it("still rejects invalid counts", () => {
    expect(syncMatchHistorySchema.safeParse({ count: 0 }).success).toBe(false);
    expect(syncMatchHistorySchema.safeParse({ count: 101 }).success).toBe(false);
  });
});

describe("claimManualRiotCall", () => {
  it("allows one call per account per minute, separately for refresh and sync", () => {
    const t0 = 1_000_000;
    expect(claimManualRiotCall("refresh", 9001, t0)).toBe(true);
    expect(claimManualRiotCall("refresh", 9001, t0 + 59_999)).toBe(false);
    expect(claimManualRiotCall("sync", 9001, t0 + 1)).toBe(true);
    expect(claimManualRiotCall("refresh", 9002, t0 + 1)).toBe(true);
    expect(claimManualRiotCall("refresh", 9001, t0 + 60_000)).toBe(true);
  });
});
