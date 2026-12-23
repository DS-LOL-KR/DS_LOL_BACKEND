import { prisma } from "../../config/prisma"; // 탈퇴하는 유저의 데이터를 한 트랜잭션으로 정리
import { AppError } from "../../lib/AppError"; // 그룹장이라 탈퇴할 수 없을 때 409로 안내
import { deleteProfileImage } from "../../lib/storage/profileImageStorage"; // 업로드한 프로필 사진 파일 삭제
import { purgeGameAccounts } from "../game-accounts/game-accounts.service"; // 게임 계정과 전적 삭제(연동 해제와 같은 로직)

export const DELETED_USER_NICKNAME = "탈퇴한 사용자";

// 회원 탈퇴(2026-12-23). 처리방침에는 직접 탈퇴할 수 있다고 적혀 있었는데 기능이 없었음.
// API 명세서에 없음 — DELETE /users/me
// - 지움: 이메일·닉네임·사진·자기소개·디스코드 ID, 게임 계정과 전적, 그룹 가입, 받은 평가, 남긴 코멘트
// - 남김: 끝난 내전의 참가 기록("탈퇴한 사용자"로 보임)과 남긴 평가의 점수. 지우면 같이 한 사람들의
//   내전 기록이 4대5가 되고 매너 점수가 바뀜. 누구였는지는 알 수 없음.
// 이메일이 바뀌므로 같은 구글 계정으로 다시 로그인하면 새 계정으로 가입됨.
export async function deleteAccount(userId: number): Promise<void> {
  const profileImageUrl = await prisma.$transaction(async (tx) => {
    // 행을 잠가서, 확인하는 사이에 다른 그룹의 그룹장을 넘겨받는 일이 없게 함(외래키 확인이 기다림)
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { deletedAt: true, profileImageUrl: true, ownedGroups: { select: { name: true } } },
    });
    if (!user || user.deletedAt) throw new AppError(404, "사용자를 찾을 수 없습니다.");
    if (user.ownedGroups.length > 0) {
      const names = user.ownedGroups.map((g) => g.name).join(", ");
      throw new AppError(409, `그룹장인 그룹이 있어 탈퇴할 수 없습니다. 그룹장을 위임하거나 그룹을 삭제한 뒤 다시 시도해 주세요: ${names}`);
    }

    // 진행 중인 전적 동기화가 지우는 중에 새 행을 넣지 못하게 계정 행부터 잠금(MMR 재계산과 같은 id 순서)
    const accounts = await tx.$queryRaw<{ id: number }[]>`
      SELECT id FROM game_accounts WHERE user_id = ${userId} ORDER BY id FOR UPDATE`;
    await purgeGameAccounts(tx, accounts.map((a) => a.id));

    await tx.userEvaluation.deleteMany({ where: { targetId: userId } });
    await tx.userEvaluation.updateMany({ where: { evaluatorId: userId }, data: { comment: null } });
    // 아직 모집 중인 내전에서는 빠짐 — 남아 있으면 그룹 멤버가 아니라 팀 구성이 막힘
    await tx.customMatchParticipant.deleteMany({ where: { userId, match: { status: "WAITING" } } });
    await tx.groupMember.deleteMany({ where: { userId } });

    await tx.user.update({
      where: { id: userId },
      data: {
        email: `deleted-${userId}@deleted.invalid`, // unique 칸이라 비울 수 없음. .invalid는 실제로 없는 도메인
        nickname: DELETED_USER_NICKNAME,
        profileImageUrl: null,
        bio: null,
        discordUserId: null,
        deletedAt: new Date(),
      },
    });
    return user.profileImageUrl;
  });

  if (profileImageUrl) await deleteProfileImage(profileImageUrl);
}
