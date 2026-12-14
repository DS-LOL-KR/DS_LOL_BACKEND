import { describe, expect, it, vi } from "vitest"; // 테스트 러너 + 가짜 함수
import type { Response } from "express"; // 디스코드에 보내는 첫 응답(가짜)
import { deliverDeferred, respondWithinDeadline, type DeferredSender } from "../src/modules/discord/discordDeferred"; // 3초 제한 안전장치
import type { DiscordInteraction, DiscordInteractionResponse } from "../src/modules/discord/discord.types";

// 디스코드 3초 제한(2026-12-14) — 빠르면 바로 응답, 늦으면 미뤘다가 인터랙션 토큰으로 전달.
const button: DiscordInteraction = { type: 3, application_id: "app", token: "tok", data: { custom_id: "match:win_red:1" } };
const command: DiscordInteraction = { type: 2, application_id: "app", token: "tok", data: { name: "티어표" } };
const BASE = "https://discord.com/api/v10/webhooks/app/tok";

function fakeRes() {
  const json = vi.fn();
  const res = { status: vi.fn(() => res), json } as unknown as Response;
  return { res, json };
}

function fakeSender(): DeferredSender & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    patch: vi.fn(async (url: string) => calls.push(`PATCH ${url}`)),
    post: vi.fn(async (url: string) => calls.push(`POST ${url}`)),
    delete: vi.fn(async (url: string) => calls.push(`DELETE ${url}`)),
  };
}

const later = <T>(ms: number, value: T) => new Promise<T>((r) => setTimeout(() => r(value), ms));
const card: DiscordInteractionResponse = { type: 7, data: { content: "결과 카드" } };

describe("respondWithinDeadline", () => {
  it("answers directly when the work is fast", async () => {
    const { res, json } = fakeRes();
    const sender = fakeSender();
    await respondWithinDeadline(res, button, async () => card, { deferAfterMs: 50, sender });
    expect(json).toHaveBeenCalledWith(card);
    expect(sender.calls).toEqual([]);
  });

  it("defers a slow button and then edits the original message", async () => {
    const { res, json } = fakeRes();
    const sender = fakeSender();
    await respondWithinDeadline(res, button, () => later(80, card), { deferAfterMs: 20, sender });
    expect(json).toHaveBeenCalledWith({ type: 6 });
    expect(sender.patch).toHaveBeenCalledWith(`${BASE}/messages/@original`, card.data);
  });

  it("defers a slow command with a thinking message", async () => {
    const { res, json } = fakeRes();
    const sender = fakeSender();
    await respondWithinDeadline(res, command, () => later(80, { type: 4 as const, data: { content: "티어표" } }), {
      deferAfterMs: 20,
      sender,
    });
    expect(json).toHaveBeenCalledWith({ type: 5 });
    expect(sender.calls).toEqual([`PATCH ${BASE}/messages/@original`]);
  });

  it("tells only the clicker when deferred work fails", async () => {
    const { res, json } = fakeRes();
    const sender = fakeSender();
    await respondWithinDeadline(res, button, () => later(60, null).then(() => Promise.reject(new Error("db down"))), {
      deferAfterMs: 20,
      sender,
    });
    expect(json).toHaveBeenCalledWith({ type: 6 });
    expect(sender.post).toHaveBeenCalledWith(BASE, expect.objectContaining({ flags: 64 }));
  });

  it("rethrows errors that happen before the deadline", async () => {
    const { res, json } = fakeRes();
    await expect(
      respondWithinDeadline(res, button, async () => Promise.reject(new Error("boom")), { deferAfterMs: 50, sender: fakeSender() }),
    ).rejects.toThrow("boom");
    expect(json).not.toHaveBeenCalled();
  });
});

describe("deliverDeferred", () => {
  it("replaces a command's public thinking message with a private notice", async () => {
    const sender = fakeSender();
    await deliverDeferred(command, { type: 4, data: { content: "연동된 그룹이 없어요", flags: 64 } }, sender);
    expect(sender.calls).toEqual([`DELETE ${BASE}/messages/@original`, `POST ${BASE}`]);
  });

  it("sends a private notice for a button as a follow-up", async () => {
    const sender = fakeSender();
    await deliverDeferred(button, { type: 4, data: { content: "이미 결과가 입력된 내전입니다.", flags: 64 } }, sender);
    expect(sender.calls).toEqual([`POST ${BASE}`]);
  });
});
