-- 봇이 내전 알림·결과 카드를 올릴 채널 (/알림채널로 지정)
ALTER TABLE "groups" ADD COLUMN "discord_channel_id" TEXT;
