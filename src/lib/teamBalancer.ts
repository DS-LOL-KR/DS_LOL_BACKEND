/**
 * 기능명세서: "팀 구성" — "티어별 비슷한 사람끼리 팀을 구성함, AI가 라인도 고려해서 팀을 짜줌"
 * API 명세서: POST /matches/:id/teams/generate (src/modules/matches/matches.service.ts에서 호출)
 *
 * 전수 비교 방식(2026-12-23). 예전엔 MMR 높은 순으로 합이 낮은 팀에 넣고 모두 주 라인으로만
 * 배정해서, 운영 내전 38판 전부 한 팀에 같은 라인이 2명 이상 있었음(3명 이상도 27판). 맡은 라인의
 * 승패가 라인 MMR에 들어가니까 실제로 안 간 라인의 기록까지 쌓였음.
 * - 두 팀으로 나누는 모든 방법(10명이면 126가지)을 비교한다.
 * - 나눈 팀마다 라인이 안 겹치게 배정한다. 5명 팀이면 5개 라인이 하나씩 채워진다.
 *   주 라인을 못 가는 손해(라인 MMR 차이 + OFF_LANE_COST)의 합이 가장 작은 배정을 고른다.
 * - "팀 MMR 차이 + 주 라인을 못 간 손해"가 가장 작은 조합을 고르되, 거의 비슷하게 좋은 조합
 *   (RESHUFFLE_TOLERANCE 이내)이 여럿이면 그중 무작위 — "다시 섞기"마다 다른 팀이 나오게.
 * - 인원은 항상 반반(홀수면 한 명 차이).
 */

export type Team = "TEAM_A" | "TEAM_B";

export const LANES = ["TOP", "JUG", "MID", "ADC", "SUP"] as const;
export type Lane = (typeof LANES)[number];

// 팀당 라인 수만큼만 겹치지 않게 배정할 수 있음. 조합 수도 인원에 따라 급격히 늘어남.
export const MAX_BALANCE_PARTICIPANTS = LANES.length * 2;

export interface TeamBalancerParticipant {
  userId: number;
  mmr: number; // 라인을 안 정했을 때의 MMR
  preferredPosition: string | null; // 주 라인. 기록이 없으면 null
  laneMmr?: Partial<Record<Lane, number>>; // 그 라인을 맡았을 때의 MMR. 없는 라인은 mmr
}

export interface TeamBalancerAssignment {
  userId: number;
  assignedTeam: Team;
  assignedPosition: string | null;
}

// 주 라인이 아닌 곳에 한 명 보내는 것을 팀 MMR 합 차이 몇 점과 같게 볼지. 5대5에서 합 100점 차이는
// 평균 20점, 예상 승률 약 53:47 — 그 정도 기울기보다는 주 라인을 가는 쪽을 택함.
const OFF_LANE_COST = 100;
// 가장 좋은 조합보다 이만큼까지 나쁜 조합은 같은 수준으로 보고 무작위로 고름
const RESHUFFLE_TOLERANCE = 80;

interface LanePlan {
  positions: (Lane | null)[]; // 팀원 순서대로
  mmrSum: number;
  cost: number;
}

function laneMmrOf(participant: TeamBalancerParticipant, lane: string | null): number {
  if (lane === null) return participant.mmr;
  return participant.laneMmr?.[lane as Lane] ?? participant.mmr;
}

// 주 라인 대신 이 라인을 맡을 때의 손해. 주 라인을 모르는 사람은 어디든 같음.
function offLaneCost(participant: TeamBalancerParticipant, lane: Lane): number {
  const preferred = participant.preferredPosition;
  if (preferred === null || preferred === lane) return 0;
  return OFF_LANE_COST + Math.max(0, laneMmrOf(participant, preferred) - laneMmrOf(participant, lane));
}

// 한 팀의 라인을 안 겹치게 정하는 방법 중 손해가 가장 작은 것(최대 5! = 120가지).
// 5명을 다 못 채운 팀(3대3 등)에서 주 라인을 모르는 사람은 라인 없이(null) 둠 — 비는 라인 아무 데나
// 넣으면 안 간 라인의 승패가 기록됨. 5명이면 남는 라인이 하나뿐이라 그 라인으로 정해짐.
function planLanes(team: TeamBalancerParticipant[]): LanePlan {
  const fillsEveryLane = team.length === LANES.length;
  const used = new Set<Lane>();
  const current: (Lane | null)[] = [];
  let best: { positions: (Lane | null)[]; cost: number } | null = null;

  const visit = (index: number, cost: number): void => {
    if (best && cost >= best.cost) return;
    if (index === team.length) {
      best = { positions: [...current], cost };
      return;
    }
    const participant = team[index];
    if (participant.preferredPosition === null && !fillsEveryLane) {
      current.push(null);
      visit(index + 1, cost);
      current.pop();
      return;
    }
    for (const lane of LANES) {
      if (used.has(lane)) continue;
      used.add(lane);
      current.push(lane);
      visit(index + 1, cost + offLaneCost(participant, lane));
      current.pop();
      used.delete(lane);
    }
  };
  visit(0, 0);

  const { positions, cost } = best!; // 팀 인원이 라인 수를 안 넘으면 배정은 항상 있음
  return { positions, cost, mmrSum: team.reduce((sum, p, i) => sum + laneMmrOf(p, positions[i]), 0) };
}

// 0번 참가자가 있는 팀을 뽑는 모든 방법. 인원이 짝수면 팀만 뒤바뀐 같은 조합이 안 나오고, 홀수면
// 0번이 큰 팀인 경우와 작은 팀인 경우가 다 필요함.
function firstTeams(count: number): number[][] {
  const sizes = new Set([Math.floor(count / 2), Math.ceil(count / 2)]);
  const teams: number[][] = [];
  const pick = (start: number, picked: number[], size: number): void => {
    if (picked.length === size) {
      teams.push(picked);
      return;
    }
    for (let i = start; i < count; i += 1) pick(i + 1, [...picked, i], size);
  };
  for (const size of sizes) pick(1, [0], size);
  return teams;
}

export function balanceTeams(participants: TeamBalancerParticipant[]): TeamBalancerAssignment[] {
  if (participants.length < 2) {
    throw new Error("최소 2명 이상의 참가자가 필요합니다.");
  }
  if (participants.length > MAX_BALANCE_PARTICIPANTS) {
    throw new Error(`참가자는 최대 ${MAX_BALANCE_PARTICIPANTS}명입니다.`);
  }

  const candidates = firstTeams(participants.length).map((memberIndexes) => {
    const inFirst = new Set(memberIndexes);
    const first = participants.filter((_, i) => inFirst.has(i));
    const second = participants.filter((_, i) => !inFirst.has(i));
    const firstPlan = planLanes(first);
    const secondPlan = planLanes(second);
    // 홀수 인원에서 합을 비교하면 한 명 많은 팀이 늘 세 보여서, 예상 승률처럼 평균 차이로 봄
    const averageGap = Math.abs(firstPlan.mmrSum / first.length - secondPlan.mmrSum / second.length);
    const score = averageGap * (participants.length / 2) + firstPlan.cost + secondPlan.cost;
    return { first, second, firstPlan, secondPlan, score };
  });

  const bestScore = Math.min(...candidates.map((c) => c.score));
  const similar = candidates.filter((c) => c.score <= bestScore + RESHUFFLE_TOLERANCE);
  const chosen = similar[Math.floor(Math.random() * similar.length)];

  // 어느 쪽이 레드/블루인지도 무작위 — 아니면 첫 번째 참가자가 항상 같은 진영이 됨
  const firstTeam: Team = Math.random() < 0.5 ? "TEAM_A" : "TEAM_B";
  const secondTeam: Team = firstTeam === "TEAM_A" ? "TEAM_B" : "TEAM_A";
  const toAssignments = (members: TeamBalancerParticipant[], plan: LanePlan, assignedTeam: Team) =>
    members.map((p, i) => ({ userId: p.userId, assignedTeam, assignedPosition: plan.positions[i] }));

  return [
    ...toAssignments(chosen.first, chosen.firstPlan, firstTeam),
    ...toAssignments(chosen.second, chosen.secondPlan, secondTeam),
  ];
}

export default balanceTeams;
