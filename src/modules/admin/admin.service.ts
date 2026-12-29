import { prisma } from "../../config/prisma"; // users 테이블 조회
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
