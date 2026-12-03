#!/usr/bin/env node
// CLI 시험 (`src/cli/index.ts` 를 직접 import 하고, 타깃·HTTP 만 가짜로 바꾼다):
//   node test/cli-test.mjs
//  - 인자 파싱: --이름 값 · --이름=값 · 불리언 · 위치 인자 · 모르는 옵션.
//  - create/upgrade/delete 가 고른 타깃의 그 명령을 부르고, AUTH_TOKEN 을 만들어 넘긴다.
//  - move 가 원본 /_export → 대상 create(새 토큰 발급) → /health 준비 대기 → /_import → 확인 → 원본 delete 순서로 움직인다.
//  - move 는 새로 만든 대상의 /health 가 답할 때까지 기다린 뒤에 /_import 하고, 그래도 404/503·연결 실패가 오면
//    잠깐 재시도한다. 끝내 답하지 않으면 /_import 없이 실패하고, 만든 대상은 지울 수 있게 주소·토큰을 남긴다.
//  - move 는 --url 을 받지 않는다: 주소는 언제나 원본 타깃이 찾고, --token 은 원본 토큰이다.
//  - move 는 원본이 기록한 --ext 목록을 대상 create 에 넘겨, 확장도 함께 옮긴다 (--no-ext 면 빈 목록).
//  - ext list/install/remove: 배포가 PACKAGE_EXTENSIONS 로 남긴 목록을 읽어 보여 주고, install/remove 는
//    그 기록을 고친 뒤 upgrade 경로로 다시 배포한다. 바랄 게 없으면 배포하지 않고, --dry-run 은 계획만 낸다.
//  - --dry-run 이면 아무것도 부르지 않는다.
//  - create 는 같은 이름의 에이전트가 이미 있으면 세 타깃 모두 멈추고 upgrade 를 안내한다
//    (server 는 기존 agent.env 를 그대로 두고, upgrade 는 그대로 진행해 토큰을 지킨다).
//  - server 는 --port 로 준 포트가 이미 쓰이면 파일을 쓰기 전에 멈추고, --port 가 없으면 기본
//    포트부터 20개를 보고 첫 빈 포트를 쓰며(다 차 있으면 그 범위를 알려 주고 멈춘다), 시작 직후
//    방금 띄운 pid 가 죽었으면 다른 프로세스가 /health 에 답해도 배포 성공으로 넘기지 않는다.
//  - cf 타깃의 스테이징·vars: 놓인 번들 경로와 wrangler.jsonc 의 "main"·deploy 인자가 서로 맞고,
//    AUTH_TOKEN 은 secret put 이 아니라 wrangler.jsonc 의 vars 로 간다.
//  - cf 의 upgrade·locate 는 그 vars 를 Cloudflare API(.../workers/scripts/<name>/settings)로 되읽어
//    기존 토큰·모델·프롬프트를 지킨다 (예전 secret Worker 는 --token 을 안내하며 멈춘다).
//  - move 는 세 타깃 모두 원본 토큰을 지킨다: 원본이 읽어 준 토큰으로 /_export 하고, 원본은 바뀌지 않는다.
//  - gcp create 는 Cloud Run API 가 꺼져 있어 describe 가 실패해도 멈추지 않고 API 활성화·배포로 넘어간다.
//  - gcp create 는 Firestore 인덱스 만들기를 먼저 요청만 하고(READY 를 기다리지 않고),
//    그 사이에 `gcloud run deploy` 를 돌린 뒤, 배포가 끝난 다음에 남은 인덱스가 READY 인지 확인한다.
//  - ensureIndexes 의 waitForReady 는 이미 있는데 아직 READY 가 아닌 인덱스를 "있음"으로 넘기지 않고 기다린다.
//  - gcp delete 는 cf·server 처럼 한 번의 확인으로 서비스와 전용 Firestore DB(agent-<name>)를 함께 지운다
//    (--delete-data 는 없다). (default) 와 다른 에이전트의 DB 는 건드리지 않는다.
//  - gcp 존재 확인이 정말 알 수 없는 오류로 실패하면 gcloud 가 한 말을 함께 보여 준다.
//  - list 가 타깃마다 지금 있는 에이전트를 스스로 조회한다: server 는 agents/<이름>/agent.env 와 pid,
//    gcp 는 FIRESTORE_DATABASE 가 agent-<이름>·<이름>-db 인 서비스만, cf 는 AGENT DO 바인딩이 있는 Worker 만.
//    읽을 수 없는 타깃은 건너뛰고 나머지는 계속 내되, --target 으로 지목한 타깃이면 실패한다.
//  - cf list 도 같은 vars 를 Cloudflare API 로 읽어 DEFAULT_MODEL 을 붙인다.
//  - gcloud: 로그인한 계정이 없을 때의 "No credentialed accounts." 를 계정으로 읽지 않고 로그인하며,
//    ~/google-cloud-sdk 에 이미 있는 gcloud 는 PATH 에 붙여 쓰고, 새 설치는 사용자가 직접 답하도록
//    터미널을 붙여(runInteractive) 실행한다 (셸 rc 파일은 직접 읽거나 고치지 않는다).
//    list 가 쓰는 gcloudProblem 도 같은 경로를 조용히 찾아 쓴다.
//  - gcloud: 프로젝트 목록이 비면 어떤 계정으로 조회했는지와 gcloud auth login·projects create 를 안내한다.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { HttpStatusError, parse, runCli, usage } from "../src/cli/index.ts";
import { cf as realCf } from "../src/cli/targets/cf.ts";
import { gcp as realGcp } from "../src/cli/targets/gcp.ts";
import { FIRESTORE_INDEXES, ensureIndexes } from "../src/cli/lib/firestore-admin.ts";
import { server as realServer } from "../src/cli/targets/server.ts";
import {
	capture,
	cleanStages,
	ensureBundle,
	modelText,
	portOf,
	providerKeys,
	promptText,
	runInteractive,
	stage,
	textOf,
	tokenText
} from "../src/cli/kit.ts";
import { ensureGcloud, ensureGcloudAuth, gcloudProblem, resolveProject, sdkBin } from "../src/cli/lib/gcloud.ts";
import { DATABASE_PREFIX, MAX_AGENT_NAME, databaseIdError, databaseIdFor } from "../src/cli/lib/firestore-admin.ts";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));

let passed = 0;
const failures = [];
function check(name, condition, detail) {
	if (condition) {
		passed += 1;
		console.log(`  ok   ${name}`);
		return;
	}
	failures.push(name);
	console.log(`  FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`);
}

// ── 인자 ────────────────────────────────────────────────────────────────
const parsed = parse(["create", "mybot", "--target", "gcp", "--model=gemini-2.5-flash", "--dry-run", "--region", "us-central1"]);
check("명령과 이름을 읽는다", parsed.positionals[0] === "create" && parsed.positionals[1] === "mybot", JSON.stringify(parsed));
check("--이름 값을 읽는다", parsed.values.target === "gcp");
check("--이름=값 을 읽는다", parsed.values.model === "gemini-2.5-flash");
check("불리언 플래그", parsed.values["dry-run"] === true);
check("타깃의 플래그도 값으로 받는다", parsed.values.region === "us-central1");
check("모르는 옵션은 오류", parse(["create", "--nope"]).error === undefined && parse(["-x"]).error !== undefined, JSON.stringify(parse(["-x"])));
check("같은 플래그 두 번은 배열", Array.isArray(parse(["--project", "a", "--project", "b"]).values.project));

const help = usage();
check("도움말에 다섯 명령이 있다", ["create", "upgrade", "list", "move", "delete"].every((word) => help.includes(`ownagent ${word}`)), "");
check("도움말에 dev 명령이 없다", !help.includes("ownagent dev"));
check("도움말에 세 구성이 있다", ["cf", "gcp", "server"].every((key) => help.includes(key)));
check("도움말이 영어다", ["Usage", "Targets (--target)", "Common options", "Target options", "Delete"].every((word) => help.includes(word)), help.split("\n")[0]);
check("도움말에 --url 옵션이 없다", !help.includes("--url"), help.split("\n").filter((line) => line.includes("--url")).join(" | "));
check(
	"도움말에 --delete-data 옵션이 없다 (delete 는 데이터까지 지운다)",
	!help.includes("--delete-data") && help.includes("--yes"),
	help.split("\n").filter((line) => line.includes("--delete-data") || line.includes("--yes")).join(" | ")
);
check(
	"README 에 --delete-data 가 남아 있지 않다",
	!readFileSync(join(packageRoot, "README.md"), "utf8").includes("--delete-data"),
	readFileSync(join(packageRoot, "README.md"), "utf8").split("\n").filter((line) => line.includes("--delete-data")).join(" | ")
);
check("모르는 옵션 오류가 영어다", parse(["-x"]).error === "Unknown option: -x", String(parse(["-x"]).error));

const keyFlags = parse([
	"create",
	"mybot",
	"--gemini-key",
	"g",
	"--openai-key",
	"o",
	"--anthropic-key=a",
	"--openrouter-key",
	"r"
]).values;
check(
	"네 프로바이더 키 플래그를 읽는다",
	keyFlags["gemini-key"] === "g" &&
		keyFlags["openai-key"] === "o" &&
		keyFlags["anthropic-key"] === "a" &&
		keyFlags["openrouter-key"] === "r",
	JSON.stringify(keyFlags)
);
check(
	"도움말에 네 키 플래그가 있다",
	["--gemini-key", "--openai-key", "--anthropic-key", "--openrouter-key"].every((flag) => help.includes(flag)),
	help.split("\n").filter((line) => line.includes("key")).join(" | ")
);
check(
	"도움말이 다섯 프로바이더를 보여 준다",
	["Workers AI", "Google", "OpenAI", "Anthropic", "OpenRouter"].every((name) => help.includes(name)),
	""
);

// ── 가짜 타깃 ───────────────────────────────────────────────────────────
/** One target that only records what it was asked to do, in `calls` and in the shared `timeline`. */
function fakeTarget(key, calls, timeline, options = {}) {
	return {
		key,
		title: `가짜 ${key}`,
		detail: "",
		builtIn: options.builtIn ?? [],
		requiresKey: options.needsKey === true,
		async deploy(ctx) {
			calls.push({
				kind: "deploy",
				target: key,
				name: ctx.name,
				dryRun: ctx.dryRun,
				values: { ...ctx.values },
				keys: { ...ctx.keys }
			});
			timeline?.push(`deploy:${key}`);
			// The token the command would deploy with: made here, as cf/gcp/server do.
			const { token, generated } = ctx.tokenText(ctx.values);
			return { url: `https://${key}.test/${ctx.name}`, token, generated };
		},
		async upgrade(ctx) {
			calls.push({ kind: "upgrade", target: key, name: ctx.name, dryRun: ctx.dryRun, values: { ...ctx.values } });
			timeline?.push(`upgrade:${key}`);
			return { url: `https://${key}.test/${ctx.name}` };
		},
		async destroy(ctx) {
			calls.push({ kind: "destroy", target: key, name: ctx.name, dryRun: ctx.dryRun });
			timeline?.push(`destroy:${key}`);
		},
		async locate(ctx, want) {
			calls.push({ kind: "locate", target: key, want });
			timeline?.push(`locate:${key}`);
			if (options.locate === undefined) throw new Error(`${key} cannot locate its agent`);
			return options.locate(want);
		},
		...(options.list === undefined
			? {}
			: {
					async list() {
						calls.push({ kind: "list", target: key });
						return options.list;
					}
				})
	};
}

const calls = [];
const timeline = [];
const cf = fakeTarget("cf", calls, timeline);
const gcp = fakeTarget("gcp", calls, timeline);
const server = fakeTarget("server", calls, timeline);

const created = await runCli(["create", "mybot", "--target", "cf"], { targets: [cf, gcp, server] });
check("create 가 deploy 를 부른다", calls.length === 1 && calls[0].kind === "deploy" && calls[0].name === "mybot", JSON.stringify(calls));
check("create 가 만든 토큰을 돌려준다 (32바이트 base64url)", typeof created.token === "string" && created.token.length >= 40, String(created.token));
check("create 가 주소를 돌려준다", created.url === "https://cf.test/mybot", String(created.url));

calls.length = 0;
await runCli(["create", "dry", "--target", "gcp", "--dry-run"], { targets: [cf, gcp, server] });
check("create --dry-run 도 계획은 타깃에 넘긴다 (dryRun=true)", calls.length === 1 && calls[0].dryRun === true, JSON.stringify(calls));

calls.length = 0;
await runCli(["upgrade", "mybot", "--target", "gcp"], { targets: [cf, gcp, server] });
check("upgrade 가 upgrade 를 부른다", calls.length === 1 && calls[0].kind === "upgrade" && calls[0].target === "gcp", JSON.stringify(calls));

calls.length = 0;
await runCli(["delete", "mybot", "--target", "server", "--yes"], { targets: [cf, gcp, server] });
check("delete 가 destroy 를 부른다", calls.length === 1 && calls[0].kind === "destroy" && calls[0].target === "server", JSON.stringify(calls));

// ── move ────────────────────────────────────────────────────────────────
// 대상은 원본 토큰을 복사하지 않고 자기 AUTH_TOKEN 을 새로 발급하고, 원본은 자기 토큰을 지킨다.
// 주소는 언제나 원본 타깃이 찾는다 (--url 옵션은 없다).
const snapshot = {
	format: "ownagent.state",
	version: 1,
	exportedAt: "2026-11-30T00:00:00.000Z",
	agent: {},
	conversations: [{ id: 2 }],
	entries: [],
	tasks: [],
	submissions: [],
	documents: [],
	threads: [],
	mcp: []
};
const seen = [];
const moveTransport = {
	async export(url, token) {
		seen.push({ kind: "export", url, token });
		timeline.push("export");
		return snapshot;
	},
	async import(url, token, body) {
		seen.push({ kind: "import", url, token, conversations: body.conversations.length });
		timeline.push("import");
		return { conversations: 1, entries: 0, tasks: 0, submissions: 0, documents: 0, threads: 0, mcp: 0, skipped: 0 };
	},
	async health(url) {
		seen.push({ kind: "health", url });
		timeline.push("health");
		return true;
	},
	async threads(url, token) {
		seen.push({ kind: "threads", url, token });
		timeline.push("threads");
		return 1;
	}
};

// One source target that knows its own address and token, as every real target does.
function sourceTarget(key, calls, timeline = null, token = "found-token") {
	return fakeTarget(key, calls, timeline, {
		locate: (want) => ({ url: `https://${key}.test/found`, token: want.token ? token : "" })
	});
}

calls.length = 0;
seen.length = 0;
timeline.length = 0;
const moved = await runCli(
	["move", "mybot", "--from", "cf", "--to", "gcp", "--token", "src-token", "--yes"],
	{ targets: [sourceTarget("cf", calls, timeline), gcp, server], move: moveTransport }
);
check(
	"move 순서: 원본 조회(주소) → export → deploy → /health 준비 확인 → import → 확인 → 원본 정리",
	JSON.stringify(timeline) === JSON.stringify(["locate:cf", "export", "deploy:gcp", "health", "import", "health", "threads", "destroy:cf"]),
	timeline.join(" → ")
);
check(
	"원본 타깃이 찾은 주소로, --token 으로 준 토큰으로 내보낸다",
	seen[0].token === "src-token" && seen[0].url === "https://cf.test/found",
	JSON.stringify(seen[0])
);
const firstDeploy = calls.find((entry) => entry.kind === "deploy");
check(
	"대상은 원본 토큰을 받지 않고 --token 도 넘기지 않는다 (새 토큰을 스스로 발급)",
	firstDeploy !== undefined && firstDeploy.values.token === undefined && firstDeploy.values["generate-token"] === undefined,
	JSON.stringify(firstDeploy?.values)
);
const firstImport = seen.find((entry) => entry.kind === "import");
const firstThreads = seen.find((entry) => entry.kind === "threads");
check(
	"대상의 새 토큰으로 /_import·/threads 한다 (원본 토큰이 아니다)",
	typeof firstImport?.token === "string" &&
		firstImport.token.length >= 40 &&
		firstImport.token !== "src-token" &&
		firstThreads?.token === firstImport.token &&
		firstImport.url === "https://gcp.test/mybot",
	JSON.stringify(seen)
);
check("이사한 주소와 새 토큰을 돌려준다", moved.url === "https://gcp.test/mybot" && moved.token === firstImport?.token, JSON.stringify(moved));

calls.length = 0;
seen.length = 0;
await runCli(["move", "mybot", "--from", "cf", "--to", "server", "--token", "src-token"], {
	targets: [sourceTarget("cf", calls), gcp, server],
	move: moveTransport
});
check(
	"확인 없이(--yes 없이)는 원본을 지우지 않는다",
	calls.every((entry) => entry.kind !== "destroy"),
	JSON.stringify(calls)
);
check("확인 없이도 이사는 한다", calls.some((entry) => entry.kind === "deploy"), JSON.stringify(calls));

calls.length = 0;
seen.length = 0;
await runCli(
	["move", "mybot", "--from", "cf", "--to", "gcp", "--token", "src-token", "--dry-run"],
	{ targets: [sourceTarget("cf", calls), gcp, server], move: moveTransport }
);
check("move --dry-run 은 아무것도 부르지 않는다", calls.length === 0 && seen.length === 0, `${calls.length}/${seen.length}`);

// `--url` 은 없어진 옵션이다: 줘도 타깃이 찾은 주소를 쓴다.
seen.length = 0;
const staleCalls = [];
await runCli(
	["move", "mybot", "--from", "cf", "--to", "gcp", "--url", "https://stale.test", "--token", "src-token", "--yes"],
	{ targets: [sourceTarget("cf", staleCalls), fakeTarget("gcp", staleCalls, null, {})], move: moveTransport }
);
check("--url 을 줘도 무시하고 원본 타깃이 찾은 주소를 쓴다", seen[0].url === "https://cf.test/found", JSON.stringify(seen[0]));

// ── move: --from/--to 대화형 선택, 원본 타깃에서 주소·토큰 찾기 (회귀) ──
// 주소는 언제나 원본 타깃의 locate() 가 알려 주고, 토큰은 --token 이 없을 때만 묻는다.
// 이사한 대상은 그 토큰을 받지 않고 새로 발급한다. --dry-run 은 아무것도 조회하지 않는다.
/** Run `fn` with a stdin that answers like a person at a terminal: one line per question. */
async function withAnswers(answers, fn) {
	const fake = new PassThrough();
	fake.isTTY = true;
	const saved = process.stdin;
	Object.defineProperty(process, "stdin", { value: fake, configurable: true });
	let index = 0;
	const feed = () => {
		if (index >= answers.length) return;
		setTimeout(() => {
			fake.write(`${answers[index++]}\n`);
			feed();
		}, 15);
	};
	setTimeout(feed, 15);
	try {
		return await fn();
	} finally {
		Object.defineProperty(process, "stdin", { value: saved, configurable: true });
		fake.end();
	}
}

/** Run `fn` and collect what it printed through console.log. */
async function withLogs(fn) {
	const saved = console.log;
	const lines = [];
	console.log = (...parts) => lines.push(parts.join(" "));
	try {
		await fn();
	} finally {
		console.log = saved;
	}
	return lines;
}

seen.length = 0;
const lookedUpCalls = [];
let lookedUpWant = null;
const lookedUpGcp = fakeTarget("gcp", lookedUpCalls, null, {
	locate: (want) => {
		lookedUpWant = want;
		return { url: "https://found.test/mybot", token: "found-token" };
	}
});
const lookedUpServer = fakeTarget("server", lookedUpCalls, null, {});
const lookedUp = await runCli(["move", "mybot", "--from", "gcp", "--to", "server", "--yes"], {
	targets: [lookedUpGcp, lookedUpServer],
	move: moveTransport
});
check(
	"원본 타깃에서 주소와 토큰을 찾아 /_export 한다",
	seen[0].kind === "export" && seen[0].url === "https://found.test/mybot" && seen[0].token === "found-token",
	JSON.stringify(seen[0])
);
check("원본 타깃에는 주소가 아니라 토큰만 요청한다", lookedUpWant !== null && lookedUpWant.token === true && lookedUpWant.url === undefined, JSON.stringify(lookedUpWant));
check(
	"찾은 토큰은 /_export 에만 쓰고, 대상은 그 토큰이 아닌 새 토큰으로 만든다",
	lookedUpCalls.some((entry) => entry.kind === "deploy" && entry.values.token === undefined) &&
		typeof seen.find((entry) => entry.kind === "import")?.token === "string" &&
		seen.find((entry) => entry.kind === "import")?.token !== "found-token" &&
		seen.find((entry) => entry.kind === "threads")?.token === seen.find((entry) => entry.kind === "import")?.token,
	JSON.stringify({ calls: lookedUpCalls.map((entry) => entry.kind), seen })
);
check("찾은 주소로 이사한 결과를 돌려준다", lookedUp.url === "https://server.test/mybot", String(lookedUp.url));

seen.length = 0;
const givenCalls = [];
let givenWant = null;
const givenCf = fakeTarget("cf", givenCalls, null, {
	locate: (want) => {
		givenWant = want;
		return { url: "https://given.test", token: "" };
	}
});
await runCli(
	["move", "mybot", "--from", "cf", "--to", "gcp", "--token", "given-token", "--yes"],
	{ targets: [givenCf, fakeTarget("gcp", givenCalls, null, {})], move: moveTransport }
);
check("--token 이 있으면 주소만 찾고 토큰은 묻지 않는다", givenWant?.token === false, JSON.stringify(givenWant));
check("찾은 주소와 준 토큰을 그대로 쓴다", seen[0].url === "https://given.test" && seen[0].token === "given-token", JSON.stringify(seen[0]));
check(
	"--token 을 줘도 대상은 그 토큰을 받지 않는다",
	givenCalls.some((entry) => entry.kind === "deploy" && entry.values.token === undefined) &&
		seen.find((entry) => entry.kind === "import")?.token !== "given-token",
	JSON.stringify(givenCalls.map((entry) => entry.values ?? entry.kind))
);

seen.length = 0;
const dryCalls = [];
let dryLooked = false;
const dryCf = fakeTarget("cf", dryCalls, null, {
	locate: () => {
		dryLooked = true;
		return { url: "", token: "" };
	}
});
const dryLines = await withLogs(() =>
	runCli(["move", "mybot", "--from", "cf", "--to", "gcp", "--dry-run"], {
		targets: [dryCf, fakeTarget("gcp", dryCalls, null, {})],
		move: moveTransport
	})
);
check("--dry-run 은 계획을 낸다", dryLines.some((line) => line.includes("Move plan")), dryLines.join(" | "));
check(
	"계획에 대상의 새 토큰 발급이 적혀 있다",
	dryLines.some((line) => line.includes("new AUTH_TOKEN")),
	dryLines.join(" | ")
);
check("--dry-run 은 원본 타깃도 조회하지 않는다", dryLooked === false && dryCalls.length === 0 && seen.length === 0);

// 대화형: --from/--to 가 없으면 번호로 고른다 (cf → server). --dry-run 이라 이사는 하지 않는다.
const chooseCalls = [];
const chooseLines = await withLogs(() =>
	withAnswers(["1", "2"], () =>
		runCli(["move", "mybot", "--dry-run"], {
			targets: [fakeTarget("cf", chooseCalls, null, {}), fakeTarget("gcp", chooseCalls, null, {}), fakeTarget("server", chooseCalls, null, {})],
			move: moveTransport
		})
	)
);
check("--from 이 없으면 물어서 고른다", chooseLines.some((line) => line.includes("From: cf")), chooseLines.join(" | "));
check("--to 는 원본을 뺀 목록에서 물어 고른다", chooseLines.some((line) => line.includes("→ to: server")), chooseLines.join(" | "));
check("대화형 선택만으로는 아무것도 부르지 않는다", chooseCalls.length === 0, JSON.stringify(chooseCalls));

// 대화형: 원본 목록에서 2번(gcp), 도착 목록(원본 제외: cf·server)에서 1번(cf)
const chooseOther = await withLogs(() =>
	withAnswers(["", "1"], () =>
		runCli(["move", "mybot", "--dry-run"], {
			targets: [fakeTarget("cf", [], null, {}), fakeTarget("gcp", [], null, {}), fakeTarget("server", [], null, {})],
			move: moveTransport
		})
	)
);
check("번호를 비우면 첫 번째를 고른다", chooseOther.some((line) => line.includes("From: cf")), chooseOther.join(" | "));

// 원본은 자기 토큰을 지킨다: 원본 타깃이 읽은 토큰으로 /_export 하고, 대상은 그 토큰을 받지 않는다.
const keptSeen = [];
const keptTransport = {
	async export(url, token) {
		keptSeen.push({ kind: "export", url, token });
		return snapshot;
	},
	async import(url, token) {
		keptSeen.push({ kind: "import", url, token });
		return { conversations: 1, entries: 0, tasks: 0, submissions: 0, documents: 0, threads: 0, mcp: 0, skipped: 0 };
	},
	async health() {
		return true;
	},
	async threads() {
		return 1;
	}
};
const varCf = fakeTarget("cf", [], null, { locate: () => ({ url: "https://cf.test/mybot", token: "var-token" }) });
const kept = await runCli(["move", "mybot", "--from", "cf", "--to", "gcp", "--yes"], {
	targets: [varCf, fakeTarget("gcp", [], null, {})],
	move: keptTransport
});
check(
	"원본 cf 가 vars 에서 읽은 토큰으로 /_export 한다",
	keptSeen.find((entry) => entry.kind === "export")?.token === "var-token",
	JSON.stringify(keptSeen)
);
check(
	"대상은 원본 토큰을 받지 않고 새 토큰을 쓴다 (원본 토큰은 그대로)",
	kept.code === 0 && kept.token !== "var-token" && keptSeen.find((entry) => entry.kind === "import")?.token === kept.token,
	JSON.stringify({ kept, keptSeen })
);

let strictAttempts = 0;
const strictTransport = {
	async export() {
		strictAttempts += 1;
		throw new HttpStatusError("Source /_export failed: HTTP 401", 401);
	},
	async import() {
		throw new Error("not reached");
	},
	async health() {
		return false;
	},
	async threads() {
		return 0;
	}
};
const strictCalls = [];
const strictError = await errorOf(() =>
	runCli(["move", "mybot", "--from", "gcp", "--to", "server", "--token", "given", "--yes"], {
		targets: [sourceTarget("gcp", []), fakeTarget("server", strictCalls, null, {})],
		move: strictTransport
	})
);
check(
	"원본 토큰이 틀리면 401 에서 멈추고 대상을 만들지 않는다",
	strictAttempts === 1 && strictError !== null && !strictCalls.some((entry) => entry.kind === "deploy"),
	`${strictAttempts} ${JSON.stringify(strictCalls)}`
);

// ── move: 새로 만든 대상이 준비될 때까지 기다린다 ─────────────────────────
// `create` 직후의 대상(특히 새 Cloudflare Worker)은 엣지에 퍼지는 데 몇 초가 걸리고,
// 그동안 `/_import` 는 404 를 준다. `/health` 가 답한 뒤에만 가져오고, 그래도 404/503
// 또는 연결 실패가 오면 잠깐 더 재시도한다. 끝내 답하지 않으면 원본은 두고 실패한다.
/** A transport whose `/health` and `/_import` answers are a list, with the order it was called in. */
function waitTransport(healthAnswers, importAnswers = []) {
	const order = [];
	let healthCalls = 0;
	let importCalls = 0;
	return {
		order,
		get healthCalls() {
			return healthCalls;
		},
		get importCalls() {
			return importCalls;
		},
		async export() {
			order.push("export");
			return snapshot;
		},
		async health() {
			healthCalls += 1;
			order.push("health");
			return healthAnswers[Math.min(healthCalls - 1, healthAnswers.length - 1)];
		},
		async import() {
			importCalls += 1;
			order.push("import");
			const refuse = importAnswers[importCalls - 1];
			if (refuse !== undefined) throw refuse;
			return { conversations: 1, entries: 0, tasks: 0, submissions: 0, documents: 0, threads: 0, mcp: 0, skipped: 0 };
		},
		async threads() {
			order.push("threads");
			return 1;
		}
	};
}

const slowStart = waitTransport([false, false, true]);
const { result: slowRun, lines: slowLines } = await withOutput(() =>
	runCli(["move", "mybot", "--from", "cf", "--to", "gcp", "--token", "src-token", "--yes"], {
		targets: [sourceTarget("cf", []), fakeTarget("gcp", [], null, {})],
		move: slowStart,
		moveReady: { attempts: 5, delayMs: 0 },
		moveImportRetry: { attempts: 3, delayMs: 0 }
	})
);
check(
	"대상의 /health 가 답할 때까지 세 번 확인한 뒤에 /_import 한다",
	slowStart.healthCalls === 4 &&
		slowStart.importCalls === 1 &&
		slowStart.order.join(" ") === "export health health health import health threads",
	JSON.stringify({ healthCalls: slowStart.healthCalls, importCalls: slowStart.importCalls, order: slowStart.order })
);
check("끝내 답하면 이사는 끝난다", slowRun.code === 0, `${slowRun.code} ${slowLines.join(" | ")}`);
check(
	"기다린 사실을 영어로 알린다",
	slowLines.some((line) => line.includes("no answer yet (1/5)")) && slowLines.some((line) => line.includes("ready after 0s (3 checks)")),
	slowLines.join(" | ")
);

const flakyImport = waitTransport(
	[true],
	[
		new HttpStatusError("Destination /_import failed: HTTP 404", 404),
		new TypeError("fetch failed"),
		new HttpStatusError("Destination /_import failed: HTTP 503", 503)
	]
);
const { result: flakyImportRun, lines: flakyImportLines } = await withOutput(() =>
	runCli(["move", "mybot", "--from", "cf", "--to", "gcp", "--token", "src-token", "--yes"], {
		targets: [sourceTarget("cf", []), fakeTarget("gcp", [], null, {})],
		move: flakyImport,
		moveReady: { attempts: 3, delayMs: 0 },
		moveImportRetry: { attempts: 5, delayMs: 0 }
	})
);
check(
	"생성 직후의 /_import 404·연결 실패·503 은 재시도하고 성공한다",
	flakyImport.importCalls === 4 && flakyImportRun.code === 0,
	JSON.stringify({ importCalls: flakyImport.importCalls, code: flakyImportRun.code, lines: flakyImportLines })
);
check(
	"재시도하는 이유를 영어로 알린다",
	flakyImportLines.some((line) => line.includes("HTTP 404")) && flakyImportLines.some((line) => line.includes("a network error")),
	flakyImportLines.join(" | ")
);

const refusedImport = waitTransport([true], [new HttpStatusError("Destination /_import failed: HTTP 401", 401)]);
const { result: refusedImportRun } = await withOutput(() =>
	runCli(["move", "mybot", "--from", "cf", "--to", "gcp", "--token", "src-token", "--yes"], {
		targets: [sourceTarget("cf", []), fakeTarget("gcp", [], null, {})],
		move: refusedImport,
		moveReady: { attempts: 3, delayMs: 0 },
		moveImportRetry: { attempts: 5, delayMs: 0 }
	})
);
check("일시적이지 않은 401 은 재시도하지 않는다", refusedImport.importCalls === 1 && refusedImportRun.code === 1, `${refusedImport.importCalls} ${refusedImportRun.code}`);

// 끝내 답하지 않는 대상: /_import 를 부르지 않고, 만든 대상과 지운 적 없는 원본, 새로 넣은 원본 토큰을 알린다.
const deadCalls = [];
const deadCf = fakeTarget("cf", deadCalls, null, {
	locate: () => ({ url: "https://cf.test/mybot", token: "source-token" })
});
const deadDestination = waitTransport([false]);
const { result: deadRun, lines: deadLines } = await withOutput(() =>
	runCli(["move", "mybot", "--from", "cf", "--to", "gcp", "--yes"], {
		targets: [deadCf, fakeTarget("gcp", deadCalls, null, {})],
		move: deadDestination,
		moveReady: { attempts: 3, delayMs: 0 },
		moveImportRetry: { attempts: 3, delayMs: 0 }
	})
);
check(
	"대상이 끝내 답하지 않으면 /_import 없이 실패한다",
	deadRun.code === 1 && deadDestination.healthCalls === 3 && deadDestination.importCalls === 0 && !deadDestination.order.includes("threads"),
	JSON.stringify({ code: deadRun.code, healthCalls: deadDestination.healthCalls, importCalls: deadDestination.importCalls, order: deadDestination.order })
);
check(
	"실패해도 원본은 지우지 않고 그대로 둔다",
	deadCalls.map((entry) => entry.kind).join(",") === "locate,deploy",
	JSON.stringify(deadCalls.map((entry) => entry.kind))
);
check(
	"만든 대상의 주소·토큰을 남겨 지울 수 있게 한다",
	deadLines.some((line) => line.includes("did not answer /health")) &&
		deadLines.some((line) => line.includes("https://gcp.test/mybot")) &&
		deadLines.some((line) => line.includes("ownagent delete mybot --target gcp")),
	deadLines.join(" | ")
);

// 비대화형에서 --from/--to 가 없으면 사용법 에러이고, 같은 타깃끼리는 옮길 수 없다 (자식 프로세스로 확인).
const cliEntry = fileURLToPath(new URL("../src/cli/index.ts", import.meta.url));
const noFrom = spawnSync(process.execPath, [cliEntry, "move", "mybot"], { encoding: "utf8", input: "" });
check("비대화형에서 --from 이 없으면 에러다", noFrom.status === 1 && noFrom.stderr.includes("--from is required"), `${noFrom.status} ${noFrom.stderr.slice(0, 200)}`);
const sameTarget = spawnSync(process.execPath, [cliEntry, "move", "mybot", "--from", "cf", "--to", "cf"], { encoding: "utf8", input: "" });
check("--from 과 --to 가 같으면 에러다", sameTarget.status === 1 && sameTarget.stderr.includes("same target"), `${sameTarget.status} ${sameTarget.stderr.slice(0, 200)}`);

// ── locate: 각 타깃이 스스로 주소·토큰을 찾는다 (회귀) ──────────────────
/** One context that records the commands it asked for and never touches a real platform. */
function locateCtx(name, values, answerCapture) {
	const ran = [];
	const captured = [];
	return {
		ran,
		captured,
		ctx: {
			name,
			values,
			dryRun: false,
			cwd: packageRoot,
			packageRoot,
			keys: {},
			run: async (command, args, shown, input) => {
				ran.push({ command, args, shown, input });
				return { code: 0, output: "" };
			},
			capture: async (command, args, shown, cwd, log) => {
				captured.push({ command, args, shown, cwd, log });
				return answerCapture(command, args, shown);
			},
			fail: (message) => {
				throw new Error(message);
			},
			askText: async () => "",
			confirm: async () => true,
			confirmNo: async () => false,
			approveDestroy: async () => false,
			findBinary: () => null,
			promptText: () => "",
			tokenText: () => ({ token: "", generated: false }),
			modelText: (given) => (typeof given.model === "string" ? given.model : undefined),
			portOf: () => 8787,
			textOf: (given, key) => (typeof given[key] === "string" ? given[key] : ""),
			stage,
			ensureBundle,
		}
	};
}

// server: agent.env 의 PORT·AUTH_TOKEN (인용부호 안의 작은따옴표까지)
const locateRoot = mkdtempSync(join(tmpdir(), "ownagent-locate-"));
const locateDir = join(locateRoot, "agents", "locbot");
mkdirSync(locateDir, { recursive: true });
const locateEnv = "STORAGE=sqlite\nPORT=9123\nAGENT_NAME=locbot\nAUTH_TOKEN='a'\\''b'\n";
writeFileSync(join(locateDir, "agent.env"), locateEnv);
const localSource = locateCtx("locbot", { dir: locateRoot }, () => ({ code: 1, output: "" }));
const foundLocal = await realServer.locate(localSource.ctx, { token: true });
check("server 는 agent.env 의 PORT 로 주소를 만든다", foundLocal.url === "http://127.0.0.1:9123", JSON.stringify(foundLocal));
check("server 는 agent.env 의 AUTH_TOKEN 을 읽는다", foundLocal.token === "a'b", JSON.stringify(foundLocal));

const remoteSource = locateCtx("locbot", { dir: locateRoot, host: "ubuntu@10.0.0.5" }, () => ({ code: 0, output: locateEnv }));
const foundRemote = await realServer.locate(remoteSource.ctx, { token: true });
check(
	"server --host 는 SSH 로 agent.env 을 읽어 원격 주소를 만든다",
	foundRemote.url === "http://10.0.0.5:9123" && foundRemote.token === "a'b" && remoteSource.captured.some((entry) => entry.command === "ssh"),
	JSON.stringify({ foundRemote, captured: remoteSource.captured.map((entry) => entry.command) })
);

const emptySource = locateCtx("nobot", { dir: locateRoot }, () => ({ code: 1, output: "" }));
const noEnv = await errorOf(() => realServer.locate(emptySource.ctx, { token: true }));
check(
	"server 는 agent.env 이 없으면 경로와 --dir·--host 를 안내한다 (--url 은 없다)",
	noEnv !== null && noEnv.message.includes("agent.env") && noEnv.message.includes("--dir") && !noEnv.message.includes("--url"),
	String(noEnv?.message)
);

// gcp: describe --format=json 의 status.url 과 컨테이너 env 의 AUTH_TOKEN
const describeJson = JSON.stringify({
	status: { url: "https://locbot-abc.a.run.app" },
	spec: { template: { spec: { containers: [{ env: [{ name: "STORAGE", value: "firestore" }, { name: "AUTH_TOKEN", value: "gcp-token" }] }] } } }
});
const describeAnswer = (command, args) => {
	if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
	if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com" };
	if (args[0] === "run" && args[2] === "describe") return { code: 0, output: describeJson };
	return { code: 0, output: "" };
};
const gcpSource = locateCtx("locbot", { project: "my-project" }, describeAnswer);
const foundGcpSource = await realGcp.locate(gcpSource.ctx, { token: true });
check("gcp 는 describe JSON 의 status.url 을 읽는다", foundGcpSource.url === "https://locbot-abc.a.run.app", JSON.stringify(foundGcpSource));
check("gcp 는 describe JSON 의 env 에서 AUTH_TOKEN 을 읽는다", foundGcpSource.token === "gcp-token", JSON.stringify(foundGcpSource));
check(
	"gcp 의 조회는 gcloud run services describe --format=json 이다",
	gcpSource.captured.some((entry) => entry.args[0] === "run" && entry.args[2] === "describe" && entry.args.includes("--format=json") && entry.args.includes("--project=my-project")),
	JSON.stringify(gcpSource.captured.map((entry) => entry.args))
);

const addressJson = JSON.stringify({ status: { address: { url: "https://addr-only.a.run.app" } } });
const addrSource = locateCtx("locbot", { project: "my-project" }, (command, args) => {
	if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
	if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com" };
	if (args[0] === "run" && args[2] === "describe") return { code: 0, output: addressJson };
	return { code: 0, output: "" };
});
const foundAddress = await realGcp.locate(addrSource.ctx, { token: false });
check("gcp 는 status.url 이 없으면 status.address.url 을 쓴다", foundAddress.url === "https://addr-only.a.run.app", JSON.stringify(foundAddress));
check("gcp 는 토큰을 묻지 않으면 AUTH_TOKEN 을 읽지 않는다", foundAddress.token === "", JSON.stringify(foundAddress));

const missingGcp = locateCtx("locbot", { project: "my-project" }, (command, args) => {
	if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
	if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com" };
	if (args[0] === "run" && args[2] === "describe") return { code: 1, output: "ERROR: service locbot could not be found" };
	return { code: 0, output: "" };
});
const noService = await errorOf(() => realGcp.locate(missingGcp.ctx, { token: true }));
check(
	"gcp 는 서비스를 못 찾으면 --region·--project 를 안내한다 (--url 은 없다)",
	noService !== null && noService.message.includes("--region") && !noService.message.includes("--url"),
	String(noService?.message)
);

// ── cf: AUTH_TOKEN 은 Worker 의 vars, 주소는 계정의 workers.dev 서브도메인 ──
// `create` 는 wrangler.jsonc 의 vars 로 토큰을 넣고, `upgrade`·`locate` 는 Cloudflare API
// (GET …/workers/scripts/<name>/settings)로 그 값을 되읽는다. 테스트가 이 PC 의 wrangler
// 로그인을 집지 않도록 HOME·XDG_CONFIG_HOME 을 빈 디렉터리로 돌려 둔다.
const realFetchForCf = globalThis.fetch;
const savedCfEnv = {
	token: process.env.CLOUDFLARE_API_TOKEN,
	account: process.env.CLOUDFLARE_ACCOUNT_ID,
	home: process.env.HOME,
	xdg: process.env.XDG_CONFIG_HOME
};
const cfHome = mkdtempSync(join(tmpdir(), "ownagent-cf-home-"));
process.env.HOME = cfHome;
process.env.XDG_CONFIG_HOME = join(cfHome, "xdg");
delete process.env.CLOUDFLARE_API_TOKEN;
delete process.env.CLOUDFLARE_ACCOUNT_ID;

/** wrangler 의 답: whoami 의 계정, auth token 의 토큰 (테스트는 로그인을 가지지 않는다). */
const wranglerTells = () => (command, args) => {
	if (args.includes("whoami")) return { code: 0, output: JSON.stringify({ loggedIn: true, accounts: [{ id: "acc1", name: "Me" }] }) };
	if (args.includes("auth") && args.includes("token")) return { code: 0, output: JSON.stringify({ type: "oauth", token: "cf-token" }) };
	return { code: 1, output: "" };
};

/** A Cloudflare API that answers what this CLI asks, and records every call. */
function cfApi({ bindings = [], subdomain = "gjc", accounts = [{ id: "acc1", name: "Me" }] } = {}) {
	const calls = [];
	const answer = (result) => ({ ok: true, status: 200, json: async () => ({ result, success: true }) });
	return {
		calls,
		fetch: async (url, init = {}) => {
			const text = String(url);
			calls.push({ url: text, method: init.method ?? "GET", headers: init.headers ?? {} });
			if (text.endsWith("/accounts")) return answer(accounts);
			if (text.endsWith("/workers/subdomain")) return answer({ subdomain });
			if (text.includes("/settings")) {
				if (bindings === null) return { ok: false, status: 404, json: async () => ({ errors: [{ code: 10007, message: "workers.api.error.script_not_found" }] }) };
				return answer({ bindings });
			}
			if (init.method === "DELETE" && /\/workers\/scripts\/[^/]+\/secrets\//.test(text)) return answer(null);
			return { ok: false, status: 404, json: async () => ({ errors: [{ code: 10007, message: "not found" }] }) };
		}
	};
}

const cfUrlSource = locateCtx("cfbot", {}, wranglerTells());
const urlApi = cfApi({ bindings: [{ name: "AUTH_TOKEN", type: "plain_text", text: "var-token" }] });
globalThis.fetch = urlApi.fetch;
const foundCfUrl = await realCf.locate(cfUrlSource.ctx, { token: false });
globalThis.fetch = realFetchForCf;
check("cf 는 계정 서브도메인으로 workers.dev 주소를 만든다", foundCfUrl.url === "https://cfbot.gjc.workers.dev", JSON.stringify(foundCfUrl));
check(
	"cf 는 계정 id 를 wrangler whoami --json 에서 읽는다",
	cfUrlSource.captured.some((entry) => entry.args.includes("whoami") && entry.args.includes("--json")),
	JSON.stringify(cfUrlSource.captured.map((entry) => entry.args))
);
check(
	"cf 의 API 호출은 wrangler 가 쥔 토큰으로 그 계정에 간다",
	urlApi.calls.some((entry) => entry.headers.Authorization === "Bearer cf-token") &&
		urlApi.calls.some((entry) => entry.url.includes("/accounts/acc1/workers/subdomain")),
	JSON.stringify(urlApi.calls.map((entry) => entry.url))
);
check("주소만 찾을 때는 Worker 의 settings 를 읽지 않는다", !urlApi.calls.some((entry) => entry.url.includes("/settings")), JSON.stringify(urlApi.calls.map((entry) => entry.url)));
check(
	"cf 의 인증 조회(auth token·whoami)는 log=false 로 조용히 부른다",
	cfUrlSource.captured.length > 0 && cfUrlSource.captured.every((entry) => entry.log === false),
	JSON.stringify(cfUrlSource.captured.map((entry) => ({ args: entry.args, log: entry.log })))
);

// 인증 조회는 화면에도 남지 않는다: 진짜 capture() 로 가짜 wrangler 를 불러 stdout 을 본다.
const quietDir = join(cfHome, "quiet");
mkdirSync(quietDir, { recursive: true });
const quietWrangler = join(quietDir, "wrangler");
const quietCalls = join(quietDir, "calls.log");
writeFileSync(
	quietWrangler,
	`#!/bin/sh\necho "$@" >> "${quietCalls}"\ncase "$*" in\n  *"auth token"*) echo '{"type":"oauth","token":"cf-token"}' ;;\n  *whoami*) echo '{"accounts":[{"id":"acc1","name":"Me"}]}' ;;\n  *) echo "" ;;\nesac\n`
);
chmodSync(quietWrangler, 0o755);
const cfQuietCtx = locateCtx("cfbot", {}, () => ({ code: 1, output: "" }));
cfQuietCtx.ctx.capture = (...args) => capture(...args);
cfQuietCtx.ctx.findBinary = (_dir, binary) => (binary === "wrangler" ? quietWrangler : null);
const quietApi = cfApi({ bindings: [] });
globalThis.fetch = quietApi.fetch;
const quiet = await withOutput(() => realCf.locate(cfQuietCtx.ctx, { token: false }));
globalThis.fetch = realFetchForCf;
const quietAsked = existsSync(quietCalls) ? readFileSync(quietCalls, "utf8").trim().split("\n") : [];
check(
	"cf 의 인증 조회는 진짜 실행에서도 $ wrangler auth token·whoami 줄을 찍지 않는다",
	quietAsked.some((line) => line.includes("auth token")) &&
		quietAsked.some((line) => line.includes("whoami")) &&
		!quiet.lines.some((line) => line.includes("auth token") || line.includes("whoami")),
	`asked=${JSON.stringify(quietAsked)} printed=${JSON.stringify(quiet.lines)}`
);
check("cf 는 인증 조회를 조용히 해도 주소를 찾는다", quiet.result.url === "https://cfbot.gjc.workers.dev", JSON.stringify(quiet.result));

// 토큰은 Worker 의 vars 에서 읽는다: 원본은 자기 토큰을 그대로 지킨다.
const cfTokenSource = locateCtx("cfbot", {}, wranglerTells());
const tokenApi = cfApi({
	bindings: [
		{ name: "AGENT_NAME", type: "plain_text", text: "cfbot" },
		{ name: "AUTH_TOKEN", type: "plain_text", text: "var-token" }
	]
});
globalThis.fetch = tokenApi.fetch;
const foundCfToken = await realCf.locate(cfTokenSource.ctx, { token: true });
globalThis.fetch = realFetchForCf;
check("cf 는 Worker 의 vars 에서 AUTH_TOKEN 을 읽는다", foundCfToken.token === "var-token" && foundCfToken.url === "https://cfbot.gjc.workers.dev", JSON.stringify(foundCfToken));
check(
	"cf 의 AUTH_TOKEN 조회는 workers/scripts/<name>/settings 다",
	tokenApi.calls.some((entry) => entry.url.endsWith("/accounts/acc1/workers/scripts/cfbot/settings")),
	JSON.stringify(tokenApi.calls.map((entry) => entry.url))
);
check(
	"cf 는 토큰을 읽기만 하고 원본을 바꾸지 않는다 (secret put·삭제 없음)",
	!cfTokenSource.ran.some((entry) => entry.args.includes("secret")) && tokenApi.calls.every((entry) => entry.method === "GET"),
	JSON.stringify({ ran: cfTokenSource.ran.map((entry) => entry.args), calls: tokenApi.calls.map((entry) => entry.method) })
);
cleanStages();

// 예전 방식 Worker(AUTH_TOKEN 이 secret): 값을 읽을 수 없으니 --token 을 안내하고 아무것도 바꾸지 않는다.
const legacySource = locateCtx("cfbot", {}, wranglerTells());
const legacyApi = cfApi({ bindings: [{ name: "AUTH_TOKEN", type: "secret_text" }] });
globalThis.fetch = legacyApi.fetch;
const legacyError = await errorOf(() => realCf.locate(legacySource.ctx, { token: true }));
globalThis.fetch = realFetchForCf;
check(
	"secret 으로 둔 AUTH_TOKEN 은 --token 을 안내하며 멈춘다",
	legacyError !== null && legacyError.message.includes("--token") && legacyError.message.includes("secret"),
	String(legacyError?.message)
);
check(
	"secret Worker 를 건드리지 않는다 (secret put·삭제 없음)",
	!legacySource.ran.some((entry) => entry.args.includes("secret")) && legacyApi.calls.every((entry) => entry.method === "GET"),
	JSON.stringify({ ran: legacySource.ran.map((entry) => entry.args), calls: legacyApi.calls.map((entry) => entry.method) })
);

// AUTH_TOKEN 이 아예 없으면 열린 Worker 로 보고 토큰 없이 진행한다.
const openSource = locateCtx("cfbot", {}, wranglerTells());
globalThis.fetch = cfApi({ bindings: [{ name: "AGENT_NAME", type: "plain_text", text: "cfbot" }] }).fetch;
const foundOpen = await realCf.locate(openSource.ctx, { token: true });
globalThis.fetch = realFetchForCf;
check("AUTH_TOKEN 이 없는 Worker 는 빈 토큰으로 돌려준다", foundOpen.token === "" && foundOpen.url === "https://cfbot.gjc.workers.dev", JSON.stringify(foundOpen));

// wrangler auth token 이 안 되면 wrangler 가 디스크에 둔 OAuth 토큰을 쓴다 (만료된 것은 쓰지 않는다).
const wranglerDir = join(cfHome, "xdg", ".wrangler", "config");
mkdirSync(wranglerDir, { recursive: true });
const oauthFile = join(wranglerDir, "default.toml");
writeFileSync(oauthFile, `oauth_token = "disk-token"\nexpiration_time = "${new Date(Date.now() + 3_600_000).toISOString()}"\nrefresh_token = "r"\n`);
const diskSource = locateCtx("cfbot", {}, (command, args) =>
	args.includes("auth") ? { code: 1, output: "Not logged in. Please run `wrangler login`." } : { code: 0, output: JSON.stringify({ accounts: [{ id: "acc1" }] }) }
);
const diskApi = cfApi({ bindings: [] });
globalThis.fetch = diskApi.fetch;
const foundDisk = await realCf.locate(diskSource.ctx, { token: false });
globalThis.fetch = realFetchForCf;
check(
	"wrangler auth token 이 없으면 디스크의 OAuth 토큰(default.toml)을 쓴다",
	foundDisk.url === "https://cfbot.gjc.workers.dev" && diskApi.calls.some((entry) => entry.headers.Authorization === "Bearer disk-token"),
	JSON.stringify(diskApi.calls.map((entry) => entry.headers))
);

writeFileSync(oauthFile, `oauth_token = "stale-token"\nexpiration_time = "2020-01-01T00:00:00.000Z"\n`);
const staleSource = locateCtx("cfbot", {}, (command, args) =>
	args.includes("auth") ? { code: 1, output: "Not logged in. Please run `wrangler login`." } : { code: 0, output: JSON.stringify({ accounts: [{ id: "acc1" }] }) }
);
const staleApi = cfApi({ bindings: [] });
globalThis.fetch = staleApi.fetch;
const staleError = await errorOf(() => realCf.locate(staleSource.ctx, { token: false }));
globalThis.fetch = realFetchForCf;
check(
	"만료된 디스크 OAuth 토큰은 쓰지 않는다",
	staleError !== null && staleApi.calls.length === 0,
	`${String(staleError?.message)} ${JSON.stringify(staleApi.calls.map((entry) => entry.url))}`
);
rmSync(oauthFile, { force: true });

const cfNoUrl = locateCtx("cfbot", {}, () => ({ code: 1, output: "Not logged in. Please run `wrangler login`." }));
const noCfUrl = await errorOf(() => realCf.locate(cfNoUrl.ctx, { token: false }));
check(
	"cf 가 주소를 못 구하면 wrangler 로그인과 서브도메인을 안내한다 (--url 은 없다)",
	noCfUrl !== null && noCfUrl.message.includes("wrangler") && noCfUrl.message.includes("workers.dev") && !noCfUrl.message.includes("--url"),
	String(noCfUrl?.message)
);
rmSync(cfHome, { recursive: true, force: true });
if (savedCfEnv.token === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
else process.env.CLOUDFLARE_API_TOKEN = savedCfEnv.token;
if (savedCfEnv.account === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
else process.env.CLOUDFLARE_ACCOUNT_ID = savedCfEnv.account;
if (savedCfEnv.home === undefined) delete process.env.HOME;
else process.env.HOME = savedCfEnv.home;
if (savedCfEnv.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
else process.env.XDG_CONFIG_HOME = savedCfEnv.xdg;
rmSync(locateRoot, { recursive: true, force: true });

// ── cf 스테이징·vars (회귀: 놓인 번들과 wrangler 설정·인자가 같은 파일을 가리키고, 토큰은 vars 로 간다) ──
// 실제 cf 타깃의 stage()·명령 구성를 그대로 쓰고 실행·조회만 가짜로 바꾼다.
/** One cf target context: records the commands, answers wrangler, never touches a platform. */
function cfCtx(name, values, capture = wranglerTells(), dryRun = false, keys = {}) {
	const runs = [];
	const captured = [];
	return {
		runs,
		captured,
		ctx: {
			name,
			values,
			dryRun,
			cwd: packageRoot,
			packageRoot,
			geminiKey: "",
			keys,
			run: async (command, args, shown, input, dir) => {
				runs.push({ command, args, shown, input, dir });
				return { code: 0, output: "" };
			},
			capture: async (command, args, shown, cwd, log) => {
				captured.push({ command, args, shown, cwd, log });
				return capture(command, args, shown);
			},
			fail: (message) => {
				throw new Error(message);
			},
			askText: async () => "",
			confirm: async () => true,
			confirmNo: async () => false,
			approveDestroy: async () => false,
			findBinary: () => null,
			promptText: (given) => (typeof given.prompt === "string" ? given.prompt : ""),
			tokenText: (given, fallback = "generate") => {
				if (typeof given.token === "string") return { token: given.token, generated: false };
				if (given["generate-token"] === true) return { token: "generated-token", generated: true };
				return fallback === "generate" ? { token: "test-token", generated: true } : { token: "", generated: false };
			},
			modelText: (given) => (typeof given.model === "string" ? given.model : undefined),
			portOf: () => 8787,
			textOf: (given, key) => (typeof given[key] === "string" ? given[key] : ""),
			stage,
			ensureBundle,
		}
	};
}

/** 워커가 없을 때의 answerCapture: deployments list 는 not found, 나머지는 wranglerTells. */
const wranglerNoWorker = () => (command, args) =>
	args.includes("deployments") ? { code: 1, output: "Worker stagetest does not exist" } : wranglerTells()(command, args);

/** The wrangler.jsonc in a run's staging directory. */
function configOf(run) {
	const path = join(run.dir, "wrangler.jsonc");
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

const stageHome = mkdtempSync(join(tmpdir(), "ownagent-cf-stage-"));
const savedStageEnv = { home: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME };
process.env.HOME = stageHome;
process.env.XDG_CONFIG_HOME = join(stageHome, "xdg");

// create: AUTH_TOKEN·AGENT_NAME 이 wrangler.jsonc 의 vars 로 가고, deploy 한 번으로 끝난다.
const createRun = cfCtx("stagetest", {}, wranglerNoWorker());
const createApi = cfApi({ bindings: [] });
globalThis.fetch = createApi.fetch;
await realCf.deploy(createRun.ctx);
globalThis.fetch = realFetchForCf;
const createDeploy = createRun.runs.find((entry) => entry.args.includes("deploy"));
check("cf create 는 deploy 하나를 부른다", createDeploy !== undefined, JSON.stringify(createRun.runs.map((entry) => entry.args)));
if (createDeploy !== undefined) {
	const config = configOf(createDeploy);
	const entry = createDeploy.args[createDeploy.args.indexOf("deploy") + 1];
	check("cf create: deploy 인자가 dist/cf-worker.mjs 다", entry === "dist/cf-worker.mjs", String(entry));
	check("cf create: 스테이징 폴더에 그 번들이 있다", existsSync(join(createDeploy.dir, "dist/cf-worker.mjs")), createDeploy.dir);
	check("cf create: wrangler.jsonc 의 main 이 deploy 인자와 같다", config.main === entry, `main=${String(config.main)} entry=${String(entry)}`);
	check("cf create: main 이 스테이징 폴더의 실제 파일을 가리킨다", existsSync(resolve(createDeploy.dir, config.main ?? "")), String(config.main));
	check("cf create: Worker 이름을 그대로 싣는다", config.name === "stagetest", String(config.name));
	check(
		"cf create: AUTH_TOKEN·AGENT_NAME 이 wrangler.jsonc 의 vars 로 간다",
		config.vars?.AUTH_TOKEN === "test-token" && config.vars?.AGENT_NAME === "stagetest",
		JSON.stringify(config.vars)
	);
}
check(
	"cf create 는 secret put 을 부르지 않는다",
	!createRun.runs.some((entry) => entry.args.includes("secret")),
	JSON.stringify(createRun.runs.map((entry) => entry.args))
);

// create: --model·--prompt 도 vars 로 간다 (여러 줄 프롬프트도 유효한 JSON).
const createWithRun = cfCtx("stagetest", { model: "@cf/test-model", prompt: "first line\nsecond line" }, wranglerNoWorker());
globalThis.fetch = cfApi({ bindings: [] }).fetch;
await realCf.deploy(createWithRun.ctx);
globalThis.fetch = realFetchForCf;
const withDeploy = createWithRun.runs.find((entry) => entry.args.includes("deploy"));
const withConfig = withDeploy === undefined ? {} : configOf(withDeploy);
check(
	"cf create: --model·--prompt 가 vars 로 간다",
	withConfig.vars?.DEFAULT_MODEL === "@cf/test-model" && withConfig.vars?.SYSTEM_PROMPT === "first line\nsecond line",
	JSON.stringify(withConfig.vars)
);

// upgrade: 기존 vars 를 되읽어 그대로 지키고, 명한 것만 바꿈다.
const existingBindings = [
	{ name: "AUTH_TOKEN", type: "plain_text", text: "kept-token" },
	{ name: "AGENT_NAME", type: "plain_text", text: "stagetest" },
	{ name: "DEFAULT_MODEL", type: "plain_text", text: "@cf/old-model" },
	{ name: "SYSTEM_PROMPT", type: "plain_text", text: "be kind" }
];
const upgradeRun = cfCtx("stagetest", {}, wranglerTells());
const upgradeApi = cfApi({ bindings: existingBindings });
globalThis.fetch = upgradeApi.fetch;
await realCf.upgrade(upgradeRun.ctx);
globalThis.fetch = realFetchForCf;
const upgradeDeploy = upgradeRun.runs.find((entry) => entry.args.includes("deploy"));
const upgradeVars = upgradeDeploy === undefined ? {} : configOf(upgradeDeploy).vars ?? {};
check(
	"cf upgrade: 기존 vars(AUTH_TOKEN·DEFAULT_MODEL·SYSTEM_PROMPT)를 그대로 싣는다",
	upgradeVars.AUTH_TOKEN === "kept-token" && upgradeVars.DEFAULT_MODEL === "@cf/old-model" && upgradeVars.SYSTEM_PROMPT === "be kind" && upgradeVars.AGENT_NAME === "stagetest",
	JSON.stringify(upgradeVars)
);
check("cf upgrade: 바꿀 것이 없으면 deploy 만 부른다 (secret 명령 없음)", upgradeRun.runs.every((entry) => entry.args.includes("deploy")), JSON.stringify(upgradeRun.runs.map((entry) => entry.args)));
check(
	"cf upgrade 의 인증 조회(auth token·whoami)도 log=false 로 조용히 부른다",
	upgradeRun.captured.some((entry) => entry.args.includes("auth")) &&
		upgradeRun.captured.some((entry) => entry.args.includes("whoami")) &&
		upgradeRun.captured.every((entry) => entry.log === false),
	JSON.stringify(upgradeRun.captured.map((entry) => ({ args: entry.args, log: entry.log })))
);
check("cf upgrade: secret·삭제 API 를 부르지 않는다", upgradeApi.calls.every((entry) => entry.method === "GET"), JSON.stringify(upgradeApi.calls.map((entry) => entry.method)));

const modelRun = cfCtx("stagetest", { model: "@cf/new-model" }, wranglerTells());
globalThis.fetch = cfApi({ bindings: existingBindings }).fetch;
await realCf.upgrade(modelRun.ctx);
globalThis.fetch = realFetchForCf;
const modelDeploy = modelRun.runs.find((entry) => entry.args.includes("deploy"));
const modelVars = modelDeploy === undefined ? {} : configOf(modelDeploy).vars ?? {};
check(
	"cf upgrade --model 은 DEFAULT_MODEL 만 바꾸고 나머지는 지킨다",
	modelVars.DEFAULT_MODEL === "@cf/new-model" && modelVars.AUTH_TOKEN === "kept-token" && modelVars.SYSTEM_PROMPT === "be kind",
	JSON.stringify(modelVars)
);

// upgrade: 준 프로바이더 키만 secret put 으로 더하고, vars(AUTH_TOKEN·모델·프롬프트)는 그대로 지킨다.
const keyUpgradeRun = cfCtx("stagetest", {}, wranglerTells(), false, { openai: "o-key" });
globalThis.fetch = cfApi({ bindings: existingBindings }).fetch;
await realCf.upgrade(keyUpgradeRun.ctx);
globalThis.fetch = realFetchForCf;
const keyUpgradeDeploy = keyUpgradeRun.runs.find((entry) => entry.args.includes("deploy"));
const keyUpgradeVars = keyUpgradeDeploy === undefined ? {} : configOf(keyUpgradeDeploy).vars ?? {};
const openaiPut = keyUpgradeRun.runs.find((entry) => entry.args.includes("OPENAI_API_KEY") && entry.args.includes("put"));
check(
	"cf upgrade: 준 프로바이더 키를 secret put(값은 stdin)으로 더한다",
	openaiPut !== undefined && openaiPut.input === "o-key" && !openaiPut.args.some((arg) => String(arg).includes("o-key")),
	JSON.stringify(keyUpgradeRun.runs.map((entry) => ({ args: entry.args, input: entry.input })))
);
check(
	"cf upgrade: 키는 vars 로 가지 않고, AUTH_TOKEN·모델·프롬프트는 그대로다",
	keyUpgradeVars.AUTH_TOKEN === "kept-token" && keyUpgradeVars.DEFAULT_MODEL === "@cf/old-model" && keyUpgradeVars.OPENAI_API_KEY === undefined,
	JSON.stringify(keyUpgradeVars)
);

// upgrade: 예전 secret Worker + 새 토큰 없음 → 빈 AUTH_TOKEN 을 덮어쓰지 않고 secret 을 그대로 둔다.
const legacyUpgrade = cfCtx("stagetest", {}, wranglerTells());
const legacyUpgradeApi = cfApi({ bindings: [{ name: "AUTH_TOKEN", type: "secret_text" }, { name: "AGENT_NAME", type: "plain_text", text: "stagetest" }] });
globalThis.fetch = legacyUpgradeApi.fetch;
await realCf.upgrade(legacyUpgrade.ctx);
globalThis.fetch = realFetchForCf;
const legacyDeploy = legacyUpgrade.runs.find((entry) => entry.args.includes("deploy"));
const legacyVars = legacyDeploy === undefined ? { AUTH_TOKEN: "set" } : configOf(legacyDeploy).vars ?? {};
check("cf upgrade: secret AUTH_TOKEN 은 vars 에 빈 값으로 쓰지 않는다", legacyVars.AUTH_TOKEN === undefined, JSON.stringify(legacyVars));
check(
	"cf upgrade: secret 을 지우거나 다시 넣지 않는다",
	legacyUpgradeApi.calls.every((entry) => entry.method === "GET") && !legacyUpgrade.runs.some((entry) => entry.args.includes("secret")),
	JSON.stringify({ calls: legacyUpgradeApi.calls.map((entry) => entry.method), runs: legacyUpgrade.runs.map((entry) => entry.args) })
);

// upgrade: 기록된 PACKAGE_EXTENSIONS 를 --ext 없이도 지킨다. 기록은 cf 의 vars 에 있다.
const extCreateRun = cfCtx("stagetest", { ext: "./a.ts", "dry-run": true }, wranglerTells(), true);
const extCreateLogs = await withLogs(() => realCf.deploy(extCreateRun.ctx));
const extCreateText = extCreateLogs.join("\n");
check("cf create 가 --ext 를 묶고 PACKAGE_EXTENSIONS 로 남길 계획을 세운다", extCreateText.includes("./a.ts") && extCreateText.includes("PACKAGE_EXTENSIONS"), extCreateText);

const recordBindings = [
	...existingBindings,
	{ name: "PACKAGE_EXTENSIONS", type: "plain_text", text: '[\"pkg-a\",\"./b.mjs\"]' }
];
const recordRun = cfCtx("stagetest", { "dry-run": true }, wranglerTells(), true);
const recordApi = cfApi({ bindings: recordBindings });
globalThis.fetch = recordApi.fetch;
const recordLogs = await withLogs(() => realCf.upgrade(recordRun.ctx));
globalThis.fetch = realFetchForCf;
const recordText = recordLogs.join("\n");
check("cf upgrade 는 기록된 확장 목록을 계획에 넣는다", recordText.includes("pkg-a") && recordText.includes("./b.mjs"), recordText);
check("cf upgrade 가 그 목록이 기록에서 왔다고 말한다", recordText.includes("kept from the Worker's PACKAGE_EXTENSIONS var"), recordText);

const clearRun = cfCtx("stagetest", { "no-ext": true }, wranglerTells());
const clearApi = cfApi({ bindings: recordBindings });
globalThis.fetch = clearApi.fetch;
await withLogs(() => realCf.upgrade(clearRun.ctx));
globalThis.fetch = realFetchForCf;
const clearDeploy = clearRun.runs.find((entry) => entry.args.includes("deploy"));
const clearVars = clearDeploy === undefined ? { PACKAGE_EXTENSIONS: "set" } : configOf(clearDeploy).vars ?? {};
check(
	"cf upgrade --no-ext 는 PACKAGE_EXTENSIONS 만 지우고 나머지 vars 는 지킨다",
	clearVars.PACKAGE_EXTENSIONS === undefined && clearVars.AUTH_TOKEN === "kept-token" && clearVars.SYSTEM_PROMPT === "be kind",
	JSON.stringify(clearVars)
);

// The record is what `ownagent ext` reads.
const recordRead = cfCtx("stagetest", {}, wranglerTells());
const recordReadApi = cfApi({ bindings: recordBindings, subdomain: "gjc" });
globalThis.fetch = recordReadApi.fetch;
const recorded = await realCf.installedExtensions(recordRead.ctx);
const reached = await realCf.reach(recordRead.ctx);
globalThis.fetch = realFetchForCf;
check("cf 가 Worker vars 의 PACKAGE_EXTENSIONS 를 읽는다", recorded.specs.join(",") === "pkg-a,./b.mjs" && recorded.error === undefined, JSON.stringify(recorded));
check("cf reach 가 주소와 AUTH_TOKEN 을 준다", reached.url === "https://stagetest.gjc.workers.dev" && reached.token === "kept-token", JSON.stringify(reached));

const emptyRecord = cfCtx("stagetest", {}, wranglerTells());
globalThis.fetch = cfApi({ bindings: existingBindings }).fetch;
const noRecord = await realCf.installedExtensions(emptyRecord.ctx);
globalThis.fetch = realFetchForCf;
check("기록이 없는 예전 Worker 는 오류가 아니라 빈 목록이다", noRecord.specs.length === 0 && noRecord.error === undefined, JSON.stringify(noRecord));

const missingRecord = cfCtx("nobot", {}, wranglerTells());
globalThis.fetch = cfApi({ bindings: null }).fetch;
const notFoundRecord = await realCf.installedExtensions(missingRecord.ctx);
globalThis.fetch = realFetchForCf;
check("없는 Worker 는 이유를 말한다", typeof notFoundRecord.error === "string" && notFoundRecord.error.includes("nobot"), JSON.stringify(notFoundRecord));

// upgrade: 예전 secret Worker + --generate-token → secret 을 먼저 지우고 vars 로 옮긴다.
const switchRun = cfCtx("stagetest", { "generate-token": true }, wranglerTells());
const switchApi = cfApi({ bindings: [{ name: "AUTH_TOKEN", type: "secret_text" }] });
globalThis.fetch = switchApi.fetch;
await realCf.upgrade(switchRun.ctx);
globalThis.fetch = realFetchForCf;
const switchDeploy = switchRun.runs.find((entry) => entry.args.includes("deploy"));
const switchVars = switchDeploy === undefined ? {} : configOf(switchDeploy).vars ?? {};
check(
	"cf upgrade --generate-token: secret 을 지운 뒤 그 값을 vars 로 넣는다",
	switchApi.calls.some((entry) => entry.method === "DELETE" && entry.url.includes("/secrets/AUTH_TOKEN")) && switchVars.AUTH_TOKEN === "generated-token",
	JSON.stringify({ calls: switchApi.calls.map((entry) => `${entry.method} ${entry.url}`), vars: switchVars })
);

// upgrade: vars 를 못 읽으면 덮어쓰지 않고 멈춘다.
const unreadableRun = cfCtx("stagetest", {}, wranglerTells());
globalThis.fetch = cfApi({ bindings: null }).fetch;
const unreadableError = await errorOf(() => realCf.upgrade(unreadableRun.ctx));
globalThis.fetch = realFetchForCf;
check(
	"cf upgrade: 기존 vars 를 못 읽으면 아무것도 배포하지 않는다",
	unreadableError !== null && !unreadableRun.runs.some((entry) => entry.args.includes("deploy")),
	`${String(unreadableError?.message)} ${JSON.stringify(unreadableRun.runs.map((entry) => entry.args))}`
);

cleanStages();
rmSync(stageHome, { recursive: true, force: true });
if (savedStageEnv.home === undefined) delete process.env.HOME;
else process.env.HOME = savedStageEnv.home;
if (savedStageEnv.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
else process.env.XDG_CONFIG_HOME = savedStageEnv.xdg;

// ── create 는 이미 있는 에이전트를 덮어쓰지 않는다 (회귀) ──────────────
// 같은 이름 위로 create 가 다시 올라가면 agent.env(토큰·프롬프트)와 시크릿이 조용히
// 바뀐다. 세 타깃 모두 그 자리에서 멈추고 `ownagent upgrade <name> --target …` 을
// 안내해야 하고, upgrade 자체는 예전처럼 진행해야 한다.
/** One context that records the commands it asked for and never touches a real platform. */
function recordingCtx(name, values, answerCapture) {
	const ran = [];
	const captured = [];
	const envFiles = [];
	return {
		ran,
		captured,
		envFiles,
		ctx: {
			name,
			values,
			dryRun: false,
			cwd: packageRoot,
			packageRoot,
			keys: { google: "test-gemini-key" },
			run: async (command, args, shown, input) => {
				ran.push({ command, args, shown, input });
				// The environment file is deleted when the deploy returns, so its
				// content is read here, while the command it belongs to still runs.
				const at = args.indexOf("--env-vars-file");
				if (at !== -1 && typeof args[at + 1] === "string" && existsSync(args[at + 1])) {
					envFiles.push(readFileSync(args[at + 1], "utf8"));
				}
				return { code: 0, output: "" };
			},
			capture: async (command, args, shown) => {
				captured.push({ command, args, shown });
				return answerCapture(command, args, shown);
			},
			fail: (message) => {
				throw new Error(message);
			},
			askText: async () => "",
			confirm: async () => true,
			confirmNo: async () => false,
			approveDestroy: async () => false,
			findBinary: () => null,
			promptText: () => "",
			tokenText: (_values, fallback) =>
				fallback === "none" ? { token: "", generated: false } : { token: "fresh-token", generated: true },
			modelText: (given) => (typeof given.model === "string" ? given.model : undefined),
			portOf: () => 8123,
			textOf: (given, key) => (typeof given[key] === "string" ? given[key] : ""),
			stage,
			ensureBundle,
		}
	};
}

async function errorOf(run) {
	try {
		await run();
		return null;
	} catch (error) {
		return error;
	}
}

// server: 로컬 디렉터리에 이미 agent.env 가 있으면 멈추고, 파일을 건드리지 않는다.
const dupRoot = mkdtempSync(join(tmpdir(), "ownagent-dup-"));
const dupDir = join(dupRoot, "agents", "dupbot");
mkdirSync(dupDir, { recursive: true });
const dupEnvPath = join(dupDir, "agent.env");
const dupEnv = "STORAGE=sqlite\nPORT=8123\nAGENT_NAME=dupbot\nAUTH_TOKEN='token-from-first-create'\n";
writeFileSync(dupEnvPath, dupEnv);

const blockedServer = recordingCtx("dupbot", { dir: dupRoot }, () => ({ code: 0, output: "" }));
const serverError = await errorOf(() => realServer.deploy(blockedServer.ctx));
check(
	"server create 는 이미 있는 에이전트에서 멈춘다",
	serverError !== null && serverError.message.includes("already exists"),
	String(serverError?.message)
);
check(
	"server 안내가 올바른 upgrade 명령이다",
	serverError !== null && serverError.message.includes("ownagent upgrade dupbot --target server"),
	String(serverError?.message)
);
check("server create 차단 시 agent.env 를 덮어쓰지 않는다", readFileSync(dupEnvPath, "utf8") === dupEnv);
check(
	"server create 차단 시 아무 명령도 실행하지 않는다",
	blockedServer.ran.length === 0 && blockedServer.captured.length === 0,
	`${blockedServer.ran.length}/${blockedServer.captured.length}`
);

// server: upgrade 는 그대로 진행하되 기존 AUTH_TOKEN 을 지킨다.
const realFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: true });
// startCommand 가 하는 일처럼 pid 를 적어 둔다: 방금 띄운 프로세스가 살아 있어야 성공이다.
writeFileSync(join(dupDir, "pid"), `${process.pid}\n`);
const allowedServer = recordingCtx("dupbot", { dir: dupRoot }, () => ({ code: 0, output: "" }));
const upgradeError = await errorOf(() => realServer.upgrade(allowedServer.ctx));
globalThis.fetch = realFetch;
const upgradedEnv = readFileSync(dupEnvPath, "utf8");
check("server upgrade 는 기존 에이전트를 그대로 갱신한다", upgradeError === null, String(upgradeError?.message));
check("server upgrade 가 기존 AUTH_TOKEN 을 지킨다", upgradedEnv.includes("AUTH_TOKEN='token-from-first-create'"), upgradedEnv);
check(
	"server upgrade 가 프로세스를 다시 시작한다",
	allowedServer.ran.some((entry) => entry.command === "bash"),
	JSON.stringify(allowedServer.ran.map((entry) => entry.command))
);
rmSync(dupRoot, { recursive: true, force: true });

// ── server upgrade 는 기존 agent.env 을 그대로 둔다 (회귀) ────────────
// upgrade 가 agent.env 를 이번 실행의 기본값(PORT 8787·첫 모델·빈 키)으로 다시 쓰면,
// 옵션 없이 코드만 올린 것만으로 실행 중이던 에이전트의 포트·모델·프롬프트가 바뀌고
// GEMINI_API_KEY 가 지워져 답을 못 하게 된다. CLI 로 명시한 항목만 새 값이 되어야 한다.
const keepRoot = mkdtempSync(join(tmpdir(), "ownagent-upgrade-"));
const keepDir = join(keepRoot, "agents", "keepbot");
mkdirSync(keepDir, { recursive: true });
const keepEnvPath = join(keepDir, "agent.env");
const keepPrompt = "You are careful.\nKeep answers short.";
const keepEnv = [
	"STORAGE=sqlite",
	"HOST=0.0.0.0",
	"PORT=9123",
	"AGENT_NAME=keepbot",
	"DEFAULT_MODEL=gemini-2.5-flash",
	"DATA_DIR=./data",
	"GEMINI_API_KEY='keep-gemini-key'",
	"AUTH_TOKEN='keep-token-1234'",
	`SYSTEM_PROMPT='${keepPrompt}'`
].join("\n");
writeFileSync(keepEnvPath, `${keepEnv}\n`);

/** A context for the real server target: the kit's own option parsers, and no real platform. */
function upgradeCtx(name, values) {
	return {
		name,
		values,
		dryRun: values["dry-run"] === true,
		cwd: packageRoot,
		packageRoot,
		geminiKey: typeof values["gemini-key"] === "string" ? values["gemini-key"] : "",
		// startCommand 가 하는 일처럼 pid 를 적어 둔다: 방금 띄운 프로세스가 살아 있어야
		// 시작 확인이 성공한다(다른 프로세스의 /health 에 속지 않기 위한 검사).
		run: async () => {
			const started = join(values.dir, "agents", name);
			mkdirSync(started, { recursive: true });
			writeFileSync(join(started, "pid"), `${process.pid}\n`);
			return { code: 0, output: "" };
		},
		capture: async () => ({ code: 1, output: "" }),
		fail: (message) => {
			throw new Error(message);
		},
		askText: async () => "",
		confirm: async () => true,
		confirmNo: async () => false,
		approveDestroy: async () => false,
		findBinary: () => null,
		promptText,
		tokenText,
		modelText,
		portOf,
		textOf,
		stage,
		ensureBundle
	};
}

/** Run the real upgrade with `GET /health` answering, and collect what it printed. */
async function upgradeKeeping(name, values) {
	globalThis.fetch = async () => ({ ok: true });
	try {
		return await withLogs(() => realServer.upgrade(upgradeCtx(name, values)));
	} finally {
		globalThis.fetch = realFetch;
	}
}

const keptLogs = await upgradeKeeping("keepbot", { dir: keepRoot });
const keptEnv = readFileSync(keepEnvPath, "utf8");
check("server upgrade 는 옵션이 없으면 PORT 를 지킨다 (8787 로 되돌리지 않는다)", keptEnv.includes("PORT='9123'\n"), keptEnv);
check("server upgrade 는 옵션이 없으면 DEFAULT_MODEL 을 지킨다", keptEnv.includes("DEFAULT_MODEL='gemini-2.5-flash'\n"), keptEnv);
check("server upgrade 는 옵션이 없으면 GEMINI_API_KEY 를 지킨다", keptEnv.includes("GEMINI_API_KEY='keep-gemini-key'"), keptEnv);
check("server upgrade 는 옵션이 없으면 AUTH_TOKEN 을 지킨다", keptEnv.includes("AUTH_TOKEN='keep-token-1234'"), keptEnv);
check(
	"server upgrade 는 옵션이 없으면 여러 줄 SYSTEM_PROMPT 를 지킨다",
	keptEnv.includes(`SYSTEM_PROMPT='${keepPrompt}'`),
	keptEnv
);
check(
	"Upgrade plan 이 지킨 값을 kept 로 보여준다",
	["Port: 9123 (kept)", "Default model: gemini-2.5-flash (kept)", "Gemini key: kept", "Auth token: kept (…1234)"].every((line) =>
		keptLogs.some((text) => text.includes(line))
	),
	keptLogs.filter((text) => text.startsWith("  - ")).join(" | ")
);

const modelLogs = await upgradeKeeping("keepbot", { dir: keepRoot, model: "gemini-2.5-flash-lite" });
const modelEnv = readFileSync(keepEnvPath, "utf8");
check(
	"--model 만 주면 모델만 바뀐다",
	modelEnv.includes("DEFAULT_MODEL='gemini-2.5-flash-lite'\n") && !modelEnv.includes("DEFAULT_MODEL='gemini-2.5-flash'\n"),
	modelEnv
);
check(
	"--model 만 줘도 PORT·키·토큰·프롬프트는 지킨다",
	modelEnv.includes("PORT='9123'\n") &&
		modelEnv.includes("GEMINI_API_KEY='keep-gemini-key'") &&
		modelEnv.includes("AUTH_TOKEN='keep-token-1234'") &&
		modelEnv.includes(`SYSTEM_PROMPT='${keepPrompt}'`),
	modelEnv
);
check(
	"Upgrade plan 이 바뀐 모델만 updated 로 보여준다",
	modelLogs.some((text) => text.includes("Default model: gemini-2.5-flash-lite (updated)")) &&
		modelLogs.some((text) => text.includes("Gemini key: kept")) &&
		modelLogs.some((text) => text.includes("Port: 9123 (kept)")),
	modelLogs.filter((text) => text.startsWith("  - ")).join(" | ")
);

await upgradeKeeping("keepbot", { dir: keepRoot, port: "9999" });
const portEnv = readFileSync(keepEnvPath, "utf8");
check(
	"--port 를 주면 포트만 바뀐다",
	portEnv.includes("PORT='9999'\n") && portEnv.includes("GEMINI_API_KEY='keep-gemini-key'") && portEnv.includes("AUTH_TOKEN='keep-token-1234'"),
	portEnv
);

const ghostRoot = mkdtempSync(join(tmpdir(), "ownagent-ghost-"));
const ghostError = await errorOf(() => realServer.upgrade(upgradeCtx("ghostbot", { dir: ghostRoot })));
check(
	"server upgrade 는 agent.env 이 없으면 멈춘다",
	ghostError !== null && ghostError.message.includes("No agent named ghostbot at"),
	String(ghostError?.message)
);
check(
	"server upgrade 안내가 create 명령이다",
	ghostError !== null && ghostError.message.includes("ownagent create ghostbot --target server"),
	String(ghostError?.message)
);
check("server upgrade 는 없는 에이전트에 아무것도 쓰지 않는다", !existsSync(join(ghostRoot, "agents", "ghostbot")));
rmSync(keepRoot, { recursive: true, force: true });
rmSync(ghostRoot, { recursive: true, force: true });

// ── server: 포트 충돌을 파일을 쓰기 전에 막고, 시작 직후 죽은 프로세스를 성공으로 넘기지 않는다 (회귀) ──
// 다른 프로세스가 /health 에 200 을 주는 포트로 새 에이전트를 띄우면, 새 프로세스는 EADDRINUSE 로
// 죽었는데도 “/health 가 대답했다”는 이유로 배포가 성공한 것처럼 보였다(그 뒤 /_import 는 401).
// 그래서 (1) create·move 목적지는 파일을 쓰기 전에 포트를 확인하고, (2) 시작 뒤에는 방금 띄운
// pid 가 살아 있는지 본다.

// (1) --port 로 지목한 포트가 이미 쓰이고 있으면 옆 포트로 넘어가지 않고 아무것도 쓰지 않는다.
const busyHttp = createServer((_request, response) => {
	response.writeHead(200, { "Content-Type": "application/json" });
	response.end('{"ok":true}');
});
await new Promise((settle) => busyHttp.listen(0, "127.0.0.1", settle));
const busyPort = busyHttp.address().port;
const busyRoot = mkdtempSync(join(tmpdir(), "ownagent-busy-"));
const busyCtx = recordingCtx("busybot", { dir: busyRoot, port: String(busyPort) }, () => ({ code: 1, output: "" }));
busyCtx.ctx.portOf = () => busyPort;
const busyError = await errorOf(() => realServer.deploy(busyCtx.ctx));
await new Promise((settle) => busyHttp.close(settle));
check(
	"server create 는 --port 로 준 포트가 이미 쓰이면 멈춘다",
	busyError !== null && busyError.message.includes(`Port ${busyPort} is already in use`) && busyError.message.includes("--port"),
	String(busyError?.message)
);
check(
	"--port 가 점유면 옆 포트로 넘어가지 않는다 (그 자리에서 멈춘다)",
	busyError !== null && busyError.message.includes("Stop the other process or pass --port"),
	String(busyError?.message)
);
check("포트 충돌이면 파일을 쓰지 않는다 (agent.env·data·디렉터리)", !existsSync(join(busyRoot, "agents")), join(busyRoot, "agents"));
check("포트 충돌이면 프로세스를 띄우지 않는다", busyCtx.ran.length === 0, JSON.stringify(busyCtx.ran.map((entry) => entry.command)));
rmSync(busyRoot, { recursive: true, force: true });

// (2) 방금 띄운 pid 가 이미 죽었으면, 그 포트에서 대답하는 다른 프로세스의 /health 에 속지 않는다.
const dead = spawnSync(process.execPath, ["-e", ""]);
const crashRoot = mkdtempSync(join(tmpdir(), "ownagent-ghost-"));
const crashDir = join(crashRoot, "agents", "ghostbot");
const crashCtx = recordingCtx("ghostbot", { dir: crashRoot }, () => ({ code: 1, output: "" }));
crashCtx.ctx.portOf = () => 8787;
crashCtx.ctx.run = async (command, args, shown) => {
	// startCommand 가 하는 일: pid 를 적는다. 다만 그 프로세스는 곧바로 죽는다.
	mkdirSync(crashDir, { recursive: true });
	writeFileSync(join(crashDir, "pid"), `${dead.pid}\n`);
	writeFileSync(join(crashDir, "ownagent.log"), "Error: listen EADDRINUSE: address already in use 0.0.0.0:8787\n");
	crashCtx.ran.push({ command, args, shown });
	return { code: 0, output: "" };
};
const crashFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: true }); // 8787 에서 다른 프로세스가 /health 에 답한다
const crashError = await errorOf(() => realServer.deploy(crashCtx.ctx));
globalThis.fetch = crashFetch;
check(
	"server 는 시작 직후 죽은 프로세스를 배포 성공으로 넘기지 않는다",
	crashError !== null && crashError.message.includes("not running"),
	String(crashError?.message)
);
check(
	"그 실패가 EADDRINUSE 와 --port 를 알려 준다",
	crashError !== null && crashError.message.includes("EADDRINUSE") && crashError.message.includes("--port"),
	String(crashError?.message)
);
check(
	"그 실패가 ownagent.log 마지막 줄을 보여 준다",
	crashError !== null && crashError.message.includes("listen EADDRINUSE: address already in use 0.0.0.0:8787"),
	String(crashError?.message)
);
rmSync(crashRoot, { recursive: true, force: true });

// (3) --host 면 SSH 로 그 머신의 LISTEN 소켓을 한 번 읽어 포트 점유를 판단한다.
const ssListing = (ports) =>
	["State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process", ...ports.map((port) => `LISTEN 0      511          0.0.0.0:${port}       0.0.0.0:*`)].join("\n");
const remoteRoot = mkdtempSync(join(tmpdir(), "ownagent-remotebusy-"));
let remoteProbe = null;
const remoteCtx = recordingCtx("remotebot", { dir: remoteRoot, host: "me@box", port: "8787" }, (command, args, shown) => {
	if (String(shown).includes("ss -ltn")) {
		remoteProbe = args;
		return { code: 0, output: ssListing([22, 8787]) }; // 그 머신은 8787 을 듣고 있다
	}
	return { code: 1, output: "" }; // agent.env·pid 는 없다
});
remoteCtx.ctx.portOf = () => 8787;
const remoteError = await errorOf(() => realServer.deploy(remoteCtx.ctx));
check(
	"server --host 는 SSH 로 LISTEN 소켓을 한 번 읽어 포트 점유를 확인한다",
	remoteProbe !== null && String(remoteProbe[1] ?? "").includes("ss -ltn"),
	JSON.stringify(remoteProbe)
);
check(
	"server --host 도 포트 충돌이면 파일을 쓰기 전에 멈춘다",
	remoteError !== null && remoteError.message.includes("Port 8787 is already in use") && remoteCtx.ran.length === 0,
	String(remoteError?.message)
);
rmSync(remoteRoot, { recursive: true, force: true });

// (4) --port 를 주지 않으면 기본 포트부터 20개를 차례로 보고 첫 빈 포트를 쓴다.
// 다른 에이전트가 기본 포트(8787)에 떠 있다고 새 create 가 멈추면 안 된다.
const autoHttp = createServer((_request, response) => {
	response.writeHead(200, { "Content-Type": "application/json" });
	response.end('{"ok":true}');
});
await new Promise((settle) => autoHttp.listen(0, "127.0.0.1", settle));
const autoBase = autoHttp.address().port; // 8787 이 명령줄에서 들어오는 자리
const autoRoot = mkdtempSync(join(tmpdir(), "ownagent-autoport-"));
const autoDir = join(autoRoot, "agents", "autobot");
const autoCtx = recordingCtx("autobot", { dir: autoRoot }, () => ({ code: 1, output: "" }));
autoCtx.ctx.portOf = () => autoBase;
// startCommand 가 하는 일처럼 pid 를 적는다: 방금 띄운 프로세스가 살아 있어야 성공이다.
autoCtx.ctx.run = async (command, args, shown) => {
	mkdirSync(autoDir, { recursive: true });
	writeFileSync(join(autoDir, "pid"), `${process.pid}\n`);
	autoCtx.ran.push({ command, args, shown });
	return { code: 0, output: "" };
};
const autoFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: true });
const autoLines = await withLogs(() => realServer.deploy(autoCtx.ctx));
globalThis.fetch = autoFetch;
await new Promise((settle) => autoHttp.close(settle));
const autoEnv = existsSync(join(autoDir, "agent.env")) ? readFileSync(join(autoDir, "agent.env"), "utf8") : "";
const autoPort = Number((/^PORT='?(\d+)'?$/m.exec(autoEnv) ?? [])[1]);
check(
	"--port 없이 create 하면 점유된 기본 포트를 건너뛰고 다음 빈 포트를 쓴다",
	autoPort > autoBase && autoPort <= autoBase + 19 && autoEnv.includes(`PORT='${autoPort}'`),
	`${autoBase} → ${autoPort} ${autoEnv}`
);
check(
	"--port 없이 포트를 옮겼으면 계획에 그 사실과 고른 포트를 적는다",
	autoLines.some((line) => line.includes(`${autoBase} is already in use`)) && autoLines.some((line) => line.includes(`:${autoPort}/`)),
	JSON.stringify(autoLines.slice(0, 6))
);
check(
	"--port 없이 옮긴 포트로 배포를 마친다",
	autoPort > 0 && autoLines.some((line) => line.trim() === "Deployed: autobot"),
	JSON.stringify(autoLines.slice(-5))
);
rmSync(autoRoot, { recursive: true, force: true });

// (5) --port 없이 20개가 모두 차 있으면 더 가지 않고 그 범위를 알려 주며 멈춘다.
// 연속한 20개 포트를 실제로 잡을 수 있는 구간을 찾아 점유한 뒤 create 를 부른다.
async function occupyBlock(size) {
	for (let base = 20000; base + size <= 40000; base += size) {
		const servers = [];
		try {
			for (let step = 0; step < size; step++) {
				const server = createServer(() => {});
				await new Promise((settle, reject) => {
					server.once("error", reject);
					server.listen(base + step, "127.0.0.1", settle);
				});
				servers.push(server);
			}
			return { base, servers };
		} catch {
			for (const server of servers) server.close();
		}
	}
	return null;
}

const block = await occupyBlock(20);
check("시험용으로 연속한 20개 포트를 잡았다", block !== null, "빈 연속 구간을 찾지 못함");
if (block !== null) {
	const fullRoot = mkdtempSync(join(tmpdir(), "ownagent-fullports-"));
	const fullCtx = recordingCtx("fullbot", { dir: fullRoot }, () => ({ code: 1, output: "" }));
	fullCtx.ctx.portOf = () => block.base;
	const fullError = await errorOf(() => realServer.deploy(fullCtx.ctx));
	for (const server of block.servers) server.close();
	check(
		"--port 없이 20개가 다 차 있으면 범위와 --port 를 알려 주며 멈춘다",
		fullError !== null &&
			fullError.message.includes(`Ports ${block.base} to ${block.base + 19} are all in use`) &&
			fullError.message.includes("--port"),
		String(fullError?.message)
	);
	check(
		"20개가 다 차 있으면 파일도 프로세스도 없다",
		!existsSync(join(fullRoot, "agents")) && fullCtx.ran.length === 0,
		`${join(fullRoot, "agents")} ran=${fullCtx.ran.length}`
	);
	rmSync(fullRoot, { recursive: true, force: true });
}

// cf: deployments list 가 0 이면 배포·시크릿 설정을 하지 않는다.
const blockedCf = recordingCtx("dupbot", {}, () => ({ code: 0, output: "" }));
const cfError = await errorOf(() => realCf.deploy(blockedCf.ctx));
check("cf create 는 이미 있는 Worker 에서 멈춘다", cfError !== null && cfError.message.includes("already exists"), String(cfError?.message));
check(
	"cf 안내가 올바른 upgrade 명령이다",
	cfError !== null && cfError.message.includes("ownagent upgrade dupbot --target cf"),
	String(cfError?.message)
);
check(
	"cf create 차단 시 deploy·secret put 을 부르지 않는다",
	blockedCf.ran.length === 0,
	JSON.stringify(blockedCf.ran.map((entry) => entry.args))
);
check(
	"cf 존재 확인은 deployments list --name 이다",
	blockedCf.captured.some((entry) => entry.args.includes("deployments") && entry.args.includes("--name")),
	JSON.stringify(blockedCf.captured.map((entry) => entry.args))
);

// cf: 없으면(docs상 not found) 그대로 배포한다.
const freshCf = recordingCtx("dupbot", {}, () => ({ code: 1, output: "Worker dupbot does not exist" }));
const freshCfError = await errorOf(() => realCf.deploy(freshCf.ctx));
check(
	"cf create 는 없는 Worker 면 배포한다",
	freshCfError === null && freshCf.ran.some((entry) => entry.args.includes("deploy")),
	`${String(freshCfError?.message)} ${JSON.stringify(freshCf.ran.map((entry) => entry.args))}`
);

// gcp: describe 가 0 이면 API 활성화·DB 생성 전에 멈춘다.
const gcpAnswer = (command, args) => {
	if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
	if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com" };
	if (args[0] === "run" && args[2] === "describe") return { code: 0, output: "https://dupbot-abc.a.run.app" };
	return { code: 0, output: "" };
};
const blockedGcp = recordingCtx("dupbot", { project: "my-project" }, gcpAnswer);
const gcpError = await errorOf(() => realGcp.deploy(blockedGcp.ctx));
check("gcp create 는 이미 있는 서비스에서 멈춘다", gcpError !== null && gcpError.message.includes("already exists"), String(gcpError?.message));
check(
	"gcp 안내가 올바른 upgrade 명령이다",
	gcpError !== null && gcpError.message.includes("ownagent upgrade dupbot --target gcp"),
	String(gcpError?.message)
);
check(
	"gcp create 차단 시 API 활성화·배포를 하지 않는다",
	blockedGcp.ran.length === 0,
	JSON.stringify(blockedGcp.ran.map((entry) => entry.args))
);

// gcp: 확인이 실패(권한 오류)하면 존재를 모르는 채로 배포하지 않는다.
const unknownGcp = recordingCtx("dupbot", { project: "my-project" }, (command, args) => {
	if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
	if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com" };
	if (args[0] === "run" && args[2] === "describe") return { code: 1, output: "ERROR: PERMISSION_DENIED" };
	return { code: 0, output: "" };
});
const unknownGcpError = await errorOf(() => realGcp.deploy(unknownGcp.ctx));
check(
	"gcp 존재 확인이 실패하면 배포하지 않는다",
	unknownGcpError !== null && unknownGcp.ran.length === 0,
	`${String(unknownGcpError?.message)} ${JSON.stringify(unknownGcp.ran.map((entry) => entry.args))}`
);
check(
	"gcp 존재 확인이 실패하면 gcloud 가 한 말을 함께 보여 준다",
	unknownGcpError !== null && unknownGcpError.message.includes("ERROR: PERMISSION_DENIED"),
	String(unknownGcpError?.message)
);

// gcp: describe 가 "그 이름의 서비스는 없다"고 답하는 두 가지 — Cloud Run API 가 꺼져
// 있을 때와 gcloud 가 `Cannot find service [name]` 이라고 할 때 — 에는 존재를 모르는
// 채로 멈추지 않고 다음 단계인 `gcloud services enable run.googleapis.com …` 로
// 그대로 이어 간다 (회귀).
const absentServiceCases = [
	{
		why: "Cloud Run API 미활성화 오류(1)",
		text: "ERROR: (gcloud.run.services.describe) PERMISSION_DENIED: Cloud Run Admin API has not been used in project my-project before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/run.googleapis.com/overview?project=my-project then retry."
	},
	{
		why: "Cloud Run API 미활성화 오류(2)",
		text: "ERROR: (gcloud.run.services.describe) FAILED_PRECONDITION: API [run.googleapis.com] not enabled on project [my-project]. Enable the API and try again."
	},
	{ why: "Cannot find service 응답", text: "ERROR: (gcloud.run.services.describe) Cannot find service [newbot]" }
];
for (const { why, text } of absentServiceCases) {
	let deployed = false;
	const absentGcp = recordingCtx("newbot", { project: "my-project" }, (command, args) => {
		if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
		if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com" };
		if (args[0] === "auth" && args[1] === "print-access-token") return { code: 0, output: "ya29.access-token" };
		if (args[0] === "run" && args[2] === "describe") {
			return deployed
				? { code: 0, output: "https://newbot-abc.a.run.app\n" }
				: { code: 1, output: text };
		}
		if (args[0] === "firestore" && args[2] === "describe")
			return { code: 0, output: "name: projects/my-project/databases/newbot-db\n" };
		return { code: 0, output: "" };
	});
	// `gcloud run deploy` 는 run() 으로 나간다: 그 뒤의 describe 는 서비스를 본다.
	const recordRun = absentGcp.ctx.run;
	absentGcp.ctx.run = async (command, args, shown) => {
		if (args[0] === "run" && args[1] === "deploy") deployed = true;
		return recordRun(command, args, shown);
	};
	const savedFetchForGcp = globalThis.fetch;
	globalThis.fetch = async (url) => {
		const text = String(url);
		if (text.endsWith("/health")) return { ok: true, status: 200, text: async () => "" };
		// The indexes are already there, so the deploy does not wait for them to build.
		const collection = text.split("/collectionGroups/")[1]?.split("/")[0] ?? "";
		return {
			ok: true,
			status: 200,
			text: async () =>
				JSON.stringify({
					indexes: [
						{
							name: `projects/my-project/databases/newbot-db/collectionGroups/${collection}/indexes/idx`,
							queryScope: "COLLECTION",
							fields: [{ fieldPath: "__name__", order: "DESCENDING" }],
							state: "READY"
						}
					]
				})
		};
	};
	let absentError = null;
	const absentLines = await withLogs(async () => {
		absentError = await errorOf(() => realGcp.deploy(absentGcp.ctx));
	});
	globalThis.fetch = savedFetchForGcp;
	const ranLines = absentGcp.ran.map((entry) => entry.args.join(" "));
	check(
		`gcp create 는 ${why}에서 '서비스 없음'으로 읽는다`,
		absentError === null,
		`${String(absentError?.message)} ${JSON.stringify(ranLines)}`
	);
	check(
		`gcp create 는 ${why}에서 services enable 로 진행한다`,
		absentGcp.ran.some(
			(entry) => entry.args[0] === "services" && entry.args[1] === "enable" && entry.args.includes("run.googleapis.com")
		),
		JSON.stringify(ranLines)
	);
	check(
		`gcp create 는 ${why}에서 배포까지 간다`,
		absentGcp.ran.some((entry) => entry.args[0] === "run" && entry.args[1] === "deploy") &&
			absentLines.some((line) => line.includes("Deployed: newbot")),
		JSON.stringify(ranLines)
	);
}

// ── gcp create: 인덱스 빌드와 Cloud Run 배포를 겹친다 (회귀) ──────────────────
// 인덱스 6개가 READY 가 되기를 다 기다린 뒤에야 `gcloud run deploy` 를 시작하면 같은
// 시간을 두 번 기다린다(인덱스 몇 분 + Cloud Run 빌드 몇 분). create 는 인덱스 생성
// 요청만 먼저 보내고 배포를 그 사이에 돌린 뒤, 배포가 끝난 다음에 남은 인덱스가
// READY 인지 확인해야 한다. `gcloud run deploy` 를 기다리는 동안 흘러간 시간이
// 인덱스 빌드에도 그대로 흘러가기 때문이다.
const indexCount = FIRESTORE_INDEXES.length;

// ensureIndexes: 다시 볼 때는 "목록에 있음"이 아니라 "READY" 여야 끝난 것이다.
// create 가 배포 뒤에 남은 인덱스를 확인하는 길이 바로 이것이다.
const creatingIndexBody = (url, state) => ({
	status: 200,
	body: {
		indexes: [
			{
				name: url.replace(/\/indexes$/, "/indexes/idx"),
				queryScope: "COLLECTION",
				fields: [{ fieldPath: "__name__", order: "DESCENDING" }],
				state
			}
		]
	}
});

const buildingAsks = [];
const stillBuilding = await ensureIndexes({
	project: "my-project",
	database: "newbot-db",
	token: "access-token",
	collections: ["documents"],
	waitForReady: true,
	waitMs: 40,
	intervalMs: 10,
	request: async ({ method, url }) => {
		buildingAsks.push(method);
		return creatingIndexBody(url, "CREATING");
	}
});
check(
	"waitForReady 는 CREATING 인덱스를 기다리고 pending 으로 남긴다",
	stillBuilding.pending.length === 1 && stillBuilding.pending[0] === "documents" && stillBuilding.kept.length === 0,
	JSON.stringify({ result: stillBuilding, asks: buildingAsks })
);
check(
	"waitForReady 는 READY 가 될 때까지 다시 확인한다",
	buildingAsks.filter((method) => method === "GET").length > 1,
	JSON.stringify(buildingAsks)
);

const readyAsks = [];
const alreadyReady = await ensureIndexes({
	project: "my-project",
	database: "newbot-db",
	token: "access-token",
	collections: ["documents"],
	waitForReady: true,
	request: async ({ method, url }) => {
		readyAsks.push(method);
		return creatingIndexBody(url, "READY");
	}
});
check(
	"waitForReady 는 READY 인 인덱스를 kept 로 본다 (만들지도 기다리지도 않는다)",
	alreadyReady.kept.length === 1 && alreadyReady.pending.length === 0 && readyAsks.join(",") === "GET",
	JSON.stringify({ result: alreadyReady, asks: readyAsks })
);

const plainAsks = [];
const plainSkip = await ensureIndexes({
	project: "my-project",
	database: "newbot-db",
	token: "access-token",
	collections: ["documents"],
	request: async ({ method, url }) => {
		plainAsks.push(method);
		return creatingIndexBody(url, "CREATING");
	}
});
check(
	"waitForReady 가 없으면 지금처럼 목록에 있으면 건너뛴다",
	plainSkip.kept.length === 1 && plainSkip.pending.length === 0 && plainAsks.join(",") === "GET",
	JSON.stringify({ result: plainSkip, asks: plainAsks })
);

// waitMs: 0 은 요청만 보내고 기다리지 않는다: create 가 배포를 겹치는 길이다.
const requestOnlyAsks = [];
const requestOnly = await ensureIndexes({
	project: "my-project",
	database: "newbot-db",
	token: "access-token",
	collections: ["documents"],
	waitMs: 0,
	intervalMs: 10,
	request: async ({ method }) => {
		requestOnlyAsks.push(method);
		return { status: 200, body: {} };
	}
});
check(
	"waitMs: 0 은 생성 요청만 보내고 확인하지 않는다",
	requestOnlyAsks.join(",") === "GET,POST" && requestOnly.created.length === 1 && requestOnly.pending[0] === "documents",
	JSON.stringify({ result: requestOnly, asks: requestOnlyAsks })
);

/** A gcp create whose indexes are new and become READY only once the deploy is done. */
function overlapSetup() {
	const timeline = [];
	const requested = new Set();
	let deployed = false;
	const recording = recordingCtx("newbot", { project: "my-project" }, (command, args) => {
		if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
		if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com" };
		if (args[0] === "auth" && args[1] === "print-access-token") return { code: 0, output: "ya29.access-token" };
		if (args[0] === "run" && args[2] === "describe")
			return deployed
				? { code: 0, output: "https://newbot-abc.a.run.app\n" }
				: { code: 1, output: "ERROR: (gcloud.run.services.describe) Cannot find service [newbot]" };
		if (args[0] === "firestore" && args[2] === "describe")
			return { code: 0, output: "name: projects/my-project/databases/newbot-db\n" };
		return { code: 0, output: "" };
	});
	const recordedRun = recording.ctx.run;
	recording.ctx.run = async (command, args, shown, input, dir) => {
		if (args[0] === "run" && args[1] === "deploy") {
			timeline.push("deploy:start");
			const result = await recordedRun(command, args, shown, input, dir);
			deployed = true;
			timeline.push("deploy:done");
			return result;
		}
		return recordedRun(command, args, shown, input, dir);
	};
	const savedFetch = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		const text = String(url);
		if (text.endsWith("/health")) return { ok: true, status: 200, text: async () => "" };
		const collection = text.split("/collectionGroups/")[1]?.split("/")[0] ?? "";
		const method = init?.method ?? "GET";
		if (method === "POST") {
			timeline.push(`index:POST:${collection}`);
			requested.add(collection);
			return {
				ok: true,
				status: 200,
				text: async () => JSON.stringify({ name: "projects/my-project/databases/newbot-db/operations/op" })
			};
		}
		timeline.push(`index:GET:${collection}:${deployed ? "after-deploy" : "before-deploy"}`);
		if (!requested.has(collection)) return { ok: true, status: 200, text: async () => JSON.stringify({}) };
		// 배포가 끝나기 전에는 아직 만드는 중이다: create 가 여기서 기다리면 배포와 겹치지 못한다.
		return {
			ok: true,
			status: 200,
			text: async () =>
				JSON.stringify({
					indexes: [
						{
							name: `projects/my-project/databases/newbot-db/collectionGroups/${collection}/indexes/idx`,
							queryScope: "COLLECTION",
							fields: [{ fieldPath: "__name__", order: "DESCENDING" }],
							state: deployed ? "READY" : "CREATING"
						}
					]
				})
		};
	};
	return { timeline, recording, restore: () => (globalThis.fetch = savedFetch) };
}

const overlap = overlapSetup();
const overlapStarted = Date.now();
let overlapError = null;
const overlapLines = await withLogs(async () => {
	overlapError = await errorOf(() => realGcp.deploy(overlap.recording.ctx));
});
const overlapElapsed = Date.now() - overlapStarted;
overlap.restore();
cleanStages();

const deployStart = overlap.timeline.indexOf("deploy:start");
const deployDone = overlap.timeline.indexOf("deploy:done");
const indexPosts = overlap.timeline.filter((entry) => entry.startsWith("index:POST:"));
const getsBeforeDeploy = overlap.timeline.slice(0, Math.max(deployStart, 0)).filter((entry) => entry.startsWith("index:GET:"));
const getsAfterDeploy = overlap.timeline.slice(deployDone + 1).filter((entry) => entry.startsWith("index:GET:"));
check(
	"gcp create 인덱스·배포 겹치기 시험이 배포까지 갔다",
	overlapError === null && deployStart !== -1 && deployDone > deployStart,
	`${String(overlapError?.message)} ${JSON.stringify(overlap.timeline)}`
);
check(
	`gcp create 는 인덱스 ${indexCount}개 생성을 배포 전에 모두 요청한다`,
	indexPosts.length === indexCount && indexPosts.every((entry) => overlap.timeline.indexOf(entry) < deployStart),
	JSON.stringify(overlap.timeline)
);
check(
	"gcp create 는 배포 전에 인덱스 READY 를 기다리지 않는다 (컬렉션당 목록 조회 한 번뿐)",
	getsBeforeDeploy.length === indexCount && getsBeforeDeploy.length + indexPosts.length === indexCount * 2,
	JSON.stringify(overlap.timeline.slice(0, Math.max(deployStart, 0)))
);
check(
	"gcp create 는 배포가 끝난 뒤에야 남은 인덱스를 확인한다",
	getsAfterDeploy.length === indexCount && overlap.timeline.slice(deployStart, deployDone + 1).every((entry) => !entry.startsWith("index:GET:")),
	JSON.stringify(overlap.timeline.slice(deployDone + 1))
);
check(
	"gcp create 는 배포 뒤 인덱스가 READY 라고 알린다",
	overlapLines.some((line) => line.includes(`${indexCount} indexes READY`)),
	overlapLines.filter((line) => line.includes("index")).join(" | ")
);
check(
	"gcp create 는 인덱스를 기다리느라 배포를 미루지 않는다",
	overlapElapsed < 2000,
	`${overlapElapsed}ms`
);

// dry-run 계획도 실제 순서(인덱스 요청 → 배포 → 남은 인덱스 확인)를 보여야 한다.
const plannedDry = recordingCtx("newbot", { project: "my-project", region: "us-central1" }, (command, args) =>
	args.includes("--version") ? { code: 0, output: "Google Cloud SDK 500.0.0" } : { code: 0, output: "" }
);
plannedDry.ctx.dryRun = true;
let planError = null;
const planLines = await withLogs(async () => {
	planError = await errorOf(() => realGcp.deploy(plannedDry.ctx));
});
const plannedIndexPost = planLines.findIndex((line) => line.includes("POST https://firestore.googleapis.com"));
const plannedDeploy = planLines.findIndex((line) => line.includes("gcloud run deploy newbot"));
const plannedReadyCheck = planLines.findIndex((line) => line.includes("GET https://firestore.googleapis.com"));
check(
	"gcp 계획이 인덱스 요청 → 배포 → 남은 인덱스 확인 순서다",
	planError === null && plannedIndexPost !== -1 && plannedIndexPost < plannedDeploy && plannedDeploy < plannedReadyCheck,
	JSON.stringify(planLines.filter((line) => line.includes("firestore.googleapis.com") || line.includes("gcloud run deploy")))
);
check(
	"gcp 계획이 인덱스를 배포 뒤에 확인한다고 알린다",
	planLines.some((line) => line.includes("READY checked after it")),
	planLines.filter((line) => line.includes("Indexes:")).join(" | ")
);
check("gcp 계획(dry-run)은 아무것도 실행하지 않는다", plannedDry.ran.length === 0, JSON.stringify(plannedDry.ran.map((entry) => entry.args)));

// ── Firestore 데이터베이스 이름: `agent-<에이전트명>` ───────────────────
// 접두사가 앞에 붙으므로 숫자로 시작하는 이름이나 `goog…` 도 올바른 데이터베이스 이름이 된다.
// 대신 전체 63자 제한을 접두사가 6자를 먹으므로 에이전트명은 57자까지다.
check("데이터베이스 이름은 agent-<이름> 이다", databaseIdFor("mybot") === "agent-mybot", databaseIdFor("mybot"));
check("접두사는 agent- 다", DATABASE_PREFIX === "agent-", DATABASE_PREFIX);
check("보통 이름은 그대로 쓸 수 있다", databaseIdError(databaseIdFor("mybot")) === null, String(databaseIdError(databaseIdFor("mybot"))));
check(
	"숫자로 시작하는 에이전트명도 쓸 수 있다",
	databaseIdFor("1bot") === "agent-1bot" && databaseIdError(databaseIdFor("1bot")) === null,
	`${databaseIdFor("1bot")} ${String(databaseIdError(databaseIdFor("1bot")))}`
);
check(
	"goog 로 시작하는 에이전트명도 쓸 수 있다 (접두사가 앞에 있다)",
	databaseIdError(databaseIdFor("googlebot")) === null && databaseIdError(databaseIdFor("goog")) === null,
	`${databaseIdFor("googlebot")} ${String(databaseIdError(databaseIdFor("googlebot")))}`
);
check("에이전트명은 57자까지다", MAX_AGENT_NAME === 57, String(MAX_AGENT_NAME));
check(
	"57자 이름은 그대로 쓸 수 있다",
	databaseIdError(databaseIdFor("a".repeat(57))) === null,
	String(databaseIdError(databaseIdFor("a".repeat(57))))
);
check(
	"58자는 63자 제한에 걸려 거절된다 (안내에 57자가 있다)",
	databaseIdError(databaseIdFor("a".repeat(58))) !== null && databaseIdError(databaseIdFor("a".repeat(58))).includes("57"),
	String(databaseIdError(databaseIdFor("a".repeat(58))))
);
check(
	"하이픈으로 끝나는 이름은 거절된다",
	databaseIdError(databaseIdFor("mybot-")) !== null,
	String(databaseIdError(databaseIdFor("mybot-")))
);
check(
	"(default) 는 에이전트의 데이터베이스가 아니다",
	databaseIdError("(default)") !== null && databaseIdError("(default)").includes("agent-"),
	String(databaseIdError("(default)"))
);

// gcp create 는 그 이름을 배포 전에 막고, 무엇이 문제인지 말한다.
const longNameGcp = recordingCtx("a".repeat(58), { project: "my-project" }, gcpAnswer);
const longNameError = await errorOf(() => realGcp.deploy(longNameGcp.ctx));
check(
	"gcp create 는 57자를 넘는 이름을 배포 전에 멈춘다",
	longNameError !== null && longNameError.message.includes("57") && longNameGcp.ran.length === 0,
	`${String(longNameError?.message)} ${JSON.stringify(longNameGcp.ran.map((entry) => entry.args))}`
);
check(
	"그 안내가 데이터베이스 이름 규칙(agent-<name>)을 말한다",
	longNameError !== null && longNameError.message.includes("agent-<name>"),
	String(longNameError?.message)
);

cleanStages();

// ── 다중 프로바이더 · 다중 키 ────────────────────────────────────────────
//  - 키는 플래그가 먼저, 없으면 환경변수에서 온다.
//  - create 는 고른 타깃에 그 키들을 넘긴다.
//  - cf 는 키를 secret put(값은 stdin)으로만 넣고 명령줄에는 남기지 않는다.
//  - server 는 agent.env 에 키를 쓰고, upgrade 는 기존 키를 지킨 채 준 키만 더한다.
//  - gcp upgrade 는 서비스의 지금 env 를 읽어 병합한 env 파일로 배포한다.
for (const name of ["GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"]) {
	delete process.env[name];
}

const flagKeysOnly = await providerKeys(
	{ "openai-key": "flag-openai", "anthropic-key": "flag-anthropic" },
	{ ask: false, google: "skip", requireOne: false }
);
check(
	"플래그로 준 키만 모은다",
	flagKeysOnly.openai === "flag-openai" && flagKeysOnly.anthropic === "flag-anthropic" && flagKeysOnly.google === undefined,
	JSON.stringify(flagKeysOnly)
);

process.env.OPENROUTER_API_KEY = "env-router";
const mixedKeys = await providerKeys({ "openai-key": "flag-openai" }, { ask: false, google: "skip", requireOne: false });
check(
	"플래그가 환경변수보다 먼저이고, 나머지는 환경변수에서 온다",
	mixedKeys.openai === "flag-openai" && mixedKeys.openrouter === "env-router" && mixedKeys.google === undefined,
	JSON.stringify(mixedKeys)
);
delete process.env.OPENROUTER_API_KEY;

calls.length = 0;
await runCli(["create", "keybot", "--target", "cf", "--openai-key", "sk-open"], { targets: [cf] });
const keyDeploy = calls.find((entry) => entry.kind === "deploy");
check(
	"create 가 플래그의 키를 타깃에 넘긴다",
	keyDeploy?.keys.openai === "sk-open" && keyDeploy.keys.google === undefined,
	JSON.stringify(keyDeploy?.keys)
);

// cf: 키는 secret put 으로, 값은 stdin 으로만 간다 (`--var` 로 명령줄에 남기지 않는다).
const cfKeys = recordingCtx("keybot", {}, () => ({ code: 1, output: "Worker keybot does not exist" }));
cfKeys.ctx.keys = { google: "g-key", openai: "o-key" };
const savedKeyFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: true });
const cfKeyError = await errorOf(() => realCf.deploy(cfKeys.ctx));
globalThis.fetch = savedKeyFetch;
check("cf create 가 키 두 개를 받아 배포한다", cfKeyError === null, String(cfKeyError?.message));
check(
	"cf create 가 키를 secret put 으로 넣는다",
	["GEMINI_API_KEY", "OPENAI_API_KEY"].every((name) =>
		cfKeys.ran.some((entry) => entry.args.includes("secret") && entry.args.includes("put") && entry.args.includes(name))
	),
	JSON.stringify(cfKeys.ran.map((entry) => entry.args))
);
const geminiPut = cfKeys.ran.find((entry) => entry.args.includes("GEMINI_API_KEY") && entry.args.includes("put"));
check(
	"cf 의 키 값은 stdin 으로만 간다",
	geminiPut?.input === "g-key" && !geminiPut.args.some((arg) => String(arg).includes("g-key")),
	JSON.stringify(geminiPut)
);
check(
	"cf 의 키는 배포 인자(--var)에 남지 않는다",
	cfKeys.ran
		.filter((entry) => entry.args.includes("deploy"))
		.every((entry) => !entry.args.some((arg) => String(arg).includes("g-key") || String(arg).includes("o-key"))),
	JSON.stringify(cfKeys.ran.filter((entry) => entry.args.includes("deploy")).map((entry) => entry.args))
);

// server: create 가 키를 agent.env 에 쓰고, upgrade 는 기존 키를 지킨 채 새 키만 더한다.
const keyRoot = mkdtempSync(join(tmpdir(), "ownagent-keys-"));
/**
 * startCommand 가 하는 일처럼 pid 를 적어 둔다: 시작 확인은 방금 띄운 pid 가 살아
 * 있어야 성공이다(다른 프로세스의 /health 에 속지 않기 위해).
 */
function startedWithLivePid(recorded, root, name) {
	const dir = join(root, "agents", name);
	recorded.ctx.run = async (command, args, shown) => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "pid"), `${process.pid}\n`);
		recorded.ran.push({ command, args, shown });
		return { code: 0, output: "" };
	};
	return recorded;
}
const serverKeys = startedWithLivePid(recordingCtx("keyserver", { dir: keyRoot }, () => ({ code: 0, output: "" })), keyRoot, "keyserver");
serverKeys.ctx.keys = { google: "g-key", openai: "o-key" };
globalThis.fetch = async () => ({ ok: true });
const serverKeyError = await errorOf(() => realServer.deploy(serverKeys.ctx));
globalThis.fetch = savedKeyFetch;
const envPath = join(keyRoot, "agents", "keyserver", "agent.env");
const createdEnv = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
check(
	"server create 가 프로바이더 키를 agent.env 에 쓴다",
	serverKeyError === null && createdEnv.includes("GEMINI_API_KEY='g-key'") && createdEnv.includes("OPENAI_API_KEY='o-key'"),
	`${String(serverKeyError?.message)} ${createdEnv}`
);

const serverUpgrade = startedWithLivePid(recordingCtx("keyserver", { dir: keyRoot }, () => ({ code: 0, output: "" })), keyRoot, "keyserver");
serverUpgrade.ctx.keys = { anthropic: "a-key" };
globalThis.fetch = async () => ({ ok: true });
const serverUpgradeError = await errorOf(() => realServer.upgrade(serverUpgrade.ctx));
globalThis.fetch = savedKeyFetch;
const upgradedKeyEnv = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
check(
	"server upgrade 가 나머지 키를 지킨다",
	serverUpgradeError === null &&
		upgradedKeyEnv.includes("GEMINI_API_KEY='g-key'") &&
		upgradedKeyEnv.includes("OPENAI_API_KEY='o-key'"),
	`${String(serverUpgradeError?.message)} ${upgradedKeyEnv}`
);
check("server upgrade 가 준 키만 더한다", upgradedKeyEnv.includes("ANTHROPIC_API_KEY='a-key'"), upgradedKeyEnv);
check("server upgrade 가 새 AUTH_TOKEN 을 쓴다", upgradedKeyEnv.includes("AUTH_TOKEN='fresh-token'"), upgradedKeyEnv);
rmSync(keyRoot, { recursive: true, force: true });

// gcp: upgrade 가 서비스의 env 를 읽어 병합하고, --model 도 DEFAULT_MODEL 로 쓴다.
const gcpEnvAnswer = (command, args) => {
	if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
	if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com" };
	if (args[0] === "run" && args[2] === "describe") {
		return {
			code: 0,
			output: JSON.stringify({
				status: { url: "https://keyserver-abc.a.run.app" },
				spec: {
					template: {
						spec: {
							containers: [
								{
									env: [
										{ name: "AUTH_TOKEN", value: "kept-token" },
										{ name: "GEMINI_API_KEY", value: "kept-gemini" },
										{ name: "STORAGE", value: "firestore" }
									]
								}
							]
						}
					}
				}
			})
		};
	}
	return { code: 0, output: "" };
};
const gcpKeys = recordingCtx("keyserver", { project: "my-project", model: "google/gemini-3.5-flash" }, gcpEnvAnswer);
gcpKeys.ctx.keys = { openai: "o-key" };
globalThis.fetch = async () => ({ ok: true });
const gcpKeyError = await errorOf(() => realGcp.upgrade(gcpKeys.ctx));
globalThis.fetch = savedKeyFetch;
const gcpEnv = gcpKeys.envFiles[0] ?? "";
check("gcp upgrade 가 서비스 env 를 읽어 병합한 파일로 배포한다", gcpKeyError === null && gcpEnv !== "", String(gcpKeyError?.message));
check(
	"gcp upgrade 가 기존 키·토큰을 지키고 준 키만 더한다",
	gcpEnv.includes('AUTH_TOKEN: "kept-token"') &&
		gcpEnv.includes('GEMINI_API_KEY: "kept-gemini"') &&
		gcpEnv.includes('OPENAI_API_KEY: "o-key"'),
	gcpEnv
);
check("gcp upgrade 가 --model 을 DEFAULT_MODEL 로 쓴다", gcpEnv.includes('DEFAULT_MODEL: "google/gemini-3.5-flash"'), gcpEnv);

const gcpPlain = recordingCtx("keyserver", { project: "my-project" }, gcpEnvAnswer);
gcpPlain.ctx.keys = {};
globalThis.fetch = async () => ({ ok: true });
const gcpPlainError = await errorOf(() => realGcp.upgrade(gcpPlain.ctx));
globalThis.fetch = savedKeyFetch;
check(
	"변경이 없으면 gcp upgrade 는 환경을 건드리지 않는다",
	gcpPlainError === null &&
		gcpPlain.envFiles.length === 0 &&
		gcpPlain.ran.every((entry) => !entry.args.includes("--env-vars-file")),
	JSON.stringify(gcpPlain.ran.map((entry) => entry.args))
);

// 키가 하나도 없으면 create 가 쓸 수 있는 플래그·환경변수를 알려 주며 멈춘다.
if (existsSync(join(packageRoot, "dist", "cli.mjs"))) {
	const noKeyEnv = { ...process.env };
	for (const name of ["GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"]) delete noKeyEnv[name];
	const refused = spawnSync(process.execPath, [join(packageRoot, "dist", "cli.mjs"), "create", "nokey", "--target", "server", "--dry-run"], {
		env: noKeyEnv,
		encoding: "utf8"
	});
	check(
		"키가 없으면 create 가 멈추고 쓸 수 있는 키를 알려 준다",
		refused.status === 1 &&
			["--gemini-key", "--openai-key", "--anthropic-key", "--openrouter-key", "GEMINI_API_KEY", "OPENAI_API_KEY"].every((name) =>
				`${refused.stderr}${refused.stdout}`.includes(name)
			),
		`${refused.status} ${refused.stderr.slice(0, 300)}`
	);
}

cleanStages();

// ── gcp delete 는 서비스와 전용 Firestore DB 를 한 번에 지운다 (회귀) ──────
// 예전에는 DB 를 함께 지울지 따로 물었고(`--delete-data` 또는 확인 질문),
// 비대화형에서는 스크립트가 답할 수 없어 DB 만 남는 길이 있었다. 이제 cf·server 와 같이
// `approveDestroy`(이름 입력 또는 --yes) 하나로 서비스와 그 에이전트의 agent-<name> DB 가
// 함께 사라진다. (default) 와 다른 에이전트의 DB 는 여전히 건드리지 않는다.
const gcpDeleteAnswers = (command, args) => {
	if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
	if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com" };
	if (args[0] === "auth" && args[1] === "print-access-token") return { code: 0, output: "ya29.access-token" };
	return { code: 0, output: "" };
};

/** A gcp destroy context: what it ran, what it asked, and the Firestore calls it made (fetch is replaced). */
function gcpDeleteCtx(name, options = {}) {
	const recorded = recordingCtx(name, { project: "my-project", ...(options.values ?? {}) }, gcpDeleteAnswers);
	const asked = [];
	const firestore = [];
	recorded.ctx.dryRun = options.dryRun === true;
	recorded.ctx.approveDestroy = async () => options.approve === true;
	recorded.ctx.confirmNo = async (question) => {
		asked.push(question);
		return false;
	};
	const savedFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		firestore.push({ url: String(url), method: init.method ?? "GET" });
		return {
			ok: true,
			status: 200,
			text: async () => JSON.stringify({ name: "projects/my-project/operations/del", done: true })
		};
	};
	return { ...recorded, asked, firestore, restore: () => (globalThis.fetch = savedFetch) };
}

const deleting = gcpDeleteCtx("mybot", { approve: true });
let deleteError = null;
const deleteLines = await withLogs(async () => {
	deleteError = await errorOf(() => realGcp.destroy(deleting.ctx));
});
deleting.restore();
check("gcp delete 가 오류 없이 끝난다", deleteError === null, String(deleteError?.message));
check(
	"gcp delete 가 Cloud Run 서비스를 지운다",
	deleting.ran.some((entry) => entry.args[0] === "run" && entry.args[1] === "services" && entry.args[2] === "delete"),
	JSON.stringify(deleting.ran.map((entry) => entry.args))
);
check(
	"gcp delete 가 전용 Firestore DB(agent-mybot)를 함께 지운다",
	deleting.firestore.some((call) => call.method === "DELETE" && call.url.endsWith("/databases/agent-mybot")),
	JSON.stringify(deleting.firestore)
);
check(
	"gcp delete 는 (default)나 다른 에이전트의 DB 를 건드리지 않는다",
	deleting.firestore.length === 1 && !deleting.firestore.some((call) => call.url.includes("(default)")),
	JSON.stringify(deleting.firestore)
);
check("gcp delete 가 DB 를 따로 묻지 않는다", deleting.asked.length === 0, JSON.stringify(deleting.asked));
check(
	"gcp delete 계획이 DB 삭제를 미리 알린다",
	deleteLines.some((line) => line.includes("Firestore database: delete — agent-mybot whole")),
	deleteLines.join(" | ")
);
check(
	"gcp delete 가 서비스와 DB 를 지웠다고 알린다",
	deleteLines.some((line) => line.includes("Deleted: mybot")) &&
		deleteLines.some((line) => line.includes("deleted database agent-mybot")),
	deleteLines.join(" | ")
);
check(
	"gcp delete 출력에 'DB 를 남긴다'는 안내가 없다",
	!deleteLines.some((line) => line.includes("Keeping the Firestore database")),
	deleteLines.join(" | ")
);

// --dry-run(또는 이름 확인 거절)이면 아무것도 지우지 않는다.
const dryDeleting = gcpDeleteCtx("mybot", { values: { "dry-run": true }, dryRun: true });
const dryDeleteLines = await withLogs(async () => realGcp.destroy(dryDeleting.ctx));
dryDeleting.restore();
check(
	"gcp delete --dry-run 은 서비스도 DB 도 지우지 않는다",
	dryDeleting.ran.length === 0 && dryDeleting.firestore.length === 0,
	`${JSON.stringify(dryDeleting.ran.map((entry) => entry.args))} ${JSON.stringify(dryDeleting.firestore)}`
);
check(
	"gcp delete --dry-run 도 계획에는 DB 삭제를 적는다",
	dryDeleteLines.some((line) => line.includes("delete — agent-mybot whole")),
	dryDeleteLines.join(" | ")
);

// DB 이름으로 쓸 수 없는 이름이면 그런 DB 는 만든 적이 없다: 서비스만 지운다.
const oddDeleting = gcpDeleteCtx("MyBot", { approve: true });
let oddDeleteError = null;
const oddDeleteLines = await withLogs(async () => {
	oddDeleteError = await errorOf(() => realGcp.destroy(oddDeleting.ctx));
});
oddDeleting.restore();
check(
	"gcp delete 는 DB 로 쓸 수 없는 이름에서 멈추지 않고 서비스만 지운다",
	oddDeleteError === null &&
		oddDeleting.ran.some((entry) => entry.args[0] === "run" && entry.args[2] === "delete") &&
		oddDeleting.firestore.length === 0,
	`${String(oddDeleteError?.message)} ${JSON.stringify(oddDeleting.firestore)}`
);
check(
	"gcp delete 는 그런 이름에서 지울 DB 가 없다고 알린다",
	oddDeleteLines.some((line) => line.includes("nothing to delete")),
	oddDeleteLines.join(" | ")
);

// DB 삭제가 실패하면 서비스는 이미 지워졌으니 다시 실행할 명령을 알려 준다 (--delete-data 없이).
// 그 경로는 kit 의 fail() 이 프로세스를 끝내므로, 문구가 옛 플래그를 다시 들여오지 않았는지만 원본에서 본다.
check(
	"gcp 타깃·도움말·README 어디에도 --delete-data 가 남아 있지 않다",
	!readFileSync(join(packageRoot, "src/cli/targets/gcp.ts"), "utf8").includes("--delete-data") &&
		!readFileSync(join(packageRoot, "src/cli/index.ts"), "utf8").includes("--delete-data"),
	readFileSync(join(packageRoot, "src/cli/targets/gcp.ts"), "utf8")
		.split("\n")
		.filter((line) => line.includes("--delete-data"))
		.join(" | ")
);

// ── list: 타깃마다 지금 있는 에이전트를 스스로 조회 (로컬 캐시 없음) ─
// server 는 `--dir`(기본 ~/.ownagent) 의 agents/<이름>/agent.env 와 pid 로, gcp 는 Cloud Run 서비스의
// 컨테이너 env(FIRESTORE_DATABASE)로, cf 는 Worker 설정의 AGENT Durable Object 바인딩으로 자기 에이전트를 가린다.

// server: 실행 중인 pid·이미 끝난 pid·agent.env 가 없는 디렉터리
const listRoot = mkdtempSync(join(tmpdir(), "ownagent-list-"));
const listUp = join(listRoot, "agents", "upbot");
mkdirSync(listUp, { recursive: true });
writeFileSync(join(listUp, "agent.env"), "STORAGE=sqlite\nPORT=9123\nAGENT_NAME=upbot\nDEFAULT_MODEL=gemma-2.5-flash-lite\n");
writeFileSync(join(listUp, "pid"), String(process.pid));
const listDown = join(listRoot, "agents", "downbot");
mkdirSync(listDown, { recursive: true });
writeFileSync(join(listDown, "agent.env"), "PORT=9124\nAGENT_NAME=downbot\n");
const deadChild = spawnSync(process.execPath, ["-e", ""]);
writeFileSync(join(listDown, "pid"), String(deadChild.pid ?? 0));
mkdirSync(join(listRoot, "agents", "notes"), { recursive: true });
writeFileSync(join(listRoot, "agents", "notes", "todo.txt"), "not an agent\n");

const serverList = await realServer.list(locateCtx("", { dir: listRoot }, () => ({ code: 1, output: "" })).ctx);
check(
	"server list 는 agent.env 가 있는 디렉터리만 모은다",
	JSON.stringify(serverList.agents.map((agent) => agent.name)) === JSON.stringify(["downbot", "upbot"]),
	JSON.stringify(serverList.agents.map((agent) => agent.name))
);
check(
	"server list 는 pid 가 살아 있으면 running, URL 은 PORT",
	serverList.agents.find((agent) => agent.name === "upbot")?.details[0] === "running" &&
		serverList.agents.find((agent) => agent.name === "upbot")?.url === "http://127.0.0.1:9123",
	JSON.stringify(serverList.agents)
);
check(
	"server list 는 pid 가 죽어 있으면 stopped",
	serverList.agents.find((agent) => agent.name === "downbot")?.details[0] === "stopped",
	JSON.stringify(serverList.agents.find((agent) => agent.name === "downbot"))
);
check(
	"server list 는 DEFAULT_MODEL 을 함께 보여준다",
	serverList.agents.find((agent) => agent.name === "upbot")?.details.includes("model gemma-2.5-flash-lite"),
	JSON.stringify(serverList.agents.find((agent) => agent.name === "upbot"))
);

// server --host: 한 번의 SSH 로 받은 스캔 결과를 그대로 읽는다.
const remoteScanText =
	"@@agent /home/me/.ownagent/agents/remotebot\nPORT=9300\nAGENT_NAME=remotebot\nDEFAULT_MODEL=gemma-3.5-flash-lite\n@@pid running\n";
const remoteList = await realServer.list(
	locateCtx("", { host: "ubuntu@10.0.0.5" }, (command) =>
		command === "ssh" ? { code: 0, output: remoteScanText } : { code: 1, output: "" }
	).ctx
);
check(
	"server list --host 는 SSH 스캔 결과에서 이름·주소·상태를 읽는다",
	remoteList.agents.length === 1 &&
		remoteList.agents[0].url === "http://10.0.0.5:9300" &&
		remoteList.agents[0].details[0] === "running",
	JSON.stringify(remoteList)
);
const sshDown = await realServer.list(locateCtx("", { host: "ubuntu@10.0.0.5" }, () => ({ code: 255, output: "" })).ctx);
check(
	"server list 는 SSH 가 안 되면 예외 대신 skipped 를 준다",
	sshDown.agents.length === 0 && typeof sshDown.skipped === "string" && sshDown.skipped.includes("10.0.0.5"),
	JSON.stringify(sshDown)
);
rmSync(listRoot, { recursive: true, force: true });

// gcp: 컨테이너 env 의 FIRESTORE_DATABASE 가 자기 이름의 DB 인 서비스만 (PR #1 전후 두 이름 모두)
function container(database, model) {
	return {
		spec: {
			template: {
				spec: {
					containers: [
						{ env: [{ name: "FIRESTORE_DATABASE", value: database }, ...(model === undefined ? [] : [{ name: "DEFAULT_MODEL", value: model }])] }
					]
				}
			}
		}
	};
}
const serviceListJson = JSON.stringify([
	{ metadata: { name: "mybot", labels: { "cloud.googleapis.com/location": "us-central1" } }, status: { url: "https://mybot-abc.us-central1.run.app" }, ...container("agent-mybot", "gemma-3.5-flash-lite") },
	{ metadata: { name: "oldbot", labels: { "cloud.googleapis.com/location": "asia-northeast3" } }, status: { url: "https://oldbot-abc.asia-northeast3.run.app" }, ...container("oldbot-db") },
	{ metadata: { name: "assetry" }, status: { url: "https://assetry-abc.run.app" }, ...container("(default)") },
	{ metadata: { name: "plain" }, status: { url: "https://plain-abc.run.app" }, spec: { template: { spec: { containers: [{ image: "x" }] } } } }
]);
const gcpListCtx = locateCtx("", { project: "my-project", region: "us-central1" }, (command, args) => {
	if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
	if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com" };
	if (args[0] === "run" && args[2] === "list") return { code: 0, output: serviceListJson };
	return { code: 0, output: "" };
});
const gcpList = await realGcp.list(gcpListCtx.ctx);
check(
	"gcp list 는 agent-<이름>·<이름>-db 를 쓰는 서비스만 ownagent 에이전트로 고른다",
	JSON.stringify(gcpList.agents.map((agent) => agent.name)) === JSON.stringify(["mybot", "oldbot"]),
	JSON.stringify(gcpList.agents.map((agent) => agent.name))
);
check(
	"gcp list 는 (default) 나 남의 DB 를 쓰는 서비스를 뺀다",
	!gcpList.agents.some((agent) => agent.name === "assetry" || agent.name === "plain"),
	JSON.stringify(gcpList.agents.map((agent) => agent.name))
);
check(
	"gcp list 는 URL·리전·모델을 보여준다",
	gcpList.agents[0]?.url === "https://mybot-abc.us-central1.run.app" &&
		gcpList.agents[0]?.details.includes("us-central1") &&
		gcpList.agents[0]?.details.includes("model gemma-3.5-flash-lite") &&
		gcpList.agents[0]?.details.includes("Firestore agent-mybot"),
	JSON.stringify(gcpList.agents[0])
);
check(
	"gcp list 는 --region 이 있으면 그 리전만 묻는다",
	gcpListCtx.captured.some((entry) => entry.args[0] === "run" && entry.args[2] === "list" && entry.args.includes("--region=us-central1")),
	JSON.stringify(gcpListCtx.captured.map((entry) => entry.args))
);
const managedCtx = locateCtx("", { project: "my-project" }, (command, args) => {
	if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
	if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com" };
	if (args[0] === "run" && args[2] === "list") return { code: 0, output: "[]" };
	return { code: 0, output: "" };
});
await realGcp.list(managedCtx.ctx);
check(
	"gcp list 는 --region 이 없으면 모든 리전(managed)을 묻는다",
	managedCtx.captured.some((entry) => entry.args[0] === "run" && entry.args[2] === "list" && entry.args.includes("--platform=managed")),
	JSON.stringify(managedCtx.captured.map((entry) => entry.args))
);

const gcpNoAuth = await realGcp.list(
	locateCtx("", { project: "my-project" }, (command, args) => {
		if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
		if (args[0] === "auth") return { code: 1, output: "ERROR: No credentialed accounts." };
		return { code: 0, output: "[]" };
	}).ctx
);
check(
	"gcp list 는 로그인이 없으면 예외 대신 skipped 를 준다",
	gcpNoAuth.agents.length === 0 && gcpNoAuth.skipped?.includes("gcloud auth login") === true,
	JSON.stringify(gcpNoAuth)
);

// cf: 설정에 AGENT Durable Object 바인딩이 있는 Worker 만 (assetry 같은 일반 Worker 는 빠진다)
const listSavedFetch = globalThis.fetch;
const cfListSeen = [];
globalThis.fetch = async (url) => {
	const at = String(url);
	cfListSeen.push(at);
	if (at.endsWith("/accounts")) return { ok: true, json: async () => ({ result: [{ id: "acc1" }] }) };
	if (at.endsWith("/accounts/acc1/workers/subdomain")) return { ok: true, json: async () => ({ result: { subdomain: "gjc" } }) };
	if (at.endsWith("/accounts/acc1/workers/scripts")) return { ok: true, json: async () => ({ result: [{ id: "mybot" }, { id: "assetry" }] }) };
	if (at.endsWith("/workers/scripts/mybot/settings"))
		return {
			ok: true,
			json: async () => ({
				result: {
					bindings: [
						{ name: "AI", type: "ai" },
						{ name: "AGENT", type: "durable_object_namespace", class_name: "Agent" },
						{ name: "DEFAULT_MODEL", type: "plain_text", text: "gemma-4-26b-a4b-it" }
					]
				}
			})
		};
	if (at.endsWith("/workers/scripts/assetry/settings")) return { ok: true, json: async () => ({ result: { bindings: [{ name: "AI", type: "ai" }] } }) };
	return { ok: false, json: async () => ({}) };
};
const cfList = await realCf.list(
	locateCtx("", {}, (command, args) =>
		args.includes("token") ? { code: 0, output: JSON.stringify({ type: "oauth", token: "cf-token" }) } : { code: 1, output: "" }
	).ctx
);
globalThis.fetch = listSavedFetch;
check(
	"cf list 는 AGENT DO 바인딩이 있는 Worker 만 고른다 (assetry 제외)",
	JSON.stringify(cfList.agents.map((agent) => agent.name)) === JSON.stringify(["mybot"]),
	JSON.stringify(cfList.agents.map((agent) => agent.name))
);
check(
	"cf list 는 workers.dev 주소와 DEFAULT_MODEL 을 보여준다",
	cfList.agents[0]?.url === "https://mybot.gjc.workers.dev" && cfList.agents[0]?.details.includes("model gemma-4-26b-a4b-it"),
	JSON.stringify(cfList.agents[0])
);
check(
	"cf list 는 scripts 목록과 각 Worker 의 settings 를 읽는다",
	cfListSeen.some((at) => at.endsWith("/accounts/acc1/workers/scripts")) &&
		cfListSeen.some((at) => at.endsWith("/workers/scripts/mybot/settings")) &&
		cfListSeen.some((at) => at.endsWith("/workers/scripts/assetry/settings")),
	JSON.stringify(cfListSeen)
);
const cfNoLogin = await realCf.list(locateCtx("", {}, () => ({ code: 1, output: "Not logged in. Please run `wrangler login`." })).ctx);
check(
	"cf list 는 wrangler 로그인이 없으면 예외 대신 skipped 를 준다",
	cfNoLogin.agents.length === 0 && cfNoLogin.skipped?.includes("wrangler login") === true,
	JSON.stringify(cfNoLogin)
);

// 명령: 읽을 수 없는 타깃은 건너뛰고 나머지를 계속 내되, --target 으로 지목하면 실패한다.
/** Run `fn` and collect what it printed through console.log and console.error, with its result. */
async function withOutput(fn) {
	const savedLog = console.log;
	const savedError = console.error;
	const lines = [];
	console.log = (...parts) => lines.push(parts.join(" "));
	console.error = (...parts) => lines.push(parts.join(" "));
	let result;
	try {
		result = await fn();
	} finally {
		console.log = savedLog;
		console.error = savedError;
	}
	return { result, lines };
}

const skipCf = { agents: [], skipped: "wrangler is not logged in (run `npx wrangler login`)" };
const foundGcp = { agents: [{ name: "mybot", url: "https://mybot-abc.run.app", details: ["us-central1"] }] };
const everyTarget = await withOutput(() =>
	runCli(["list"], {
		targets: [
			fakeTarget("cf", [], null, { list: skipCf }),
			fakeTarget("gcp", [], null, { list: foundGcp }),
			fakeTarget("server", [], null, { list: { agents: [] } })
		]
	})
);
check("list 는 --target 이 없으면 세 타깃을 모두 돈다", everyTarget.result.code === 0 && ["cf ·", "gcp ·", "server ·"].every((head) => everyTarget.lines.some((line) => line.trim().startsWith(head))), everyTarget.lines.join(" | "));
check(
	"읽을 수 없는 타깃은 skipped 한 줄로 표시하고 명령은 실패하지 않는다",
	everyTarget.lines.some((line) => line.trim() === "skipped: wrangler is not logged in (run `npx wrangler login`)"),
	everyTarget.lines.join(" | ")
);
check(
	"찾은 에이전트는 이름·URL·세부정보로 나온다",
	everyTarget.lines.some((line) => line.includes("mybot") && line.includes("https://mybot-abc.run.app")) &&
		everyTarget.lines.some((line) => line.trim() === "us-central1"),
	everyTarget.lines.join(" | ")
);
check("에이전트가 없는 타깃은 (none) 이다", everyTarget.lines.some((line) => line.trim() === "(none)"), everyTarget.lines.join(" | "));

const onlyCf = await withOutput(() =>
	runCli(["list", "--target", "cf"], { targets: [fakeTarget("cf", [], null, { list: skipCf }), fakeTarget("gcp", [], null, { list: foundGcp })] })
);
check("list --target 은 그 타깃만 조회한다", !onlyCf.lines.some((line) => line.trim().startsWith("gcp ·")), onlyCf.lines.join(" | "));
check(
	"지목한 타깃을 읽을 수 없으면 에러로 실패한다",
	onlyCf.result.code === 1 && onlyCf.lines.some((line) => line.includes("Could not list cf agents")),
	`${onlyCf.result.code} ${onlyCf.lines.join(" | ")}`
);
const onlyGcp = await withOutput(() =>
	runCli(["list", "--target", "gcp"], { targets: [fakeTarget("cf", [], null, { list: skipCf }), fakeTarget("gcp", [], null, { list: foundGcp })] })
);
check(
	"지목한 타깃이 읽히면 0 이고 그 타깃만 나온다",
	onlyGcp.result.code === 0 && onlyGcp.lines.some((line) => line.trim().startsWith("gcp ·")) && !onlyGcp.lines.some((line) => line.trim().startsWith("cf ·")),
	`${onlyGcp.result.code} ${onlyGcp.lines.join(" | ")}`
);
const badTarget = await withOutput(() => runCli(["list", "--target", "aws"], { targets: [fakeTarget("cf", [], null, { list: skipCf })] }));
check(
	"list --target 에 없는 타깃이면 에러다",
	badTarget.result.code === 1 && badTarget.lines.some((line) => line.includes("--target must be one of")),
	`${badTarget.result.code} ${badTarget.lines.join(" | ")}`
);

// ── gcloud: 미로그인 오판 · PATH 자동 인식 (회귀) ────────────────────────
// `gcloud auth list` 는 로그인한 계정이 없어도 exit 0 으로 stderr 에
// "No credentialed accounts." 와 로그인 안내를 쓴다. capture() 가 stdout·stderr 를
// 합치므로 그 문장을 계정으로 읽으면 로그인을 건너뛰고 엉뚱한 값을 계정으로 쓴다.
// 또 ~/google-cloud-sdk 에 이미 깔린 gcloud 는 PATH 에 없을 뿐인데 다시 설치를 묻는다.
const noCredentialText = "No credentialed accounts.\n\nTo login, run:\n  $ gcloud auth login `ACCOUNT`";

/** A context for the gcloud library: capture answers from `answerCapture`, run is recorded. */
function gcloudCtx(answerCapture, options = {}) {
	const ran = [];
	const captured = [];
	const answers = [...(options.answers ?? [])];
	return {
		ran,
		captured,
		ctx: {
			name: "gcptest",
			values: {},
			dryRun: false,
			cwd: packageRoot,
			packageRoot,
			geminiKey: "",
			run: async (command, args, shown) => {
				ran.push({ command, args, shown });
				return options.onRun === undefined ? { code: 0, output: "" } : options.onRun(command, args);
			},
			capture: async (command, args, shown) => {
				captured.push({ command, args, shown });
				return answerCapture(command, args, shown);
			},
			fail: (message) => {
				throw new Error(message);
			},
			askText: async () => answers.shift() ?? "",
			runInteractive: async (command, args, shown) => {
				ran.push({ command, args, shown, interactive: true });
				return options.onInteractive === undefined ? { code: 0, output: "" } : options.onInteractive(command, args);
			},
			confirm: async () => true,
			confirmNo: async () => false,
			approveDestroy: async () => false,
			findBinary: () => null,
			promptText: () => "",
			tokenText: () => ({ token: "", generated: false }),
			modelText: () => undefined,
			portOf: () => 8787,
			textOf: (given, key) => (typeof given[key] === "string" ? given[key] : ""),
			stage,
			ensureBundle,
		}
	};
}

/** Run `fn` with a stdin that is not a terminal, whatever this test was started from. */
async function withNoTTY(fn) {
	const saved = process.stdin;
	Object.defineProperty(process, "stdin", { value: { isTTY: false }, configurable: true });
	try {
		return await fn();
	} finally {
		Object.defineProperty(process, "stdin", { value: saved, configurable: true });
	}
}

/** Put an environment variable back, dropping it when it was not set before. */
function restoreEnv(key, value) {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

const idleAuth = gcloudCtx(() => ({ code: 0, output: noCredentialText }));
const noActiveError = await withNoTTY(() => errorOf(() => ensureGcloudAuth(idleAuth.ctx)));
check(
	"No credentialed accounts. 를 계정으로 읽지 않는다 (비대화형이면 No active gcloud account)",
	noActiveError !== null && noActiveError.message.includes("No active gcloud account") && idleAuth.ran.length === 0,
	`${String(noActiveError?.message)} ${JSON.stringify(idleAuth.ran.map((entry) => entry.args))}`
);

const signedAuth = gcloudCtx(() => ({ code: 0, output: "me@example.com\n" }));
const signedError = await withNoTTY(() => errorOf(() => ensureGcloudAuth(signedAuth.ctx)));
check("계정이 있으면 로그인하지 않는다", signedError === null && signedAuth.ran.length === 0, String(signedError?.message));

// 대화형이면 로그인까지 간다: 로그인 전에는 미인증, 로그인 뒤에는 계정이 보인다.
let loggedIn = false;
const loginAuth = gcloudCtx(
	(command, args) =>
		args[0] === "auth" && args[1] === "list"
			? { code: 0, output: loggedIn ? "me@example.com\n" : noCredentialText }
			: { code: 0, output: "" },
	{
		onRun: (command, args) => {
			if (args.join(" ") === "auth login") loggedIn = true;
			return { code: 0, output: "" };
		}
	}
);
let loginError = null;
await withAnswers([], () =>
	withLogs(async () => {
		loginError = await errorOf(() => ensureGcloudAuth(loginAuth.ctx));
	})
);
check(
	"미인증이면 gcloud auth login 을 실행하고 다시 확인한다",
	loginError === null &&
		loginAuth.ran.some((entry) => entry.args.join(" ") === "auth login") &&
		loginAuth.captured.filter((entry) => entry.args.includes("list")).length === 2,
	`${String(loginError?.message)} ${JSON.stringify(loginAuth.ran.map((entry) => entry.args))}`
);

// ~/google-cloud-sdk 에 이미 있는 gcloud: PATH 에만 없을 때 다시 설치를 묻지 않는다.
const sdkHome = mkdtempSync(join(tmpdir(), "ownagent-sdk-"));
mkdirSync(join(sdkHome, "google-cloud-sdk", "bin"), { recursive: true });
writeFileSync(join(sdkHome, "google-cloud-sdk", "bin", "gcloud"), "#!/bin/sh\necho 'Google Cloud SDK 500.0.0'\n", { mode: 0o755 });
const savedHome = process.env.HOME;
const savedPath = process.env.PATH;
process.env.HOME = sdkHome;
process.env.PATH = "/usr/bin:/bin";
let askedInstall = false;
let onPathWhenVerified = false;
const sdkCtx = gcloudCtx(() => {
	onPathWhenVerified = (process.env.PATH ?? "").split(":").includes(sdkBin());
	return onPathWhenVerified ? { code: 0, output: "Google Cloud SDK 500.0.0\n" } : { code: 1, output: "spawn gcloud ENOENT" };
});
sdkCtx.ctx.confirm = async () => {
	askedInstall = true;
	return false;
};
let sdkError = null;
const sdkLines = await withLogs(() =>
	withNoTTY(async () => {
		sdkError = await errorOf(() => ensureGcloud(sdkCtx.ctx));
	})
);
restoreEnv("HOME", savedHome);
restoreEnv("PATH", savedPath);
check(
	"~/google-cloud-sdk/bin 의 gcloud 를 PATH 앞에 붙여 다시 확인한다",
	sdkError === null && onPathWhenVerified && sdkCtx.captured.length === 2,
	`${String(sdkError?.message)} ${JSON.stringify(sdkCtx.captured.map((entry) => entry.args))}`
);
check("이미 깔린 gcloud 때문에 다시 설치를 묻지 않는다", askedInstall === false, String(askedInstall));
check("PATH 에서 찾았다고 알린다", sdkLines.some((line) => line.includes("Found gcloud at")), sdkLines.join(" | "));
check("찾은 경로만으로는 셸 rc 를 건드리지 않는다", !existsSync(join(sdkHome, ".zshrc")));

// list 가 쓰는 gcloudProblem() 도 같은 곳을 본다: PATH 에 gcloud 가 없어도
// ~/google-cloud-sdk/bin 에 있으면 "gcloud is not installed" 로 건너뛰지 않는다.
// 안내 문구는 list 출력을 지저분하게 하지 않도록 쓰지 않는다 (회귀).
const quietHome = mkdtempSync(join(tmpdir(), "ownagent-sdk-quiet-"));
mkdirSync(join(quietHome, "google-cloud-sdk", "bin"), { recursive: true });
writeFileSync(join(quietHome, "google-cloud-sdk", "bin", "gcloud"), "#!/bin/sh\necho 'Google Cloud SDK 500.0.0'\n", { mode: 0o755 });
const quietHomeSaved = process.env.HOME;
const quietPathSaved = process.env.PATH;
process.env.HOME = quietHome;
process.env.PATH = "/usr/bin:/bin";
let quietFoundOnPath = false;
const quietCtx = gcloudCtx((command, args) => {
	if (args[0] === "--version") {
		quietFoundOnPath = (process.env.PATH ?? "").split(":").includes(sdkBin());
		return quietFoundOnPath ? { code: 0, output: "Google Cloud SDK 500.0.0\n" } : { code: 1, output: "spawn gcloud ENOENT" };
	}
	if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com\n" };
	return { code: 0, output: "" };
});
let quietProblem = null;
const quietLines = await withLogs(async () => {
	quietProblem = await gcloudProblem(quietCtx.ctx);
});
restoreEnv("HOME", quietHomeSaved);
restoreEnv("PATH", quietPathSaved);
check(
	"gcloudProblem 도 PATH 에 없는 ~/google-cloud-sdk/bin 의 gcloud 를 찾아 쓴다",
	quietProblem === "" && quietFoundOnPath,
	`${JSON.stringify(quietProblem)} ${JSON.stringify(quietLines)}`
);
check(
	"gcloudProblem 은 찾은 경로를 list 출력에 남기지 않는다",
	!quietLines.some((line) => line.includes("Found gcloud at")),
	quietLines.join(" | ")
);

// 새 설치는 공식 설치 스크립트의 질문에 사용자가 답한다: --disable-prompts 없이, 터미널을 붙여.
const freshHome = mkdtempSync(join(tmpdir(), "ownagent-gcloud-install-"));
const installHome = process.env.HOME;
const installPath = process.env.PATH;
process.env.HOME = freshHome;
process.env.PATH = "/usr/bin:/bin";
let installedGcloud = false;
let installRan = null;
const installCtx = gcloudCtx(
	() =>
		installedGcloud
			? { code: 0, output: "Google Cloud SDK 500.0.0\n" }
			: { code: 1, output: "spawn gcloud ENOENT" },
	{
		onInteractive: (command, args) => {
			installRan = { command, args };
			// The official installer asks for a directory, then writes the SDK there.
			mkdirSync(join(freshHome, "google-cloud-sdk", "bin"), { recursive: true });
			writeFileSync(join(freshHome, "google-cloud-sdk", "bin", "gcloud"), "#!/bin/sh\necho 'Google Cloud SDK 500.0.0'\n", { mode: 0o755 });
			installedGcloud = true;
			return { code: 0, output: "" };
		}
	}
);
let installError = null;
const installLines = await withAnswers([], () =>
	withLogs(async () => {
		installError = await errorOf(() => ensureGcloud(installCtx.ctx));
	})
);
const installedBin = join(freshHome, "google-cloud-sdk", "bin");
const installedOnPath = (process.env.PATH ?? "").split(":").includes(installedBin);
restoreEnv("HOME", installHome);
restoreEnv("PATH", installPath);
check(
	"설치 스크립트를 --disable-prompts 없이 대화형(runInteractive)으로 실행한다",
	installRan !== null && installRan.command === "bash" && installRan.args.length === 1 && !installRan.args.includes("--disable-prompts"),
	JSON.stringify(installRan)
);
check(
	"설치가 끝나면 ~/google-cloud-sdk/bin 을 PATH 에 붙여 다시 확인한다",
	installError === null && installedOnPath && installCtx.captured.length === 2,
	`${String(installError?.message)} ${installedOnPath} ${installCtx.captured.length}`
);
check(
	"ownagent 는 셸 rc 파일을 직접 만들지 않는다",
	!existsSync(join(freshHome, ".zshrc")) && !existsSync(join(freshHome, ".bashrc"))
);
check("설치 안내가 터미널에서 직접 답한다고 말한다", installLines.some((line) => line.includes("answered")), installLines.join(" | "));

// runInteractive 는 터미널을 붙여 실행하고 자식의 종료 코드를 돌려준다.
const interactiveExit = await runInteractive(process.execPath, ["-e", "process.exit(3)"], "node -e 'process.exit(3)'");
check("runInteractive 는 자식 프로세스의 종료 코드를 돌려준다", interactiveExit.code === 3, String(interactiveExit.code));

// 프로젝트 목록이 비었을 때: 어떤 계정으로 조회했는지와 두 가지 해결법을 안내한다.
const noProjectsCtx = gcloudCtx((command, args) => {
	if (args[0] === "config" && args[1] === "get-value") return { code: 0, output: "(unset)\n" };
	if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com\n" };
	if (args[0] === "projects") return { code: 0, output: "" };
	return { code: 0, output: "" };
});
const noDefaultError = await withNoTTY(() => errorOf(() => resolveProject(noProjectsCtx.ctx, "")));
check(
	"기본 프로젝트가 없으면 어떤 계정인지와 --project·gcloud auth login 을 안내한다",
	noDefaultError !== null &&
		noDefaultError.message.includes("me@example.com") &&
		noDefaultError.message.includes("gcloud auth login") &&
		noDefaultError.message.includes("--project"),
	String(noDefaultError?.message)
);

let switchedAccount = false;
const switchAccount = gcloudCtx(
	(command, args) => {
		if (args[0] === "config" && args[1] === "get-value") return { code: 0, output: "(unset)\n" };
		if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com\n" };
		if (args[0] === "projects") return { code: 0, output: switchedAccount ? "team-proj\n" : "" };
		return { code: 0, output: "" };
	},
	{
		answers: ["1", "team-proj"],
		onRun: (command, args) => {
			if (args.join(" ") === "auth login") switchedAccount = true;
			return { code: 0, output: "" };
		}
	}
);
let switchedProject = "";
const switchLines = await withAnswers([], () =>
	withLogs(async () => {
		switchedProject = await resolveProject(switchAccount.ctx, "");
	})
);
check(
	"프로젝트가 없으면 다른 계정으로 로그인할지, 새 프로젝트를 만들지 고를 수 있다",
	switchLines.some((line) => line.includes("No Google Cloud project was found while signed in as me@example.com")) &&
		switchLines.some((line) => line.includes("gcloud auth login")) &&
		switchLines.some((line) => line.includes("gcloud projects create")),
	switchLines.join(" | ")
);
check(
	"1번을 고르면 gcloud auth login 뒤 다시 조회해 그 프로젝트를 쓴다",
	switchAccount.ran.some((entry) => entry.args.join(" ") === "auth login") && switchedProject === "team-proj",
	`${switchedProject} ${JSON.stringify(switchAccount.ran.map((entry) => entry.args))}`
);

const noisyProjects = gcloudCtx(
	(command, args) => {
		if (args[0] === "config" && args[1] === "get-value") return { code: 0, output: "(unset)\n" };
		if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com\n" };
		if (args[0] === "projects") return { code: 0, output: "WARNING: something to know\nmy-project\n" };
		return { code: 0, output: "" };
	},
	{ answers: ["my-project"] }
);
let noisyChosen = "";
await withAnswers([], () =>
	withLogs(async () => {
		noisyChosen = await resolveProject(noisyProjects.ctx, "");
	})
);
check("projects list 의 경고 줄을 프로젝트 ID 로 읽지 않는다", noisyChosen === "my-project", String(noisyChosen));

for (const dir of [sdkHome, freshHome]) rmSync(dir, { recursive: true, force: true });

// ── ext: 목록 보기·추가·빼기, 그리고 upgrade 의 목록 유지 ───────────────
// 배포는 자기가 묶은 --ext 목록을 PACKAGE_EXTENSIONS 로 남기고, 적힌 목록을 읽어
// --ext 없이 도는 upgrade 가 그것을 지킨다. ext install/remove 는 그 기록을 고친 뒤
// upgrade 경로로 다시 묶어 배포하며, 바랄 게 없으면 아무것도 배포하지 않는다.
const extCalls = [];
const extRecord = ["./hello-ext.mjs", "pkg-b"];
const extLive = {
	extensions: [
		{ kind: "package", name: "hello", enabled: true, tools: ["hello_tool"], specifier: "./hello-ext.mjs" },
		{ kind: "package", name: "bee", enabled: false, tools: [], specifier: "pkg-b" },
		{ kind: "mcp", name: "wiki", url: "https://mcp.example/mcp", enabled: true, status: "on", tools: ["wiki_tool"] }
	]
};
const extTarget = fakeTarget("cf", extCalls, null);
extTarget.installedExtensions = async () => ({ specs: [...extRecord], from: "the Worker's vars (PACKAGE_EXTENSIONS)" });
extTarget.reach = async () => ({ url: "https://cf.test/live", token: "live-token" });

const extFetch = globalThis.fetch;
let extAskedToken = null;
globalThis.fetch = async (url, init) => {
	if (String(url) === "https://cf.test/live/extensions") {
		extAskedToken = new Headers(init?.headers).get("Authorization");
		return { ok: true, status: 200, json: async () => extLive };
	}
	return { ok: false, status: 404, json: async () => ({}) };
};
try {
	const listed = await withLogs(() => runCli(["ext", "list", "mybot", "--target", "cf"], { targets: [extTarget] }));
	const listedText = listed.join("\n");
	check("ext list 가 기록된 목록과 출처를 보여 준다", listedText.includes("PACKAGE_EXTENSIONS") && listedText.includes("2 recorded"), listedText);
	check("ext list 가 패키지 확장의 스위치·도구·specifier 를 보여 준다", listedText.includes("hello") && listedText.includes("./hello-ext.mjs") && listedText.includes("tools: hello_tool"), listedText);
	check("ext list 가 MCP 서버도 함께 보여 준다", listedText.includes("wiki") && listedText.includes("https://mcp.example/mcp"), listedText);
	check("ext list 가 타깃이 읽은 토큰으로 에이전트에 묻는다", extAskedToken === "Bearer live-token", String(extAskedToken));

	// install: the recorded list plus the new spec, then a redeploy through upgrade.
	extCalls.length = 0;
	const installedLogs = await withLogs(() => runCli(["ext", "install", "mybot", "./new-ext.ts", "--target", "cf"], { targets: [extTarget] }));
	const installCall = extCalls.find((entry) => entry.kind === "upgrade");
	check("ext install 이 upgrade 로 재배포한다", installCall !== undefined, JSON.stringify(extCalls));
	check(
		"ext install 이 기존 목록에 새 확장을 더한다 (지우지 않는다)",
		JSON.stringify(installCall?.values.ext) === JSON.stringify(["./hello-ext.mjs", "pkg-b", "./new-ext.ts"]),
		JSON.stringify(installCall?.values.ext)
	);
	check("ext install 이 바뀐 목록을 보여 준다", installedLogs.join("\n").includes("./new-ext.ts"), installedLogs.join("\n"));

	// The same install again changes nothing, so nothing is deployed.
	extCalls.length = 0;
	const duplicateLogs = await withLogs(() => runCli(["ext", "install", "mybot", "pkg-b", "--target", "cf"], { targets: [extTarget] }));
	check("이미 있는 확장만 주면 배포하지 않는다", extCalls.length === 0 && duplicateLogs.join("\n").includes("Nothing to change"), JSON.stringify(extCalls));

	// remove by package name.
	extCalls.length = 0;
	await withLogs(() => runCli(["ext", "remove", "mybot", "pkg-b", "--target", "cf"], { targets: [extTarget] }));
	const removeCall = extCalls.find((entry) => entry.kind === "upgrade");
	check(
		"ext remove 가 패키지명으로 빼고 나머지는 지킨다",
		JSON.stringify(removeCall?.values.ext) === JSON.stringify(["./hello-ext.mjs"]),
		JSON.stringify(removeCall?.values.ext)
	);

	// remove by the extension name the agent reports (hello -> ./hello-ext.mjs).
	extCalls.length = 0;
	await withLogs(() => runCli(["ext", "remove", "mybot", "hello", "--target", "cf"], { targets: [extTarget] }));
	const byName = extCalls.find((entry) => entry.kind === "upgrade");
	check("ext remove 가 확장 이름으로도 찾아 뺔다", JSON.stringify(byName?.values.ext) === JSON.stringify(["pkg-b"]), JSON.stringify(byName?.values.ext));

	// nothing matches: say so, deploy nothing.
	extCalls.length = 0;
	const missingLogs = await withLogs(() => runCli(["ext", "remove", "mybot", "nope", "--target", "cf"], { targets: [extTarget] }));
	check("설치되지 않은 이름은 배포하지 않고 알려 준다", extCalls.length === 0 && missingLogs.join("\n").includes("not installed"), JSON.stringify(extCalls));

	// --dry-run plans only.
	extCalls.length = 0;
	await withLogs(() => runCli(["ext", "install", "mybot", "./x-ext.ts", "--target", "cf", "--dry-run"], { targets: [extTarget] }));
	const dryCall = extCalls.find((entry) => entry.kind === "upgrade");
	check("ext install --dry-run 은 계획만 넘긴다", dryCall?.dryRun === true, JSON.stringify(extCalls));

	// The record cannot be read: stop, because a new list built without it drops what is there.
	const blindTarget = fakeTarget("gcp", extCalls, null);
	blindTarget.installedExtensions = async () => ({ specs: [], from: "the service's environment", error: "gcloud could not read the service" });
	let blindExit = null;
	const realExit = process.exit;
	process.exit = (code) => {
		blindExit = code ?? 0;
		throw new Error("__exit__");
	};
	let blindLogs = [];
	try {
		blindLogs = await withLogs(() => runCli(["ext", "install", "mybot", "pkg", "--target", "gcp"], { targets: [blindTarget] }));
	} catch (error) {
		if (!(error instanceof Error) || error.message !== "__exit__") throw error;
	} finally {
		process.exit = realExit;
	}
	check("기록을 읽을 수 없으면 배포하지 않고 멈춘다", blindExit === 1, String(blindExit));
} finally {
	globalThis.fetch = extFetch;
}

// move carries the source's extension list to the destination's create.
{
	const carryCalls = [];
	const carryOrigin = sourceTarget("cf", carryCalls);
	carryOrigin.installedExtensions = async () => ({ specs: ["./hello-ext.mjs"], from: "the Worker's vars (PACKAGE_EXTENSIONS)" });
	const carryDestination = fakeTarget("gcp", carryCalls, null);
	await withLogs(() =>
		runCli(["move", "mybot", "--from", "cf", "--to", "gcp", "--token", "src-token", "--yes"], {
			targets: [carryOrigin, carryDestination],
			move: moveTransport
		})
	);
	const carriedDeploy = carryCalls.find((entry) => entry.kind === "deploy" && entry.target === "gcp");
	check(
		"move 가 원본의 확장 목록을 대상 create 에 넘긴다",
		JSON.stringify(carriedDeploy?.values.ext) === JSON.stringify(["./hello-ext.mjs"]),
		JSON.stringify(carriedDeploy?.values.ext)
	);

	const noExtCalls = [];
	const noExtOrigin = sourceTarget("cf", noExtCalls);
	noExtOrigin.installedExtensions = async () => ({ specs: ["./hello-ext.mjs"], from: "x" });
	await withLogs(() =>
		runCli(["move", "mybot", "--from", "cf", "--to", "gcp", "--token", "t", "--no-ext", "--yes"], {
			targets: [noExtOrigin, fakeTarget("gcp", noExtCalls, null)],
			move: moveTransport
		})
	);
	const noExtDeploy = noExtCalls.find((entry) => entry.kind === "deploy");
	const noExtValues = noExtDeploy?.values ?? {};
	check("move --no-ext 는 확장 없이 옮긴다", noExtValues.ext === undefined && noExtValues["no-ext"] === true, JSON.stringify(noExtValues));
}

// ── server: PACKAGE_EXTENSIONS 를 읽어 upgrade 가 목록을 지킨다 ──────────
{
	const extRoot = mkdtempSync(join(tmpdir(), "ownagent-ext-record-"));
	const extAgent = join(extRoot, "agents", "extbot");
	mkdirSync(extAgent, { recursive: true });
	const extEnvPath = join(extAgent, "agent.env");
	writeFileSync(
		extEnvPath,
		[
			"STORAGE=sqlite",
			"PORT=9125",
			"AGENT_NAME=extbot",
			"DEFAULT_MODEL=gemini-2.5-flash",
			"GEMINI_API_KEY='k'",
			"AUTH_TOKEN='t-1234'",
			`PACKAGE_EXTENSIONS='["./hello-ext.mjs","pkg-b"]'`
		].join("\n") + "\n"
	);

	const read = await realServer.installedExtensions(upgradeCtx("extbot", { dir: extRoot }));
	check("server 가 agent.env 의 PACKAGE_EXTENSIONS 를 읽는다", read.specs.join(",") === "./hello-ext.mjs,pkg-b", JSON.stringify(read));

	const planLogs = await withLogs(() => realServer.upgrade(upgradeCtx("extbot", { dir: extRoot, "dry-run": true })));
	const plan = planLogs.join("\n");
	check("server upgrade 는 --ext 없이도 기록된 목록을 계획에 넣는다", plan.includes("./hello-ext.mjs") && plan.includes("pkg-b"), plan);
	check("그 계획이 기록에서 왔다고 말한다", plan.includes("kept from PACKAGE_EXTENSIONS"), plan);

	const cleared = await withLogs(() => realServer.upgrade(upgradeCtx("extbot", { dir: extRoot, "dry-run": true, "no-ext": true })));
	const clearedText = cleared.join("\n");
	check("server upgrade --no-ext 는 목록을 비운다", clearedText.includes("--no-ext") && !clearedText.includes("./hello-ext.mjs"), clearedText);

	const given = await withLogs(() => realServer.upgrade(upgradeCtx("extbot", { dir: extRoot, "dry-run": true, ext: "only-pkg" })));
	const givenText = given.join("\n");
	check("server upgrade --ext 는 그 목록으로 바꾼다", givenText.includes("only-pkg") && !givenText.includes("pkg-b"), givenText);
	rmSync(extRoot, { recursive: true, force: true });
}

// ── gcp: PACKAGE_EXTENSIONS 를 환경에 남기고, upgrade 가 그것을 읽는다 ──
{
	const gcpEnv = '["pkg-a","./b.mjs"]';
	const serviceJson = JSON.stringify({
		status: { url: "https://newbot-abc.a.run.app" },
		spec: {
			template: {
				spec: {
					containers: [
						{
							env: [
								{ name: "AUTH_TOKEN", value: "gcp-token" },
								{ name: "PACKAGE_EXTENSIONS", value: gcpEnv }
							]
						}
					]
				}
			}
		}
	});
	const answer = (_command, args) => {
		if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
		if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com\n" };
		if (args[0] === "run" && args[2] === "describe") {
			return args.some((arg) => arg.startsWith("--format=json"))
				? { code: 0, output: serviceJson }
				: { code: 0, output: "https://newbot-abc.a.run.app\n" };
		}
		return { code: 0, output: "" };
	};

	const created = recordingCtx("newbot", { project: "my-project", ext: "./a.ts" }, answer);
	created.ctx.dryRun = true;
	const createLogs = await withLogs(() => realGcp.deploy(created.ctx));
	const createText = createLogs.join("\n");
	check("gcp create 가 --ext 목록을 환경 파일에 남긴다", createText.includes("PACKAGE_EXTENSIONS") && createText.includes("./a.ts"), createText);

	// An extension-only upgrade: no key, model or prompt this run, so the service
	// environment is left exactly as it is.
	const upgraded = recordingCtx("newbot", { project: "my-project" }, answer);
	upgraded.ctx.keys = {};
	upgraded.ctx.dryRun = true;
	const upgradeLogs = await withLogs(() => realGcp.upgrade(upgraded.ctx));
	const upgradeText = upgradeLogs.join("\n");
	check("gcp upgrade 는 서비스 환경의 기록을 읽어 목록을 지킨다", upgradeText.includes("pkg-a") && upgradeText.includes("./b.mjs"), upgradeText);
	check(
		"gcp upgrade 계획이 확장 목록만 update-env-vars 로 바꾼다고 적는다",
		upgradeText.includes("--update-env-vars=^;^PACKAGE_EXTENSIONS=") && upgradeText.includes("(the only environment value this run changes)"),
		upgradeText
	);

	// A real upgrade with --no-ext: no bundling, and the list is removed from the service environment.
	const clearedCtx = recordingCtx("newbot", { project: "my-project", "no-ext": true }, answer);
	clearedCtx.ctx.keys = {};
	const clearedFetch = globalThis.fetch;
	globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
	try {
		const clearedLogs = await withLogs(() => realGcp.upgrade(clearedCtx.ctx));
		const deployRun = clearedCtx.ran.find((entry) => entry.args[0] === "run" && entry.args[1] === "deploy");
		const deployArgs = deployRun?.args ?? [];
		check("gcp upgrade --no-ext 는 --remove-env-vars 로 목록을 지운다", deployArgs.includes("--remove-env-vars=PACKAGE_EXTENSIONS"), JSON.stringify(deployArgs));
		check("그래도 환경 파일은 쓰지 않는다 (토큰·키를 건드리지 않는다)", !deployArgs.includes("--env-vars-file"), JSON.stringify(deployArgs));
		check("gcp upgrade 결과에 주소를 돌려준다", clearedLogs.join("\n").includes("https://newbot-abc.a.run.app"), clearedLogs.join("\n"));
	} finally {
		globalThis.fetch = clearedFetch;
	}
}

// ── 도움말 ──────────────────────────────────────────────────────────
const helped = await runCli(["--help"], { targets: [cf] });
check("--help 는 0", helped.code === 0);
const version = await runCli(["--version"], { targets: [cf] });
check("--version 은 0", version.code === 0);
const unknown = await runCli(["nonsense"], { targets: [cf] });
check("모르는 명령은 1", unknown.code === 1, String(unknown.code));
const badFlag = await runCli(["-x"], { targets: [cf] });
check("모르는 옵션은 1", badFlag.code === 1, String(badFlag.code));
const removedDev = await runCli(["dev"], { targets: [cf] });
check("dev 서브커맨드는 없다", removedDev.code === 1, String(removedDev.code));

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
