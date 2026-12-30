// 라이엇 랭크 순서 (낮음 → 높음). MASTER 이상은 디비전이 없음.
const RANK_ORDER = [
  "IRON",
  "BRONZE",
  "SILVER",
  "GOLD",
  "PLATINUM",
  "EMERALD",
  "DIAMOND",
  "MASTER",
  "GRANDMASTER",
  "CHALLENGER",
];
const DIVISION_BONUS: Record<string, number> = { IV: 0, III: 100, II: 200, I: 300 };

// "PLATINUM II" 같은 official_tier 문자열을 internal_mmr와 같은 스케일의 점수로
// 변환. SILVER II가 정확히 1000이 되도록 맞춰서, official_tier가 없는(언랭)
// 유저의 기준값과 internal_mmr 기본값(1000)이 같은 출발선에 서게 함.
export function officialTierToScore(officialTier: string | null): number {
  if (!officialTier) return 1000;

  const [rankName, division] = officialTier.trim().toUpperCase().split(" ");
  const rankIndex = RANK_ORDER.indexOf(rankName);
  if (rankIndex === -1) return 1000;

  const divisionBonus = DIVISION_BONUS[division] ?? 300; // MASTER 이상은 디비전이 없어 최고 보너스로 취급
  return rankIndex * 400 + divisionBonus;
}

// 가중치 공식을 바꿀 때마다 이 값을 올림 — game-accounts.service.ts의 performRefresh가
// 계정의 저장된 mmr_version과 비교해서, 라이엇 티어는 그대로여도 공식이 바뀐 걸
// 감지해 재계산하는 데 씀(2026-09-07 도입). 공식은 그대로 두고 상수만 조정하는
// 변경(예: DIVISION_BONUS 값 미세조정)이면 굳이 안 올려도 되지만, 가중치 비율
// 자체가 바뀌면 반드시 올릴 것.
// v2(2026-09-28): "현재 internal_mmr에 섞기" 방식에서 "기록 전체 재합산" 방식으로 변경.
// v3(2026-11-19): 라인 MMR 공식 변경(calculatePositionMmr) — 서버 시작 시
// backfillOutdatedMmr가 v3 미만 계정의 internal_mmr/라인 MMR을 DB 기록만으로 다시 계산함.
// v4(2026-11-23): 안 해본 라인 페널티를 판수 비례로 줄이던 걸 POSITION_FAMILIAR_GAMES판에서
// 0이 되도록 변경 — v3에선 주력 라인도 대부분 전체 MMR보다 낮게 나왔음.
// v5(2026-12-06): 내전에서 맡은 라인(assigned_position)의 승패도 그 라인 기록(판수/승률)에
// 포함 — 예전엔 내전 결과가 전체 MMR로만 들어가서 모든 라인이 똑같이 움직였음.
// v6(2026-12-14): 그룹별 MMR — user_position_stats에 라이엇 매치만의 판수/승수/평균 퍼포먼스를
// 따로 저장(riot_*). 그룹 티어표·팀 구성은 이것 + 그 그룹 내전만으로 계산(groupRatings.ts).
// 계정 전체 internal_mmr 공식은 그대로이고, backfill은 새 컬럼을 채우려고 돌림.
// v7(2026-12-22): 챔프 폭 보정(championPoolAdjustment) — 원챔은 낮추고 여러 챔프를 쓰는 사람은 높임.
// v8(2026-12-22): 다시하기로 끝난 판(MIN_COUNTED_GAME_SECONDS 미만)을 승패·퍼포먼스·챔프 폭에서 제외.
// v9(2026-12-31): 전체 MMR의 퍼포먼스도 솔로랭크 우선(preferSoloRanked) — 라인 MMR만 그렇게 하고 있었고,
// 전체 MMR에는 일반·자유랭크·봇전까지 똑같은 비중으로 더해져서 일반 게임을 많이 한 사람이 크게 올라갔음.
// v10(2026-12-31): 전체 MMR의 퍼포먼스를 최근 PERFORMANCE_RECENT_GAMES판만 합산 — 저장된 판을 전부 더해서
// 판수가 많을수록 점수가 끝없이 벌어졌음(솔로랭크 33판에 +123). 매일 밤 자동 갱신이 생겨 더 빨리 쌓임.
export const CURRENT_MMR_VERSION = 10;

export const SOLO_RANKED_QUEUE = "RANKED_SOLO_5x5";

// 솔로랭크 판이 하나라도 있으면 솔로랭크만, 없으면 전부 — "최대한 랭크 기준으로, 없으면 일반전으로".
// 전체 MMR(퍼포먼스)과 라인 MMR(승률·퍼포먼스)이 같은 규칙을 쓰도록 여기 한 곳에 둠.
export function preferSoloRanked<T>(games: T[], queueTypeOf: (game: T) => string | null): T[] {
  const soloRanked = games.filter((game) => queueTypeOf(game) === SOLO_RANKED_QUEUE);
  return soloRanked.length > 0 ? soloRanked : games;
}

// 이보다 짧은 라이엇 매치는 다시하기로 보고 안 셈. 1~4분 만에 끝난 판도 라이엇은 승/패를 주고, 분당
// 지표는 거의 0끼리의 비교라 퍼포먼스가 ±50까지 튀었음(운영 데이터 라인전 1,147판 중 27판).
export const MIN_COUNTED_GAME_SECONDS = 300;

// 라이엇 공식 티어가 internal_mmr 출발점(1000)을 얼마나 끌어당기는지. 0.2면
// 챌린저(3900)는 1580, 아이언 IV(0)는 800에서 출발.
const TIER_WEIGHT = 0.2;
// 매너 평가 1점(5점 만점)당 internal_mmr 가감. 기준 3.5 → 5.0이면 +15, 1.0이면 -25.
const MANNER_MMR_PER_POINT = 10;
// performanceScore(-50~50) 한 점당 매치 하나에서 internal_mmr에 반영할 양. 0.2면
// 매치당 최대 ±10 정도만 움직여서, 내전(custom match) Elo 변동폭(K=32, 보통
// ±20~30)보다는 작게 — 실제 랭크/일반전은 "참고 자료"이고 우리 내전 결과가
// 더 크게 반영되게 하려는 의도.
const PERFORMANCE_TO_MMR_FACTOR = 0.2;
// 전체 MMR에 더하는 퍼포먼스는 최근 이만큼의 판만 — 많이 한 것 자체로는 점수가 안 벌어지고, 예전 성적은
// 새 판에 밀려나 지금 실력을 따라감. 이보다 적게 했으면 있는 판만 더하니 그만큼 조금만 움직임.
export const PERFORMANCE_RECENT_GAMES = 30;

// 매치 하나의 performanceScore가 internal_mmr에 반영되는 양.
export function performanceScoreToMmrDelta(performanceScore: number): number {
  return Math.round(performanceScore * PERFORMANCE_TO_MMR_FACTOR);
}

// 챔프 폭 보정(v7). 내전은 상대를 알고 밴하니까 원챔은 주챔이 막히면 플레가 골드 정도로
// 떨어진다는 의견을 반영함. 티어 한 단계(400점)는 internal_mmr로 400 × TIER_WEIGHT = 80점이라
// 최대 감점이 정확히 "한 티어". 많이 쓰는 것 자체가 실력은 아니라서 가점은 그 절반까지만.
const CHAMPION_POOL_MAX_PENALTY = 400 * TIER_WEIGHT;
const CHAMPION_POOL_MAX_BONUS = CHAMPION_POOL_MAX_PENALTY / 2;
// 실질 챔프 수(effectiveChampionCount) 기준: 2 이하면 최대 감점, 5면 0, 10 이상이면 최대 가점.
const CHAMPION_POOL_NARROW = 2;
const CHAMPION_POOL_NEUTRAL = 5;
const CHAMPION_POOL_WIDE = 10;
// 판수가 적으면 우연히 좁거나 넓어 보일 수 있어서, 이 판수까지는 비례해서만 반영함.
const CHAMPION_POOL_CONFIDENT_GAMES = 30;
// 챔프 폭은 최근 이만큼의 판으로만 봄 — 예전에 원챔이었어도 폭을 넓히면 점수가 따라오게.
export const CHAMPION_POOL_RECENT_GAMES = 100;

// "실질적으로 몇 챔프를 쓰는지" = 1 / Σ(챔프별 판수 비율²). 단순 챔프 개수와 달리 한두 판
// 찍먹한 챔프는 거의 안 세어짐. 한 챔프만 하면 1, 4챔프를 똑같이 하면 4, 60%가 한 챔프면
// 나머지를 아무리 다양하게 해도 3 아래.
export function effectiveChampionCount(gamesPerChampion: number[]): number {
  const total = gamesPerChampion.reduce((sum, n) => sum + n, 0);
  if (total === 0) return 0;
  return 1 / gamesPerChampion.reduce((sum, n) => sum + (n / total) ** 2, 0);
}

// championIds: 판마다 쓴 챔피언(중복 포함). -80 ~ +40.
export function championPoolAdjustment(championIds: number[]): number {
  if (championIds.length === 0) return 0;
  const games = new Map<number, number>();
  for (const id of championIds) games.set(id, (games.get(id) ?? 0) + 1);
  const count = effectiveChampionCount([...games.values()]);

  const raw =
    count < CHAMPION_POOL_NEUTRAL
      ? -CHAMPION_POOL_MAX_PENALTY *
        Math.min(1, (CHAMPION_POOL_NEUTRAL - count) / (CHAMPION_POOL_NEUTRAL - CHAMPION_POOL_NARROW))
      : CHAMPION_POOL_MAX_BONUS *
        Math.min(1, (count - CHAMPION_POOL_NEUTRAL) / (CHAMPION_POOL_WIDE - CHAMPION_POOL_NEUTRAL));
  return raw * Math.min(1, championIds.length / CHAMPION_POOL_CONFIDENT_GAMES);
}

// games는 최근 판부터(playedAt 내림차순) 넘겨야 함.
export function recentPerformanceMmr(games: { performanceScore: number | null; queueType: string | null }[]): number {
  return preferSoloRanked(games, (g) => g.queueType)
    .slice(0, PERFORMANCE_RECENT_GAMES)
    .reduce((sum, g) => sum + performanceScoreToMmrDelta(g.performanceScore ?? 0), 0);
}

export interface InternalMmrInputs {
  officialTier: string | null;
  mannerScore: number;
  // 종료된 내전들의 custom_match_participants.mmr_change 합
  customMatchMmrChangeSum: number;
  // 최근 매치들(솔로랭크 우선, PERFORMANCE_RECENT_GAMES판까지)의 performanceScoreToMmrDelta 합 — recentPerformanceMmr
  performanceMmrDeltaSum: number;
  // championPoolAdjustment 결과
  championPoolAdjustment: number;
}

// 기능명세서: "전체 티어선정" — "전적 + 티어 + 사용자 평가를 이용해 그룹 안에
// 티어를 선정함".
// v1은 `티어 20% + 현재 internal_mmr 70% + 매너 10%`로 현재 값에 다시 섞어넣는
// 구조였는데, 가중치 합이 0.9라 재계산할 때마다 값이 10%씩 깎여 `티어점수 × 2/3`로
// 수렴했음(골드 IV가 연동하자마자 1000 → 940, 매너 평가가 들어올 때마다 내전으로
// 쌓은 MMR이 계속 줄어듦). v2는 이전 internal_mmr을 입력으로 받지 않고 저장된
// 기록만으로 매번 처음부터 계산하므로, 몇 번을 다시 돌려도 결과가 같음.
export function calculateInternalMmr(inputs: InternalMmrInputs): number {
  const tierBase = 1000 + (officialTierToScore(inputs.officialTier) - 1000) * TIER_WEIGHT;
  const mannerAdjustment = (inputs.mannerScore - 3.5) * MANNER_MMR_PER_POINT;
  return Math.round(
    tierBase +
      mannerAdjustment +
      inputs.customMatchMmrChangeSum +
      inputs.performanceMmrDeltaSum +
      inputs.championPoolAdjustment,
  );
}

// 라인 MMR이 그 라인 기록을 절반 반영하게 되는 판수. 가중치 = 판수 / (판수 + 이 값)
// → 10판 50%, 30판 75%, 90판 90%.
const POSITION_PRIOR_GAMES = 10;
// 승률 1%p당 라인 MMR 4점(50% 기준 ±200). v2 이전(200)은 판수 신뢰도까지 곱해져
// 실제로는 ±40 안쪽으로만 움직여서 라인 순위가 사실상 전체 MMR 순위였음.
const POSITION_WIN_RATE_SWING = 400;
// 그 라인을 거의 안 해본 사람의 출발점을 전체 MMR보다 이만큼 낮춤. 판수가 쌓일수록
// 선형으로 줄어서 POSITION_FAMILIAR_GAMES판부터는 0 — 1판 -143, 10판 -75, 20판 이상 0.
// 이게 없으면 1~2판만 해본 라인도 "본인 평균 실력"으로 취급돼서, 전체 MMR이 높은
// 사람이 1판 0%인 라인에서도 그 라인 주력들보다 위에 올라왔음(2026-11-18 지적).
// v3은 페널티를 (1 - 가중치)만큼 남겨서 30판 -38, 90판 -15처럼 끝까지 안 사라졌고,
// 그 탓에 주력 라인 50%인 사람도 라인 MMR이 전체 MMR보다 낮게 나왔음(2026-11-23 수정).
const POSITION_UNFAMILIAR_PENALTY = 150;
const POSITION_FAMILIAR_GAMES = 20;

export interface PositionMmrInputs {
  // 이 계정의 internal_mmr — 라인 MMR은 여기서 라인 숙련도만큼 위아래로 움직임
  baselineMmr: number;
  gamesPlayed: number;
  winRate: number; // 0~1
  avgPerformanceScore: number; // 라인전 상대 대비 평균, -50~50
}

// 기능명세서: "라인별 티어선정". 그 라인 기록이 많을수록 그 라인 성적(승률 +
// 퍼포먼스)을 많이 반영하고, 적을수록 "숙련도 모름" 페널티 쪽으로 당김.
// 주력 라인에서 승률 50%·퍼포먼스 0이면 전체 MMR과 같아짐.
export function calculatePositionMmr(inputs: PositionMmrInputs): number {
  const games = Math.max(inputs.gamesPlayed, 0);
  const weight = games / (games + POSITION_PRIOR_GAMES);
  const lineSkill = (inputs.winRate - 0.5) * POSITION_WIN_RATE_SWING + inputs.avgPerformanceScore;
  const penalty = POSITION_UNFAMILIAR_PENALTY * Math.max(0, 1 - games / POSITION_FAMILIAR_GAMES);
  return Math.round(inputs.baselineMmr + weight * lineSkill - penalty);
}

// 다른 라인 기록은 있는데 이 라인은 0판일 때의 라인 MMR(전체 MMR - 150).
// user_position_stats에 행이 없다고 전체 MMR로 폴백하면, 0판 라인이 1판 해본
// 라인보다 높게 잡히는 역전이 생김(2026-11-23 수정).
export function unplayedPositionMmr(baselineMmr: number): number {
  return calculatePositionMmr({ baselineMmr, gamesPlayed: 0, winRate: 0.5, avgPerformanceScore: 0 });
}

// 라인 기록 한 판. 라이엇 매치는 performanceScore가 있고(못 구하면 null), 내전은 라인전
// 상대 지표가 없어서 항상 null — 승패만 승률/판수에 들어가고 평균 퍼포먼스에선 빠짐.
export interface PositionGameRecord {
  win: boolean;
  performanceScore: number | null;
}

// calculatePositionMmr 입력 중 기록에서 나오는 값(판수/승률/평균 퍼포먼스)을 집계.
// recomputePositionStats가 라이엇 매치 + 내전 판을 한 목록으로 합쳐서 넘김.
export function summarizePositionGames(games: PositionGameRecord[]): {
  gamesPlayed: number;
  winRate: number;
  avgPerformanceScore: number;
} {
  if (games.length === 0) return { gamesPlayed: 0, winRate: 0, avgPerformanceScore: 0 };
  const wins = games.filter((g) => g.win).length;
  const scored = games.filter((g) => g.performanceScore !== null);
  const avgPerformanceScore =
    scored.length > 0 ? scored.reduce((sum, g) => sum + (g.performanceScore ?? 0), 0) / scored.length : 0;
  return { gamesPlayed: games.length, winRate: wins / games.length, avgPerformanceScore };
}
