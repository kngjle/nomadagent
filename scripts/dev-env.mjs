#!/usr/bin/env node
// `npm run dev` 가 `--import` 로 먼저 읽는 파일 — 저장소 뿌리의 `.env` 를 있으면 불러온다.
//
// `--env-file-if-exists` 를 CLI 에 주지 않는 이유: `node --watch` 는 env 파일도 감시
// 대상에 넣기 때문에, 파일이 없으면 감시를 걸다 ENOENT 로 죽는다. (그때 같이 뜬 서버
// 자식 프로세스는 남아서 응답은 하지만, 감시자가 죽었으니 소스 수정이 반영되지 않는다.)
// 여기서 존재할 때만 읽으면 `--watch` 가 그대로 살아 있다.
//
// 이미 있는 환경변수는 덮어쓰지 않는다 (`--env-file` 과 같은 규칙).
// `STORAGE=memory` 는 `npm run dev` 스크립트가 준다.
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const envFile = resolve(import.meta.dirname, "..", ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
