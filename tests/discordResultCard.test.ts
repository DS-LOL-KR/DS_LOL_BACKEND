import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너 + 디스코드/DB mock
import axios from "axios"; // 디스코드로 나가는 요청을 가로채기 위해 사용

// 웹에서 결과를 입력하면 봇이 그룹 알림 채널에 결과 카드를 올림(2026-12-24)
const db = vi.hoisted(() => ({
  card: null as { discordChannelId: string; discordMessageId: string } | null,
  group: { discordWebhookUrl: "https://discord.com/api/webhooks/1/x" as string | null, discordGuildId: "g1" as string | null },
}));
const notifyGroupDiscord = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../src/config/prisma", () => ({
  prisma: {
    customMatch: { findUnique: vi.fn(async () => db.card), updateMany: vi.fn(() => ({})) },
    group: { findUnique: vi.fn(async () => db.group) },
    $transaction: vi.fn(async () => []),
  },
}));
vi.mock("../src/modules/matches/matches.service", () => ({
  notifyGroupDiscord,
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
const fallback = { title: "결과" };
const announce = () => announceMatchChange(5, 1, fallback, { postNewCard: true });

beforeEach(() => {
  env.DISCORD_BOT_TOKEN = "bot";
  db.card = null;
  db.group = { discordWebhookUrl: "https://discord.com/api/webhooks/1/x", discordGuildId: "g1" };
  notifyGroupDiscord.mockClear();
  vi.spyOn(axios, "get").mockResolvedValue({ data: { channel_id: "c1", guild_id: "g1" } });
  vi.spyOn(axios, "post").mockResolvedValue({ data: { id: "m1" } });
  vi.spyOn(axios, "patch").mockResolvedValue({ data: {} });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  Object.assign(env, saved);
});

describe("result card for matches finished on the web", () => {
  it("posts a card with the rating button instead of a plain webhook notice", async () => {
    await announce();
    const [url, body] = vi.mocked(axios.post).mock.calls[0] as [string, { embeds: Array<{ description: string }>; components: unknown }];
    expect(url).toBe("https://discord.com/api/v10/channels/c1/messages");
    expect(JSON.stringify(body.components)).toContain("match:rate:5");
    expect(body.embeds[0].description).toContain("1/2명");
    expect(notifyGroupDiscord).not.toHaveBeenCalled();
  });

  it("edits the existing card without posting another", async () => {
    db.card = { discordChannelId: "c9", discordMessageId: "m9" };
    await announce();
    expect(axios.patch).toHaveBeenCalledTimes(1);
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("falls back to the webhook when the channel is in another server or posting fails", async () => {
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { channel_id: "c1", guild_id: "other" } });
    await announce();
    expect(axios.post).not.toHaveBeenCalled();
    vi.mocked(axios.post).mockRejectedValueOnce(new Error("403"));
    await announce();
    expect(notifyGroupDiscord).toHaveBeenCalledTimes(2);
  });

  it("merges a burst of ratings into one card edit", async () => {
    vi.useFakeTimers();
    db.card = { discordChannelId: "c9", discordMessageId: "m9" };
    for (let i = 0; i < 5; i++) refreshCardSoon(5);
    await vi.advanceTimersByTimeAsync(2100);
    expect(axios.patch).toHaveBeenCalledTimes(1);
  });
});
