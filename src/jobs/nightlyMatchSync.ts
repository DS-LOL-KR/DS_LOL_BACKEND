import { prisma } from "../config/prisma"; // 연동된 게임 계정 목록 조회
import { AppError } from "../lib/AppError"; // 라이엇 한도 초과(429)·키 만료(503) 구분
import { logger } from "../lib/logger"; // 실행 결과와 실패를 로그로 남기기 위해 사용
import { MAX_SYNC_MATCH_COUNT } from "../modules/game-accounts/game-accounts.schema"; // 한 번에 받아올 최근 매치 수
import { performMatchHistorySync, performRefresh } from "../modules/game-accounts/game-accounts.service"; // "지금 갱신"과 같은 전적·티어 갱신

// 매일 밤 12시(한국 시간)에 연동된 롤 계정의 새 전적을 불러옴(2026-12-31). 예전 자정 배치는 안 노는 계정까지
// 매번 전부 갱신해서 라이엇 API를 낭비한다고 없앴음(2026-09-28). 이번엔 계정마다 매치 목록만 1건 물어보고,
// 새로 친 판이 없으면 거기서 끝냄 — 매치 상세·티어·숙련도는 새 판이 있는 계정만 받음.
// 게임 계정을 연동 안 한 유저는 game_accounts에 행이 없어서 처음부터 대상이 아님.

const DAY_MS = 24 * 60 * 60 * 1000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000; // 컨테이너 시간대(UTC)와 무관하게 한국 날짜로 계산
const CHECK_INTERVAL_MS = 60 * 1000;

// 라이엇 키 한도는 2분당 100건이고 사용자 갱신과 같이 씀. 호출 1건당 이만큼 쉬면 2분당 50건쯤이라
// 배치가 도는 동안에도 사람이 누르는 갱신 몫이 절반 남음.
const PACE_MS_PER_CALL = 2_400;
const REFRESH_CALLS = 3; // performRefresh: 티어 + 소환사 + 숙련도
const DEFAULT_RETRY_AFTER_SECONDS = 120;
const MAX_ATTEMPTS = 3;

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface NightlySyncResult {
  total: number;
  updated: number; // 새 판이 있어서 전적과 티어를 갱신한 계정
  noNewMatches: number;
  failed: number;
  newMatches: number;
  aborted: boolean; // 라이엇 키 문제로 중간에 멈췄는지
}

// 한도 초과(429)면 라이엇이 알려준 시간만큼 기다렸다가 이어서 함. 이미 저장한 매치는 다시 안 받음.
async function retryOnRateLimit<T>(call: () => Promise<T>, sleep: Sleep): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof AppError && err.statusCode === 429) || attempt >= MAX_ATTEMPTS) throw err;
      const { retryAfterSeconds } = (err.details ?? {}) as { retryAfterSeconds?: number | null };
      await sleep(((retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS) + 1) * 1000);
    }
  }
}

export async function runNightlyMatchSync(sleep: Sleep = realSleep): Promise<NightlySyncResult> {
  const now = Date.now();
  const linked = await prisma.gameAccount.findMany({
    where: { game: { code: "LOL" } },
    include: { stats: { select: { refreshedAt: true } } },
    orderBy: { id: "asc" },
  });
  // 심사용 데모 계정은 가짜 puuid라 refreshed_at을 먼 미래로 둠(scripts/demoGroup.ts) — 라이엇을 부르지 않음
  const accounts = linked.filter((a) => !(a.stats?.refreshedAt && a.stats.refreshedAt.getTime() > now));
  const result: NightlySyncResult = {
    total: accounts.length,
    updated: 0,
    noNewMatches: 0,
    failed: 0,
    newMatches: 0,
    aborted: false,
  };

  for (const account of accounts) {
    let calls = 1; // 매치 목록
    try {
      const { syncedCount } = await retryOnRateLimit(
        () => performMatchHistorySync(account, MAX_SYNC_MATCH_COUNT),
        sleep,
      );
      if (syncedCount === 0) {
        result.noNewMatches += 1;
      } else {
        calls += syncedCount + REFRESH_CALLS;
        result.newMatches += syncedCount;
        await retryOnRateLimit(() => performRefresh(account), sleep);
        result.updated += 1;
      }
    } catch (err) {
      result.failed += 1;
      logger.warn("Nightly match sync failed for account", {
        gameAccountId: account.id,
        error: err instanceof Error ? err.message : String(err),
      });
      // 라이엇이 우리 키를 거부하면(만료) 남은 계정도 전부 실패하니 멈춤
      if (err instanceof AppError && err.statusCode === 503) {
        result.aborted = true;
        break;
      }
    }
    await sleep(calls * PACE_MS_PER_CALL);
  }

  return result;
}

const kstDay = (now: number) => Math.floor((now + KST_OFFSET_MS) / DAY_MS);
const kstHour = (now: number) => Math.floor(((now + KST_OFFSET_MS) % DAY_MS) / (60 * 60 * 1000));

// 1분마다 한국 날짜가 바뀌었는지 확인함. 자정에 맞춘 타이머 하나로 두면 노트북이 잠든 만큼 시각이 밀려서,
// 날짜로 비교해 깨어난 뒤 바로 돌게 함. 낮에 재시작(배포)하면 다음 자정까지 기다리고, 0시대에 켜지면 바로 한 번 돎.
export function scheduleNightlyMatchSync(run: () => Promise<NightlySyncResult> = runNightlyMatchSync): NodeJS.Timeout {
  const startedAt = Date.now();
  let lastRunDay = kstHour(startedAt) === 0 ? null : kstDay(startedAt);
  let running = false;

  const timer = setInterval(() => {
    const today = kstDay(Date.now());
    if (running || lastRunDay === today) return;
    lastRunDay = today;
    running = true;
    logger.info("Nightly match sync started");
    run()
      .then((result) => logger.info("Nightly match sync done", result))
      .catch((err) =>
        logger.error("Nightly match sync crashed", { message: err instanceof Error ? err.message : String(err) }),
      )
      .finally(() => {
        running = false;
      });
  }, CHECK_INTERVAL_MS);
  timer.unref(); // 종료를 막지 않게
  return timer;
}
