import { AppError } from "../../lib/AppError"; // 라이엇 한도 초과(429)·장애(502)·키 만료(503) 구분
import { logger } from "../../lib/logger"; // 이어받기 결과와 포기한 계정을 로그로 남기기 위해 사용

// 라이엇 한도(2분당 100건)에 걸려 못 받은 계정을 줄 세워 뒀다가, 한도가 풀리면 나머지를 이어서 받음
// (2027-01-02). 예전엔 여러 명이 한꺼번에 연동하면 늦은 사람은 티어·전적이 빈 채로 남았고, 직접 "지금 갱신"을
// 다시 눌러야 했음. 서버가 하나라 줄은 메모리에 두고, 재시작하면 resumeUnfinishedAccounts가 DB를 보고 다시 세움.

const DEFAULT_RETRY_AFTER_SECONDS = 120;
const MAX_RATE_LIMIT_WAITS = 15; // 계정 하나가 한도에 이만큼 걸리면 포기(다음 갱신이나 밤 12시에 다시 받음)
const MAX_OUTAGES = 3; // 라이엇 서버 장애(502)
const OUTAGE_WAIT_MS = 30_000;

export interface ResumeJob {
  gameAccountId: number;
  matchCount: number; // 최근 몇 판까지 받을지
  refreshed: boolean; // 티어까지 받았는지 — 전적만 한도에 걸리면 티어를 다시 안 부르게
}

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref(); // 종료를 막지 않게
  });

export function createRiotResumeQueue(run: (job: ResumeJob) => Promise<void>, sleep: Sleep = realSleep) {
  const jobs = new Map<number, ResumeJob>(); // 넣은 순서대로 처리, 같은 계정은 하나만
  let running = false;
  let working: Promise<void> = Promise.resolve();

  async function work(firstWaitMs: number): Promise<void> {
    if (firstWaitMs > 0) await sleep(firstWaitMs);
    let rateLimitWaits = 0;
    let outages = 0;
    for (let job = first(); job; job = first()) {
      try {
        await run(job);
        logger.info("Riot resume done", { gameAccountId: job.gameAccountId, waiting: jobs.size - 1 });
      } catch (err) {
        const status = err instanceof AppError ? err.statusCode : null;
        if (status === 429 && ++rateLimitWaits < MAX_RATE_LIMIT_WAITS) {
          await sleep(retryAfterMs(err)); // 받은 매치는 저장돼 있어서 같은 계정을 다시 돌리면 나머지만 받음
          continue;
        }
        if (status === 502 && ++outages < MAX_OUTAGES) {
          await sleep(OUTAGE_WAIT_MS);
          continue;
        }
        logger.warn("Riot resume gave up", {
          gameAccountId: job.gameAccountId,
          error: err instanceof Error ? err.message : String(err),
        });
        if (status === 503) {
          jobs.clear(); // 키가 만료되면 남은 계정도 전부 실패함 — 새 키로 재시작할 때 다시 줄 세움
          break;
        }
      }
      jobs.delete(job.gameAccountId);
      rateLimitWaits = 0;
      outages = 0;
    }
    running = false; // 줄이 빈 걸 본 직후에 바로 내려야 그 사이 들어온 계정이 안 빠짐
  }

  const first = (): ResumeJob | undefined => jobs.values().next().value;

  return {
    add(gameAccountId: number, matchCount: number, err?: unknown): void {
      const waiting = jobs.get(gameAccountId);
      if (waiting) {
        waiting.matchCount = Math.max(waiting.matchCount, matchCount);
      } else {
        jobs.set(gameAccountId, { gameAccountId, matchCount, refreshed: false });
      }
      if (running) return;
      running = true;
      working = work(err ? retryAfterMs(err) : 0);
    },
    size: () => jobs.size,
    idle: () => working, // 테스트에서 다 끝날 때까지 기다림
  };
}

function retryAfterMs(err: unknown): number {
  const { retryAfterSeconds } = ((err as AppError).details ?? {}) as { retryAfterSeconds?: number | null };
  return ((retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS) + 1) * 1000;
}
