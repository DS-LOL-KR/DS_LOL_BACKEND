import { z } from "zod"; // 요청 바디 검증 스키마를 정의하기 위해 사용
import { idSchema } from "../../lib/ids"; // int4 범위까지 확인하는 id 검증

// 입력칸 최대 길이. 예전엔 최소 1자만 검사해서 본문 한도(100KB) 가까운 이름도 저장돼
// 티어표·디스코드 카드가 깨질 수 있었음(2026-12-14). 운영 데이터 최대 5자.
export const GROUP_NAME_MAX = 50;
// groups.service.ts generateInviteCode: randomBytes(4) → hex 8자. 운영 데이터도 전부 8자.
const INVITE_CODE_LENGTH = 8;

// 기능명세서: "그룹생성" — 내전을 같이 할 그룹을 생성함
// API 명세서: POST /groups
export const createGroupSchema = z.object({
  name: z.string().trim().min(1).max(GROUP_NAME_MAX),
  gameId: idSchema, // ERD: groups.game_id ("이 그룹이 내전하는 게임 종목")
});

export type CreateGroupInput = z.infer<typeof createGroupSchema>;

// 기능명세서: "그룹 키" — 그룹에 들어갈 수 있게 키(초대 코드) 생성
// API 명세서: POST /groups/join
export const joinGroupSchema = z.object({
  // 공백·하이픈을 빼고 대문자로 맞춘 뒤 8자인지 검사 — "a1b2-c3d4"도 "A1B2C3D4"로 가입됨.
  // 예전엔 하이픈이면 400, 소문자면 404(코드 없음)였음(2026-12-14).
  inviteCode: z
    .string()
    .max(64) // 정리 전 원본 길이 상한 — 거대한 문자열에 replace를 돌리지 않게
    .transform((code) => code.replace(/[\s-]/g, "").toUpperCase())
    .pipe(z.string().length(INVITE_CODE_LENGTH)),
});

export type JoinGroupInput = z.infer<typeof joinGroupSchema>;

// 기능명세서: "그룹장 위임"
// API 명세서: PATCH /groups/:id/owner
export const transferOwnerSchema = z.object({
  newOwnerId: idSchema,
});

export type TransferOwnerInput = z.infer<typeof transferOwnerSchema>;

// API 명세서: PATCH /groups/:id/discord-webhook
// null을 보내면 알림 끄기(연동 해제). 빈 문자열은 굳이 허용 안 함 — 끄고 싶으면
// null로 명확하게 보내게 함.
export const updateDiscordWebhookSchema = z.object({
  webhookUrl: z.string().url().startsWith("https://discord.com/api/webhooks/").nullable(),
});

export type UpdateDiscordWebhookInput = z.infer<typeof updateDiscordWebhookSchema>;

// API 명세서: PATCH /groups/:id/discord-guild
// discordWebhookUrl(우리가 알림을 보내는 채널)과 반대 방향 연동 — 디스코드
// 슬래시 명령어(/티어표 등)가 "이 명령어를 어느 그룹에서 보낸 건지" 찾는 데 씀.
// null을 보내면 연동 해제.
export const updateDiscordGuildSchema = z.object({
  guildId: z.string().regex(/^\d{17,20}$/, "디스코드 서버 ID는 숫자 17~20자리입니다.").nullable(), // 디스코드 snowflake
});

export type UpdateDiscordGuildInput = z.infer<typeof updateDiscordGuildSchema>;
