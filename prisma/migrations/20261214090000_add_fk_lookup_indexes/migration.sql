-- 외래키로 찾는 조회용 인덱스(2026-12-14). Postgres는 FK에 인덱스를 자동으로 만들지 않음.
-- CreateIndex
CREATE INDEX "custom_match_participants_user_id_idx" ON "custom_match_participants"("user_id");

-- CreateIndex
CREATE INDEX "match_history_participants_game_account_id_idx" ON "match_history_participants"("game_account_id");

-- CreateIndex
CREATE INDEX "user_evaluations_target_id_idx" ON "user_evaluations"("target_id");

-- CreateIndex
CREATE INDEX "custom_matches_group_id_created_at_idx" ON "custom_matches"("group_id", "created_at");
