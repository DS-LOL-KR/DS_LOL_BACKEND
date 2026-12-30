import type { NextFunction, Request, Response } from "express"; // Express 미들웨어 시그니처 타입
import multer, { MulterError } from "multer"; // multipart/form-data 파일 업로드 처리
import { AppError } from "../../lib/AppError"; // 업로드 실패를 400으로 명확하게 표현하기 위해 사용
import { detectImageType } from "../../lib/imageType"; // 파일 내용(매직 넘버)으로 진짜 이미지인지 판별
import { optimizeProfileImage } from "../../lib/optimizeImage"; // 저장 전에 작은 webp로 줄임

const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5MB

// 파일은 일단 메모리로만 받고(최대 5MB), 내용이 진짜 jpg/png/webp인지 확인한 뒤에만
// profileImageStorage.saveProfileImage가 디스크나 S3에 씀. 예전엔 multer diskStorage가
// 원본 파일명의 확장자 그대로 바로 디스크에 저장해서, 검사 전에 이미 .html이 서빙 경로에
// 올라가 있었음(2026-12-04 수정). 통과한 사진은 작은 webp로 바꿔서 넘기므로, 저장되는
// 내용과 확장자(req.file.detectedImageType)는 원본 형식과 상관없이 항상 webp임.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_BYTES, files: 1 },
}).single("file"); // 클라이언트가 보내는 form-data 필드명은 "file"

/**
 * multer 자체 에러(MulterError, 예: 용량 초과)를 errorMiddleware가 이해할 수 있는
 * 400으로 바꾸고, 파일 내용이 허용된 이미지 형식이 아니면 거부함.
 */
export function profileImageUpload(req: Request, res: Response, next: NextFunction): void {
  upload(req, res, (err: unknown) => {
    if (err instanceof MulterError) {
      next(new AppError(400, `업로드 실패: ${err.message}`));
      return;
    }
    if (err) {
      next(err);
      return;
    }
    if (!req.file) {
      next(new AppError(400, "업로드할 파일(file)이 없습니다."));
      return;
    }

    const file = req.file;
    if (!detectImageType(file.buffer)) {
      next(new AppError(400, "jpg, png, webp 형식의 이미지만 업로드할 수 있습니다."));
      return;
    }

    optimizeProfileImage(file.buffer).then(
      (optimized) => {
        file.buffer = optimized;
        file.size = optimized.length;
        file.detectedImageType = { mime: "image/webp", ext: ".webp" };
        next();
      },
      () => next(new AppError(400, "사진을 읽을 수 없습니다. 다른 사진으로 다시 시도해 주세요.")),
    );
  });
}

export default profileImageUpload;
