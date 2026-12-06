// 업로드된 파일이 진짜 이미지인지 파일 앞부분 바이트(매직 넘버)로 판별함.
// 브라우저가 보내는 Content-Type(mimetype)과 원본 파일명은 업로드하는 사람이 마음대로
// 적을 수 있어서 믿으면 안 됨 — 예전엔 둘 다 믿어서 .html/.js 파일을 "image/png"라고
// 속여 올리면 api 도메인에서 그대로 서빙됐고, 같은 출처라 로그인 쿠키로 API를 호출하는
// 스크립트를 돌릴 수 있었음(2026-12-04 발견).

export type ImageType = { mime: "image/jpeg" | "image/png" | "image/webp"; ext: ".jpg" | ".png" | ".webp" };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWith(buf: Buffer, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  return bytes.every((b, i) => buf[offset + i] === b);
}

export function detectImageType(buf: Buffer): ImageType | null {
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return { mime: "image/jpeg", ext: ".jpg" };
  if (startsWith(buf, PNG_SIGNATURE)) return { mime: "image/png", ext: ".png" };
  // RIFF....WEBP
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return { mime: "image/webp", ext: ".webp" };
  }
  return null;
}
