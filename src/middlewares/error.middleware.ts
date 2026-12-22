import type { NextFunction, Request, Response } from "express"; // Express 에러 핸들러 시그니처 타입
import { AppError } from "../lib/AppError"; // 우리가 의도적으로 던진 에러(상태코드 포함)인지 구분하기 위해 사용
import { toPrismaAppError } from "../lib/prismaError"; // 처리 안 된 Prisma 에러를 409/404/503 등으로 바꾸기 위해 사용
import { logger } from "../lib/logger"; // 예상 못한(비AppError) 에러를 로그로 남기기 위해 사용

export function errorMiddleware(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        message: err.message,
        details: err.details ?? null,
      },
    });
    return;
  }

  // express.json(body-parser)이 던지는 에러: 본문 한도 초과(413), 깨진 JSON(400).
  // 예전엔 둘 다 500 + "Unhandled error" 로그로 떨어져서 서버 버그처럼 보였음(2026-12-14).
  const bodyErrorType = (err as { type?: unknown } | null)?.type;
  if (bodyErrorType === "entity.too.large") {
    res.status(413).json({ error: { message: "요청 본문이 너무 큽니다.", details: null } });
    return;
  }
  if (bodyErrorType === "entity.parse.failed") {
    res.status(400).json({ error: { message: "요청 본문이 올바른 JSON이 아닙니다.", details: null } });
    return;
  }

  const prismaError = toPrismaAppError(err);
  if (prismaError) {
    // 응답은 의도된 에러처럼 나가지만, 서비스에서 미리 처리하지 못한 경우라 원인은 로그로 남김
    logger.warn("Unhandled prisma error", {
      code: (err as { code?: string }).code,
      message: (err as Error).message,
      status: prismaError.statusCode,
    });
    res.status(prismaError.statusCode).json({ error: { message: prismaError.message, details: null } });
    return;
  }

  // express/body-parser가 상태코드를 붙여 던지는 나머지 요청 오류(깨진 URL 인코딩, 지원 안 하는
  // charset, 전송 도중 끊김 등) — 보낸 쪽 문제라 500이 아니라 그 4xx로 응답(2026-12-22).
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status >= 400 && status < 500) {
    res.status(status).json({ error: { message: "잘못된 요청입니다.", details: null } });
    return;
  }

  // 그냥 { err }로 넘기면 winston json 포맷이 Error의 message/stack을
  // (non-enumerable이라) 빼먹고 "{}"로 찍어버려서 디버깅이 불가능했음 —
  // 직접 꺼내서 남김.
  const errorInfo =
    err instanceof Error
      ? { message: err.message, stack: err.stack, name: err.name }
      : { value: err };
  logger.error("Unhandled error", errorInfo);

  res.status(500).json({
    error: {
      message: "Internal Server Error",
    },
  });
}

export default errorMiddleware;
