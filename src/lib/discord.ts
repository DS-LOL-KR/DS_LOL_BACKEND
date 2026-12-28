import axios from "axios"; // 디스코드 REST API 호출
import { env } from "../config/env"; // DISCORD_BOT_TOKEN
import { logger } from "./logger"; // 알림 발송 실패를 조용히 삼키지 않고 로그로 남기기 위해 사용
import type { DiscordEmbed } from "./discordEmbeds"; // 알림을 임베드(카드 형태)로 보내기 위해 사용

// 봇 계정으로 채널에 새 메시지를 올리고 메시지 ID를 돌려줌. 봇 설정이 없거나 실패하면(채널 삭제, 권한 없음 등)
// 로그만 남기고 null — 알림 실패가 팀 구성/결과 입력을 실패시키면 안 됨.
export async function postBotMessage(
  channelId: string,
  message: { embeds?: DiscordEmbed[]; components?: unknown[] },
): Promise<string | null> {
  if (!env.DISCORD_BOT_TOKEN) return null;
  try {
    const { data } = await axios.post<{ id: string }>(`https://discord.com/api/v10/channels/${channelId}/messages`, message, {
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
      timeout: 10_000,
    });
    return data.id;
  } catch (err) {
    logger.error("Failed to post discord message", {
      channelId,
      status: axios.isAxiosError(err) ? err.response?.status : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
