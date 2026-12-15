import { describe, expect, it } from "vitest"; // 테스트 러너의 기본 함수들 (테스트 그룹/케이스/검증)
import { matchIdShownBy, messageRefFrom } from "../src/modules/discord/discordCardSync"; // 응답 카드가 어느 내전 것인지 / 눌린 메시지 위치
import { buildRecruitButtons } from "../src/modules/discord/discordRecruit.service"; // 모집 메시지 버튼
import { buildResultCardButtons, buildTeamCardButtons } from "../src/modules/discord/discordMatch.service"; // 팀/결과 카드 버튼
import { buildResultsNavButtons } from "../src/modules/discord/discord.service"; // /내전결과 넘기기 버튼

// 웹에서 바뀐 내전의 디스코드 카드를 봇이 고치려면, 카드가 어느 메시지인지 기억해둬야 함(2026-12-14).
describe("matchIdShownBy", () => {
  it("reads the match id from recruit, team, and result cards", () => {
    expect(matchIdShownBy({ type: 7, data: { components: buildRecruitButtons(11, false) } })).toBe(11);
    expect(matchIdShownBy({ type: 7, data: { components: buildTeamCardButtons(12) } })).toBe(12);
    expect(matchIdShownBy({ type: 7, data: { components: buildResultCardButtons(13) } })).toBe(13);
  });

  it("ignores result browsing, cancelled recruits, and plain notices", () => {
    expect(matchIdShownBy({ type: 7, data: { components: buildResultsNavButtons(3, 5, 2, 3) } })).toBeNull();
    expect(matchIdShownBy({ type: 7, data: { embeds: [], components: [] } })).toBeNull();
    expect(matchIdShownBy({ type: 4, data: { content: "이미 참가했어요.", flags: 64 } })).toBeNull();
  });
});

describe("messageRefFrom", () => {
  it("uses the clicked message and its channel", () => {
    expect(messageRefFrom({ type: 3, channel_id: "c1", message: { id: "m1" } })).toEqual({ channelId: "c1", messageId: "m1" });
    expect(messageRefFrom({ type: 2, channel_id: "c1" })).toBeUndefined();
  });
});
