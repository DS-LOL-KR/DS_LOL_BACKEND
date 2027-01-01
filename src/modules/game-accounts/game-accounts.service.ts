import { Prisma } from "@prisma/client"; // 유니크 제약 위반(P2002) 같은 DB 에러 종류를 구분하기 위해 사용
import { prisma } from "../../config/prisma"; // game_accounts, games, user_game_stats 등 테이블 접근
import { AppError } from "../../lib/AppError"; // 404/403/409 등 의도된 에러를 명확하게 표현하기 위해 사용
import { isAdminEmail } from "../../middlewares/admin.middleware"; // 서비스 관리자는 남의 전적도 조회 가능
import {
  fetchChampionMasteriesByPuuid,
  fetchLeagueEntriesByPuuid,
  fetchMatchById,
  fetchMatchIdsByPuuid,
  fetchRiotAccountByPuuid,
  fetchRiotAccountByRiotId,
  fetchSummonerByPuuid,
  resolveQueueType,
  type RiotMatchParticipant,
} from "./riot.client"; // 실제 라이엇 API 호출
import { createRiotResumeQueue, type ResumeJob } from "./riotResumeQueue"; // 라이엇 한도에 걸린 계정을 나중에 이어서 받는 줄
import { getChampionNameMap } from "./championData"; // championId -> 한글 챔피언 이름
import { logger } from "../../lib/logger"; // 서버 시작 시 MMR 재계산(backfillOutdatedMmr) 결과 기록
import {
  CHAMPION_POOL_RECENT_GAMES,
  calculateInternalMmr,
  calculatePositionMmr,
  championPoolAdjustment,
  summarizePositionGames,
  type PositionGameRecord,
  recentPerformanceMmr,
  preferSoloRanked,
  SOLO_RANKED_QUEUE,
  CURRENT_MMR_VERSION,
  MIN_COUNTED_GAME_SECONDS,
} from "../../lib/mmr"; // internal_mmr 재합산 공식 + 공식 버전 (matches.service.ts와 공유)
import {
  MAX_SYNC_MATCH_COUNT,
  type CreateGameAccountInput,
  type ListMatchHistoryQuery,
  type SyncMatchHistoryInput,
  type UpdatePreferredPositionInput,
} from "./game-accounts.schema";

// 챔피언 숙련도는 화면에 몇 개 보여주는 용도라 전체(많으면 170개)를 다 저장할
// 필요가 없음 — 계정당 상위 N개만 유지.
const TOP_CHAMPION_MASTERY_COUNT = 3;

// 승패·MMR·챔피언 통계에 넣을 라이엇 매치 — 다시하기로 끝난 판은 뺌(기록 목록에는 그대로 보임)
const COUNTED_MATCH = { durationSeconds: { gte: MIN_COUNTED_GAME_SECONDS } } as const;

// 기능명세서: "게임 종목 선택" — 어떤 게임으로 내전할지 선택할 때 쓰는 목록
// API 명세서: GET /games
export async function listGames() {
  return prisma.game.findMany();
}

// API 명세서: POST /users/me/game-accounts
// 흐름: 1) gameName#tagLine으로 라이엇 계정을 조회해서 puuid를 확보
//      2) game_accounts 행 생성 (userId+gameId 조합은 unique라 중복 연결이면 에러)
export async function createGameAccount(userId: number, input: CreateGameAccountInput) {
  const riotAccount = await fetchRiotAccountByRiotId(input.gameName, input.tagLine);

  try {
    return await prisma.gameAccount.create({
      data: {
        userId,
        gameId: input.gameId,
        gameNickname: `${riotAccount.gameName}#${riotAccount.tagLine}`,
        puuid: riotAccount.puuid,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError(409, "이미 이 게임에 연결된 계정이 있습니다.");
    }
    throw err;
  }
}

// API 명세서: GET /users/me/game-accounts
export async function listMyGameAccounts(userId: number) {
  return prisma.gameAccount.findMany({
    where: { userId },
    include: { game: true, stats: true },
  });
}

// 소유권 체크 없이 계정만 찾음 — 조회 API와 아래 findOwnedGameAccountOrThrow/
// findAccessibleGameAccountOrThrow가 공통으로 씀.
async function findGameAccountOrThrow(gameAccountId: number) {
  const account = await prisma.gameAccount.findUnique({
    where: { id: gameAccountId },
    include: { game: { select: { code: true } } },
  });

  if (!account) {
    throw new AppError(404, "연결된 게임 계정을 찾을 수 없습니다.");
  }

  return account;
}

// API 명세서: DELETE /users/me/game-accounts/:id — 계정 연동 해제는 계속 본인만.
async function findOwnedGameAccountOrThrow(userId: number, gameAccountId: number) {
  const account = await findGameAccountOrThrow(gameAccountId);

  if (account.userId !== userId) {
    throw new AppError(403, "본인이 연결한 계정만 처리할 수 있습니다.");
  }

  return account;
}

// 본인 계정이거나, 계정 주인과 같은 그룹에 속한 유저만 통과. refresh/sync는 다른
// 사람 프로필에서 "지금 갱신"을 대신 눌러줄 수 있어야 해서 본인 전용으로는 못 막지만,
// 로그인만 하면 아무 계정 ID로나 라이엇 API를 반복 호출해서 우리 API 키 한도를
// 태울 수 있는 구멍이 있었음(2026-10-10) — 같은 그룹 멤버로만 좁힘.
// 조회 API(stats/match-history/champion-*)도 로그인만 하면 아무 계정 ID로나 남의
// 전적을 볼 수 있어서 같은 기준을 적용함(2026-10-27).
async function findAccessibleGameAccountOrThrow(requesterId: number, gameAccountId: number) {
  const account = await findGameAccountOrThrow(gameAccountId);
  if (account.userId === requesterId) return account;

  const sharedGroup = await prisma.groupMember.findFirst({
    where: { userId: requesterId, group: { members: { some: { userId: account.userId } } } },
    select: { id: true },
  });
  if (!sharedGroup) {
    throw new AppError(403, "본인이나 같은 그룹 멤버의 계정만 볼 수 있습니다.");
  }

  return account;
}

type Viewer = { id: number; email: string };

// 조회 전용 — 서비스 관리자는 같은 그룹이 아니어도 볼 수 있음(2026-12-30). 관리자 화면에서 가입자
// 프로필로 들어가면 MMR·전적이 전부 403으로 비어 보였음. 갱신/동기화는 라이엇 API를 쓰고 남의
// 데이터를 바꾸는 동작이라 관리자에게도 안 열고 위 기준을 그대로 씀.
async function assertCanViewGameAccount(viewer: Viewer, gameAccountId: number): Promise<void> {
  if (isAdminEmail(viewer.email)) await findGameAccountOrThrow(gameAccountId);
  else await findAccessibleGameAccountOrThrow(viewer.id, gameAccountId);
}

// 전적 갱신(performRefresh)/매치 동기화는 League-V4·Summoner-V4·Champion-Mastery-V4·
// Match-V5 등 LOL 전용 라이엇 API를 씀. 발로란트는 계정 연동(라이엇 Account-V1으로
// puuid 확보)까지만 붙여둔 상태라(2026-09-13), 이 기능들을 그대로 타면 League API에
// 발로란트 계정의 puuid로 조회를 시도해 에러가 나거나(리그 정보 없음) 빈 값이 조용히
// 저장되는 등 헷갈리는 결과가 나옴 — 명확한 안내 에러로 막아둠.
function assertLolAccount(account: { game: { code: string } }): void {
  if (account.game.code !== "LOL") {
    throw new AppError(400, "이 게임은 아직 전적 갱신/매치 동기화를 지원하지 않습니다.");
  }
}

export async function deleteGameAccount(userId: number, gameAccountId: number): Promise<void> {
  await findOwnedGameAccountOrThrow(userId, gameAccountId);

  await prisma.$transaction((tx) => purgeGameAccounts(tx, [gameAccountId]));
}

// 게임 계정과 거기 딸린 전적·숙련도·라인 기록을 지움 — 연동 해제와 회원 탈퇴가 같이 씀.
// game_accounts를 참조하는 자식 테이블을 먼저 지우지 않으면 외래키 제약(P2003)에
// 걸려서 삭제가 실패함. deleteMany는 대상이 0건이어도 에러 없이 통과함.
// (match_histories 자체는 안 지움 — 다른 계정이 같은 매치를 참조 중일 수 있어서
// 공유 데이터로 남겨두고, 이 계정의 참여 기록(match_history_participants)만 지움.)
export async function purgeGameAccounts(tx: Prisma.TransactionClient, gameAccountIds: number[]): Promise<void> {
  const where = { gameAccountId: { in: gameAccountIds } };
  await tx.matchHistoryParticipant.deleteMany({ where });
  await tx.championMastery.deleteMany({ where });
  await tx.userPositionStat.deleteMany({ where });
  await tx.userGameStat.deleteMany({ where });
  await tx.gameAccount.deleteMany({ where: { id: { in: gameAccountIds } } });
}

// 실제 갱신 로직 (소유권 체크 없이) — API 경로(refreshGameAccountStats)와
// 그룹 전체 갱신(refreshGroupGameAccounts), 밤 12시 자동 갱신(jobs/nightlyMatchSync.ts)이 공유해서 씀.
// 솔로랭크 티어(League-V4) + 소환사 레벨/아이콘(Summoner-V4) + 챔피언 숙련도
// (Champion-Mastery-V4)까지 한 번에 갱신. user_position_stats(라인별 전적)는 여기서
// 안 건드림 — 그건 match-history/sync 쪽에서 실제 매치 기록을 기반으로 계산함
// (라이엇이 "라인별 승률"을 직접 안 줌).
// internal_mmr은 계정을 처음 연동했을 때부터 라이엇 공식 티어를 반영해야 언랭/아이언과
// 챌린저가 똑같이 1000으로 시작하는 문제가 없어서, 여기서도 tiers.service.ts의 그룹
// 재선정과 같은 공식으로 매번 갱신함(2026-08-27 추가 — 그 전엔 group 재선정을 수동으로
// 눌러야만 반영돼서, 계정을 갓 연동한 사람은 실제 티어와 무관하게 계속 1000으로 보였음).
// internal_mmr을 저장된 기록(종료된 내전의 mmr_change + 동기화된 매치의
// performanceScore)과 공식 티어/매너 점수만으로 처음부터 다시 계산함(lib/mmr.ts v2).
// 이전 internal_mmr을 입력으로 쓰지 않아서 몇 번을 호출해도 같은 값이 나옴.
// 저장까지 하는 recomputeAccountMmr를 통해서만 부름.
async function rebuildInternalMmr(
  gameAccount: { id: number; userId: number; gameId: number },
  officialTier: string | null,
  mannerScore: number,
  db: Prisma.TransactionClient,
): Promise<number> {
  const [customMatchSum, riotMatches] = await Promise.all([
    db.customMatchParticipant.aggregate({
      where: { userId: gameAccount.userId, match: { gameId: gameAccount.gameId, status: "FINISHED" } },
      _sum: { mmrChange: true },
    }),
    db.matchHistoryParticipant.findMany({
      // 라인이 없는 판(칼바람 등)은 챔프를 직접 고르지 않으니 제외. 그런 판은 라인전 상대가
      // 없어서 performanceScore도 항상 null — 퍼포먼스 합에는 영향 없음.
      where: { gameAccountId: gameAccount.id, position: { not: null }, match: COUNTED_MATCH },
      select: { performanceScore: true, championId: true, match: { select: { queueType: true } } },
      orderBy: { match: { playedAt: "desc" } },
    }),
  ]);

  return calculateInternalMmr({
    officialTier,
    mannerScore,
    customMatchMmrChangeSum: customMatchSum._sum.mmrChange ?? 0,
    performanceMmrDeltaSum: recentPerformanceMmr(
      riotMatches.map((m) => ({ performanceScore: m.performanceScore, queueType: m.match.queueType })),
    ),
    // 챔프 폭은 일반 게임에서 쓴 챔프도 "쓸 줄 아는 챔프"라 큐를 가리지 않음
    championPoolAdjustment: championPoolAdjustment(
      riotMatches.slice(0, CHAMPION_POOL_RECENT_GAMES).map((m) => m.championId),
    ),
  });
}

// 계정의 매너 점수·internal_mmr·라인 MMR을 저장된 기록으로 다시 계산해서 저장함. MMR이 바뀌는 모든
// 곳(지금 갱신, 매치 동기화, 내전 결과/삭제, 매너 평가, 공식 변경)이 이 함수 하나를 씀(2026-12-22).
// 먼저 계정 행을 잠그기 때문에 같은 계정의 재계산은 한 번에 하나씩만 돎 — 예전엔 두 요청이 동시에
// 기록을 읽고 각자 계산한 값을 저장해서, 나중에 저장한 쪽이 다른 쪽 결과(평가, 내전 승패)를 덮어썼음.
// 반드시 기록을 바꾼 것과 같은 트랜잭션에서, 기록을 바꾼 "뒤에" 부를 것. 여러 계정을 한 트랜잭션에서
// 다시 계산할 땐 recomputeMmrForUsers처럼 id 순서로 불러야 서로 기다리다 멈추는 일(교착)이 없음.
export async function recomputeAccountMmr(
  gameAccountId: number,
  tx: Prisma.TransactionClient,
  // 라이엇에서 방금 받은 값(티어/레벨 등) — 같이 저장함
  riotValues: Pick<
    Prisma.UserGameStatUncheckedCreateInput,
    "officialTier" | "summonerLevel" | "profileIconId" | "refreshedAt"
  > = {},
) {
  // NO KEY UPDATE — 이 계정을 참조하는 행 추가(매치 저장 등)까지 막지는 않음
  await tx.$queryRaw`SELECT id FROM game_accounts WHERE id = ${gameAccountId} FOR NO KEY UPDATE`;
  const account = await tx.gameAccount.findUnique({ where: { id: gameAccountId }, include: { stats: true } });
  if (!account) return null; // 그 사이 연동 해제됨

  // 저장된 값이 아니라 받은 평가로 매번 계산 — 예전엔 계정 연동을 해제했다 다시 하면 평가가 남아 있어도
  // 매너 점수가 기본값(3.5)으로 돌아갔음.
  const received = await tx.userEvaluation.aggregate({
    where: { targetId: account.userId, match: { gameId: account.gameId } },
    _avg: { score: true },
  });
  const mannerScore = received._avg.score ?? DEFAULT_MANNER_SCORE;
  const officialTier =
    riotValues.officialTier !== undefined ? riotValues.officialTier : (account.stats?.officialTier ?? null);

  const values = {
    ...riotValues,
    mannerScore,
    internalMmr: await rebuildInternalMmr(account, officialTier, mannerScore, tx),
    mmrVersion: CURRENT_MMR_VERSION,
  };
  const stats = await tx.userGameStat.upsert({
    where: { gameAccountId },
    update: values,
    create: { gameAccountId, ...values },
  });
  const positionStats = await recomputePositionStats(account, stats.internalMmr, tx);
  return { stats, positionStats };
}

const DEFAULT_MANNER_SCORE = 3.5;

// 내전 참가자처럼 여러 유저의 MMR을 한 트랜잭션에서 다시 계산. 이 게임 계정이 없는 유저는 건너뜀.
export async function recomputeMmrForUsers(
  userIds: number[],
  gameId: number,
  tx: Prisma.TransactionClient,
): Promise<void> {
  const accounts = await tx.gameAccount.findMany({
    where: { gameId, userId: { in: userIds } },
    select: { id: true },
    orderBy: { id: "asc" }, // 잠그는 순서를 항상 같게 — 교착 방지
  });
  for (const { id } of accounts) await recomputeAccountMmr(id, tx);
}

const MMR_TX_TIMEOUT_MS = 20_000;

export async function performRefresh(gameAccount: { id: number; puuid: string }) {
  const gameAccountId = gameAccount.id;

  const [entries, summoner, masteries] = await Promise.all([
    fetchLeagueEntriesByPuuid(gameAccount.puuid),
    fetchSummonerByPuuid(gameAccount.puuid),
    fetchChampionMasteriesByPuuid(gameAccount.puuid),
  ]);

  const soloQueue = entries.find((entry) => entry.queueType === SOLO_RANKED_QUEUE);
  const officialTier = soloQueue ? `${soloQueue.tier} ${soloQueue.rank}` : null;
  // 티어 말고도 기록이 바뀌었을 수 있어서 매번 MMR까지 다시 계산 — 기록 재합산이라 몇 번 해도 같은 값
  const result = await prisma.$transaction(
    (tx) =>
      recomputeAccountMmr(gameAccountId, tx, {
        officialTier,
        summonerLevel: summoner.summonerLevel,
        profileIconId: summoner.profileIconId,
        refreshedAt: new Date(),
      }),
    { timeout: MMR_TX_TIMEOUT_MS },
  );
  if (!result) throw new AppError(404, "연결된 게임 계정을 찾을 수 없습니다.");

  // 상위 N개만 유지 — 예전엔 top 3였다가 이번엔 밀려난 챔피언이 테이블에 계속
  // 남아있으면 안 되므로, 매번 이 계정의 기존 기록을 전부 지우고 최신 top N으로
  // 통째로 교체함(부분 upsert가 아니라 delete + create).
  const topMasteries = [...masteries]
    .sort((a, b) => b.championPoints - a.championPoints)
    .slice(0, TOP_CHAMPION_MASTERY_COUNT);

  await prisma.$transaction([
    prisma.championMastery.deleteMany({ where: { gameAccountId } }),
    ...topMasteries.map((mastery) =>
      prisma.championMastery.create({
        data: {
          gameAccountId,
          championId: mastery.championId,
          masteryLevel: mastery.championLevel,
          masteryPoints: mastery.championPoints,
          lastPlayTime: new Date(mastery.lastPlayTime),
        },
      }),
    ),
  ]);

  return result.stats;
}

// 라이엇에서 닉네임을 바꿨으면 저장된 값도 바꿈 — 예전엔 연동할 때 한 번만 저장해서 계속 옛 닉네임이
// 보였음(2026-12-30). 표시용 값이라 실패해도 티어·MMR 갱신은 그대로 진행하고 로그만 남김.
// 그룹 전체 갱신에는 안 넣음 — 계정마다 호출이 1건 늘어 2분당 100건 한도에 걸리기 쉬워짐.
async function refreshGameNickname(account: { id: number; puuid: string; gameNickname: string }): Promise<void> {
  try {
    const { gameName, tagLine } = await fetchRiotAccountByPuuid(account.puuid);
    if (!gameName || !tagLine) return;
    const gameNickname = `${gameName}#${tagLine}`;
    if (gameNickname === account.gameNickname) return;
    // updateMany — 그 사이 연동이 해제됐어도 에러 없이 넘어감
    await prisma.gameAccount.updateMany({ where: { id: account.id }, data: { gameNickname } });
  } catch (err) {
    logger.warn("Riot nickname refresh failed", {
      gameAccountId: account.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// 이어받기 줄에서 계정 하나를 처리 — 티어를 먼저 받아야 전적이 늦어져도 팀 구성에 실력이 반영됨
async function resumeAccount(job: ResumeJob): Promise<void> {
  const account = await prisma.gameAccount.findUnique({ where: { id: job.gameAccountId } });
  if (!account) return; // 기다리는 동안 연동을 해제함
  if (!job.refreshed) {
    await performRefresh(account);
    job.refreshed = true;
  }
  await performMatchHistorySync(account, job.matchCount);
}

const resumeQueue = createRiotResumeQueue(resumeAccount);

const isRateLimited = (err: unknown): err is AppError => err instanceof AppError && err.statusCode === 429;

// 한도에 걸렸으면 줄에 세우고, 기다리면 된다는 안내로 바꿔서 던짐. 그 밖의 에러는 그대로 던짐.
// 연동 직후 티어에서 막히면 프론트가 전적 동기화를 부르지 않아서, 어느 쪽에서 막혀도 둘 다 이어서 받음.
async function resumeLaterIfRateLimited<T>(gameAccountId: number, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (!isRateLimited(err)) throw err;
    resumeQueue.add(gameAccountId, MAX_SYNC_MATCH_COUNT, err);
    throw new AppError(429, "요청이 몰려 전적을 바로 불러오지 못했습니다. 몇 분 안에 자동으로 이어서 불러옵니다.", {
      ...(err.details as object),
      queued: true,
    });
  }
}

// 재시작하면 줄이 사라지므로, 서버가 뜰 때 다 못 받은 계정을 DB에서 찾아 다시 세움 — 티어를 한 번도 못 받았거나,
// 연동한 지 하루가 안 됐는데 전적이 하나도 없는 계정. 그 밖에 덜 받은 전적은 밤 12시 자동 갱신이 채움.
export async function resumeUnfinishedAccounts(): Promise<number> {
  const unfinished = await prisma.gameAccount.findMany({
    where: {
      game: { code: "LOL" },
      OR: [
        { stats: null },
        { stats: { refreshedAt: null } },
        { createdAt: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) }, matchHistoryParticipants: { none: {} } },
      ],
    },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  for (const { id } of unfinished) resumeQueue.add(id, MAX_SYNC_MATCH_COUNT);
  if (unfinished.length > 0) logger.info("Resuming unfinished Riot accounts", { count: unfinished.length });
  return unfinished.length;
}

// 기능명세서: "전적 자동 갱신" — "사용자가 직접 갱신할 수 있게 버튼 하나 만들 계획"
// API 명세서: POST /game-accounts/:id/refresh (수동 버튼 쪽)
// 본인 계정이 아니어도 같은 그룹 멤버면 호출 가능 — 다른 사람 프로필에서도
// "지금 갱신"을 눌러줄 수 있게 함(2026-09-19, 2026-10-10에 같은 그룹으로 제한).
export async function refreshGameAccountStats(requesterId: number, gameAccountId: number) {
  const account = await findAccessibleGameAccountOrThrow(requesterId, gameAccountId);
  assertLolAccount(account);
  if (claimManualRiotCall("refresh", gameAccountId)) {
    return releaseClaimOnFailure("refresh", gameAccountId, () =>
      resumeLaterIfRateLimited(gameAccountId, async () => {
        const [stats] = await Promise.all([performRefresh(account), refreshGameNickname(account)]);
        return stats;
      }),
    );
  }
  // 쿨다운 중이면 라이엇을 안 부르고 마지막으로 받아둔 값을 그대로 돌려줌
  return prisma.userGameStat.findUnique({ where: { gameAccountId } });
}

// 개인 "지금 갱신"/매치 동기화를 같은 계정에 이 시간 안에 또 부르면 라이엇을 안 부름 —
// 연타나 스크립트로 반복 호출해서 공용 API 키 한도(2분당 100건)를 태우는 걸 막음
// (2026-12-14). 계정 기준이라 같은 그룹 멤버가 대신 눌러도 같이 막힘. 그룹 전체 갱신은
// refreshedAt 기준 5분 스킵이 따로 있어서 여기 안 걸림. 서버 한 대라 메모리로 충분.
const MANUAL_RIOT_CALL_COOLDOWN_MS = 60 * 1000;
const lastManualRiotCallAt = new Map<string, number>();

// 쿨다운이 지났으면 지금 시각을 기록하고 true(호출해도 됨), 아직이면 false.
export function claimManualRiotCall(kind: "refresh" | "sync", gameAccountId: number, now = Date.now()): boolean {
  const key = `${kind}:${gameAccountId}`;
  const last = lastManualRiotCallAt.get(key);
  if (last !== undefined && now - last < MANUAL_RIOT_CALL_COOLDOWN_MS) return false;
  lastManualRiotCallAt.set(key, now);
  return true;
}

// 실패한 호출은 쿨다운에서 빼서 바로 다시 누를 수 있게 함 — 예전엔 라이엇이 잠깐 안 돼서 실패해도 1분
// 동안 다시 눌러 봐야 예전 값만 나왔음(2026-12-22). 한도 초과(429)는 다시 불러도 또 막히니 그대로 둠.
export async function releaseClaimOnFailure<T>(
  kind: "refresh" | "sync",
  gameAccountId: number,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (!(err instanceof AppError && err.statusCode === 429)) lastManualRiotCallAt.delete(`${kind}:${gameAccountId}`);
    throw err;
  }
}

// API 명세서: PATCH /game-accounts/:id/preferred-position
// 지금까지 주라인은 무조건 "판수가 가장 많은 라인"으로만 자동 추론됐는데(예:
// 정글을 억지로 많이 돌린 사람도 정글이 주라인으로 잡힘), 유저가 직접 지정할 수
// 있게 함(2026-09-09). matches.service.ts의 resolvePreferredPosition이 이 값을
// 최우선으로 읽음 — mainPosition이 null이면 다시 자동 추론으로 돌아감.
// user_game_stats 행이 아직 없으면(계정 연동만 하고 한 번도 갱신 안 한 경우)
// upsert로 만들어줌 — 이 경우 internal_mmr 등은 기본값(1000/3.5)으로 시작.
export async function updatePreferredPosition(
  userId: number,
  gameAccountId: number,
  input: UpdatePreferredPositionInput,
) {
  await findOwnedGameAccountOrThrow(userId, gameAccountId);

  const data = {
    ...(input.mainPosition !== undefined && { mainPosition: input.mainPosition }),
    ...(input.subPosition !== undefined && { subPosition: input.subPosition }),
  };

  return prisma.userGameStat.upsert({
    where: { gameAccountId },
    update: data,
    create: { gameAccountId, ...data },
  });
}

// 그룹 전체 갱신에서 이 시간 안에 이미 갱신된 계정은 건너뜀 — 버튼을 연달아 눌러도
// 라이엇 API를 반복 호출하지 않게 하려는 기준.
const GROUP_REFRESH_SKIP_MS = 5 * 60 * 1000;
const GROUP_REFRESH_CONCURRENCY = 3;
// 그룹 전체 갱신에서 계정마다 받아올 최근 매치 수. 개인 "지금 갱신"(기본 20)보다 작게 —
// 이미 받은 매치는 상세 조회를 안 해서 평소엔 새 판 몇 개만 호출하지만, 오래 안 갱신한
// 계정이 많으면 계정당 최대 1+N건이라 2분당 100건 한도와 Cloudflare 100초 응답 제한에
// 걸리기 쉬움.
const GROUP_SYNC_MATCH_COUNT = 5;

// API 명세서: POST /groups/:id/tiers/refresh (tiers.service.ts에서 호출)
// 매일 자정에 모든 계정을 돌던 배치(syncGameAccountStats.job.ts)를 없애고, 그룹
// 안에서 버튼 하나로 그룹원 전체의 티어/MMR을 한 번에 갱신하게 바꿈(2026-09-28).
// 계정 하나가 실패해도(라이엇 API 에러 등) 나머지는 계속 진행하고, 실패 내역을
// 모아서 반환함.
// 예전엔 티어(performRefresh)만 갱신하고 매치 동기화는 안 해서, 개인 "지금 갱신"을 안
// 누른 멤버는 전적·라인 MMR·performanceScore 반영분이 그룹 전체 갱신으로는 전혀 안
// 움직였음(2026-11-02, 대부분 10-11 이후 매치가 없던 상태로 발견). 동기화를 먼저 하고
// performRefresh가 새 매치까지 포함해 internal_mmr/라인 MMR을 재합산하게 함.
export interface GroupRefreshResult {
  total: number;
  succeeded: number;
  skipped: number;
  queued: number; // 라이엇 한도에 걸려 이어받기 줄에 세운 계정 — 몇 분 안에 자동으로 받음(failed에는 안 들어감)
  failed: number;
  errors: Array<{ gameAccountId: number; message: string }>;
}

// 갱신이 끝나기 전에 다른 사람이 또 누르면 새로 돌리지 않고 진행 중인 결과를 같이 받음 — 5분 건너뛰기는
// 끝난 계정에만 걸려서, 예전엔 둘이 같이 누르면 같은 계정을 두 번씩 불러 라이엇 한도를 두 배로 썼음(2026-12-22).
const runningGroupRefreshes = new Map<number, Promise<GroupRefreshResult>>();

export function refreshGroupGameAccounts(groupId: number, gameId: number): Promise<GroupRefreshResult> {
  const running = runningGroupRefreshes.get(groupId);
  if (running) return running;
  const started = runGroupRefresh(groupId, gameId).finally(() => runningGroupRefreshes.delete(groupId));
  runningGroupRefreshes.set(groupId, started);
  return started;
}

async function runGroupRefresh(groupId: number, gameId: number): Promise<GroupRefreshResult> {
  const accounts = await prisma.gameAccount.findMany({
    where: { gameId, game: { code: "LOL" }, user: { groupMemberships: { some: { groupId } } } },
    include: { stats: { select: { refreshedAt: true } } },
  });
  const recentlyRefreshedAfter = Date.now() - GROUP_REFRESH_SKIP_MS;
  const errors: Array<{ gameAccountId: number; message: string }> = [];
  let succeeded = 0;
  let skipped = 0;

  const pending = accounts.filter((account) => {
    const isRecent = account.stats?.refreshedAt && account.stats.refreshedAt.getTime() > recentlyRefreshedAfter;
    if (isRecent) skipped += 1;
    return !isRecent;
  });

  // 한 명씩 돌면 라이엇 프록시 왕복(~2.6초) 때문에 19명에 ~55초 걸려서(2026-10-11
  // 측정) 워커 GROUP_REFRESH_CONCURRENCY개가 큐에서 하나씩 꺼내 동시에 처리함.
  // 초당 20건 한도는 riot.client.ts의 공용 제한이 지켜서 워커 사이에 따로 지연을 안 둠.
  // 2분당 100건 한도는 동시성과 무관 — 한 번 429가 나면 남은 계정은 호출해봐야 전부 429라
  // 더 꺼내지 않고 이어받기 줄에 세움. 이미 받은 매치는 다시 안 받음.
  let next = 0;
  let queued = 0;
  let rateLimited: AppError | null = null;
  const worker = async () => {
    while (next < pending.length && !rateLimited) {
      const account = pending[next++];
      try {
        await performMatchHistorySync(account, GROUP_SYNC_MATCH_COUNT);
        await performRefresh(account);
        succeeded += 1;
      } catch (err) {
        if (isRateLimited(err)) {
          rateLimited = err;
          resumeQueue.add(account.id, GROUP_SYNC_MATCH_COUNT, err);
          queued += 1;
          continue;
        }
        errors.push({
          gameAccountId: account.id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };
  await Promise.all(Array.from({ length: GROUP_REFRESH_CONCURRENCY }, worker));

  for (const account of pending.slice(next)) {
    resumeQueue.add(account.id, GROUP_SYNC_MATCH_COUNT, rateLimited);
    queued += 1;
  }

  return { total: accounts.length, succeeded, skipped, queued, failed: errors.length, errors };
}

// 같은 라인(teamPosition) 상대(다른 팀)와 KDA/분당CS/분당딜량을 비교해 -50~50
// 점수로 환산. 못 찾으면(아람 등 teamPosition 없음, 중복 포지션) null.
// 셋 중 하나가 유난히 튀어도 전체가 안 흔들리게 각 비율을 0.5~2.0으로 캡.
function calculatePerformanceScore(
  me: RiotMatchParticipant,
  opponent: RiotMatchParticipant,
  gameDurationSeconds: number,
): number {
  const minutes = Math.max(1, gameDurationSeconds / 60);
  const kda = (p: RiotMatchParticipant) => (p.kills + p.assists) / Math.max(1, p.deaths);
  const csPerMin = (p: RiotMatchParticipant) => (p.totalMinionsKilled + p.neutralMinionsKilled) / minutes;
  const dmgPerMin = (p: RiotMatchParticipant) => p.totalDamageDealtToChampions / minutes;

  const ratio = (mine: number, theirs: number) => Math.min(2, Math.max(0.5, mine / Math.max(1, theirs)));

  const avgRatio =
    (ratio(kda(me), kda(opponent)) + ratio(csPerMin(me), csPerMin(opponent)) + ratio(dmgPerMin(me), dmgPerMin(opponent))) /
    3;

  // avgRatio 1.0 = 라인 상대와 동급, 2.0 = 상대의 2배 잘함, 0.5 = 상대의 절반.
  return Math.max(-50, Math.min(50, (avgRatio - 1) * 100));
}

// 기능명세서: "라인별 티어선정"의 재료 데이터 — 실제 매치 기록을 라이엇 Match-V5에서
// 가져와 저장하고, user_position_stats(라인별 게임 수/승률)를 다시 계산함.
// API 명세서: POST /game-accounts/:id/match-history/sync
// refreshGameAccountStats와 같은 이유로 본인 또는 같은 그룹 멤버만 호출 가능.
export async function syncMatchHistory(requesterId: number, gameAccountId: number, input: SyncMatchHistoryInput) {
  const account = await findAccessibleGameAccountOrThrow(requesterId, gameAccountId);
  assertLolAccount(account);
  if (claimManualRiotCall("sync", gameAccountId)) {
    return releaseClaimOnFailure("sync", gameAccountId, () =>
      resumeLaterIfRateLimited(gameAccountId, () => performMatchHistorySync(account, input.count)),
    );
  }
  // 쿨다운 중 — 응답 모양은 그대로 두고 새로 받은 매치 0개 + 현재 라인 기록을 돌려줌
  return {
    syncedCount: 0,
    skippedCount: 0,
    positionStats: await prisma.userPositionStat.findMany({ where: { gameAccountId } }),
    throttled: true,
  };
}

// 소유권 체크 없이 실제 동기화만 하는 코어 — API 경로(syncMatchHistory, 위)와
// 내전 결과 자동 판정 배치 잡(matches 모듈) 양쪽에서 공유해서 씀.
export async function performMatchHistorySync(
  account: { id: number; gameId: number; puuid: string },
  count: number,
) {
  const gameAccountId = account.id;
  const matchIds = await fetchMatchIdsByPuuid(account.puuid, count);

  // "이미 동기화됨"은 반드시 이 game_account 기준이어야 함 — match_histories는
  // 여러 계정이 공유하는 전역 테이블이라, 다른 계정이 먼저 동기화해둔 매치라고
  // 무조건 건너뛰면 이 계정의 참여 기록(match_history_participants)이 아예
  // 안 만들어지는 버그가 생김(실제로 재현됨: 같은 puuid를 다른 game_account로
  // 다시 연결했을 때 5개가 통째로 누락됨). 그래서 "이 계정"이 이미 참여 기록을
  // 갖고 있는 매치만 걸러내고, 나머지는 match_histories 존재 여부와 무관하게
  // 상세 조회를 다시 해서 이 계정의 참여 기록을 만든다.
  const existingParticipations = await prisma.matchHistoryParticipant.findMany({
    where: { gameAccountId, match: { riotMatchId: { in: matchIds } } },
    select: { match: { select: { riotMatchId: true } } },
  });
  const existingIds = new Set(existingParticipations.map((p) => p.match.riotMatchId));
  const newMatchIds = matchIds.filter((id) => !existingIds.has(id));

  // 매치 상세는 한 판씩 순서대로 받으면 프록시 왕복(LA 경유, 호출당 0.3~0.6초)이 판 수만큼
  // 쌓여서 동시에 받음 — 초당 한도는 riot.client.ts의 공용 제한이 지킴(2026-11-02).
  // allSettled: 일부가 429 등으로 실패해도 받아온 매치는 저장하고 나서 에러를 던짐 —
  // 저장된 매치는 다음 동기화 때 다시 안 받으니 재시도하면 이어서 진행됨.
  const fetched = await Promise.allSettled(newMatchIds.map((matchId) => fetchMatchById(matchId)));
  const failures = fetched.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  // 한도 초과가 섞여 있으면 그걸 던져야 이어받기 줄에 세워짐
  const firstFailure = failures.find((r) => isRateLimited(r.reason)) ?? failures[0];

  let syncedCount = 0;
  for (const result of fetched) {
    if (result.status === "rejected") continue;
    const match = result.value;
    const participant = match.info.participants.find((p) => p.puuid === account.puuid);

    if (!participant) {
      // puuid로 매치 ID를 가져왔으니 이론상 참가자 목록에 없을 수 없지만 방어적으로 스킵.
      continue;
    }

    // 같은 라인, 다른 팀인 딱 한 명(라인전 상대)을 찾음 — 아람 등 teamPosition이
    // 없는 모드거나(빈 문자열) 중복 포지션(노멀 블라인드 등)이면 못 찾을 수 있음.
    const opponent = participant.teamPosition
      ? match.info.participants.find(
          (p) => p.teamPosition === participant.teamPosition && p.teamId !== participant.teamId,
        )
      : undefined;
    const performanceScore = opponent
      ? calculatePerformanceScore(participant, opponent, match.info.gameDuration)
      : null;

    // 이미 있으면 그대로 두고 넘어감(ON CONFLICT DO NOTHING). 같은 판을 뛴 두 명을 동시에 동기화하면
    // upsert는 둘 다 "없음"을 보고 만들다가 한쪽이 unique 에러로 중간에 멈췄음(2026-12-22).
    await prisma.matchHistory.createMany({
      data: {
        riotMatchId: match.metadata.matchId,
        gameId: account.gameId,
        queueType: resolveQueueType(match.info.queueId),
        playedAt: new Date(match.info.gameStartTimestamp),
        durationSeconds: match.info.gameDuration,
      },
      skipDuplicates: true,
    });
    const matchRow = await prisma.matchHistory.findUniqueOrThrow({
      where: { riotMatchId: match.metadata.matchId },
      select: { id: true },
    });

    const created = await prisma.matchHistoryParticipant.createMany({
      skipDuplicates: true,
      data: {
        matchId: matchRow.id,
        gameAccountId,
        championId: participant.championId,
        position: participant.teamPosition || null,
        kills: participant.kills,
        deaths: participant.deaths,
        assists: participant.assists,
        cs: participant.totalMinionsKilled + participant.neutralMinionsKilled,
        goldEarned: participant.goldEarned,
        damageDealt: participant.totalDamageDealtToChampions,
        visionScore: participant.visionScore,
        win: participant.win,
        performanceScore,
      },
    });

    syncedCount += created.count;
  }

  // 새 매치의 퍼포먼스와 챔프 폭을 internal_mmr에 반영. 예전엔 매치마다 증분을 더했는데,
  // 챔프 폭은 판 하나로 증분을 낼 수 없고 동기화가 동시에 두 번 돌면 증분이 두 번 들어가는
  // 문제도 있어서 기록 전체로 다시 계산함(2026-12-22). 새 매치가 없어도 돌림 — 지난 동기화가
  // 저장 도중 끊겼으면 저장된 판이 아직 MMR에 안 들어가 있을 수 있음.
  const result = await prisma.$transaction((tx) => recomputeAccountMmr(gameAccountId, tx), {
    timeout: MMR_TX_TIMEOUT_MS,
  });
  if (firstFailure) throw firstFailure.reason;

  return {
    syncedCount,
    skippedCount: matchIds.length - newMatchIds.length,
    positionStats: result?.positionStats ?? [],
  };
}

// match_history_participants.position은 라이엇 원본 값(TOP/JUNGLE/MIDDLE/BOTTOM/
// UTILITY)인데, 그룹 티어 필터(GET /groups/:id/tiers?position=)나 내전 팀 배정
// (assignedPosition)은 전부 우리 내부 약어(TOP/JUG/MID/ADC/SUP)를 씀 — 매핑 없이
// 그대로 저장하면 "JUNGLE"이 "JUG"랑 절대 안 맞아서 라인 필터/선호 라인 배정이
// 전부 조용히 실패함(실제로 이 상태로 있었음, 2026-08-25 발견).
const RIOT_TO_INTERNAL_POSITION: Record<string, string> = {
  TOP: "TOP",
  JUNGLE: "JUG",
  MIDDLE: "MID",
  BOTTOM: "ADC",
  UTILITY: "SUP",
};
// 내전 assigned_position은 이미 내부 표기(TOP/JUG/MID/ADC/SUP)로 저장됨
const INTERNAL_POSITIONS = new Set(Object.values(RIOT_TO_INTERNAL_POSITION));

// match_history_participants를 포지션별로 묶어서 games_played/win_rate/position_mmr을
// 다시 계산. 랭크 게임(RANKED_SOLO_5x5)이 하나라도 있으면 그 라인은 랭크 게임만
// 집계하고, 랭크 게임이 하나도 없으면 그제서야 일반 게임까지 포함 — "최대한 랭크
// 기준으로, 없으면 일반전으로" 요청 반영 (2026-08-28).
// 라인 MMR은 internal_mmr(baselineMmr)을 기준점으로 쓰므로 internal_mmr이 바뀔 때마다 같이 다시 계산해야
// 함 — recomputeAccountMmr가 항상 이어서 부름.
async function recomputePositionStats(
  gameAccount: { id: number; userId: number; gameId: number },
  baselineMmr: number,
  db: Prisma.TransactionClient,
) {
  const gameAccountId = gameAccount.id;

  // 내전 판은 user 단위로 저장돼 있어서 이 계정의 user/game으로 찾음.
  // assigned_position이 없는 판(라인 미지정)은 어느 라인에도 못 넣으니 제외.
  const [participants, customGames] = await Promise.all([
    db.matchHistoryParticipant.findMany({
      where: { gameAccountId, position: { not: null }, match: COUNTED_MATCH },
      include: { match: { select: { queueType: true } } },
    }),
    db.customMatchParticipant.findMany({
      where: {
        userId: gameAccount.userId,
        assignedPosition: { not: null },
        assignedTeam: { not: null },
        match: { gameId: gameAccount.gameId, status: "FINISHED", winningTeam: { not: null } },
      },
      select: { assignedPosition: true, assignedTeam: true, match: { select: { winningTeam: true } } },
    }),
  ]);

  type ParticipantWithMatch = (typeof participants)[number];
  const riotByPosition = new Map<string, ParticipantWithMatch[]>();
  for (const p of participants) {
    const key = RIOT_TO_INTERNAL_POSITION[p.position as string];
    if (!key) continue; // 알 수 없는 포지션 값(방어적 처리) — 집계에서 제외
    const list = riotByPosition.get(key) ?? [];
    list.push(p);
    riotByPosition.set(key, list);
  }

  // 내전에서 맡은 라인도 그 라인 기록으로 침(v5, 2026-12-06). 내전 Elo 변동은 이미
  // internal_mmr(기준점)에 들어가 있어서 모든 라인을 같이 움직이고, 여기선 맡은 라인의
  // 판수/승률만 늘려서 그 라인만 추가로 움직이게 함(같은 변동을 두 번 더하지 않음).
  // 내전은 라인전 상대 지표가 없어서 performanceScore는 null.
  const customByPosition = new Map<string, PositionGameRecord[]>();
  for (const g of customGames) {
    const key = g.assignedPosition as string;
    if (!INTERNAL_POSITIONS.has(key)) continue;
    const list = customByPosition.get(key) ?? [];
    list.push({ win: g.assignedTeam === g.match.winningTeam, performanceScore: null });
    customByPosition.set(key, list);
  }

  const positions = new Set([...riotByPosition.keys(), ...customByPosition.keys()]);
  const rows: Prisma.UserPositionStatCreateManyInput[] = [];
  for (const position of positions) {
    const allRiotGames = riotByPosition.get(position) ?? [];
    const riotGames = preferSoloRanked(allRiotGames, (p) => p.match.queueType);

    const riotRecords = riotGames.map((p) => ({ win: p.win, performanceScore: p.performanceScore }));
    const { gamesPlayed, winRate, avgPerformanceScore } = summarizePositionGames([
      ...riotRecords,
      ...(customByPosition.get(position) ?? []),
    ]);
    const positionMmr = calculatePositionMmr({ baselineMmr, gamesPlayed, winRate, avgPerformanceScore });
    // 라이엇 매치만의 기록 — 그룹별 라인 MMR은 이것에 그 그룹 내전만 더해서 계산함(v6).
    // 내전은 퍼포먼스가 없어서 평균 퍼포먼스는 위 avgPerformanceScore와 같음.
    const riotGamesPlayed = riotRecords.length;
    const riotWins = riotRecords.filter((r) => r.win).length;
    const riotPerformanceAvg = avgPerformanceScore;
    rows.push({ gameAccountId, position, gamesPlayed, winRate, positionMmr, riotGamesPlayed, riotWins, riotPerformanceAvg });
  }

  // 통째로 바꿈 — 라인마다 upsert하면 결과 입력 한 번(10명)에 왕복이 60번쯤 됐음(2026-12-22). 기록이
  // 하나도 안 남은 라인(내전 삭제로 유일한 판이 사라진 경우 등)도 이렇게 하면 같이 없어짐.
  // 계정 행을 잠근 트랜잭션 안이라 중간 상태가 보이거나 두 번 들어가지 않음.
  await db.userPositionStat.deleteMany({ where: { gameAccountId } });
  return db.userPositionStat.createManyAndReturn({ data: rows });
}

// API 명세서: GET /game-accounts/:id/match-history
export async function listMatchHistory(viewer: Viewer, gameAccountId: number, query: ListMatchHistoryQuery) {
  await assertCanViewGameAccount(viewer, gameAccountId);

  const participants = await prisma.matchHistoryParticipant.findMany({
    where: { gameAccountId, position: query.position },
    include: { match: true },
    orderBy: { match: { playedAt: "desc" } },
    take: query.limit,
  });

  const championNames = await getChampionNameMap();

  return participants.map((p) => ({
    matchId: p.match.riotMatchId,
    queueType: p.match.queueType,
    playedAt: p.match.playedAt,
    durationSeconds: p.match.durationSeconds,
    championId: p.championId,
    championName: championNames.get(p.championId) ?? null,
    position: p.position,
    kills: p.kills,
    deaths: p.deaths,
    assists: p.assists,
    cs: p.cs,
    goldEarned: p.goldEarned,
    damageDealt: p.damageDealt,
    visionScore: p.visionScore,
    win: p.win,
  }));
}

// API 명세서: GET /game-accounts/:id/champion-masteries
export async function listChampionMasteries(viewer: Viewer, gameAccountId: number, limit: number) {
  await assertCanViewGameAccount(viewer, gameAccountId);

  const masteries = await prisma.championMastery.findMany({
    where: { gameAccountId },
    orderBy: { masteryPoints: "desc" },
    take: limit,
  });

  const championNames = await getChampionNameMap();
  return masteries.map((m) => ({
    ...m,
    championName: championNames.get(m.championId) ?? null,
  }));
}

// API 명세서: GET /game-accounts/:id/champion-stats
// 새 테이블 없이, 이미 동기화해둔 match_history_participants를 championId로
// 그때그때 묶어서 계산함 — 그래서 이 값은 "평생 전적"이 아니라 "지금까지
// match-history/sync로 동기화해둔 매치 범위 안에서"의 챔피언별 승률.
export async function getChampionStats(viewer: Viewer, gameAccountId: number) {
  await assertCanViewGameAccount(viewer, gameAccountId);

  const participants = await prisma.matchHistoryParticipant.findMany({
    where: { gameAccountId, match: COUNTED_MATCH },
    select: { championId: true, win: true },
  });

  const grouped = new Map<number, { games: number; wins: number }>();
  for (const p of participants) {
    const entry = grouped.get(p.championId) ?? { games: 0, wins: 0 };
    entry.games += 1;
    if (p.win) entry.wins += 1;
    grouped.set(p.championId, entry);
  }

  const championNames = await getChampionNameMap();

  return Array.from(grouped.entries())
    .map(([championId, { games, wins }]) => ({
      championId,
      championName: championNames.get(championId) ?? null,
      gamesPlayed: games,
      wins,
      losses: games - wins,
      winRate: wins / games,
    }))
    .sort((a, b) => b.gamesPlayed - a.gamesPlayed);
}

// API 명세서: GET /game-accounts/:id/stats
export async function getGameAccountStats(viewer: Viewer, gameAccountId: number) {
  await assertCanViewGameAccount(viewer, gameAccountId);

  const [stats, positionStats] = await Promise.all([
    prisma.userGameStat.findUnique({ where: { gameAccountId } }),
    prisma.userPositionStat.findMany({ where: { gameAccountId } }),
  ]);

  return { stats, positionStats };
}

// MMR 공식(CURRENT_MMR_VERSION)이 바뀐 뒤 서버가 처음 뜰 때, 예전 버전으로 계산돼
// 있는 계정의 internal_mmr과 라인 MMR을 저장된 기록(공식 티어, 매너, 내전, 동기화된
// 매치)만으로 다시 계산함. 라이엇 API는 안 부름 — 그래서 "지금 갱신"을 안 누른
// 계정도 배포 직후 바로 새 공식으로 보임. 계정 하나가 실패해도 나머지는 계속 진행.
export async function backfillOutdatedMmr(): Promise<{ updated: number; failed: number }> {
  const outdated = await prisma.userGameStat.findMany({
    where: { mmrVersion: { lt: CURRENT_MMR_VERSION } },
    select: { gameAccountId: true },
  });

  let updated = 0;
  let failed = 0;
  for (const stat of outdated) {
    try {
      await prisma.$transaction((tx) => recomputeAccountMmr(stat.gameAccountId, tx), { timeout: MMR_TX_TIMEOUT_MS });
      updated += 1;
    } catch (err) {
      failed += 1;
      logger.error("MMR backfill failed", { gameAccountId: stat.gameAccountId, error: String(err) });
    }
  }

  if (outdated.length > 0) {
    logger.info("MMR backfill done", { version: CURRENT_MMR_VERSION, updated, failed });
  }
  return { updated, failed };
}
