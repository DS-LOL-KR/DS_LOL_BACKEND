import axios from "axios"; // 늦게 끝난 처리 결과를 디스코드 웹후크(인터랙션 토큰)로 보내기 위해 사용
import type { Response } from "express"; // 디스코드에 보내는 첫 응답
import { logger } from "../../lib/logger"; // 느린 요청/늦은 전달 실패를 남기기 위해 사용
import { DISCORD_EPHEMERAL_FLAG, type DiscordInteraction, type DiscordInteractionResponse, type DiscordMessageData } from "./discord.types";

// 디스코드는 인터랙션(명령어·버튼)에 3초 안에 응답이 없으면 "상호작용 실패"를 띄움 — 그래도
// 서버에선 처리가 끝나서 DB엔 반영됐는데 화면엔 실패로 보이는 상태가 됨. 평소엔 수십 ms라
// (2026-12-14 운영 데이터로 측정: 결과 입력 ~70ms) 지금처럼 바로 응답하고, 맥북이 느려지거나
// 행 잠금을 기다리는 등으로 이 시간을 넘기면 먼저 "받았음"(deferred)을 보내고, 끝나는 대로
// 인터랙션 토큰(15분 유효)으로 원래 메시지를 고치거나 후속 메시지를 보냄.
export const DEFER_AFTER_MS = 2000;
// 이보다 오래 걸린 요청은 로그로 남겨서 운영에서 실제로 느린 게 있는지 봄
const SLOW_LOG_MS = 1000;
const DISCORD_API = "https://discord.com/api/v10";

export interface DeferredSender {
  patch(url: string, data: DiscordMessageData): Promise<unknown>;
  post(url: string, data: DiscordMessageData): Promise<unknown>;
  delete(url: string): Promise<unknown>;
}

const axiosSender: DeferredSender = {
  patch: (url, data) => axios.patch(url, data, { timeout: 10_000 }),
  post: (url, data) => axios.post(url, data, { timeout: 10_000 }),
  delete: (url) => axios.delete(url, { timeout: 10_000 }),
};

function isEphemeral(data: DiscordMessageData | undefined): boolean {
  return ((data?.flags ?? 0) & DISCORD_EPHEMERAL_FLAG) !== 0;
}

function describe(body: DiscordInteraction): string {
  return body.data?.custom_id ?? (body.data?.name ? `/${body.data.name}` : `type ${body.type}`);
}

// 이미 "받았음"을 보낸 뒤 실제 결과를 전달. 버튼(type 3)은 type 6으로 미뤘기 때문에 원래 메시지가
// 그대로 있고, 명령어(type 2)는 type 5로 미뤄서 "생각 중..." 메시지가 원래 메시지가 됨.
export async function deliverDeferred(
  body: DiscordInteraction,
  result: DiscordInteractionResponse,
  sender: DeferredSender = axiosSender,
): Promise<void> {
  const base = `${DISCORD_API}/webhooks/${body.application_id}/${body.token}`;
  const original = `${base}/messages/@original`;
  const isCommand = body.type === 2;
  const { type, data } = result;

  if (type === 7 && data) {
    await sender.patch(original, data); // 버튼이 붙어 있던 메시지 수정(팀 카드 → 결과 카드 등)
    return;
  }
  if (type === 4 && data) {
    if (isCommand && !isEphemeral(data)) {
      await sender.patch(original, data); // "생각 중..."을 결과로 바꿈
      return;
    }
    if (isCommand) await sender.delete(original); // 본인만 볼 안내인데 "생각 중..."은 모두에게 보여서 지움
    await sender.post(base, data); // 후속 메시지(본인만 보이는 안내 포함)
    return;
  }
  if (isCommand) await sender.delete(original); // 보낼 게 없는 명령어 — "생각 중..."만 정리
}

// work가 DEFER_AFTER_MS 안에 끝나면 그 결과로 바로 응답(지금까지와 같음). 넘으면 먼저 미룸
// 응답을 보내고 끝난 뒤 deliverDeferred로 전달. 미루기 전에 실패하면 그대로 던져서 호출부의
// 에러 처리(next)로 감 — 미룬 뒤 실패하면 누른 사람에게만 보이는 안내를 보냄.
export async function respondWithinDeadline(
  res: Response,
  body: DiscordInteraction,
  work: () => Promise<DiscordInteractionResponse>,
  options: { deferAfterMs?: number; sender?: DeferredSender } = {},
): Promise<void> {
  const started = Date.now();
  const deferAfterMs = options.deferAfterMs ?? DEFER_AFTER_MS;
  const sender = options.sender ?? axiosSender;
  const pending = work();

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"deferred">((resolve) => {
    timer = setTimeout(() => resolve("deferred"), deferAfterMs);
  });
  const first = await Promise.race([pending.then((result) => ({ result })), deadline]).finally(() => clearTimeout(timer));

  if (first !== "deferred") {
    res.status(200).json(first.result);
    const elapsed = Date.now() - started;
    if (elapsed > SLOW_LOG_MS) logger.warn("Slow discord interaction", { interaction: describe(body), elapsedMs: elapsed });
    return;
  }

  res.status(200).json({ type: body.type === 2 ? 5 : 6 } satisfies DiscordInteractionResponse);
  try {
    await deliverDeferred(body, await pending, sender);
    logger.warn("Discord interaction deferred", { interaction: describe(body), elapsedMs: Date.now() - started });
  } catch (err) {
    logger.error("Deferred discord interaction failed", {
      interaction: describe(body),
      message: err instanceof Error ? err.message : String(err),
    });
    await sender
      .post(`${DISCORD_API}/webhooks/${body.application_id}/${body.token}`, {
        content: "처리하는 중에 문제가 생겼어요. 잠시 후 결과를 다시 확인해 주세요.",
        flags: DISCORD_EPHEMERAL_FLAG,
      })
      .catch(() => {});
  }
}
