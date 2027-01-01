import { prisma } from "../../config/prisma"; // users 테이블 조회
import { AppError } from "../../lib/AppError"; // 없는 그룹은 404
import type { ListUsersQuery } from "./admin.schema"; // 페이지 조건

// 최근 가입한 순서의 가입자 목록. 탈퇴한 사람은 뺌. 이메일은 개인정보라 관리자에게도 안 내려줌.
export async function listUsers({ limit, before }: ListUsersQuery) {
  const [total, users] = await Promise.all([
    prisma.user.count({ where: { deletedAt: null } }),
    prisma.user.findMany({
      where: { deletedAt: null, ...(before && { id: { lt: before } }) },
      orderBy: { id: "desc" },
      take: limit,
      select: {
        id: true,
        nickname: true,
        profileImageUrl: true,
        createdAt: true,
        discordUserId: true,
        groupMemberships: { select: { group: { select: { id: true, name: true } } } },
        _count: { select: { gameAccounts: true, matchParticipations: true } },
      },
    }),
  ]);

  return {
    total,
    users: users.map(({ discordUserId, groupMemberships, _count, ...user }) => ({
      ...user,
      discordLinked: discordUserId !== null,
      groups: groupMemberships.map((m) => m.group),
      gameAccountCount: _count.gameAccounts,
      matchCount: _count.matchParticipations,
    })),
  };
}

// 내가 속하지 않은 그룹의 그룹원 목록. 초대 코드와 디스코드 서버·채널 ID는 보는 데 필요 없어서 안 내려줌.
export async function getGroup(groupId: number) {
  const group = await prisma.group.findUnique({
    where: { id: groupId },
    select: {
      id: true,
      name: true,
      createdAt: true,
      _count: { select: { matches: true } },
      members: {
        orderBy: [{ role: "asc" }, { joinedAt: "asc" }], // 그룹장 먼저, 그다음 들어온 순서
        select: {
          role: true,
          joinedAt: true,
          user: {
            select: { id: true, nickname: true, profileImageUrl: true, _count: { select: { gameAccounts: true } } },
          },
        },
      },
    },
  });
  if (!group) throw new AppError(404, "그룹을 찾을 수 없습니다.");

  const { _count, members, ...rest } = group;
  return {
    ...rest,
    matchCount: _count.matches,
    members: members.map(({ user: { _count: userCount, ...user }, role, joinedAt }) => ({
      ...user,
      role,
      joinedAt,
      gameAccountCount: userCount.gameAccounts,
    })),
  };
}
