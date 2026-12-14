// ERD: users.id는 integer PK(increment) — Prisma User 모델과 동일하게 number로 통일.
export interface AuthenticatedUser {
  id: number;
  email: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      // app.ts의 express.json({ verify })에서 채움 — 디스코드 인터랙션 서명 검증
      // (discord.controller.ts)은 JSON으로 파싱되기 전의 원본 바이트가 필요해서 둠.
      rawBody?: Buffer;
    }
    namespace Multer {
      interface File {
        // profileImageUpload.middleware.ts가 파일 내용(매직 넘버)으로 판별해 채움 —
        // 저장 확장자/Content-Type은 브라우저가 보낸 값 대신 이걸로만 정함.
        detectedImageType?: import("../lib/imageType").ImageType;
      }
    }
  }
}

export {};
