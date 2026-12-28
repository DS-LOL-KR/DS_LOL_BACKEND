import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너 + 디스코드/DB mock
import axios from "axios"; // 디스코드로 나가는 요청을 가로채기 위해 사용

// 웹에서 결과를 입력하면 봇이 그룹 알림 채널에 결과 카드를 올림(2026-12-24)
const db = vi.hoisted(() => ({
  card: null as { discordChannelId: string; discordMessageId: string } | null,
  channelId: null as string | null, // /알림채널로 정한 채널
}));
vi.mock("../src/config/prisma", () => ({
  prisma: {
    customMatch: { findUnique: vi.fn(async () => db.card), updateMany: vi.fn(() => ({})) },
    group: { findUnique: vi.fn(async () => ({ discordChannelId: db.channelId })) },
    $transaction: vi.fn(async () => []),
  },
}));
vi.mock("../src/modules/matches/matches.service", () => ({
  countEvaluators: vi.fn(async () => 1),
  getMatchById: vi.fn(async (id: number) => ({
    id,
    status: "FINISHED",
    winningTeam: "TEAM_A",
    createdAt: new Date("2026-12-24T00:00:00Z"),
    participants: [
      { userId: 1, nickname: "가", assignedTeam: "TEAM_A", mmrChange: 16 },
      { userId: 2, nickname: "나", assignedTeam: "TEAM_B", mmrChange: -16 },
    ],
  })),
}));

const { env } = await import("../src/config/env");
const { announceMatchChange, refreshCardSoon } = await import("../src/modules/discord/discordCardSync");
const saved = { ...env };

beforeEach(() => {
  env.DISCORD_BOT_TOKEN = "bot";
  db.card = null;
  db.channelId = "c1";
  vi.spyOn(axios, "post").mockResolvedValue({ data: { id: "m1" } });
  vi.spyOn(axios, "patch").mockResolvedValue({ data: {} });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  Object.assign(env, saved);
});

describe("result card for matches finished on the web", () => {
  it("posts a card with the rating button to the channel picked with /알림채널", async () => {
    await announceMatchChange(5, 1, "card");
    const [url, body] = vi.mocked(axios.post).mock.calls[0] as [string, { embeds: Array<{ description: string }>; components: unknown }];
    expect(url).toBe("https://discord.com/api/v10/channels/c1/messages");
    expect(JSON.stringify(body.components)).toContain("match:rate:5");
    expect(body.embeds[0].description).toContain("1/2명");
  });

  it("posts a plain notice without buttons for new teams", async () => {
    await announceMatchChange(5, 1, { title: "팀 구성" });
    expect(vi.mocked(axios.post).mock.calls[0][1]).toEqual({ embeds: [{ title: "팀 구성" }], components: undefined });
  });

  it("edits the existing card without posting another", async () => {
    db.card = { discordChannelId: "c9", discordMessageId: "m9" };
    await announceMatchChange(5, 1, "card");
    expect(axios.patch).toHaveBeenCalledTimes(1);
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("stays quiet when no channel is set, and survives a deleted channel", async () => {
    db.channelId = null;
    await announceMatchChange(5, 1, "card");
    expect(axios.post).not.toHaveBeenCalled();
    db.channelId = "gone";
    vi.mocked(axios.post).mockRejectedValueOnce(new Error("404"));
    await expect(announceMatchChange(5, 1, "card")).resolves.toBeUndefined();
  });

  it("merges a burst of ratings into one card edit", async () => {
    vi.useFakeTimers();
    db.card = { discordChannelId: "c9", discordMessageId: "m9" };
    for (let i = 0; i < 5; i++) refreshCardSoon(5);
    await vi.advanceTimersByTimeAsync(2100);
    expect(axios.patch).toHaveBeenCalledTimes(1);
  });
});
