# OwnAgent

**내 소유로 돌아가는 AI 에이전트.** 내 클라우드·내 서버에 만들고, 코드만 바꾸고, 통째로 옮기고, 완전히 지운다.
CLI 이름은 `ownagent` 이다.

- **자기 소유** — 내 계정·내 API 키로 돌고, 대화와 기억은 내 저장소에 남으며, `AUTH_TOKEN` 하나로 잠근다.
- **AG-UI** — 표준 AG-UI(`POST /agent`, HTTP + SSE)를 말한다. 내장된 한 장짜리 웹 채팅으로 바로 쓰고, 다른 AG-UI 클라이언트로도 붙는다.
- **기억** — [`pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) 위에서 대화·설정·문서가 남는다. 껐다 켜도, 다시 배포해도 이어진다.
- **이사** — 에이전트가 자기 상태를 `/_export` 로 내주고 `/_import` 로 받는다. 그래서 Cloudflare ↔ Cloud Run ↔ 내 서버 사이를 기억 그대로 옮긴다.
- **단일 패키지** — `npx ownagent` 하나. 사용자 PC 에서 빌드도 `npm install` 도 하지 않는다 (배포용 번들이 패키지에 들어 있다).

```bash
npx ownagent create mybot
# → 어디에 올릴까요? (cf · gcp · server) → AI 키 → 끝
# → URL 과 AUTH_TOKEN 을 출력한다
```

## 요구 사항

- Node.js 22.18 이상 (CLI 와 server 구성)
- 구성별로: Cloudflare 는 `npx wrangler login` 한 번, GCP 는 `gcloud auth login` 과 결제 계정이 붙은 프로젝트,
  server 는 그 기기의 Node (원격이면 `--host user@host` 의 SSH)

## 명령

| 명령 | 하는 일 |
|---|---|
| `ownagent create <이름>` | 타깃을 고르고 배포한다. 끝나면 **접속 URL 과 `AUTH_TOKEN`** 을 출력한다 |
| `ownagent upgrade <이름>` | 대화·기억·`AUTH_TOKEN` 은 두고 코드/이미지만 최신으로 바꾼다 |
| `ownagent move <이름> --from cf --to gcp` | 원본 `/_export` → 새 곳에 만들기(같은 토큰) → `/_import` → 헬스·세션 확인 → 원본 삭제 |
| `ownagent delete <이름>` | 그 구성의 에이전트와 데이터를 완전히 지운다 (`--delete-data` 로 GCP 의 Firestore DB 까지) |

모든 명령이 `--dry-run` 을 받는다. 아무것도 만들지·지우지 않고 계획만 보여 준다.

```bash
# Cloudflare (Workers AI 무료 모델, 카드 등록 없이)
ownagent create mybot --target cf

# GCP (Cloud Run + 이 에이전트만의 Firestore 데이터베이스 mybot-db)
ownagent create mybot --target gcp --project my-project --region us-central1
#   Gemini 키를 주지 않으면 같은 프로젝트에 서비스계정 바인딩 키를 만들어 넣는다

# 내 서버 (이 기기 또는 SSH 원격)
ownagent create mybot --target server --gemini-key "$GEMINI_API_KEY"
ownagent create mybot --target server --host ubuntu@10.0.0.5 --port 9000

# 이사
ownagent move mybot --from cf --to gcp --url https://mybot.xxx.workers.dev --token <원본 토큰>

# 기억은 두고 코드만
ownagent upgrade mybot --target cf

# 완전히 지우기
ownagent delete mybot --target gcp --delete-data
```

### 옵션 (요약)

```
--target cf|gcp|server   올릴 곳 (없으면 설명과 함께 고르게 한다)
--model <id>             이 에이전트의 기본 모델
--prompt <text>          시스템 프롬프트 (--prompt-file <경로> 도 있다)
--token <secret>         AUTH_TOKEN (없으면 새로 만들어 출력한다)
--gemini-key <key>       gcp·server 의 Gemini 키 (없으면 GEMINI_API_KEY, 그것도 없으면 묻는다)
--dry-run                계획만
--yes                    삭제 확인(이름 다시 입력)을 건너뛴다
--delete-data            gcp 의 Firestore 데이터베이스까지 지운다
--project --region       gcp
--host --port --dir      server
```

## 에이전트의 HTTP 표면

| 경로 | 무엇 |
|---|---|
| `GET /` | 한 장짜리 웹 채팅. `AUTH_TOKEN` 을 한 번 넣으면 이 브라우저에 기억한다 |
| `GET /health` | 살아 있는지 (토큰 없이) |
| `GET /models` | 이 배포가 쓸 수 있는 모델과 기본 모델 |
| `POST /ask` | `{ prompt, sessionId?, model? }` — 한 번 묻고 답을 기다린다 |
| `POST /agent` | AG-UI 1.0 실행. `threadId`·`runId`·`messages` 로 들어와 SSE 로 흘러 나간다 |
| `GET /sessions` | 최근 대화 |
| `GET /_export` | 에이전트 전체 상태를 한 장의 JSON 스냅샷으로 |
| `POST /_import` | 스냅샷을 복원한다 (이미 있는 기록은 건너뛴다) |

`/` 와 `/health` 를 뺀 모든 경로는 `Authorization: Bearer <AUTH_TOKEN>` 이 필요하다.
`AUTH_TOKEN` 을 비워 두면(개발용) 열린 채로 뜬다 — 공개 주소에서는 쓰지 않는 편이 좋다.

```bash
curl https://mybot.xxx.workers.dev/health
curl -H "Authorization: Bearer $TOKEN" https://mybot.xxx.workers.dev/sessions
curl -H "Authorization: Bearer $TOKEN" -X POST https://mybot.xxx.workers.dev/ask \
  -H 'Content-Type: application/json' -d '{"prompt":"안녕"}'
```

## 이사는 어떻게 되는가

에이전트는 플랫폼의 데이터베이스에 직접 붙지 않는다. 대신 자기 `pi-durable` `Storage` 를 읽어
대화·기록·태스크·제출·문서와 AG-UI 스레드·MCP 서버를 **한 장의 JSON** 으로 내보내고,
받는 쪽은 그 JSON 을 자기 `Storage.commit()` 으로 다시 쓴다. 그래서 런타임이 달라도
(Durable Object SQLite ↔ SQLite 파일 ↔ Firestore) 옮길 수 있다.

`ownagent move` 는 그 두 엔드포인트만 쓴다:

```
원본 GET /_export  →  대상 ownagent create (같은 AUTH_TOKEN 유지)  →  대상 POST /_import
                   →  /health · /sessions 로 확인  →  확인을 받으면 원본 delete
```

## 구성별로 무엇이 만들어지는가

| 구성 | 실행 | 저장 | 지울 때 |
|---|---|---|---|
| `cf` | Cloudflare Worker + `Assistant` Durable Object, Workers AI 모델 | Durable Object 의 SQLite | Worker 와 함께 사라진다 |
| `gcp` | Cloud Run 서비스 (1 인스턴스, 공개, API 는 토큰으로 잠금) | Firestore 데이터베이스 `<이름>-db` (문서·인덱스) | 서비스 + `--delete-data` 면 DB 까지 |
| `server` | Node 프로세스 (`~/.ownagent/agents/<이름>/`, 원격이면 SSH) | 그 기기의 SQLite 파일 | 프로세스를 멈추고 폴더를 지운다 |

Cloud Run 이 `--max-instances=1` 인 것은 비용이 아니라 정합성 때문이다 — `pi-durable` 은 한 저장소에
한 프로세스만 쓰는 것을 전제로 한다.

## 개발

```bash
npm install
npm run check     # tsc (Node 쪽) + tsc (Worker 쪽)
npm run build     # dist/cf-worker.mjs · dist/node-server.mjs · dist/cli.mjs
npm test          # 상태 이사·AG-UI·라우트·서버(SQLite/memory)·CLI
npm run dev       # 소스에서 바로 메모리 모드로 실행 (디스크에 흔적 없음, --watch)
```

`npm run dev` 는 빌드(`dist/`) 없이 `src/runtimes/node-server.ts` 를 그대로 띄운다. `STORAGE=memory`
라서 대화도 파일도 프로세스를 끄면 사라지고, 소스를 고치면 `--watch` 가 다시 띄운다.
`GEMINI_API_KEY` 는 환경변수로 주거나 저장소 뿌리의 `.env` 에 둔다 (`.env` 는 git 에 올리지 않는다).
`.env` 는 `scripts/dev-env.mjs` 가 있을 때만 읽으므로, 없어도 그대로 기동한다.
기본 주소는 `http://127.0.0.1:8787/` 이고, `PORT`·`HOST`·`AUTH_TOKEN` 도 환경변수로 바꿀 수 있다.

### 구조

```
src/
├── agent/                ★ 본체 — 어디서 돌든 같은 에이전트
│   ├── core.ts           pi-durable 하네스 · 모델 선택 · AG-UI 실행
│   ├── agui.ts           AG-UI 1.0 이벤트와 SSE 스트림
│   ├── ownership.ts      /_export · /_import 스냅샷 (런타임 사이의 유일한 규약)
│   ├── routes.ts         /health · /models · /ask · /agent · /sessions · /_export · /_import · /
│   ├── models.ts         모델 목록 (Workers AI · Gemini)
│   ├── mcp.ts            원격 MCP 서버 연결과 도구 등록
│   └── ui.ts             한 장짜리 웹 채팅
├── runtimes/             에이전트가 올라타는 곳
│   ├── cf-worker.ts      Cloudflare Worker + Durable Object
│   ├── node-server.ts    일반 서버(SQLite) · npm run dev(memory) · Cloud Run 공용 서버
│   ├── gcp-cloudrun.ts   Cloud Run 의 Firestore 런타임
│   └── firestore.ts      Firestore 위의 pi Storage
└── cli/
    ├── index.ts          create · upgrade · move · delete
    ├── kit.ts            공통 도구와 타깃 규약
    ├── targets/          cf.ts · gcp.ts · server.ts (플랫폼을 아는 유일한 곳)
    └── lib/              gcloud · Firestore Admin REST
```

## 알아 둘 것

- `pi-durable` 은 experimental 이다. 마이너 버전 사이에 저장 포맷 호환이 보장되지 않으므로, 이 패키지는
  `@earendil-works/*` 를 정확한 버전으로 고정한다.
- 이 버전에는 **목록(`list`)·로컬 캐시 파일·매직링크·QR 이 없다.** 에이전트가 여럿이면 각자의 URL 을
  보관하고, `move` 는 `--url`·`--token` 으로 원본을 지정한다.
- 무료 한도(Cloudflare Workers AI, Cloud Run·Firestore 월간 무료량) 안이면 요금은 0원이고, 넘은 만큼만 과금된다.
- `/_export` 스냅샷에는 대화 전부와 **MCP 서버의 헤더 값(자격 증명일 수 있다)** 이 들어간다. `AUTH_TOKEN` 뒤에 있고,
  `ownagent move` 는 메모리에서 주고받지만, 파일로 떠 두었다면 그 파일도 비밀처럼 다뤄야 한다.

## 라이선스

MIT
