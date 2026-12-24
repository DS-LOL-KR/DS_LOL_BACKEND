import axios from "axios"; // 봇 계정으로 디스코드 메시지를 직접 고치기 위해 사용
import { prisma } from "../../config/prisma"; // custom_matches의 디스코드 카드 위치 저장/조회
import { env } from "../../config/env"; // DISCORD_BOT_TOKEN
import { logger } from "../../lib/logger"; // 카드 수정 실패(권한 없음, 메시지 삭제됨 등)를 남기기 위해 사용
import { lookupWebhookChannel } from "../../lib/discord"; // 그룹 알림 채널이 어디인지
import { EMBED_COLOR, type DiscordEmbed } from "../../lib/discordEmbeds"; // 삭제 카드 디자인
import { getMatchById, notifyGroupDiscord } from "../matches/matches.service"; // 카드에 넣을 현재 상태 + 카드가 없을 때 웹후크 알림
import { buildResultCard, buildTeamCard } from "./discordMatch.service"; // 팀/결과 카드(버튼 포함)
import { renderRecruitMessage } from "./discordRecruit.service"; // 아직 모집 중인 내전의 모집 메시지
import type { DiscordInteraction, DiscordInteractionResponse, DiscordMessageData } from "./discord.types";

// 디스코드에서 만든 내전을 웹에서 바꿨을 때 디스코드 카드도 같이 바꿈(2026-12-14).
// 예전엔 웹에서 팀을 다시 섞어도 디스코드엔 예전 팀 카드가 남아서, 사람들이 그걸 보고 [레드 승]을
// 누르면 실제로 같이 뛴 팀과 다른(DB의 새) 팀에 승패가 들어갈 수 있었음.
// 카드는 항상 "기존 메시지를 바꾸는" 방식으로 만들어져서(모집 → 팀 → 결과 → 한 판 더) 그때 받은
// 메시지 위치를 내전에 저장해두고, 웹에서 바뀌면 봇이 그 메시지를 고침. 봇이 그 채널을 볼 수 있어야
// 함(채널 보기 + 메시지 기록 보기). 수정이 실패해도 웹 동작은 그대로 성공하고 로그만 남김.

export interface DiscordMessageRef {
  channelId: string;
  messageId: string;
}

const DISCORD_API = "https://discord.com/api/v10";

// 버튼이 눌린 메시지의 위치 — 이 메시지가 응답(type 7)으로 그 내전의 카드가 됨
export function messageRefFrom(body: DiscordInteraction): DiscordMessageRef | undefined {
  const channelId = body.channel_id ?? body.message?.channel_id;
  const messageId = body.message?.id;
  return channelId && messageId ? { channelId, messageId } : undefined;
}

// 이 메시지가 지금 matchId의 카드라고 기록. [한 판 더]처럼 같은 메시지가 다른 내전의 카드가 되면
// 예전 내전에선 위치를 지움 — 안 지우면 예전 판을 웹에서 지울 때 새 판 카드가 "삭제됨"으로 바뀜.
// 기록 실패가 버튼 동작을 막으면 안 돼서 에러는 로그만.
export async function rememberMatchCard(matchId: number, ref: DiscordMessageRef | undefined): Promise<void> {
  if (!ref) return;
  try {
    await prisma.$transaction([
      prisma.customMatch.updateMany({
        where: { discordMessageId: ref.messageId, id: { not: matchId } },
        data: { discordChannelId: null, discordMessageId: null },
      }),
      prisma.customMatch.updateMany({
        where: { id: matchId },
        data: { discordChannelId: ref.channelId, discordMessageId: ref.messageId },
      }),
    ]);
  } catch (err) {
    logger.error("Failed to remember discord card", { matchId, message: err instanceof Error ? err.message : String(err) });
  }
}

// /내전모집은 명령어 응답(type 4)으로 새 메시지가 생겨서 그 자리에선 메시지 ID를 모름 — 응답을 보낸
// 뒤 인터랙션 토큰으로 그 메시지를 조회해서 기록함(토큰은 15분 유효, 봇 권한 필요 없음).
const REMEMBER_ORIGINAL_DELAY_MS = 2500;

export function rememberOriginalLater(body: DiscordInteraction, matchId: number): void {
  if (!body.application_id || !body.token) return;
  const url = `${DISCORD_API}/webhooks/${body.application_id}/${body.token}/messages/@original`;
  setTimeout(() => {
    axios
      .get<{ id: string; channel_id: string }>(url, { timeout: 10_000 })
      .then(({ data }) => rememberMatchCard(matchId, { channelId: data.channel_id, messageId: data.id }))
      .catch((err) =>
        logger.error("Failed to look up recruit message", { matchId, message: err instanceof Error ? err.message : String(err) }),
      );
  }, REMEMBER_ORIGINAL_DELAY_MS).unref();
}

// 응답 카드가 어느 내전 것인지 — 카드에 붙은 버튼 custom_id(recruit:<동작>:<id>, match:<동작>:<id>)의 id.
// [한 판 더]면 새 내전 id가 나옴. 결과 넘기기(results:)·매너 평가(rate:)·버튼 없는 카드(모집 취소)는 null.
export function matchIdShownBy(response: DiscordInteractionResponse): number | null {
  for (const row of response.data?.components ?? []) {
    if (row.type !== 1) continue;
    for (const component of row.components) {
      const m = /^(?:recruit|match):[a-z_]+:(\d+)$/.exec(component.custom_id);
      if (m) return Number(m[1]);
    }
  }
  return null;
}

// 명령어/버튼 응답이 내전 카드면 그 메시지 위치를 기록 — 버튼은 눌린 메시지가 그대로 카드가 되고(type 7),
// /내전모집은 새 메시지라 응답 후에 조회해서 기록.
export function trackCard(body: DiscordInteraction, response: DiscordInteractionResponse): void {
  const matchId = matchIdShownBy(response);
  if (matchId === null) return;
  if (body.type === 3 && response.type === 7) void rememberMatchCard(matchId, messageRefFrom(body));
  if (body.type === 2 && response.type === 4) rememberOriginalLater(body, matchId);
}

async function editCard(ref: DiscordMessageRef, data: DiscordMessageData): Promise<boolean> {
  if (!env.DISCORD_BOT_TOKEN) return false;
  try {
    await axios.patch(
      `${DISCORD_API}/channels/${ref.channelId}/messages/${ref.messageId}`,
      { content: data.content ?? null, embeds: data.embeds ?? [], components: data.components ?? [] },
      { headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }, timeout: 10_000 },
    );
    return true;
  } catch (err) {
    logger.error("Failed to edit discord card", {
      ...ref,
      status: axios.isAxiosError(err) ? err.response?.status : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

// 내전의 지금 상태대로 카드 내용을 만듦: 모집 중 → 모집 메시지, 팀 구성됨 → 팀 카드, 끝남 → 결과 카드
export async function buildCardForMatch(matchId: number): Promise<DiscordMessageData> {
  const detail = await getMatchById(matchId);
  if (detail.status === "WAITING") return (await renderRecruitMessage(matchId)) ?? {};
  if (detail.status === "MATCHED") {
    const card = buildTeamCard(detail);
    return { embeds: [card.embed], components: card.components };
  }
  const card = await buildResultCard(detail);
  return { embeds: [card.embed], components: card.components };
}

export async function getMatchCardRef(matchId: number): Promise<DiscordMessageRef | undefined> {
  const match = await prisma.customMatch.findUnique({
    where: { id: matchId },
    select: { discordChannelId: true, discordMessageId: true },
  });
  return match?.discordChannelId && match.discordMessageId
    ? { channelId: match.discordChannelId, messageId: match.discordMessageId }
    : undefined;
}

// 웹에서 만든 판은 디스코드 카드가 없어서 [매너 평가] 버튼을 볼 곳이 없었음(2026-12-24, 그때까지 끝난
// 38판이 전부 웹). 그룹이 등록한 알림 채널에 봇이 새 카드를 올리고 위치를 기억함.
// 웹후크가 연동된 서버와 다른 서버를 가리키면 버튼을 눌러도 그룹을 못 찾으니 올리지 않음.
async function postCard(matchId: number, groupId: number): Promise<boolean> {
  if (!env.DISCORD_BOT_TOKEN) return false;
  const group = await prisma.group.findUnique({
    where: { id: groupId },
    select: { discordWebhookUrl: true, discordGuildId: true },
  });
  if (!group?.discordWebhookUrl || !group.discordGuildId) return false;
  const target = await lookupWebhookChannel(group.discordWebhookUrl);
  if (!target || target.guildId !== group.discordGuildId) return false;

  const card = await buildCardForMatch(matchId);
  try {
    const { data } = await axios.post<{ id: string }>(
      `${DISCORD_API}/channels/${target.channelId}/messages`,
      { embeds: card.embeds, components: card.components },
      { headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }, timeout: 10_000 },
    );
    await rememberMatchCard(matchId, { channelId: target.channelId, messageId: data.id });
    return true;
  } catch (err) {
    logger.error("Failed to post discord card", {
      matchId,
      status: axios.isAxiosError(err) ? err.response?.status : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

// 매너 평가가 저장된 뒤 카드의 "n/m명 완료"를 갱신. 경기 직후 여러 명이 한꺼번에 평가하므로
// 잠깐 모았다가 한 번만 고침(디스코드 채널별 요청 제한).
const REFRESH_DELAY_MS = 2000;
const pendingRefresh = new Set<number>();

export function refreshCardSoon(matchId: number): void {
  if (pendingRefresh.has(matchId)) return;
  pendingRefresh.add(matchId);
  setTimeout(() => {
    pendingRefresh.delete(matchId); // 고치는 도중 들어온 평가는 다음 갱신이 맡게 먼저 지움
    void refreshCard(matchId);
  }, REFRESH_DELAY_MS).unref();
}

async function refreshCard(matchId: number): Promise<void> {
  try {
    const ref = await getMatchCardRef(matchId);
    if (ref) await editCard(ref, await buildCardForMatch(matchId));
  } catch (err) {
    logger.error("Failed to refresh discord card", { matchId, message: err instanceof Error ? err.message : String(err) });
  }
}

// 웹에서 팀 구성/수정/결과 입력 후 호출. 카드가 있으면 카드를 고치고, 없으면 postNewCard일 때(결과 입력)
// 새로 올림. 둘 다 못 했을 때만 그룹 웹후크로 알림(fallback) — 같은 채널에 두 번 가면 중복이라.
// 응답을 늦추지 않게 호출부에서 await 없이 부르므로 여기서 에러를 전부 삼킴.
export async function announceMatchChange(
  matchId: number,
  groupId: number,
  fallbackEmbed?: DiscordEmbed,
  options: { postNewCard?: boolean } = {},
): Promise<void> {
  try {
    const ref = await getMatchCardRef(matchId);
    const edited = ref ? await editCard(ref, await buildCardForMatch(matchId)) : false;
    if (edited) return;
    if (options.postNewCard && (await postCard(matchId, groupId))) return;
    if (fallbackEmbed) await notifyGroupDiscord(groupId, fallbackEmbed);
  } catch (err) {
    logger.error("Failed to announce match change", { matchId, message: err instanceof Error ? err.message : String(err) });
  }
}

// 웹에서 내전을 지운 뒤 호출 — 카드를 "삭제된 내전"으로 바꾸고 버튼을 없앰. ref는 지우기 전에 읽어둔 것.
export async function markMatchCardDeleted(matchId: number, ref: DiscordMessageRef | undefined): Promise<void> {
  if (!ref) return;
  await editCard(ref, {
    embeds: [{ title: "🗑️ 삭제된 내전이에요", description: `-# 내전 #${matchId} · 웹에서 삭제됐어요`, color: EMBED_COLOR.gray }],
    components: [],
  });
}
