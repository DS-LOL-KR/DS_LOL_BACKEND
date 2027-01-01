import { prisma } from "../../config/prisma"; // groups.discord_channel_id 저장
import { ephemeral, resolveGroupMember } from "./discordContext"; // 누른 사람 확인 + 본인만 보이는 안내
import { EMBED_COLOR } from "../../lib/discordEmbeds"; // 안내 카드 색
import { logger } from "../../lib/logger"; // 자동 지정 실패를 남기기 위해 사용
import { DISCORD_EPHEMERAL_FLAG, type DiscordInteraction, type DiscordInteractionResponse } from "./discord.types";

// /알림채널 — 명령어를 친 채널을 그룹의 알림 채널로 지정(2026-12-28).
// 예전엔 웹후크 URL을 복사해 웹에 붙여넣어야 했고, 디스코드에서 웹후크가 지워지면 알림이 조용히 끊겼음.
// 봇은 이미 서버에 들어와 있으니 채널 ID만 기억해서 봇이 직접 올림.

// 카드를 올리고(보기·보내기·임베드) 나중에 고치는(기록 보기) 데 필요한 권한
const REQUIRED_PERMISSIONS: Array<[bigint, string]> = [
  [1n << 10n, "채널 보기"],
  [1n << 11n, "메시지 보내기"],
  [1n << 14n, "링크 임베드"],
  [1n << 16n, "메시지 기록 보기"],
];
const ADMINISTRATOR = 1n << 3n;

// appPermissions: 디스코드가 요청에 실어 보내는, 이 채널에서 봇이 가진 권한(비트 묶음)
export function missingPermissions(appPermissions: string | undefined): string[] {
  if (!appPermissions || !/^\d+$/.test(appPermissions)) return []; // 값이 없으면 막지 않음
  const granted = BigInt(appPermissions);
  if (granted & ADMINISTRATOR) return [];
  return REQUIRED_PERMISSIONS.filter(([bit]) => !(granted & bit)).map(([, name]) => name);
}

export async function setNotifyChannel(
  guildId: string,
  discordUserId: string,
  body: Pick<DiscordInteraction, "channel_id" | "app_permissions">,
): Promise<DiscordInteractionResponse> {
  const ctx = await resolveGroupMember(guildId, discordUserId);
  if ("reply" in ctx) return ctx.reply;
  if (ctx.group.ownerId !== ctx.user.id) return ephemeral("그룹장만 알림 채널을 정할 수 있어요.");
  if (!body.channel_id) return ephemeral("채널을 확인하지 못했어요. 알림을 받을 채널에서 다시 입력해 주세요.");

  const missing = missingPermissions(body.app_permissions);
  if (missing.length > 0) {
    return ephemeral(`이 채널에서 봇 권한이 부족해요. 채널 설정 → 권한에서 봇에게 **${missing.join(", ")}** 권한을 켠 뒤 다시 입력해 주세요.`);
  }

  await prisma.group.update({ where: { id: ctx.group.id }, data: { discordChannelId: body.channel_id } });
  return {
    type: 4,
    data: {
      embeds: [
        {
          title: "🔔 이 채널로 내전 알림을 보낼게요",
          description:
            "웹에서 팀을 짜거나 결과를 입력하면 여기에 올라와요. 결과 카드에서 매너 평가도 할 수 있어요.\n-# 바꾸려면 다른 채널에서 /알림채널을 입력해 주세요",
          color: EMBED_COLOR.green,
        },
      ],
    },
  };
}

// 알림 채널을 아직 안 정한 그룹이면, 봇을 쓴 채널(모집 글, 명령어, 카드 버튼)을 알림 채널로 자동 지정(2027-01-01).
// /알림채널이 있는 줄 몰라서 내전을 하는 그룹 세 곳 모두 비어 있었고, 웹에서 끝낸 판은 [매너 평가] 버튼이 안 떴음.
// 비어 있을 때만 채워서 그룹장이 정한 채널은 안 바뀜. 봇이 글을 못 쓰는 채널은 건너뜀.
// 응답을 늦추지 않게 await 없이 부르므로 에러는 여기서 삼킴.
export async function rememberFirstChannel(body: DiscordInteraction, response: DiscordInteractionResponse): Promise<void> {
  if (!body.guild_id || !body.channel_id || !body.app_permissions) return;
  if (response.type === 1 || (response.data?.flags ?? 0) & DISCORD_EPHEMERAL_FLAG) return; // 나만 보이는 안내는 제외
  if (missingPermissions(body.app_permissions).length > 0) return;
  try {
    await prisma.group.updateMany({
      where: { discordGuildId: body.guild_id, discordChannelId: null },
      data: { discordChannelId: body.channel_id },
    });
  } catch (err) {
    logger.error("Failed to set notify channel", { message: err instanceof Error ? err.message : String(err) });
  }
}
