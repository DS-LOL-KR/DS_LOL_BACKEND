import { Prisma } from "@prisma/client"; // 같은 사람이 [참가]를 동시에 두 번 눌렀을 때(P2002)를 구분하기 위해 사용
import { prisma } from "../../config/prisma"; // groups/users/custom_matches 조회·저장
import { AppError } from "../../lib/AppError"; // 팀 구성/삭제에서 던진 의도된 에러를 디스코드 안내 메시지로 바꾸기 위해 사용
import { deleteMatch, generateTeams } from "../matches/matches.service"; // [확정] 팀 구성, [모집 취소] 삭제 — 웹과 같은 로직 재사용
import { EMBED_COLOR, fieldValue, type DiscordEmbed } from "../../lib/discordEmbeds"; // 임베드 디자인(웹후크 알림과 공용)
import { buildTeamCard } from "./discordMatch.service"; // [확정] 후 팀 카드(승리팀·다시 섞기 버튼 포함)
import { ephemeral, resolveGroupMember } from "./discordContext"; // 누른 사람 확인(연동 그룹·계정 연결·멤버십) + 본인만 보이는 안내
import { logger } from "../../lib/logger"; // 인원이 다 찼을 때 자동 팀 구성이 실패한 이유를 남기기 위해 사용
import {
  type DiscordActionRow,
  type DiscordInteractionResponse,
} from "./discord.types";

// 디스코드 /내전모집 → [참가]/[나가기]로 인원을 모으고 → 인원이 다 차면 자동으로, 덜 모였으면
// 모집한 사람이나 그룹장이 [확정]을 누르면 팀이 짜여서 같은 메시지가 팀 결과로 바뀜
// (2026-09-29, 자동 확정은 2026-12-14).
// 누른 사람은 디스코드 닉네임이 아니라 디스코드 유저 ID(users.discord_user_id)로 찾음.
// 모집 중인 참가자는 custom_match_participants에 assigned_team 없이 저장해둠.

export const MIN_RECRUIT_SIZE = 2;
export const MAX_RECRUIT_SIZE = 10;
export const DEFAULT_RECRUIT_SIZE = 10;

const RECRUIT_ACTIONS = ["join", "leave", "confirm", "cancel"] as const;
type RecruitAction = (typeof RECRUIT_ACTIONS)[number];

// 버튼 custom_id 형식: "recruit:<action>:<matchId>"
export function parseRecruitCustomId(customId: string): { action: RecruitAction; matchId: number } | null {
  const match = /^recruit:([a-z]+):(\d+)$/.exec(customId);
  if (!match || !(RECRUIT_ACTIONS as readonly string[]).includes(match[1])) return null;
  return { action: match[1] as RecruitAction, matchId: Number(match[2]) };
}


export function buildRecruitButtons(matchId: number, isFull: boolean): DiscordActionRow[] {
  return [
    {
      type: 1,
      components: [
        { type: 2, style: 1, label: "참가", emoji: { name: "🙋" }, custom_id: `recruit:join:${matchId}`, disabled: isFull },
        { type: 2, style: 2, label: "나가기", emoji: { name: "🚪" }, custom_id: `recruit:leave:${matchId}` },
        { type: 2, style: 3, label: "확정", emoji: { name: "✅" }, custom_id: `recruit:confirm:${matchId}` },
        { type: 2, style: 4, label: "모집 취소", custom_id: `recruit:cancel:${matchId}` },
      ],
    },
  ];
}

// ▰▰▰▱▱▱▱▱▱▱ — 몇 명 찼는지 한눈에
function progressBar(current: number, size: number): string {
  const filled = Math.min(current, size);
  return "▰".repeat(filled) + "▱".repeat(Math.max(size - filled, 0));
}

export interface RecruitParticipantView {
  nickname: string;
  discordUserId: string | null;
}

// 참가자 옆에 디스코드 멘션을 붙여서 그룹 닉네임과 디코 닉네임이 달라도 누가 누군지 보이게 함
// (임베드 안의 멘션은 이름으로만 보이고 알림은 안 감)
function participantLine(p: RecruitParticipantView, index: number): string {
  const mention = p.discordUserId ? ` · <@${p.discordUserId}>` : "";
  return `\`${String(index + 1).padStart(2, " ")}\` **${p.nickname}**${mention}`;
}

export function buildRecruitEmbed(
  hostNickname: string,
  participants: RecruitParticipantView[],
  size: number,
  createdAt: Date,
): DiscordEmbed {
  const isFull = participants.length >= size;
  return {
    title: isFull ? "🎮 내전 모집 · 인원 마감" : "🎮 내전 모집 중",
    description: `### ${participants.length} / ${size}명\n${progressBar(participants.length, size)}`,
    color: isFull ? EMBED_COLOR.green : EMBED_COLOR.blurple,
    fields: [{ name: "참가자", value: fieldValue(participants.map(participantLine), "아직 참가자가 없어요.") }],
    footer: {
      text: `모집 ${hostNickname} · 인원이 다 차면 자동으로 팀이 짜여요 · 덜 모여도 바로 하려면 모집한 사람이나 그룹장이 [확정]`,
    },
    timestamp: createdAt.toISOString(),
  };
}

export async function renderRecruitMessage(matchId: number): Promise<DiscordInteractionResponse["data"]> {
  const match = await prisma.customMatch.findUniqueOrThrow({
    where: { id: matchId },
    include: {
      creator: { select: { nickname: true } },
      participants: {
        include: { user: { select: { nickname: true, discordUserId: true } } },
        orderBy: { id: "asc" },
      },
    },
  });
  const size = match.recruitSize ?? DEFAULT_RECRUIT_SIZE;
  const participants = match.participants.map((p) => ({
    nickname: p.user.nickname,
    discordUserId: p.user.discordUserId,
  }));
  return {
    embeds: [buildRecruitEmbed(match.creator.nickname, participants, size, match.createdAt)],
    components: buildRecruitButtons(match.id, participants.length >= size),
  };
}

// 슬래시 명령어: /내전모집 인원:10
export async function startRecruit(
  guildId: string,
  discordUserId: string,
  size: number,
): Promise<DiscordInteractionResponse> {
  if (!Number.isInteger(size) || size < MIN_RECRUIT_SIZE || size > MAX_RECRUIT_SIZE) {
    return ephemeral(`인원은 ${MIN_RECRUIT_SIZE}~${MAX_RECRUIT_SIZE}명으로 정해 주세요.`);
  }

  const ctx = await resolveGroupMember(guildId, discordUserId);
  if ("reply" in ctx) return ctx.reply;

  // 모집한 사람은 자동으로 첫 참가자 — 안 할 거면 [나가기]를 누르면 됨.
  const match = await prisma.customMatch.create({
    data: {
      groupId: ctx.group.id,
      gameId: ctx.group.gameId,
      createdBy: ctx.user.id,
      recruitSize: size,
      participants: { create: [{ userId: ctx.user.id }] },
    },
  });

  return { type: 4, data: await renderRecruitMessage(match.id) };
}

// 모집 메시지의 버튼 클릭
// [참가] — 모집 행을 잠그고(FOR UPDATE) 상태·인원을 다시 확인한 뒤 넣음. 예전엔 잠금 없이
// 미리 읽은 인원으로만 확인해서, 9/10에서 둘이 동시에 누르면 11명이 됐음(2026-12-14).
// 잠금 안에서 센 인원이 정확해서, 자동 확정할지도 이 값으로 정함.
async function joinRecruit(
  matchId: number,
  userId: number,
  size: number,
): Promise<{ count: number } | { reply: DiscordInteractionResponse }> {
  try {
    return await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ status: string }[]>`
        SELECT status::text AS status FROM custom_matches WHERE id = ${matchId} FOR UPDATE`;
      if (rows.length === 0) return { reply: ephemeral("이미 취소됐거나 없는 모집이에요.") };
      if (rows[0].status !== "WAITING") return { reply: ephemeral("이미 팀이 확정된 모집이에요.") };

      const current = await tx.customMatchParticipant.count({ where: { matchId } });
      if (current >= size) return { reply: ephemeral("인원이 다 찼어요.") };

      await tx.customMatchParticipant.create({ data: { matchId, userId } });
      return { count: current + 1 };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return { reply: ephemeral("이미 참가했어요.") };
    }
    throw err;
  }
}

// [나가기] — 참가와 같은 행 잠금 안에서 아직 모집 중인지 다시 확인. 예전엔 잠금 없이 지워서, 팀이 막
// 확정된 순간에 누르면 확정된 팀에서 한 명이 빠졌음(2026-12-22).
async function leaveRecruit(matchId: number, userId: number): Promise<DiscordInteractionResponse | null> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM custom_matches WHERE id = ${matchId} FOR UPDATE`;
    if (rows.length === 0) return ephemeral("이미 취소됐거나 없는 모집이에요.");
    if (rows[0].status !== "WAITING") return ephemeral("이미 팀이 확정돼서 나갈 수 없어요.");
    await tx.customMatchParticipant.deleteMany({ where: { matchId, userId } });
    return null;
  });
}

// 인원이 다 차면 [확정] 없이 바로 팀을 짬(2026-12-14 요청) — 모집 메시지가 그대로 팀 카드로
// 바뀜. 팀 구성이 실패하면(그 사이 그룹을 나간 참가자 등) 마감된 모집 메시지를 그대로 두고
// null을 반환 — 모집한 사람이 [확정]을 눌러 다시 시도하면 이유가 안내됨.
async function autoConfirmRecruit(matchId: number): Promise<DiscordInteractionResponse | null> {
  const participants = await prisma.customMatchParticipant.findMany({
    where: { matchId },
    select: { userId: true },
  });
  try {
    const detail = await generateTeams(
      matchId,
      { participantUserIds: participants.map((p) => p.userId) },
      { notifyDiscord: false, currentParticipantsOnly: true },
    );
    const card = buildTeamCard(detail);
    return { type: 7, data: { embeds: [card.embed], components: card.components } };
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    logger.error("Recruit auto-confirm failed", { matchId, message: err.message });
    return null;
  }
}

export async function handleRecruitButton(
  guildId: string,
  discordUserId: string,
  customId: string,
): Promise<DiscordInteractionResponse> {
  const parsed = parseRecruitCustomId(customId);
  if (!parsed) return ephemeral("알 수 없는 버튼이에요.");

  const ctx = await resolveGroupMember(guildId, discordUserId);
  if ("reply" in ctx) return ctx.reply;
  const { group, user } = ctx;

  const match = await prisma.customMatch.findUnique({
    where: { id: parsed.matchId },
    include: { participants: true },
  });
  if (!match || match.groupId !== group.id) return ephemeral("이미 취소됐거나 없는 모집이에요.");
  if (match.status !== "WAITING") return ephemeral("이미 팀이 확정된 모집이에요.");

  const size = match.recruitSize ?? DEFAULT_RECRUIT_SIZE;
  const hasJoined = match.participants.some((p) => p.userId === user.id);
  const canManage = match.createdBy === user.id || group.ownerId === user.id;

  try {
    switch (parsed.action) {
      case "join": {
        if (hasJoined) return ephemeral("이미 참가했어요.");
        const joined = await joinRecruit(match.id, user.id, size);
        if ("reply" in joined) return joined.reply;
        // 마지막 자리를 채운 사람의 클릭에서만 자동 확정 — 행 잠금 안에서 센 인원이라
        // 동시에 눌러도 한 번만 팀이 짜임
        if (joined.count >= size) {
          const teamCard = await autoConfirmRecruit(match.id);
          if (teamCard) return teamCard;
        }
        return { type: 7, data: await renderRecruitMessage(match.id) };
      }

      case "leave": {
        if (!hasJoined) return ephemeral("참가하지 않았어요.");
        const failed = await leaveRecruit(match.id, user.id);
        if (failed) return failed;
        return { type: 7, data: await renderRecruitMessage(match.id) };
      }

      case "confirm": {
        if (!canManage) return ephemeral("모집한 사람이나 그룹장만 확정할 수 있어요.");
        if (match.participants.length < MIN_RECRUIT_SIZE) {
          return ephemeral(`최소 ${MIN_RECRUIT_SIZE}명이 있어야 팀을 짤 수 있어요.`);
        }

        const detail = await generateTeams(
          match.id,
          { participantUserIds: match.participants.map((p) => p.userId) },
          { notifyDiscord: false, currentParticipantsOnly: true },
        );
        // 팀 카드에 [레드 승] [블루 승] [다시 섞기] 버튼을 붙여서 결과까지 디스코드에서 입력하게 함
        const card = buildTeamCard(detail);
        return { type: 7, data: { embeds: [card.embed], components: card.components } };
      }

      case "cancel": {
        if (!canManage) return ephemeral("모집한 사람이나 그룹장만 모집을 취소할 수 있어요.");
        await deleteMatch(match.id, user.id);
        return {
          type: 7,
          data: {
            embeds: [
              {
                title: "❌ 내전 모집이 취소됐어요",
                description: `-# ${user.nickname}님이 모집을 취소했어요.`,
                color: EMBED_COLOR.gray,
              },
            ],
            components: [],
          },
        };
      }
    }
  } catch (err) {
    // 팀 구성/삭제 쪽에서 던진 의도된 에러(예: 그 사이 그룹을 나간 참가자)는 안내로 보여줌
    if (err instanceof AppError) return ephemeral(err.message);
    throw err;
  }
}
