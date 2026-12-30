import sharp from "sharp"; // 이미지 축소·재압축

// 화면에서 프로필 사진은 가장 클 때 56px(동그라미)이라, 3배 해상도 화면까지 넉넉한 크기.
export const PROFILE_IMAGE_SIZE = 256;
// 용량은 5MB 이하여도 펼치면 수 GB가 되는 파일(압축 폭탄)을 막음. 5천만 화소면 폰 사진은 대부분 통과.
const MAX_INPUT_PIXELS = 50_000_000;

// 프로필 사진을 256x256 webp로 줄임(2026-12-30). 예전엔 올린 파일(최대 5MB)을 그대로 저장해서 맥북
// 용량을 차지하고, 작은 아바타 하나에도 원본을 다 내려받았음. 새로 그려서 저장하므로 사진에 든
// 촬영 위치 같은 정보(EXIF)도 같이 지워짐. 사진으로 읽을 수 없는 파일이면 에러를 던짐.
export function optimizeProfileImage(input: Buffer): Promise<Buffer> {
  return sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
    .rotate() // EXIF 방향대로 돌림 — EXIF가 지워져서, 안 하면 폰 사진이 누워 보임
    .resize(PROFILE_IMAGE_SIZE, PROFILE_IMAGE_SIZE, { fit: "cover", withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer();
}
