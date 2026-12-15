-- 라인 기록 중 라이엇 매치만의 판수/승수/평균 퍼포먼스 — 그룹별 라인 MMR 계산용(2026-12-14).
-- 기존 행은 0으로 시작하고, 서버 시작 시 backfillOutdatedMmr(MMR v6)가 채움.
ALTER TABLE "user_position_stats" ADD COLUMN "riot_games_played" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "riot_wins" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "riot_performance_avg" DOUBLE PRECISION NOT NULL DEFAULT 0;
