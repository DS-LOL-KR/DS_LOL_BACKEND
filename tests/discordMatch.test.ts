import { describe, expect, it } from "vitest"; // 테스트 러너의 기본 함수들 (테스트 그룹/케이스/검증)
import {
  buildRateMenus,
  buildResultCardButtons,
  buildTeamCardButtons,
  parseMatchCustomId,
  parseRateCustomId,
} from "../src/modules/discord/discordMatch.service"; // 팀·결과 카드 버튼 + 매너 평가 custom_id
import { buildResultsNavButtons, parseResultsCustomId } from "../src/modules/discord/discord.service"; // /내전결과 페이지 버튼

const ids = (rows: ReturnType<typeof buildTeamCardButtons>) =>
  rows.flatMap((row) => row.components.map((c) => c.custom_id));

describe("card buttons", () => {
  it("team card offers red win, blue win, reshuffle", () => {
    expect(ids(buildTeamCardButtons(9))).toEqual(["match:win_red:9", "match:win_blue:9", "match:reshuffle:9"]);
  });

  it("result card offers manner rating and rematch", () => {
    expect(ids(buildResultCardButtons(9))).toEqual(["match:rate:9", "match:rematch:9"]);
  });
});

describe("parseMatchCustomId", () => {
  it("reads every card action", () => {
    for (const action of ["win_red", "win_blue", "reshuffle", "rematch", "rate"]) {
      expect(parseMatchCustomId(`match:${action}:12`)).toEqual({ action, matchId: 12 });
    }
  });

  it("rejects unknown actions", () => {
    expect(parseMatchCustomId("match:delete:12")).toBeNull();
    expect(parseMatchCustomId("match:win_red:x")).toBeNull();
  });
});

describe("manner rating menus", () => {
  const targets = [
    { userId: 7, nickname: "가", assignedTeam: "TEAM_A" as const },
    { userId: 8, nickname: "나", assignedTeam: "TEAM_B" as const },
  ];

  it("offers one multi-select for good and one for bad", () => {
    const menus = buildRateMenus(3, targets).map((row) => row.components[0]);
    expect(menus.map((m) => m.custom_id)).toEqual(["rate:good:3", "rate:bad:3"]);
    for (const menu of menus) {
      expect(menu).toMatchObject({ type: 3, min_values: 1, max_values: 2 });
      expect((menu as { options: Array<{ value: string }> }).options.map((o) => o.value)).toEqual(["7", "8"]);
    }
  });

  it("reads its own custom ids and rejects the old ones", () => {
    expect(parseRateCustomId("rate:good:3")).toEqual({ kind: "good", matchId: 3 });
    expect(parseRateCustomId("rate:bad:3")).toEqual({ kind: "bad", matchId: 3 });
    expect(parseRateCustomId("rate:score:3:77:5")).toBeNull();
    expect(parseRateCustomId("rate:good:x")).toBeNull();
  });
});

// /내전결과 [◀ 이전 판] [n / 전체] [다음 판 ▶] (2026-12-14)
describe("results navigation", () => {
  const buttons = (rows: ReturnType<typeof buildResultsNavButtons>) => rows[0].components as Array<{ custom_id: string; label: string; disabled?: boolean }>;

  it("points the buttons at the older and newer match", () => {
    const [prev, page, next] = buttons(buildResultsNavButtons(4, 9, 3, 5));
    expect(prev).toMatchObject({ custom_id: "results:show:4", disabled: false });
    expect(page).toMatchObject({ label: "3 / 5", disabled: true });
    expect(next).toMatchObject({ custom_id: "results:show:9", disabled: false });
  });

  it("disables the ends with distinct ids", () => {
    const [prev, page, next] = buttons(buildResultsNavButtons(null, null, 1, 1));
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(true);
    expect(new Set([prev.custom_id, page.custom_id, next.custom_id]).size).toBe(3);
  });

  it("only treats show buttons as navigation", () => {
    expect(parseResultsCustomId("results:show:12")).toBe(12);
    expect(parseResultsCustomId("results:noop:prev")).toBeNull();
    expect(parseResultsCustomId("results:show:x")).toBeNull();
  });
});
