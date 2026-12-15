import { z } from "zod"; // 요청 바디 검증 스키마를 정의하기 위해 사용

// 닉네임 최대 길이 50(2026-12-14). 구글 이름(없으면 이메일)이 가입 때 기본 닉네임이 돼서
// 운영 데이터에 27자가 있음 — 한도를 그보다 작게 잡으면 그 사람은 닉네임을 그대로 둔 채
// 자기소개만 저장해도 거절됨. auth.service.ts도 가입 때 여기까지 자름.
export const NICKNAME_MAX = 50;

// 기능명세서: "자기소개"(마크다운), "이름설정" (프로필 설정 카테고리)
// API 명세서: PATCH /users/me
export const updateMeSchema = z.object({
  nickname: z.string().trim().min(1).max(NICKNAME_MAX).optional(),
  bio: z.string().max(2000).optional(), // 마크다운 형식 — 기능명세서 "자기소개" 참고
});

export type UpdateMeInput = z.infer<typeof updateMeSchema>;

// 기능명세서: "프로필 이미지" — "이미지를 직접 사용자가 파일을 넣어 입력할 수 있음"
// API 명세서: POST /users/me/profile-image
// TODO: multipart/form-data 업로드이므로 zod로 바디를 검증하지 않고 multer 등
// 파일 업로드 미들웨어가 필요함. 스토리지(S3 등) 연동 방식도 정해야 함.

// API 명세서: POST /users/me/discord — 디스코드 봇이 준 연결 링크의 token
export const linkDiscordSchema = z.object({
  token: z.string().min(1).max(1024), // jwt (디스코드 ID 하나 서명) — 실제론 200자 안팎
});

export type LinkDiscordInput = z.infer<typeof linkDiscordSchema>;
