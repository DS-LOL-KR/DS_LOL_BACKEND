-- 디스코드 카드(모집/팀/결과 메시지) 위치 — 웹에서 바뀌면 봇이 그 메시지를 고침
ALTER TABLE "custom_matches" ADD COLUMN "discord_channel_id" TEXT,
ADD COLUMN "discord_message_id" TEXT;
