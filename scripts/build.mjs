#!/usr/bin/env node
// 세 개의 fat 번들 — 설치본은 이 파일들만으로 돈다.
//
//   dist/cf-worker.mjs    `src/runtimes/cf-worker.ts` — Cloudflare Worker 와 `Assistant` Durable Object
//   dist/node-server.mjs  `src/runtimes/node-server.ts` — 일반 서버·Cloud Run 이 실행하는 에이전트 (SQLite·Firestore·memory)
//   dist/cli.mjs          `src/cli/index.ts` — `ownagent`(npx ownagent) CLI
//
// 런타임 의존성(`@earendil-works/*`, `@modelcontextprotocol/client`, `agents`)은 모두 번들
// 안에 들어가고, 밖에 두는 것은 Node 런타임이 주는 `node:*` 와 Cloudflare 가 주는
// `cloudflare:*` 뿐이다. 그래서 설치본의 `dependencies` 는 비어 있다.
import { chmodSync, mkdirSync, rmSync, statSync } from "node:fs";
import { build } from "esbuild";

const REMOTE = ["node:*"];
const common = { bundle: true, format: "esm", legalComments: "none", logLevel: "warning" };

// 이전 빌드를 지우고 세 파일만 남긴다 — 패키지에 쓰지 않는 산출물이 섞이지 않게 한다.
rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });

await Promise.all([
	// Worker: wrangler 가 쓰는 조건(workerd·worker)을 그대로 주어 workers 판 코드를 고르게 한다.
	build({
		...common,
		entryPoints: ["src/runtimes/cf-worker.ts"],
		outfile: "dist/cf-worker.mjs",
		platform: "browser",
		conditions: ["workerd", "worker"],
		target: "es2022",
		external: ["cloudflare:*", ...REMOTE]
	}),
	// 서버: 모델 호출과 HTTP 까지 하나의 실행 파일이 맡는다.
	build({
		...common,
		entryPoints: ["src/runtimes/node-server.ts"],
		outfile: "dist/node-server.mjs",
		platform: "node",
		target: "node22",
		external: REMOTE
	}),
	// CLI: Node 내장 모듈만 쓴다.
	build({
		...common,
		entryPoints: ["src/cli/index.ts"],
		outfile: "dist/cli.mjs",
		platform: "node",
		target: "node22",
		external: REMOTE
	})
]);

// npm 이 bin 을 실행할 때 권한을 맞춰 주지만, 체크아웃에서 바로 실행할 수 있게 둔다.
chmodSync("dist/cli.mjs", 0o755);

for (const file of ["dist/cf-worker.mjs", "dist/node-server.mjs", "dist/cli.mjs"]) {
	// stdout 은 `npm pack --json` 같은 기계가 읽는 자리다 — 진행 출력은 stderr 로 보낸다.
	console.error(`${file}  ${(statSync(file).size / 1024 / 1024).toFixed(1)} MB`);
}
