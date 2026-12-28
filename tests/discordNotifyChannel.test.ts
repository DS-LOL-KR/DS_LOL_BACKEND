import { beforeEach, describe, expect, it, vi } from "vitest"; // 테스트 러너 + DB mock
import type { DiscordInteractionResponse } from "../src/modules/discord/discord.types";

const ctx = vi.hoisted(() => ({ value: {} as unknown }));
const update = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("../src/config/prisma", () => ({ prisma: { group: { update } } }));
vi.mock("../src/modules/discord/discordContext", () => ({
  resolveGroupMember: vi.fn(async () => ctx.value),
  ephemeral: (content: string): DiscordInteractionResponse => ({ type: 4, data: { content, flags: 64 } }),
}));
const { missingPermissions, setNotifyChannel } = await import("../src/modules/discord/discordNotifyChannel");

const ENOUGH = "84992"; // 봇 초대 링크가 요청하는 권한과 같은 값
beforeEach(() => {
  update.mockClear();
  ctx.value = { group: { id: 5, ownerId: 1 }, user: { id: 1 } };
});

describe("/알림채널", () => {
  it("remembers the channel the owner typed it in", async () => {
    const res = await setNotifyChannel("g", "u", { channel_id: "c1", app_permissions: ENOUGH });
    expect(update).toHaveBeenCalledWith({ where: { id: 5 }, data: { discordChannelId: "c1" } });
    expect(res.data?.embeds).toHaveLength(1);
  });

  it("rejects members who are not the owner", async () => {
    ctx.value = { group: { id: 5, ownerId: 1 }, user: { id: 2 } };
    expect((await setNotifyChannel("g", "u", { channel_id: "c1", app_permissions: ENOUGH })).data?.content).toContain("그룹장만");
    expect(update).not.toHaveBeenCalled();
  });

  it("names the permissions the bot lacks instead of saving a dead channel", async () => {
    const res = await setNotifyChannel("g", "u", { channel_id: "c1", app_permissions: String(1 << 10) });
    expect(res.data?.content).toContain("메시지 보내기, 링크 임베드, 메시지 기록 보기");
    expect(update).not.toHaveBeenCalled();
  });

  it("accepts administrators and requests without permission info", () => {
    expect(missingPermissions("8")).toEqual([]);
    expect(missingPermissions(undefined)).toEqual([]);
  });
});
