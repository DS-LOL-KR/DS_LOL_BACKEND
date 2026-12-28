-- 웹후크 알림 기능 제거 — 알림은 /알림채널로 정한 채널에 봇이 직접 올림
ALTER TABLE "groups" DROP COLUMN "discord_webhook_url";
