import type { DiscordEmbed } from "../../lib/discordEmbeds"; // 답장 메시지를 임베드(카드 형태)로 보내기 위해 사용

// 디스코드 인터랙션 요청 바디의 최소 타입 — 우리가 실제로 읽는 필드만 옮겨둠
// (전체 스펙: https://discord.com/developers/docs/interactions/receiving-and-responding).

// 1 = PING(엔드포인트 검증용), 2 = APPLICATION_COMMAND(슬래시 명령어 실행),
// 3 = MESSAGE_COMPONENT(메시지에 붙은 버튼 클릭 — /내전모집의 참가/확정 등)
export type DiscordInteractionType = 1 | 2 | 3;

export interface DiscordInteractionOption {
  name: string;
  value: string | number | boolean;
}

export interface DiscordInteractionData {
  // 슬래시 명령어일 때
  name?: string;
  options?: DiscordInteractionOption[];
  // 버튼 클릭·선택 메뉴일 때 — 만들 때 우리가 넣어둔 값(예: "recruit:join:12")
  custom_id?: string;
  // 선택 메뉴(매너 평가 대상 고르기)에서 고른 값들
  values?: string[];
}

export interface DiscordUser {
  // 스노우플레이크 ID — 닉네임과 달리 절대 안 바뀌어서 우리 유저와 연결하는 키로 씀
  id: string;
}

export interface DiscordInteraction {
  type: DiscordInteractionType;
  // 서버(길드) 밖 DM에서 명령어를 쓰면 없음 — 그룹 조회는 길드 전용이라 이 경우 안내만 함.
  guild_id?: string;
  // 서버 안에서 누르면 member.user, DM이면 user로 옴
  member?: { user: DiscordUser };
  user?: DiscordUser;
  data?: DiscordInteractionData;
  // 버튼이 붙어 있던 메시지와 그 채널 — 이 메시지가 내전 카드가 되면 위치를 저장해둠(discordCardSync)
  channel_id?: string;
  // 이 채널에서 봇이 가진 권한(비트 묶음, 십진수 문자열) — /알림채널에서 글을 쓸 수 있는지 확인
  app_permissions?: string;
  message?: { id: string; channel_id?: string };
  // 응답을 미룬 뒤(deferred) 결과를 보낼 때 쓰는 앱 ID와 인터랙션 토큰(15분 유효)
  application_id?: string;
  token?: string;
}

// 버튼 스타일: 1 = 파랑(Primary), 2 = 회색(Secondary), 3 = 초록(Success), 4 = 빨강(Danger)
export interface DiscordButton {
  type: 2;
  style: 1 | 2 | 3 | 4;
  label: string;
  custom_id: string;
  emoji?: { name: string };
  disabled?: boolean;
}

// type 3 = STRING_SELECT(드롭다운 선택 메뉴, 한 줄에 하나, 옵션 최대 25개)
export interface DiscordStringSelect {
  type: 3;
  custom_id: string;
  placeholder?: string;
  // 고를 수 있는 최소/최대 개수(생략하면 1개)
  min_values?: number;
  max_values?: number;
  options: Array<{ label: string; value: string; description?: string; emoji?: { name: string } }>;
}

// type 1 = ACTION_ROW(컴포넌트를 한 줄로 묶는 컨테이너 — 버튼은 최대 5개, 선택 메뉴는 1개)
export interface DiscordActionRow {
  type: 1;
  components: Array<DiscordButton | DiscordStringSelect>;
}

// 64 = EPHEMERAL(누른 사람에게만 보이는 메시지)
export const DISCORD_EPHEMERAL_FLAG = 64;

// Components V2(2026-10-11 /티어표에 도입) — 임베드 대신 컨테이너 안에 글·구분선·버튼을
// 자유롭게 배치. 이 플래그를 켠 메시지는 content/embeds를 같이 못 씀.
export const DISCORD_COMPONENTS_V2_FLAG = 1 << 15;

export interface DiscordTextDisplay {
  type: 10;
  content: string;
}

export interface DiscordSeparator {
  type: 14;
  divider?: boolean;
  spacing?: 1 | 2; // 1 = 좁게, 2 = 넓게
}

export interface DiscordContainer {
  type: 17;
  accent_color?: number;
  components: Array<DiscordTextDisplay | DiscordSeparator | DiscordActionRow>;
}

// 4 = CHANNEL_MESSAGE_WITH_SOURCE(새 메시지로 답장),
// 5 = DEFERRED_CHANNEL_MESSAGE("생각 중..."을 띄우고 결과는 나중에 — 명령어용),
// 6 = DEFERRED_UPDATE_MESSAGE(버튼 클릭을 받기만 하고 메시지는 그대로 둠),
// 7 = UPDATE_MESSAGE(버튼이 붙어 있던 그 메시지를 수정 — 모집 인원 갱신 등)
export interface DiscordInteractionResponse {
  type: 1 | 4 | 5 | 6 | 7;
  data?: DiscordMessageData;
}

// 답장 본문 — 봇 답장은 전부 embeds로 보내고, 본인에게만 보이는 짧은 안내만 content(+EPHEMERAL)로 보냄
export interface DiscordMessageData {
  content?: string;
  embeds?: DiscordEmbed[];
  components?: Array<DiscordActionRow | DiscordContainer>;
  flags?: number;
}
