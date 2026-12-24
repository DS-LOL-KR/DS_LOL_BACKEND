import axios from "axios"; // 디스코드 웹후크는 그냥 평범한 HTTPS POST라 axios로 충분함
import { logger } from "./logger"; // 알림 발송 실패를 조용히 삼키지 않고 로그로 남기기 위해 사용
import type { DiscordEmbed } from "./discordEmbeds"; // 알림을 임베드(카드 형태)로 보내기 위해 사용

// 웹후크 URL이 가리키는 채널과 서버를 조회(2026-12-24) — 봇이 같은 채널에 버튼 달린 카드를 올릴 때 씀
// (직접 만든 웹후크로 보낸 메시지에는 버튼을 못 붙임). 웹후크가 삭제됐거나 조회가 안 되면 null.
export async function lookupWebhookChannel(webhookUrl: string): Promise<{ channelId: string; guildId: string } | null> {
  try {
    const { data } = await axios.get<{ channel_id?: string; guild_id?: string }>(webhookUrl, { timeout: 5000 });
    return data.channel_id && data.guild_id ? { channelId: data.channel_id, guildId: data.guild_id } : null;
  } catch (err) {
    logger.error("Discord webhook lookup failed", { message: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

// 디스코드 "수신 웹후크"(채널 설정 > 연동 > 웹후크)로 메시지를 보냄. 봇 등록/
// OAuth 없이 그 채널 전용 URL에 POST 한 번이면 끝 — 대신 완전히 단방향(응답을
// 안 읽음)이라 우리 쪽에서 "누가 읽었는지" 같은 건 알 수 없음.
// 실패해도(URL이 잘못됐거나, 디스코드가 잠깐 안 되거나) 호출부의 실제 기능
// (팀 구성/내전 종료 등)을 절대 실패시키면 안 되므로 항상 조용히 무시함.
export async function sendDiscordNotification(webhookUrl: string, embed: DiscordEmbed): Promise<void> {
  try {
    await axios.post(webhookUrl, { embeds: [embed] }, { timeout: 5000 });
  } catch (err) {
    logger.error("Discord webhook notification failed", {
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
