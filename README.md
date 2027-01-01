# DS_LOL Backend

[![CI](https://github.com/DS-LOL-KR/DS_LOL_BACKEND/actions/workflows/ci.yml/badge.svg)](https://github.com/DS-LOL-KR/DS_LOL_BACKEND/actions/workflows/ci.yml)

친구들끼리 하는 리그 오브 레전드 **내전의 팀을 실력에 맞게 짜 주는 서비스**, DS_LOL의 API 서버입니다.
라이엇 전적과 우리끼리 한 내전 기록으로 MMR을 계산하고, 웹과 디스코드에서 모집부터 결과 입력까지 할 수 있습니다.

- 서비스: https://ds-lol.com
- 프론트엔드: [DS_LOL_FRONTEND](https://github.com/DS-LOL-KR/DS_LOL_FRONTEND)

## 주요 기능

- **그룹**: 초대 코드로 참가하고, 그룹마다 티어표와 내전 기록을 따로 관리
- **MMR·티어표**: 전체와 라인별 MMR을 계산해 그룹 안에서 1~5티어로 구분
- **팀 구성**: 팀마다 라인이 안 겹치게, MMR이 비슷하게 두 팀으로 나누고, 다시 섞거나 직접 조정
- **내전 기록**: 결과 입력, MMR 변동 내역, 참가자끼리 매너 평가
- **라이엇 연동**: 티어, 최근 전적, 챔피언 숙련도
  - 매일 밤 12시(한국 시간)에 새로 친 판이 있는 계정만 전적과 티어를 자동으로 갱신
- **디스코드 봇**: 디스코드 안에서 모집 → 팀 구성 → 결과 입력 → 매너 평가
  - 웹에서 결과를 입력해도 그룹 알림 채널에 매너 평가 버튼이 달린 결과 카드가 올라옴

| 디스코드 명령어 | 하는 일 |
|---|---|
| `/내전모집 [인원]` | 버튼으로 참가자를 모으고, 인원이 차면 자동으로 팀 구성 |
| `/티어표` | 연동된 그룹의 티어표 |
| `/전적 <닉네임>` | 그룹원의 내전 전적 |
| `/내전결과` | 끝난 내전 결과를 최근 판부터 넘겨 보기 |
| `/알림채널` | 내전 알림과 결과 카드를 이 채널로 받기 (그룹장). 안 정하면 봇을 처음 쓴 채널로 자동 지정 |

## 기술 스택

Node.js 24 · TypeScript · Express 4 · Prisma 5 · PostgreSQL 16 · Zod · Vitest · Docker

```mermaid
flowchart LR
  Web[웹 프론트엔드] -->|쿠키 로그인| API[Express API]
  Discord[디스코드] -->|서명된 요청| API
  API --> DB[(PostgreSQL)]
  API --> Riot[라이엇 API]
  API --> Google[구글 로그인]
  API -->|알림·카드 수정| Discord
```

## 로컬에서 실행하기

Node.js 24와 Docker가 필요합니다.

```bash
git clone https://github.com/DS-LOL-KR/DS_LOL_BACKEND.git
cd DS_LOL_BACKEND
npm ci
cp .env.example .env          # 아래 표를 보고 값 채우기
docker compose up -d db       # PostgreSQL만 실행
npx prisma migrate deploy     # 테이블 생성
npm run db:seed               # 게임 목록 추가 (처음 한 번 필수)
npm run dev                   # http://localhost:4000
```

`curl http://localhost:4000/health`가 `{"status":"ok"}`를 돌려주면 정상입니다.

서버까지 Docker로 띄우려면 `docker compose up -d --build`를 쓰세요. 마이그레이션은 컨테이너가 시작될 때 자동으로 적용됩니다.

### 환경변수

전체 목록과 설명은 [`.env.example`](.env.example)에 있습니다. `.env`는 커밋하지 마세요.

| 변수 | 필수 | 설명 |
|---|:---:|---|
| `DATABASE_URL` | ✅ | PostgreSQL 주소 |
| `JWT_SECRET` | ✅ | 로그인 토큰 서명 키. 긴 랜덤 문자열 |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | ✅ | 구글 로그인. 리디렉션 URI는 구글 콘솔에 등록한 값과 같아야 함 |
| `RIOT_API_KEY` | ✅ | [라이엇 개발자 포털](https://developer.riotgames.com)에서 발급. 개발용 키는 24시간마다 만료 |
| `CORS_ORIGIN` | | 프론트엔드 주소. 기본값 `http://localhost:5173` |
| `ADMIN_EMAILS` | | 서비스 관리자의 구글 계정 이메일. 여러 명이면 쉼표로 구분 |
| `DISCORD_*` | | 디스코드 봇. 비워 두면 봇 기능만 꺼짐 |
| `AWS_*` | | 프로필 이미지를 S3에 저장할 때. 비워 두면 로컬 디스크에 저장 |

### 명령어

| 명령어 | 설명 |
|---|---|
| `npm run dev` | 개발 서버 (파일이 바뀌면 재시작) |
| `npm run build` / `npm start` | 빌드 / 빌드 결과 실행 |
| `npx vitest run` | 테스트 (DB 없이 실행됨) |
| `npm run lint` | ESLint |
| `npm run db:migrate` | 스키마 변경 후 마이그레이션 생성 |
| `npm run db:studio` | 브라우저에서 DB 보기 |

## 폴더 구조

```
src/
├── app.ts            미들웨어와 라우터 연결
├── server.ts         서버 시작과 종료
├── config/           환경변수 검증, Prisma 클라이언트
├── lib/              MMR 공식(mmr.ts), 팀 나누기(teamBalancer.ts) 등 공용 코드
├── middlewares/      로그인·권한 확인, 요청 횟수 제한, 에러 처리
└── modules/
    ├── auth/           구글 로그인, 로그아웃
    ├── users/          프로필
    ├── game-accounts/  라이엇 계정과 전적, MMR 재계산
    ├── groups/         그룹과 멤버
    ├── tiers/          티어표
    ├── matches/        내전, 팀 구성, 결과, 매너 평가
    └── discord/        슬래시 명령어와 버튼
prisma/               스키마, 마이그레이션, 시드
tests/                Vitest 테스트
```

## MMR 계산

저장된 기록으로 매번 처음부터 다시 계산합니다. 그래서 같은 기록이면 몇 번을 계산해도 결과가 같습니다.

```
MMR = 라이엇 티어 기준점 + 내전 결과 + 라인전 성과 + 챔프 폭 + 매너
```

| 항목 | 반영 방식 |
|---|---|
| 라이엇 솔로랭크 티어 | 출발점. 실버 II와 언랭이 1000, 티어 한 단계당 80점 |
| 내전 결과 | Elo 방식(K=32). 예상을 뒤집을수록 크게 변동 |
| 라인전 성과 | 같은 라인 상대와 KDA·CS·딜량 비교. 한 판에 최대 ±10. 최근 30판만 세고, 솔로랭크가 있으면 솔로랭크만, 없으면 일반 게임까지 |
| 챔프 폭 | 최근 100판 기준 -80(원챔) ~ +40(여러 챔프) |
| 매너 평가 | 3.5점 기준 1점당 10점 |

- **라인별 MMR**은 여기에 그 라인의 승률과 판수를 더해 계산합니다. 익숙하지 않은 라인은 낮아집니다.
- **그룹 화면**에서는 다른 그룹에서 한 내전 결과를 빼고 계산합니다.
- 5분 안에 끝난 **다시하기 판**은 세지 않습니다.
- 공식을 바꿀 때 `src/lib/mmr.ts`의 `CURRENT_MMR_VERSION`을 올리면, 서버가 시작될 때 모든 계정을 다시 계산합니다.

## API

기본 경로는 `/api`입니다. 로그인하면 `httpOnly` 쿠키가 발급되고, 🔓 표시가 없는 API는 로그인이 필요합니다.

<details>
<summary><b>엔드포인트 전체 보기</b></summary>

**로그인**

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/auth/google` 🔓 | 구글 로그인 시작 |
| GET | `/auth/google/callback` 🔓 | 구글 로그인 콜백 |
| POST | `/auth/logout` 🔓 | 로그아웃 |

**프로필**

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET, PATCH | `/users/me` | 내 프로필 조회, 수정 (`isAdmin`: 서비스 관리자인지) |
| DELETE | `/users/me` | 회원 탈퇴. 개인정보와 전적을 지우고, 끝난 내전에는 "탈퇴한 사용자"로 남음 (그룹장은 위임 먼저) |
| GET | `/users/:id` | 다른 사람 프로필 |
| POST | `/users/me/profile-image` | 프로필 사진 업로드 (jpg, png, webp / 5MB, 256px webp로 줄여서 저장) |
| POST, DELETE | `/users/me/discord` | 디스코드 계정 연결, 해제 |
| GET | `/users/me/mmr-history` | 내 MMR 변동 (`groupId`, `limit`, `before`) |

**게임 계정과 전적**

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/games` 🔓 | 게임 목록 |
| GET, POST | `/users/me/game-accounts` | 내 게임 계정 목록, 연동 |
| DELETE | `/users/me/game-accounts/:id` | 연동 해제 |
| GET | `/game-accounts/:id/stats` | 티어, MMR, 라인별 기록 |
| POST | `/game-accounts/:id/refresh` | 티어와 숙련도 갱신 |
| PATCH | `/game-accounts/:id/preferred-position` | 주 라인, 부 라인 지정 |
| GET | `/game-accounts/:id/match-history` | 전적 (`limit`, `position`) |
| POST | `/game-accounts/:id/match-history/sync` | 최근 전적 가져오기 |
| GET | `/game-accounts/:id/champion-masteries` | 챔피언 숙련도 |
| GET | `/game-accounts/:id/champion-stats` | 챔피언별 승률 |

**그룹과 티어표**

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET, POST | `/groups` | 내 그룹 목록, 그룹 생성 |
| POST | `/groups/join` | 초대 코드로 참가 |
| GET | `/groups/:id` | 그룹 상세와 멤버 |
| DELETE | `/groups/:id` | 그룹 삭제 (그룹장) |
| PATCH | `/groups/:id/owner` | 그룹장 위임 (그룹장) |
| POST | `/groups/:id/invite-code/refresh` | 초대 코드 재발급 (그룹장) |
| PATCH | `/groups/:id/discord-guild` | 디스코드 서버 연동 (그룹장) |
| GET | `/groups/:id/discord-guild/invite-url` | 봇 초대 링크 (그룹장) |
| DELETE | `/groups/:id/members/me` | 그룹 탈퇴 |
| DELETE | `/groups/:id/members/:userId` | 멤버 추방 (그룹장) |
| GET | `/groups/:id/tiers` | 티어표 (`position`) |
| POST | `/groups/:id/tiers/refresh` | 그룹원 전적 한 번에 갱신 |
| POST | `/groups/:id/tiers/recalculate` | 티어표 다시 만들기 (그룹장) |

**관리자**

`ADMIN_EMAILS`에 적힌 계정만 쓸 수 있습니다. 그룹장과는 별개 권한입니다. 관리자는 같은 그룹이 아닌 사람의 MMR과 전적, 속하지 않은 그룹의 내전·팀 구성·티어표·그룹원도 조회할 수 있습니다. 조회만 되고 갱신, 내전 만들기, 결과 입력, 추방 등은 막힙니다. 속하지 않은 그룹의 초대 코드는 `null`로 내려갑니다.

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/admin/users` | 최근 가입한 순서의 가입자 목록 (`limit`, `before`) |

**내전**

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET, POST | `/groups/:id/matches` | 내전 목록 (`limit`, `before`), 생성 |
| GET | `/matches/:id` | 내전 상세와 팀 분석 |
| DELETE | `/matches/:id` | 내전 삭제. MMR과 매너 점수도 되돌림 (만든 사람, 그룹장) |
| POST | `/matches/:id/teams/generate` | 팀 자동 구성 ※ |
| PATCH | `/matches/:id/teams` | 팀 직접 조정 ※ |
| POST | `/matches/:id/finish` | 결과 입력 ※ |
| POST | `/matches/:id/duplicate-teams` | 같은 팀으로 다음 판 ※ |
| GET | `/matches/:id/mmr-changes` | 이 판의 MMR 변동 |
| POST | `/matches/:id/evaluations` | 매너 평가 (참가자) |
| GET | `/matches/:id/evaluations/me` | 내가 이미 평가한 사람 |

※ 참가자, 내전을 만든 사람, 그룹장만 가능

**디스코드** (디스코드가 직접 호출)

| 메서드 | 경로 | 설명 |
|---|---|---|
| POST | `/discord/interactions` 🔓 | 슬래시 명령어와 버튼. 서명으로 검증 |
| GET | `/discord/oauth/callback` 🔓 | 봇 초대 후 그룹 연동 |

</details>

에러는 모두 같은 형식입니다.

```json
{ "error": { "message": "그룹을 찾을 수 없습니다.", "details": null } }
```

## 기여하기

1. `main`에서 브랜치를 만들어 작업합니다.
2. `npm run lint`, `npm run build`, `npx vitest run`이 통과하는지 확인합니다.
3. `main`으로 PR을 올립니다. CI가 린트, 타입체크, 테스트, 마이그레이션을 검사합니다.

---

DS_LOL은 라이엇 게임즈가 만들거나 보증하는 서비스가 아닙니다. League of Legends와 Riot Games는 Riot Games, Inc.의 상표입니다.
