import axios from "axios"; // 라이엇 API에 HTTP 요청을 보내기 위해 사용
import { env } from "../../config/env"; // RIOT_API_KEY, RIOT_REGION
import { AppError } from "../../lib/AppError"; // 라이엇 API 에러를 상태코드별 의도된 에러로 바꾸기 위해 사용
import { logger } from "../../lib/logger"; // API 키 만료처럼 우리 쪽 설정 문제를 로그로 남기기 위해 사용
import { useRiotProxy } from "../../lib/riotProxy"; // 학교 웹필터 우회용 프록시(설정돼 있을 때만)

// League-V4/Summoner-V4 등은 "플랫폼 라우팅"(kr, na1, euw1...)을 쓰고,
// Account-V1(라이엇ID 조회)은 더 넓은 "지역 라우팅"(asia, americas, europe)을 씀.
// .env엔 RIOT_REGION(플랫폼 라우팅) 하나만 있으므로 여기서 지역 라우팅으로 변환.
const PLATFORM_TO_REGIONAL: Record<string, "asia" | "americas" | "europe"> = {
  kr: "asia",
  jp1: "asia",
  na1: "americas",
  br1: "americas",
  la1: "americas",
  la2: "americas",
  oc1: "americas",
  euw1: "europe",
  eun1: "europe",
  tr1: "europe",
  ru: "europe",
};

const platformRouting = env.RIOT_REGION;
const regionalRouting = PLATFORM_TO_REGIONAL[env.RIOT_REGION] ?? "asia";

// 모든 라이엇 API 호출에 공통으로 필요한 API 키 헤더를 미리 박아둔 axios 인스턴스.
// timeout이 없으면 라이엇 쪽이 응답을 안 줄 때 요청이 무한정 매달려 있음.
const riotHttp = axios.create({
  headers: { "X-Riot-Token": env.RIOT_API_KEY },
  timeout: 10_000,
});
useRiotProxy(riotHttp);

// Development Key 초당 20건 한도를 모든 라이엇 호출에 걸쳐 지키는 공용 제한 — 예전엔
// 호출부마다 sleep(60), 워커마다 500ms 지연을 둬서 맞췄는데, 그러면 매치 상세를 동시에
// 받을 수가 없었음(프록시가 LA 경유라 호출당 0.3~0.6초, 2026-11-02 측정). 최근 1초 안에
// 시작한 요청이 이만큼이면 자리가 날 때까지 기다림. 요청 시작 시각과 라이엇 도착 시각이
// 조금씩 어긋나서 20이 아니라 여유를 둠. 2분당 100건 한도는 아래 claimLongWindow가 봄.
const RIOT_MAX_REQUESTS_PER_SECOND = 18;
const recentRequestStartTimes: number[] = [];

export async function waitForRiotRateLimit(): Promise<void> {
  for (;;) {
    const now = Date.now();
    while (recentRequestStartTimes.length > 0 && now - recentRequestStartTimes[0] >= 1000) {
      recentRequestStartTimes.shift();
    }
    if (recentRequestStartTimes.length < RIOT_MAX_REQUESTS_PER_SECOND) {
      recentRequestStartTimes.push(now);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 - (now - recentRequestStartTimes[0])));
  }
}

// 2분당 100건 한도 — 연동 한 번에 매치가 최대 21건이라 서너 명이면 한도가 찼고, 그 뒤 사람은 계정 조회부터 막혀
// 연동 자체가 안 됐음(2027-01-02). 그래서 매치 조회는 한도의 80%까지만 쓰고, 나머지는 계정·티어 조회 몫으로 남김.
// 매치 몫을 다 쓰면 라이엇을 부르지 않고 바로 429를 던짐 → 호출한 쪽이 이어받기 줄(riotResumeQueue)에 세움.
// 한도는 라이엇 서버 주소(kr/asia)마다 따로라 주소별로 셈. 값은 응답 헤더로 알아내서 정식 키로 바꿔도 안 고쳐도 됨.
const MATCH_SHARE = 0.8;
// 다시 부르라고 알려줄 시각은 한 계정이 통째로(목록 1 + 매치 20) 들어갈 자리가 날 때 — 한 자리만 나자마자 부르면
// 매치 목록만 받고 또 막히기를 반복함.
const ROOM_FOR_ONE_ACCOUNT = 21;
let longWindow = { limit: 100, ms: 120_000 };
const longWindowCalls = new Map<string, number[]>();

export function claimLongWindow(url: string, now = Date.now()): void {
  const { host, pathname } = new URL(url);
  const calls = (longWindowCalls.get(host) ?? []).filter((at) => now - at < longWindow.ms);
  longWindowCalls.set(host, calls);
  const matchLimit = Math.floor(longWindow.limit * MATCH_SHARE);
  if (pathname.startsWith("/lol/match/") && calls.length >= matchLimit) {
    const lastToExpire = Math.min(calls.length - 1, calls.length - matchLimit + ROOM_FOR_ONE_ACCOUNT - 1);
    const freeAt = calls[lastToExpire] + longWindow.ms;
    throw new AppError(429, "라이엇 API 요청 한도를 넘었습니다. 잠시 후 다시 시도해 주세요.", {
      retryAfterSeconds: Math.ceil((freeAt - now) / 1000),
    });
  }
  calls.push(now);
}

// "20:1,100:120"(횟수:초) 중 가장 긴 구간
export function learnLongWindow(header: unknown): void {
  if (typeof header !== "string") return;
  const windows = header.split(",").map((part) => part.split(":").map(Number));
  const [limit, seconds] = windows.reduce((a, b) => (b[1] > a[1] ? b : a));
  if (limit > 0 && seconds > 0) longWindow = { limit, ms: seconds * 1000 };
}

riotHttp.interceptors.request.use(async (config) => {
  claimLongWindow(config.url ?? "");
  await waitForRiotRateLimit();
  return config;
});

// 라이엇 API 에러를 그대로 던지면 error.middleware.ts에서 전부 500 "Internal Server
// Error"가 돼서, 프론트가 "닉네임#태그 오타"와 "잠시 후 재시도"를 구분할 수 없었음
// (2026-09-29). 상태코드별로 의미 있는 AppError로 바꿔서 던짐.
export function toRiotAppError(err: unknown): unknown {
  if (!axios.isAxiosError(err)) return err;

  const status = err.response?.status;
  const url = err.config?.url ?? "";

  if (status === 404) {
    if (url.includes("/riot/account/")) {
      return new AppError(404, "라이엇 계정을 찾을 수 없습니다. 닉네임#태그를 확인해 주세요.");
    }
    return new AppError(404, "라이엇에서 해당 정보를 찾을 수 없습니다.");
  }
  if (status === 429) {
    const retryAfter = Number(err.response?.headers?.["retry-after"]);
    return new AppError(429, "라이엇 API 요청 한도를 넘었습니다. 잠시 후 다시 시도해 주세요.", {
      retryAfterSeconds: Number.isFinite(retryAfter) ? retryAfter : null,
    });
  }
  if (status === 401 || status === 403) {
    // 유저 잘못이 아니라 우리 API 키 문제(개발용 키는 24시간마다 만료됨) — 로그로 알 수 있게 남김.
    logger.error("Riot API rejected our API key", { status, url });
    return new AppError(503, "라이엇 API 연동에 문제가 있습니다. 관리자에게 문의해 주세요.");
  }
  // 라이엇 5xx, 타임아웃, 네트워크 에러
  return new AppError(502, "라이엇 서버가 응답하지 않습니다. 잠시 후 다시 시도해 주세요.");
}

riotHttp.interceptors.response.use((response) => {
  learnLongWindow(response.headers["x-app-rate-limit"]);
  return response;
}, (err) => Promise.reject(toRiotAppError(err)));

export interface RiotAccount {
  puuid: string;
  gameName: string;
  tagLine: string;
}

// Account-V1: 라이엇ID(닉네임#태그)로 전역 고유 식별자인 puuid를 조회
export async function fetchRiotAccountByRiotId(gameName: string, tagLine: string): Promise<RiotAccount> {
  const url = `https://${regionalRouting}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`;
  const { data } = await riotHttp.get<RiotAccount>(url);
  return data;
}

// Account-V1: puuid로 지금 쓰는 라이엇ID(닉네임#태그)를 조회 — 닉네임을 바꿔도 puuid는 그대로임
export async function fetchRiotAccountByPuuid(puuid: string): Promise<RiotAccount> {
  const url = `https://${regionalRouting}.api.riotgames.com/riot/account/v1/accounts/by-puuid/${puuid}`;
  const { data } = await riotHttp.get<RiotAccount>(url);
  return data;
}

export interface RiotLeagueEntry {
  queueType: string; // 예: "RANKED_SOLO_5x5", "RANKED_FLEX_SR"
  tier: string; // 예: "GOLD"
  rank: string; // 예: "II"
  leaguePoints: number;
  wins: number;
  losses: number;
}

// League-V4: puuid로 솔로랭크 등 큐별 티어 정보를 조회
export async function fetchLeagueEntriesByPuuid(puuid: string): Promise<RiotLeagueEntry[]> {
  const url = `https://${platformRouting}.api.riotgames.com/lol/league/v4/entries/by-puuid/${puuid}`;
  const { data } = await riotHttp.get<RiotLeagueEntry[]>(url);
  return data;
}

export interface RiotSummoner {
  profileIconId: number;
  summonerLevel: number;
}

// Summoner-V4: puuid로 소환사 레벨/프로필 아이콘 조회 (플랫폼 라우팅)
export async function fetchSummonerByPuuid(puuid: string): Promise<RiotSummoner> {
  const url = `https://${platformRouting}.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/${puuid}`;
  const { data } = await riotHttp.get<RiotSummoner>(url);
  return data;
}

export interface RiotChampionMastery {
  championId: number;
  championLevel: number;
  championPoints: number;
  lastPlayTime: number; // epoch millis
}

// Champion-Mastery-V4: puuid로 보유한 모든 챔피언의 숙련도를 조회 (플랫폼 라우팅)
export async function fetchChampionMasteriesByPuuid(puuid: string): Promise<RiotChampionMastery[]> {
  const url = `https://${platformRouting}.api.riotgames.com/lol/champion-mastery/v4/champion-masteries/by-puuid/${puuid}`;
  const { data } = await riotHttp.get<RiotChampionMastery[]>(url);
  return data;
}

// Match-V5: puuid로 최근 매치 ID 목록을 조회 (Account-V1과 같은 지역 라우팅 사용 — 플랫폼 라우팅 아님)
export async function fetchMatchIdsByPuuid(puuid: string, count: number): Promise<string[]> {
  const url = `https://${regionalRouting}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?start=0&count=${count}`;
  const { data } = await riotHttp.get<string[]>(url);
  return data;
}

export interface RiotMatchParticipant {
  puuid: string;
  championId: number;
  teamId: number; // 100 또는 200 — 같은 라인 "상대"를 찾을 때 같은 teamPosition이면서 팀은 달라야 함
  teamPosition: string; // TOP/JUNGLE/MIDDLE/BOTTOM/UTILITY, 일부 모드는 빈 문자열
  kills: number;
  deaths: number;
  assists: number;
  totalMinionsKilled: number;
  neutralMinionsKilled: number;
  goldEarned: number;
  totalDamageDealtToChampions: number;
  visionScore: number;
  win: boolean;
}

export interface RiotMatch {
  metadata: { matchId: string };
  info: {
    gameDuration: number;
    gameStartTimestamp: number;
    queueId: number;
    participants: RiotMatchParticipant[];
  };
}

// Match-V5: 매치 ID로 그 매치의 전체 상세(10명 전원)를 조회 (지역 라우팅)
export async function fetchMatchById(matchId: string): Promise<RiotMatch> {
  const url = `https://${regionalRouting}.api.riotgames.com/lol/match/v5/matches/${matchId}`;
  const { data } = await riotHttp.get<RiotMatch>(url);
  return data;
}

// Match-V5는 queueType 문자열이 아니라 queueId(숫자)만 줌 — 사람이 읽을 이름은
// 라이엇의 정적 데이터(Data Dragon queues.json)로 관리해야 하는데, 아직 그 연동
// 전이라 자주 쓰이는 큐만 우선 매핑하고 나머지는 숫자 그대로 문자열화해서 저장.
const QUEUE_ID_TO_TYPE: Record<number, string> = {
  400: "NORMAL_DRAFT",
  420: "RANKED_SOLO_5x5",
  430: "NORMAL_BLIND",
  440: "RANKED_FLEX_SR",
  450: "ARAM",
};

export function resolveQueueType(queueId: number): string {
  return QUEUE_ID_TO_TYPE[queueId] ?? `QUEUE_${queueId}`;
}
