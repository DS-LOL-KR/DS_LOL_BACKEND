import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app";
import { createGroupSchema, joinGroupSchema, updateDiscordGuildSchema } from "../src/modules/groups/groups.schema";
import { updateMeSchema } from "../src/modules/users/users.schema";
import { createGameAccountSchema } from "../src/modules/game-accounts/game-accounts.schema";
import { generateTeamsSchema, updateTeamsSchema } from "../src/modules/matches/matches.schema";

describe("입력 길이 제한", () => {
  it("그룹 이름은 50자까지", () => {
    expect(createGroupSchema.safeParse({ name: "가".repeat(50), gameId: 1 }).success).toBe(true);
    expect(createGroupSchema.safeParse({ name: "가".repeat(51), gameId: 1 }).success).toBe(false);
    expect(createGroupSchema.safeParse({ name: "   ", gameId: 1 }).success).toBe(false);
  });

  it("초대코드는 공백·하이픈 빼고 대문자로 바꾼 뒤 8자", () => {
    expect(joinGroupSchema.safeParse({ inviteCode: " ABCDEF12 " }).data?.inviteCode).toBe("ABCDEF12");
    expect(joinGroupSchema.safeParse({ inviteCode: "abcd-ef12" }).data?.inviteCode).toBe("ABCDEF12");
    expect(joinGroupSchema.safeParse({ inviteCode: "ab cd ef 12" }).data?.inviteCode).toBe("ABCDEF12");
    expect(joinGroupSchema.safeParse({ inviteCode: "ABCD-EF1" }).success).toBe(false);
    expect(joinGroupSchema.safeParse({ inviteCode: "ABCDEF1" }).success).toBe(false);
    expect(joinGroupSchema.safeParse({ inviteCode: "A".repeat(5000) }).success).toBe(false);
  });

  it("디스코드 서버 ID는 숫자 17~20자리, null은 연동 해제", () => {
    expect(updateDiscordGuildSchema.safeParse({ guildId: "1234567890123456789" }).success).toBe(true);
    expect(updateDiscordGuildSchema.safeParse({ guildId: null }).success).toBe(true);
    expect(updateDiscordGuildSchema.safeParse({ guildId: "abc" }).success).toBe(false);
    expect(updateDiscordGuildSchema.safeParse({ guildId: "1".repeat(21) }).success).toBe(false);
  });

  it("닉네임은 50자까지", () => {
    expect(updateMeSchema.safeParse({ nickname: "a".repeat(50) }).success).toBe(true);
    expect(updateMeSchema.safeParse({ nickname: "a".repeat(51) }).success).toBe(false);
  });

  it("라이엇 아이디 이름 16자, 태그 5자까지", () => {
    expect(createGameAccountSchema.safeParse({ gameId: 1, gameName: "a".repeat(16), tagLine: "KR1" }).success).toBe(true);
    expect(createGameAccountSchema.safeParse({ gameId: 1, gameName: "a".repeat(17), tagLine: "KR1" }).success).toBe(false);
    expect(createGameAccountSchema.safeParse({ gameId: 1, gameName: "hide", tagLine: "KR1234" }).success).toBe(false);
  });

  it("내전 참가자·팀 배정은 10명까지", () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    expect(generateTeamsSchema.safeParse({ participantUserIds: ids(10) }).success).toBe(true);
    expect(generateTeamsSchema.safeParse({ participantUserIds: ids(11) }).success).toBe(false);
    const assign = (n: number) => ids(n).map((userId) => ({ userId, assignedTeam: "TEAM_A" }));
    expect(updateTeamsSchema.safeParse({ assignments: assign(10) }).success).toBe(true);
    expect(updateTeamsSchema.safeParse({ assignments: assign(11) }).success).toBe(false);
  });

  it("JSON 본문 100KB 초과는 413", async () => {
    const res = await request(createApp())
      .post("/api/groups/join")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ inviteCode: "A".repeat(110 * 1024) }));
    expect(res.status).toBe(413);
  });
});

describe("본문 파싱 에러", () => {
  it("깨진 JSON은 400", async () => {
    const res = await request(createApp())
      .post("/api/groups/join")
      .set("Content-Type", "application/json")
      .send("{not json");
    expect(res.status).toBe(400);
  });
});
