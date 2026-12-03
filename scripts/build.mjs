#!/usr/bin/env node
// 세 개의 fat 번들 — 설치본은 이 파일들만으로 돈다.
//
//   dist/cf-worker.mjs    `src/runtimes/cf-worker.ts` — Cloudflare Worker 와 `Agent` Durable Object
//   dist/node-server.mjs  `src/runtimes/node-server.ts` — 일반 서버·Cloud Run 이 실행하는 에이전트 (SQLite·Firestore·memory)
//   dist/cli.mjs          `src/cli/index.ts` — `nomadagent`(npx nomadagent) CLI
//
// 런타임 의존성(`@earendil-works/*`, `@modelcontextprotocol/client`, `agents`)은 모두 번들
// 안에 들어가고, 밖에 두는 것은 Node 런타임이 주는 `node:*` 와 Cloudflare 가 주는
// `cloudflare:*` 뿐이다. 그래서 설치본의 `dependencies` 는 비어 있다.
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { build } from "esbuild";

const REMOTE = ["node:*"];
const common = { bundle: true, format: "esm", legalComments: "none", logLevel: "warning" };

// Node 번들은 ESM 이라 `require` 가 없는데, 안에 들어간 의존성 중에는 CJS 코드가 남아
// `require("child_process")` 처럼 동적 require 를 부른다. esbuild 의 `__require` 쉼은
// 그때마다 `Dynamic require of "..." is not supported` 를 던지므로, 번들 맨 앞에서
// 이 파일 기준의 require 를 만들어 준다. (Worker 번들은 이 배너를 쓰지 않는다 — workerd
// 에는 `node:module` 이 없다.)
const NODE_REQUIRE_BANNER =
	'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);';

// 배포되는 Node 런타임은 단일 파일(`dist/node-server.mjs`)이고 그 옆에 `node_modules` 가
// 없다. 내장 `codemode` 확장의 QuickJS sandbox 는 wasm 이 필요한데 `quickjs-wasi` 의
// 파일을 런타임에 찾을 수 없으므로, 번들 맨 앞에 wasm 을 base64 로 심어 둔다
// (`src/agent/builtins.node.ts` 가 이 값을 읽어 컴파일한다). 파일이 없는 체크아웃에서는
// 그냥 빼고, 그때는 패키지의 파일을 읽는 fallback 이 쓴다.
function quickjsBanner() {
	try {
		const wasm = readFileSync(createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm"));
		return `globalThis.__nomadagentQuickJSWasm = ${JSON.stringify(wasm.toString("base64"))};`;
	} catch {
		console.error("quickjs-wasi/quickjs.wasm not found — the node bundle loads it from node_modules at runtime");
		return "";
	}
}
const QUICKJS_BANNER = quickjsBanner();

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
		external: REMOTE,
		banner: { js: [NODE_REQUIRE_BANNER, QUICKJS_BANNER].filter((line) => line !== "").join("\n") }
	}),
	// CLI: Node 내장 모듈만 쓴다. `--ext` 일 때만 esbuild 를 동적으로 import 하므로
	// 번들에 넣지 않고, 설치본의 dependencies 로 둔다(배포 시점에 확장을 묶는 데 쓴다).
	build({
		...common,
		entryPoints: ["src/cli/index.ts"],
		outfile: "dist/cli.mjs",
		platform: "node",
		target: "node22",
		external: ["esbuild", ...REMOTE],
		banner: { js: NODE_REQUIRE_BANNER }
	})
]);

// npm 이 bin 을 실행할 때 권한을 맞춰 주지만, 체크아웃에서 바로 실행할 수 있게 둔다.
chmodSync("dist/cli.mjs", 0o755);

for (const file of ["dist/cf-worker.mjs", "dist/node-server.mjs", "dist/cli.mjs"]) {
	// stdout 은 `npm pack --json` 같은 기계가 읽는 자리다 — 진행 출력은 stderr 로 보낸다.
	console.error(`${file}  ${(statSync(file).size / 1024 / 1024).toFixed(1)} MB`);
}
