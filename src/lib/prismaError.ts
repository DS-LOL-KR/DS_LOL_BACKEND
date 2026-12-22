import { Prisma } from "@prisma/client"; // Prisma 에러 종류(코드) 구분
import { AppError } from "./AppError"; // 상태코드가 있는 에러로 바꾸기 위해 사용

// 서비스에서 따로 처리하지 않은 Prisma 에러를 의미 있는 상태코드로 바꿈(2026-12-22). 예전엔 전부
// 500이라 "이미 지워진 것"과 "잠시 후 다시"를 구분할 수 없었음. 모르는 에러는 null → 500 그대로.
const UNAVAILABLE = new Set([
  "P1001", // DB에 연결 못 함
  "P1002", // 연결 시간 초과
  "P1008", // 작업 시간 초과
  "P1017", // 연결이 끊김
  "P2024", // 커넥션 풀이 꽉 참
  "P2028", // 트랜잭션 시간 초과
]);

export function toPrismaAppError(err: unknown): AppError | null {
  if (err instanceof Prisma.PrismaClientInitializationError) {
    return new AppError(503, "서버가 잠시 불안정합니다. 잠시 후 다시 시도해 주세요.");
  }
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return null;

  if (UNAVAILABLE.has(err.code)) return new AppError(503, "서버가 잠시 불안정합니다. 잠시 후 다시 시도해 주세요.");
  switch (err.code) {
    case "P2002": // unique 위반
      return new AppError(409, "이미 등록된 값입니다.");
    case "P2003": // 외래키 위반 — 없는 게임/유저 id 등
      return new AppError(400, "연결된 항목을 찾을 수 없습니다. 입력값을 확인해 주세요.");
    case "P2025": // 수정/삭제할 행이 없음
      return new AppError(404, "대상을 찾을 수 없습니다. 이미 삭제됐을 수 있습니다.");
    case "P2034": // 동시 수정 충돌/교착
      return new AppError(409, "다른 요청과 겹쳤습니다. 다시 시도해 주세요.");
    default:
      return null;
  }
}
