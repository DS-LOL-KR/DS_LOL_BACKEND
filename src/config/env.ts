import "dotenv/config"; // .env 파일을 process.env로 로드 (부수효과만 있는 import, 값을 직접 쓰지 않음)
import { z } from "zod"; // 환경변수가 필수인지/형식이 맞는지 스키마로 검증하기 위해 사용

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(4000),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

  JWT_SECRET: z.string().min(1, "JWT_SECRET is required"),
  JWT_EXPIRES_IN: z.string().default("7d"),

  GOOGLE_CLIENT_ID: z.string().min(1, "GOOGLE_CLIENT_ID is required"),
  GOOGLE_CLIENT_SECRET: z.string().min(1, "GOOGLE_CLIENT_SECRET is required"),
  // 구글 콘솔에 등록한 승인된 리디렉션 URI와 한 글자도 다르면 안 됨 (예:
  // http://localhost:4000/api/auth/google/callback)
  GOOGLE_REDIRECT_URI: z.string().min(1, "GOOGLE_REDIRECT_URI is required"),

  RIOT_API_KEY: z.string().min(1, "RIOT_API_KEY is required"),
  RIOT_REGION: z.string().default("kr"),
  // madp VM은 학교 웹필터(ePrism)가 riotgames.com / leagueoflegends.com을 막아서
  // (2026-10-05 확인) Cloudflare Worker 프록시(~/riot-proxy)를 거쳐서 호출함.
  // 둘 다 채워야 프록시를 쓰고, 비어 있으면 지금처럼 라이엇에 직접 요청함.
  RIOT_PROXY_URL: z.string().url().optional(),
  RIOT_PROXY_SECRET: z.string().optional(),

  // 디스코드 슬래시 명령어(/티어표, /내전모집 등)와 채널 알림을 맡는 봇의 자격증명. 셋 다 없어도 서버는 정상
  // 기동해야 해서(아직 팀 전체가 봇을 설정 안 했을 수 있음) optional로 둠 —
  // discord.controller.ts가 DISCORD_PUBLIC_KEY 없으면 모든 요청을 401로 거부함.
  DISCORD_BOT_TOKEN: z.string().optional(),
  DISCORD_APPLICATION_ID: z.string().optional(),
  DISCORD_PUBLIC_KEY: z.string().optional(),
  // 슬래시 명령어를 전역 등록하면 반영까지 최대 1시간 걸림 — 개발 중엔 이 길드
  // ID에만 즉시 등록하고 싶을 때 scripts/registerDiscordCommands.ts가 참조함.
  DISCORD_TEST_GUILD_ID: z.string().optional(),
  // "봇 초대 → 그 서버가 자동으로 이 그룹에 연동"(2026-09-18 도입) OAuth2 콜백
  // URL — Developer Portal의 OAuth2 > Redirects에 등록해둔 값과 정확히 같아야
  // 함(구글 로그인의 GOOGLE_REDIRECT_URI와 같은 이유).
  DISCORD_OAUTH_REDIRECT_URI: z.string().optional(),

  CORS_ORIGIN: z.string().default("http://localhost:5173"),

  // 서비스 관리자 이메일(여러 명이면 쉼표로 구분, 2026-12-29). 비워두면 관리자가 없음. DB가 아니라 여기
  // 두는 이유: API의 어떤 버그로도 스스로 관리자가 될 수 없고, 빼면 재시작 즉시 권한이 사라짐.
  // 로그인은 구글이 소유를 확인한 이메일로만 되니까 이메일 비교로 충분함.
  ADMIN_EMAILS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean)),

  // 요청 횟수 제한(rate limit)에서 사용자를 구분할 진짜 IP가 담긴 헤더 이름. Cloudflare 터널 뒤라면
  // "cf-connecting-ip" — 안 쓰면 모든 요청이 터널(같은 IP)에서 온 걸로 보여서 한 명이 한도를 쓰면 전원이
  // 막힘. 서버 포트가 터널로만 열려 있을 때만 넣을 것(직접 접속되면 누구나 헤더를 꾸며낼 수 있음).
  // 비워두면 연결된 주소(req.ip)를 씀(2026-12-14).
  CLIENT_IP_HEADER: z.string().optional(),

  // 프로필 이미지를 S3(또는 R2 등 S3 호환 스토리지)에 저장하려면 이 4개를 전부
  // 채워야 함 — 하나라도 비어있으면 지금처럼 로컬 디스크 저장으로 동작함
  // (2026-09-09, AWS 계정 연결 전이라 당장은 로컬 디스크 그대로 씀). optional로
  // 둔 이유: 이 값들이 없어도 서버가 정상 기동해야 하기 때문.
  AWS_REGION: z.string().optional(),
  AWS_S3_BUCKET: z.string().optional(),
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
  // S3 객체에 접근할 공개 URL의 베이스 — CloudFront를 쓰면 그 도메인, 아니면
  // 버킷의 기본 S3 URL(https://<bucket>.s3.<region>.amazonaws.com)을 넣음.
  // 안 채우면 기본 S3 URL 형태로 자동 조합함.
  AWS_S3_PUBLIC_URL: z.string().optional(),
});

export type Env = z.infer<typeof envSchema> & {
  // 프론트(Vercel)와 백엔드(ngrok)가 서로 다른 도메인으로 배포된 경우처럼, 쿠키
  // 관점에서 "cross-site"인 배포인지. localhost가 아니면 전부 cross-site로 취급 —
  // 이 경우 인증 쿠키는 SameSite=None + Secure가 아니면 브라우저가 fetch/XHR
  // 요청에 아예 안 실어 보내서 로그인 직후에도 계속 401이 남(실제로 이 문제로
  // 로그인→401→재로그인 무한 루프가 발생했었음, 2026-08-26 발견).
  isCrossSiteDeployment: boolean;
  // 위 AWS_* 4개가 전부 채워졌는지 — profileImageUpload.middleware.ts와
  // profileImageStorage.ts가 이 값으로 "로컬 디스크 vs S3" 저장 방식을 고름.
  isS3Configured: boolean;
  // DISCORD_BOT_TOKEN/APPLICATION_ID/PUBLIC_KEY가 전부 채워졌는지 — 슬래시
  // 명령어 설정 여부를 한 번에 확인하는 데 씀.
  isDiscordBotConfigured: boolean;
};

// TODO: 테스트에서 환경변수를 쉽게 스텁할 수 있도록, 이 값을 나중에 필요할 때
// 지연 평가(lazy)하는 방식으로 바꾸는 것도 고려해볼 것.
const parsedEnv = envSchema.parse(process.env);

export const env: Env = {
  ...parsedEnv,
  isCrossSiteDeployment: !parsedEnv.CORS_ORIGIN.startsWith("http://localhost"),
  isS3Configured: Boolean(
    parsedEnv.AWS_REGION && parsedEnv.AWS_S3_BUCKET && parsedEnv.AWS_ACCESS_KEY_ID && parsedEnv.AWS_SECRET_ACCESS_KEY,
  ),
  isDiscordBotConfigured: Boolean(
    parsedEnv.DISCORD_BOT_TOKEN && parsedEnv.DISCORD_APPLICATION_ID && parsedEnv.DISCORD_PUBLIC_KEY,
  ),
};

export default env;
