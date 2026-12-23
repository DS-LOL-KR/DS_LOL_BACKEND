import { describe, expect, it } from "vitest"; // 테스트 러너의 기본 함수들 (테스트 그룹/케이스/검증)
import { balanceTeams, LANES, type TeamBalancerParticipant } from "../src/lib/teamBalancer"; // 테스트 대상 팀 배정 알고리즘

const POSITIONS = ["TOP", "JUG", "MID", "ADC", "SUP"];

function teamSizes(participants: TeamBalancerParticipant[]): [number, number] {
  const assignments = balanceTeams(participants);
  const a = assignments.filter((x) => x.assignedTeam === "TEAM_A").length;
  return [a, assignments.length - a];
}

// 연동 안 한 멤버(기본 MMR 1000, 라인 없음)가 섞이면 라인 중복 회피 규칙 때문에 6대4가
// 나오던 문제(2026-11-03) 회귀 방지 — 수정 전엔 이 분포에서 약 14%가 6대4였음.
describe("balanceTeams team sizes", () => {
  it("always splits 10 people 5 vs 5 even with an unlinked member and overlapping lanes", () => {
    for (let trial = 0; trial < 300; trial += 1) {
      const participants: TeamBalancerParticipant[] = Array.from({ length: 9 }, (_, i) => ({
        userId: i,
        mmr: 870 + Math.floor(Math.random() * 380),
        preferredPosition: POSITIONS[Math.floor(Math.random() * POSITIONS.length)],
      }));
      participants.push({ userId: 9, mmr: 1000, preferredPosition: null });
      expect(teamSizes(participants)).toEqual([5, 5]);
    }
  });

  it("splits 10 people 5 vs 5 when one player's MMR is far above everyone else", () => {
    const mmrs = [2786, 1248, 1210, 1197, 1191, 1189, 1113, 1066, 1000, 888];
    const sizes = teamSizes(mmrs.map((mmr, userId) => ({ userId, mmr, preferredPosition: null })));
    expect(sizes).toEqual([5, 5]);
  });

  it("keeps team sizes within one for odd counts", () => {
    const participants = Array.from({ length: 7 }, (_, userId) => ({ userId, mmr: 1000 + userId * 50, preferredPosition: "MID" }));
    const [a, b] = teamSizes(participants);
    expect(Math.abs(a - b)).toBe(1);
  });
});

function byTeam(participants: TeamBalancerParticipant[]) {
  const assignments = balanceTeams(participants);
  return (["TEAM_A", "TEAM_B"] as const).map((team) => assignments.filter((a) => a.assignedTeam === team));
}

// 운영 내전 38판 전부 한 팀에 같은 라인이 2명 이상이던 문제(2026-12-23) 회귀 방지
describe("balanceTeams lanes", () => {
  it("fills all five lanes once per team even when most people main the same lane", () => {
    const mains = ["MID", "MID", "MID", "MID", "MID", "TOP", "TOP", "JUG", "JUG", "SUP"];
    for (let trial = 0; trial < 50; trial += 1) {
      const teams = byTeam(mains.map((preferredPosition, userId) => ({ userId, mmr: 900 + userId * 40, preferredPosition })));
      for (const team of teams) {
        expect(team.map((a) => a.assignedPosition).sort()).toEqual([...LANES].sort());
      }
    }
  });

  it("keeps everyone on their main lane when each lane has exactly two mains", () => {
    const participants = Array.from({ length: 10 }, (_, userId) => ({ userId, mmr: 1000, preferredPosition: LANES[userId % 5] }));
    for (const a of balanceTeams(participants)) expect(a.assignedPosition).toBe(LANES[a.userId % 5]);
  });

  it("moves the player who loses the least off their main lane", () => {
    // 한 팀(2명)이 둘 다 MID — 1번은 TOP도 잘하고 0번은 MID만 잘함
    const participants: TeamBalancerParticipant[] = [
      { userId: 0, mmr: 1200, preferredPosition: "MID", laneMmr: { TOP: 900, JUG: 900, MID: 1200, ADC: 900, SUP: 900 } },
      { userId: 1, mmr: 1200, preferredPosition: "MID", laneMmr: { TOP: 1190, JUG: 900, MID: 1200, ADC: 900, SUP: 900 } },
      { userId: 2, mmr: 1200, preferredPosition: "MID", laneMmr: { TOP: 900, JUG: 900, MID: 1200, ADC: 900, SUP: 900 } },
    ];
    for (let trial = 0; trial < 50; trial += 1) {
      const assignments = balanceTeams(participants);
      for (const a of assignments.filter((x) => x.assignedPosition !== "MID")) {
        expect(a).toMatchObject({ userId: 1, assignedPosition: "TOP" });
      }
    }
  });

  it("does not invent a lane for players without one unless the team needs all five", () => {
    const small = Array.from({ length: 6 }, (_, userId) => ({ userId, mmr: 1000, preferredPosition: null }));
    expect(balanceTeams(small).every((a) => a.assignedPosition === null)).toBe(true);
    const full = Array.from({ length: 10 }, (_, userId) => ({ userId, mmr: 1000, preferredPosition: null }));
    for (const team of byTeam(full)) expect(new Set(team.map((a) => a.assignedPosition)).size).toBe(5);
  });

  it("balances on the MMR of the lane each player actually gets", () => {
    // 기본 MMR은 모두 같고 라인 MMR만 다름 — 라인마다 차이가 0·40·80·120·160점이라 잘 나누면 합이 같아짐(40+160 = 80+120).
    const participants: TeamBalancerParticipant[] = Array.from({ length: 10 }, (_, userId) => ({
      userId,
      mmr: 1000,
      preferredPosition: LANES[userId % 5],
      laneMmr: { [LANES[userId % 5]]: userId < 5 ? 1000 : 1000 + (userId - 5) * 40 },
    }));
    const lanePoints = (userId: number) => participants[userId].laneMmr![LANES[userId % 5]]!;
    for (let trial = 0; trial < 50; trial += 1) {
      const [a, b] = byTeam(participants).map((team) => team.reduce((sum, x) => sum + lanePoints(x.userId), 0));
      expect(Math.abs(a - b)).toBeLessThanOrEqual(80); // RESHUFFLE_TOLERANCE
    }
  });

  it("still gives different teams on reshuffle", () => {
    const participants = Array.from({ length: 10 }, (_, userId) => ({ userId, mmr: 1000 + userId, preferredPosition: LANES[userId % 5] }));
    const seen = new Set(
      Array.from({ length: 30 }, () =>
        byTeam(participants).map((t) => t.map((a) => a.userId).sort().join()).sort().join("|"),
      ),
    );
    expect(seen.size).toBeGreaterThan(3);
  });
});
