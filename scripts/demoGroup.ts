// 라이엇 API 키 심사용 데모 그룹에 예시 멤버 10명과 예시 기록을 넣거나 지우는 수동 스크립트.
//   npx tsx scripts/demoGroup.ts create <초대코드> [그룹 이름]
//   npx tsx scripts/demoGroup.ts remove <초대코드> [되돌릴 그룹 이름]
// 심사하는 사람은 혼자 들어오므로, 5:5를 바로 짜 볼 수 있게 예시 멤버만으로 10명을 채움.
// 예시 데이터라는 표시: 이메일 @demo.invalid(로그인 불가), 닉네임 "Demo Player n", puuid/매치 ID DEMO-.
import { prisma } from "../src/config/prisma";
import { recomputeAccountMmr } from "../src/modules/game-accounts/game-accounts.service";
import { createMatch, finishMatch, generateTeams, purgeMatches } from "../src/modules/matches/matches.service";

const EMAIL_DOMAIN = "@demo.invalid";
const RIOT_MATCH_PREFIX = "DEMO-";
const TX = { timeout: 60_000 };
const DAY = 86_400_000;

// 그룹 전체 갱신은 최근 5분 안에 갱신된 계정을 건너뜀 — 먼 미래로 두면 가짜 puuid로 라이엇을 부르지 않음
const NEVER_REFRESH = new Date("2099-01-01T00:00:00Z");

const LINES = [
  { riot: "TOP", own: "TOP", champions: [86, 122, 54, 58, 114, 164] },
  { riot: "JUNGLE", own: "JUG", champions: [64, 254, 59, 104, 11, 113] },
  { riot: "MIDDLE", own: "MID", champions: [103, 61, 99, 134, 238, 112] },
  { riot: "BOTTOM", own: "ADC", champions: [222, 51, 22, 81, 145, 202] },
  { riot: "UTILITY", own: "SUP", champions: [412, 89, 117, 25, 111, 350] },
] as const;

// 1~5번이 한 라인씩, 6~10번이 그 상대
const TIERS = [
  "DIAMOND IV", "EMERALD II", "PLATINUM I", "GOLD I", "PLATINUM IV",
  "EMERALD IV", "PLATINUM II", "GOLD II", "EMERALD III", "SILVER I",
];

// 라인마다 앞 사람(1~5번)이 20판 중 이기는 판수. 난수에 맡기면 승률이 17%·83%처럼 극단적으로 나왔음
const FIRST_WINS = [12, 9, 11, 9, 10];

// 몇 번을 만들어도 같은 데이터가 나오게 하는 난수(mulberry32)
function seededRandom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

async function findGroup(inviteCode: string) {
  const group = await prisma.group.findUnique({ where: { inviteCode }, include: { game: true, members: true } });
  if (!group) throw new Error(`초대 코드가 ${inviteCode}인 그룹이 없습니다.`);
  if (group.game.code !== "LOL") throw new Error("LOL 그룹이 아닙니다.");
  return group;
}

const findDemoUsers = () =>
  prisma.user.findMany({ where: { email: { endsWith: EMAIL_DOMAIN } }, include: { gameAccounts: true } });

async function create(inviteCode: string, name: string): Promise<void> {
  const group = await findGroup(inviteCode);
  if ((await findDemoUsers()).length > 0) throw new Error("예시 멤버가 이미 있습니다. 먼저 remove로 지우세요.");
  // 실제로 쓰는 그룹의 코드를 잘못 넣었을 때 예시 멤버가 섞이지 않게 막음
  if (group.members.length > 1) throw new Error(`"${group.name}"에는 이미 ${group.members.length}명이 있습니다.`);

  const random = seededRandom(20261230);
  const between = (min: number, max: number) => Math.round(min + random() * (max - min));
  const now = Date.now();

  const userIds = await prisma.$transaction(async (tx) => {
    const players: { userId: number; accountId: number }[] = [];
    for (let i = 0; i < TIERS.length; i++) {
      const user = await tx.user.create({
        data: {
          email: `demo-${i + 1}${EMAIL_DOMAIN}`,
          nickname: `Demo Player ${i + 1}`,
          bio: "Sample data for review",
          groupMemberships: { create: { groupId: group.id } },
          gameAccounts: {
            create: {
              gameId: group.gameId,
              gameNickname: `Demo Player ${i + 1}#DEMO`,
              puuid: `${RIOT_MATCH_PREFIX}PUUID-${i + 1}`,
              stats: {
                create: {
                  officialTier: TIERS[i],
                  mainPosition: LINES[i % 5].own,
                  subPosition: LINES[(i + 1) % 5].own,
                  summonerLevel: between(80, 420),
                  profileIconId: between(1, 28),
                  refreshedAt: NEVER_REFRESH,
                },
              },
              championMasteries: {
                create: LINES[i % 5].champions.slice(0, 3).map((championId, rank) => ({
                  championId,
                  masteryLevel: 10 - rank * 2,
                  masteryPoints: between(60_000, 120_000) - rank * 20_000,
                  lastPlayTime: new Date(now - (rank + 1) * DAY),
                })),
              },
            },
          },
        },
        include: { gameAccounts: true },
      });
      players.push({ userId: user.id, accountId: user.gameAccounts[0].id });
    }

    // 예시 경기 20판 — 매판 라인마다 두 사람이 맞붙음
    for (let game = 1; game <= 20; game++) {
      const duration = between(1_320, 2_280);
      const participants = LINES.flatMap((line, lane) => {
        const firstWon = (game * 7 + lane * 3) % 20 < FIRST_WINS[lane];
        const edge = between(-20, 20); // 라인전 상대와의 차이라 서로 부호가 반대
        return [lane, lane + 5].map((index, side) => {
          const win = side === 0 ? firstWon : !firstWon;
          const support = line.own === "SUP";
          return {
            gameAccountId: players[index].accountId,
            championId: line.champions[between(0, line.champions.length - 1)],
            position: line.riot,
            kills: between(support ? 0 : 2, support ? 4 : win ? 12 : 7),
            deaths: between(1, win ? 6 : 9),
            assists: between(support ? 8 : 2, support ? 22 : 11),
            cs: support ? between(20, 50) : Math.round((duration / 60) * between(5, 8)),
            goldEarned: between(support ? 7_000 : 9_500, support ? 10_000 : 16_000),
            damageDealt: between(support ? 5_000 : 12_000, support ? 14_000 : 32_000),
            visionScore: between(support ? 50 : 12, support ? 90 : 35),
            win,
            performanceScore: side === 0 ? edge : -edge,
          };
        });
      });
      await tx.matchHistory.create({
        data: {
          riotMatchId: `${RIOT_MATCH_PREFIX}${game}`,
          gameId: group.gameId,
          queueType: "RANKED_SOLO_5x5",
          playedAt: new Date(now - (21 - game) * DAY),
          durationSeconds: duration,
          participants: { create: participants },
        },
      });
    }

    // 점수를 직접 적지 않고 서비스와 같은 계산으로 만듦 — 결과를 입력해 다시 계산해도 값이 튀지 않음
    for (const { accountId } of players) await recomputeAccountMmr(accountId, tx);
    await tx.group.update({ where: { id: group.id }, data: { name } });
    return players.map((p) => p.userId);
  }, TX);

  // 끝난 내전 3판도 실제 화면과 같은 함수로 만듦(알림은 컨트롤러에서 보내므로 여기선 안 나감)
  for (const [i, winningTeam] of (["TEAM_A", "TEAM_B", "TEAM_B"] as const).entries()) {
    const match = await createMatch(group.id, userIds[0], {});
    await prisma.customMatch.update({ where: { id: match.id }, data: { createdAt: new Date(now - (3 - i) * DAY) } });
    await generateTeams(match.id, { participantUserIds: userIds });
    await finishMatch(match.id, { winningTeam });
  }
  console.log(`"${group.name}"(id ${group.id}) → "${name}": 예시 멤버 ${userIds.length}명, 경기 20판, 내전 3판을 넣었습니다.`);
}

async function remove(inviteCode: string, name?: string): Promise<void> {
  const group = await findGroup(inviteCode);
  const users = await findDemoUsers();
  const userIds = users.map((u) => u.id);
  if (userIds.length === 0) throw new Error("지울 예시 멤버가 없습니다.");

  // 심사하는 사람이 예시 멤버로 만든 내전까지 포함
  const matches = await prisma.customMatch.findMany({
    where: { OR: [{ createdBy: { in: userIds } }, { participants: { some: { userId: { in: userIds } } } }] },
    select: { id: true, groupId: true },
  });
  if (matches.some((m) => m.groupId !== group.id)) throw new Error("예시 멤버가 다른 그룹의 내전에 있습니다. 확인이 필요합니다.");

  await prisma.$transaction(async (tx) => {
    await purgeMatches(tx, matches.map((m) => m.id), group.gameId);
    const account = { gameAccount: { userId: { in: userIds } } };
    await tx.matchHistoryParticipant.deleteMany({ where: account });
    await tx.matchHistory.deleteMany({ where: { riotMatchId: { startsWith: RIOT_MATCH_PREFIX } } });
    await tx.championMastery.deleteMany({ where: account });
    await tx.userPositionStat.deleteMany({ where: account });
    await tx.userGameStat.deleteMany({ where: account });
    await tx.gameAccount.deleteMany({ where: { userId: { in: userIds } } });
    await tx.groupMember.deleteMany({ where: { userId: { in: userIds } } });
    await tx.user.deleteMany({ where: { id: { in: userIds } } });
    if (name) await tx.group.update({ where: { id: group.id }, data: { name } });
  }, TX);
  console.log(`예시 멤버 ${userIds.length}명과 내전 ${matches.length}판을 지웠습니다.`);
}

async function main(): Promise<void> {
  const [command, inviteCode, name] = process.argv.slice(2);
  if (!inviteCode || (command !== "create" && command !== "remove")) {
    throw new Error("사용법: demoGroup.ts create|remove <초대코드> [그룹 이름]");
  }
  const url = new URL(process.env.DATABASE_URL ?? "");
  console.log(`DB: ${url.host}${url.pathname}`);
  if (command === "create") await create(inviteCode, name ?? "DS_LOL Demo");
  else await remove(inviteCode, name);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
