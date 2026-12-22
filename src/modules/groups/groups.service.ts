import crypto from "node:crypto"; // 초대 코드용 랜덤 문자열 생성에 사용
import { Prisma } from "@prisma/client"; // 유니크 제약 위반(P2002) 종류를 구분하기 위해 사용
import { prisma } from "../../config/prisma"; // groups, group_members 테이블 접근
import { AppError } from "../../lib/AppError"; // 400/403/404/409 등 의도된 에러를 명확하게 표현하기 위해 사용
import { purgeMatches } from "../matches/matches.service"; // 그룹 삭제 시 그 그룹 내전과 MMR/매너 반영분을 같이 정리
import type {
  CreateGroupInput,
  JoinGroupInput,
  TransferOwnerInput,
  UpdateDiscordGuildInput,
  UpdateDiscordWebhookInput,
} from "./groups.schema"; // 각 요청 바디의 형태를 명시하기 위해 사용

// 8자리 대문자 16진수 (예: "A1B2C3D4") — 충돌 가능성은 극히 낮지만, 혹시 겹치면
// 아래에서 재시도하도록 되어있음.
function generateInviteCode(): string {
  return crypto.randomBytes(4).toString("hex").toUpperCase();
}

// 기능명세서: "그룹생성"
// API 명세서: POST /groups
// invite_code 생성 + groups 행 생성 + 생성자를 group_members에 role="OWNER"로
// 추가하는 것을 하나의 트랜잭션으로 처리. invite_code가 우연히 겹치면(P2002)
// 재시도.
export async function createGroup(ownerId: number, input: CreateGroupInput) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const inviteCode = generateInviteCode();
    try {
      return await prisma.$transaction(async (tx) => {
        const group = await tx.group.create({
          data: { name: input.name, gameId: input.gameId, ownerId, inviteCode },
        });
        await tx.groupMember.create({
          data: { groupId: group.id, userId: ownerId, role: "OWNER" },
        });
        return group;
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        continue; // invite_code 충돌 — 새 코드로 재시도
      }
      throw err;
    }
  }
  throw new AppError(500, "초대 코드 생성에 실패했습니다. 다시 시도해주세요.");
}

// 웹후크 URL은 아는 사람은 누구나 그 채널에 글을 쓸 수 있는 비밀값이라 그룹장에게만 내려줌. 예전엔
// 그룹 조회 응답에 그대로 있어서 멤버 전원이 볼 수 있었음(2026-12-22).
export function hideWebhookFromMembers<T extends { ownerId: number; discordWebhookUrl: string | null }>(
  group: T,
  viewerId: number,
): T {
  return group.ownerId === viewerId ? group : { ...group, discordWebhookUrl: null };
}

// API 명세서: GET /groups
// "내가 속한 그룹만" vs "전체 그룹" 중 명세서에 상세가 없어, group_members
// 기준으로 내가 속한 그룹만 보여주는 쪽으로 결정.
export async function listGroups(userId: number) {
  const groups = await prisma.group.findMany({
    where: { members: { some: { userId } } },
  });
  return groups.map((group) => hideWebhookFromMembers(group, userId));
}

// 기능명세서: "그룹원 목록 보기"
// API 명세서: GET /groups/:id
// 별도 "멤버 목록" 엔드포인트가 명세서에 없어서, 그룹 상세 조회에 멤버 목록을 포함시킴.
export async function getGroupById(groupId: number, viewerId: number) {
  const group = await prisma.group.findUnique({
    where: { id: groupId },
    include: {
      members: {
        include: { user: { select: { id: true, nickname: true, profileImageUrl: true } } },
      },
    },
  });

  if (!group) {
    throw new AppError(404, "그룹을 찾을 수 없습니다.");
  }

  return hideWebhookFromMembers(group, viewerId);
}

// 기능명세서: "그룹 삭제"
// API 명세서: DELETE /groups/:id
// custom_matches.group_id가 ON DELETE RESTRICT라, 내전을 한 번이라도 한 그룹은 내전을
// 먼저 안 지우면 외래키 오류(500)로 삭제가 안 됐음(2026-10-10 수정). 내전과 그 평가를
// 같이 지우고, 그 내전들로 오르내린 멤버들의 internal_mmr/매너 점수도 되돌림
// (matches.service.ts의 purgeMatches) — 전부 한 트랜잭션.
const DELETE_GROUP_TIMEOUT_MS = 30_000;

export async function deleteGroup(groupId: number): Promise<void> {
  const group = await prisma.group.findUnique({ where: { id: groupId } });
  if (!group) {
    throw new AppError(404, "그룹을 찾을 수 없습니다.");
  }

  await prisma.$transaction(
    async (tx) => {
      const matches = await tx.customMatch.findMany({ where: { groupId }, select: { id: true } });
      await purgeMatches(
        tx,
        matches.map((m) => m.id),
        group.gameId,
      );
      await tx.groupMember.deleteMany({ where: { groupId } });
      await tx.group.delete({ where: { id: groupId } });
    },
    // 내전이 많이 쌓인 그룹은 멤버 MMR 재계산까지 기본 5초를 넘길 수 있음
    { timeout: DELETE_GROUP_TIMEOUT_MS },
  );
}

// 기능명세서: "그룹장 위임" — "그룹을 만든사람은 이미 그룹장인데 넘겨주기 가능"
// API 명세서: PATCH /groups/:id/owner
export async function transferOwner(groupId: number, input: TransferOwnerInput) {
  const group = await prisma.group.findUnique({ where: { id: groupId } });
  if (!group) {
    throw new AppError(404, "그룹을 찾을 수 없습니다.");
  }
  if (input.newOwnerId === group.ownerId) {
    throw new AppError(400, "이미 그룹장입니다.");
  }

  const newOwnerMembership = await prisma.groupMember.findUnique({
    where: { groupId_userId: { groupId, userId: input.newOwnerId } },
  });
  if (!newOwnerMembership) {
    throw new AppError(404, "그룹 멤버가 아닌 유저에게는 그룹장을 위임할 수 없습니다.");
  }

  return prisma.$transaction(async (tx) => {
    // 아직 내가 그룹장일 때만 넘김 — 위임을 동시에 두 번 보내면 그룹장이 둘이 될 수 있었음(2026-12-22)
    const claimed = await tx.group.updateMany({
      where: { id: groupId, ownerId: group.ownerId },
      data: { ownerId: input.newOwnerId },
    });
    if (claimed.count === 0) throw new AppError(409, "그 사이 그룹장이 바뀌었습니다. 새로고침 후 다시 시도해 주세요.");

    // 그 사이 탈퇴했으면 P2025(404)로 전부 취소됨
    await tx.groupMember.update({
      where: { groupId_userId: { groupId, userId: input.newOwnerId } },
      data: { role: "OWNER" },
    });
    await tx.groupMember.update({
      where: { groupId_userId: { groupId, userId: group.ownerId } },
      data: { role: "MEMBER" },
    });
    return hideWebhookFromMembers(await tx.group.findUniqueOrThrow({ where: { id: groupId } }), group.ownerId);
  });
}

// API 명세서: PATCH /groups/:id/discord-webhook (그룹장 전용, requireGroupOwner
// 미들웨어가 이미 걸러줌 — 여기서는 그룹 존재 여부만 확인)
export async function updateDiscordWebhook(groupId: number, input: UpdateDiscordWebhookInput) {
  const group = await prisma.group.findUnique({ where: { id: groupId } });
  if (!group) {
    throw new AppError(404, "그룹을 찾을 수 없습니다.");
  }

  return prisma.group.update({
    where: { id: groupId },
    data: { discordWebhookUrl: input.webhookUrl },
  });
}

// API 명세서: PATCH /groups/:id/discord-guild (그룹장 전용, requireGroupOwner
// 미들웨어가 이미 걸러줌 — 여기서는 그룹 존재 여부와 중복 연동만 확인)
export async function updateDiscordGuild(groupId: number, input: UpdateDiscordGuildInput) {
  const group = await prisma.group.findUnique({ where: { id: groupId } });
  if (!group) {
    throw new AppError(404, "그룹을 찾을 수 없습니다.");
  }

  try {
    return await prisma.group.update({
      where: { id: groupId },
      data: { discordGuildId: input.guildId },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError(409, "이미 다른 그룹에 연동된 디스코드 서버입니다.");
    }
    throw err;
  }
}

// 기능명세서: "그룹 키" — 초대 코드로 그룹 참가
// API 명세서: POST /groups/join
export async function joinGroup(userId: number, input: JoinGroupInput) {
  const group = await prisma.group.findUnique({ where: { inviteCode: input.inviteCode } });
  if (!group) {
    throw new AppError(404, "유효하지 않은 초대 코드입니다.");
  }

  try {
    return await prisma.groupMember.create({
      data: { groupId: group.id, userId, role: "MEMBER" },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError(409, "이미 참가 중인 그룹입니다.");
    }
    throw err;
  }
}

// 기능명세서: "초대 링크/코드 재발급" — "모르는 사람에게 알려졌을 때 변경할 수 있게"
// API 명세서: POST /groups/:id/invite-code/refresh
export async function refreshInviteCode(groupId: number) {
  const group = await prisma.group.findUnique({ where: { id: groupId } });
  if (!group) {
    throw new AppError(404, "그룹을 찾을 수 없습니다.");
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const inviteCode = generateInviteCode();
    try {
      return await prisma.group.update({ where: { id: groupId }, data: { inviteCode } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        continue;
      }
      throw err;
    }
  }
  throw new AppError(500, "초대 코드 재발급에 실패했습니다. 다시 시도해주세요.");
}

// 역할 확인과 삭제 사이에 그룹장을 넘겨받았으면 지우지 않음 — 그룹장 없는 그룹이 생기지 않게
async function deleteMemberUnlessOwner(groupId: number, userId: number): Promise<void> {
  const deleted = await prisma.groupMember.deleteMany({ where: { groupId, userId, role: "MEMBER" } });
  if (deleted.count === 0) throw new AppError(409, "그 사이 멤버 정보가 바뀌었습니다. 새로고침 후 다시 시도해 주세요.");
}

// API 명세서: DELETE /groups/:id/members/me — 그룹 탈퇴
// 정책 결정: 그룹장은 바로 탈퇴할 수 없고, 먼저 그룹장을 위임한 뒤에 탈퇴해야 함
// (그룹장 없는 그룹이 생기는 걸 방지).
export async function leaveGroup(groupId: number, userId: number): Promise<void> {
  const membership = await prisma.groupMember.findUnique({
    where: { groupId_userId: { groupId, userId } },
  });
  if (!membership) {
    throw new AppError(404, "그룹 멤버가 아닙니다.");
  }
  if (membership.role === "OWNER") {
    throw new AppError(409, "그룹장은 먼저 그룹장 위임 후 탈퇴할 수 있습니다.");
  }

  await deleteMemberUnlessOwner(groupId, userId);
}

// 기능명세서: "그룹 추방" — "그룹 안에 있는 팀원을 추방할 수 있음"
// API 명세서: DELETE /groups/:id/members/:userId
export async function removeMember(groupId: number, targetUserId: number): Promise<void> {
  const membership = await prisma.groupMember.findUnique({
    where: { groupId_userId: { groupId, userId: targetUserId } },
  });
  if (!membership) {
    throw new AppError(404, "그룹 멤버가 아닙니다.");
  }
  if (membership.role === "OWNER") {
    throw new AppError(409, "그룹장은 추방할 수 없습니다.");
  }

  await deleteMemberUnlessOwner(groupId, targetUserId);
}
