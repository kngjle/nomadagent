#!/usr/bin/env node
// CLI 시험 (`src/cli/index.ts` 를 직접 import 하고, 타깃·HTTP 만 가짜로 바꾼다):
//   node test/cli-test.mjs
//  - 인자 파싱: --이름 값 · --이름=값 · 불리언 · 위치 인자 · 모르는 옵션.
//  - create/upgrade/delete 가 고른 타깃의 그 명령을 부르고, AUTH_TOKEN 을 만들어 넘긴다.
//  - move 가 원본 /_export → 대상 create(새 토큰 발급) → /_import → 확인 → 원본 delete 순서로 움직인다.
//  - move 는 --url 을 받지 않는다: 주소는 언제나 원본 타깃이 찾고, --token 은 원본 토큰이다.
//  - --dry-run 이면 아무것도 부르지 않는다.
//  - create 는 같은 이름의 에이전트가 이미 있으면 세 타깃 모두 멈추고 upgrade 를 안내한다
//    (server 는 기존 agent.env 를 그대로 두고, upgrade 는 그대로 진행해 토큰을 지킨다).
//  - gcp create 는 Cloud Run API 가 꺼져 있어 describe 가 실패해도 멈추지 않고 API 활성화·배포로 넘어간다.
//  - gcp create 는 Firestore 인덱스 만들기를 먼저 요청만 하고(READY 를 기다리지 않고),
//    그 사이에 `gcloud run deploy` 를 돌린 뒤, 배포가 끝난 다음에 남은 인덱스가 READY 인지 확인한다.
//  - ensureIndexes 의 waitForReady 는 이미 있는데 아직 READY 가 아닌 인덱스를 "있음"으로 넘기지 않고 기다린다.
//  - gcp 존재 확인이 정말 알 수 없는 오류로 실패하면 gcloud 가 한 말을 함께 보여 준다.
//  - cf 타깃의 스테이징: 놓인 번들 경로와 wrangler.jsonc 의 "main"·deploy 인자가 서로 맞는다.
//  - gcloud: 로그인한 계정이 없을 때의 "No credentialed accounts." 를 계정으로 읽지 않고 로그인하며,
//    ~/google-cloud-sdk 에 이미 있는 gcloud 는 PATH 에 붙여 쓰고, 새 설치는 사용자가 직접 답하도록
//    터미널을 붙여(runInteractive) 실행한다 (셸 rc 파일은 직접 읽거나 고치지 않는다).
//  - gcloud: 프로젝트 목록이 비면 어떤 계정으로 조회했는지와 gcloud auth login·projects create 를 안내한다.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { HttpStatusError, parse, runCli, usage } from "../src/cli/index.ts";
import { cf as realCf } from "../src/cli/targets/cf.ts";
import { gcp as realGcp } from "../src/cli/targets/gcp.ts";
import { FIRESTORE_INDEXES, ensureIndexes } from "../src/cli/lib/firestore-admin.ts";
import { server as realServer } from "../src/cli/targets/server.ts";
import { cleanStages, ensureBundle, runInteractive, stage } from "../src/cli/kit.ts";
import { ensureGcloud, ensureGcloudAuth, resolveProject, sdkBin } from "../src/cli/lib/gcloud.ts";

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
check("도움말에 네 명령이 있다", ["create", "upgrade", "move", "delete"].every((word) => help.includes(`ownagent ${word}`)), "");
check("도움말에 dev 명령이 없다", !help.includes("ownagent dev"));
check("도움말에 세 구성이 있다", ["cf", "gcp", "server"].every((key) => help.includes(key)));
check("도움말이 영어다", ["Usage", "Targets (--target)", "Common options", "Target options", "Delete"].every((word) => help.includes(word)), help.split("\n")[0]);
check("도움말에 --url 옵션이 없다", !help.includes("--url"), help.split("\n").filter((line) => line.includes("--url")).join(" | "));
check("모르는 옵션 오류가 영어다", parse(["-x"]).error === "Unknown option: -x", String(parse(["-x"]).error));

// ── 가짜 타깃 ───────────────────────────────────────────────────────────
/** One target that only records what it was asked to do, in `calls` and in the shared `timeline`. */
function fakeTarget(key, calls, timeline, options = {}) {
	return {
		key,
		title: `가짜 ${key}`,
		detail: "",
		models: ["test-model"],
		needsKey: options.needsKey === true,
		async deploy(ctx) {
			calls.push({ kind: "deploy", target: key, name: ctx.name, dryRun: ctx.dryRun, values: { ...ctx.values } });
			timeline?.push(`deploy:${key}`);
			// The token the command would deploy with: made here, as cf/gcp/server do.
			const { token, generated } = ctx.tokenText(ctx.values);
			return { url: `https://${key}.test/${ctx.name}`, token, generated };
		},
		async upgrade(ctx) {
			calls.push({ kind: "upgrade", target: key, name: ctx.name, dryRun: ctx.dryRun });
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
		}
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
	"move 순서: 원본 조회(주소) → export → deploy → import → 확인 → 원본 정리",
	JSON.stringify(timeline) === JSON.stringify(["locate:cf", "export", "deploy:gcp", "import", "health", "threads", "destroy:cf"]),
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

// 새 시크릿 직후의 401 은 잠깐 재시도하고, 그대로 준 토큰의 401 은 재시도하지 않는다.
let flakyAttempts = 0;
const flakySeen = [];
const flakyTransport = {
	async export(url, token) {
		flakyAttempts += 1;
		if (flakyAttempts < 3) throw new HttpStatusError("Source /_export failed: HTTP 401", 401);
		flakySeen.push({ kind: "export", url, token });
		return snapshot;
	},
	async import(url, token) {
		flakySeen.push({ kind: "import", url, token });
		return { conversations: 1, entries: 0, tasks: 0, submissions: 0, documents: 0, threads: 0, mcp: 0, skipped: 0 };
	},
	async health() {
		return true;
	},
	async threads() {
		return 1;
	}
};
const flakyCf = fakeTarget("cf", [], null, { locate: () => ({ url: "https://cf.test/mybot", token: "new-token", replacedToken: true }) });
const retried = await runCli(["move", "mybot", "--from", "cf", "--to", "gcp", "--yes"], {
	targets: [flakyCf, fakeTarget("gcp", [], null, {})],
	move: flakyTransport,
	moveRetry: { attempts: 6, delayMs: 0 }
});
check("새로 넣은 AUTH_TOKEN 이 퍼지기 전의 401 은 재시도한다", flakyAttempts === 3 && retried.code === 0, `${flakyAttempts}`);
check("cf 가 원본 토큰을 새로 넣었어도 대상은 그 토큰이 아닌 새 토큰을 쓴다", retried.token !== "new-token" && flakySeen.find((entry) => entry.kind === "import")?.token === retried.token, JSON.stringify({ retried, flakySeen }));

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
const strictError = await errorOf(() =>
	runCli(["move", "mybot", "--from", "gcp", "--to", "server", "--token", "given", "--yes"], {
		targets: [sourceTarget("gcp", []), fakeTarget("server", [], null, {})],
		move: strictTransport
	})
);
check("직접 준 토큰의 401 은 재시도하지 않는다", strictAttempts === 1 && strictError !== null, `${strictAttempts}`);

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
			geminiKey: "",
			run: async (command, args, shown, input) => {
				ran.push({ command, args, shown, input });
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
			tokenText: () => ({ token: "", generated: false }),
			modelText: () => undefined,
			portOf: () => 8787,
			textOf: (given, key) => (typeof given[key] === "string" ? given[key] : ""),
			stage,
			ensureBundle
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

// cf: 주소는 계정의 workers.dev 서브도메인, 토큰은 secret put 으로 새로 넣는다
const realFetchForCf = globalThis.fetch;
const apiSeen = [];
const cfApi = async (url, init) => {
	apiSeen.push({ url: String(url), headers: init?.headers ?? {} });
	if (String(url).endsWith("/accounts")) return { ok: true, json: async () => ({ result: [{ id: "acc1", name: "Me" }] }) };
	if (String(url).endsWith("/accounts/acc1/workers/subdomain")) return { ok: true, json: async () => ({ result: { subdomain: "gjc" } }) };
	return { ok: false, json: async () => ({}) };
};
const cfUrlSource = locateCtx("cfbot", {}, (command, args) =>
	args.includes("token") ? { code: 0, output: JSON.stringify({ type: "oauth", token: "cf-token" }) } : { code: 1, output: "" }
);
globalThis.fetch = cfApi;
const foundCfUrl = await realCf.locate(cfUrlSource.ctx, { token: false });
globalThis.fetch = realFetchForCf;
check("cf 는 계정 서브도메인으로 workers.dev 주소를 만든다", foundCfUrl.url === "https://cfbot.gjc.workers.dev", JSON.stringify(foundCfUrl));
check(
	"cf 의 주소 조회는 wrangler auth token --json 을 쓴다",
	cfUrlSource.captured.some((entry) => entry.args.includes("auth") && entry.args.includes("token") && entry.args.includes("--json")),
	JSON.stringify(cfUrlSource.captured.map((entry) => entry.args))
);
check(
	"cf 의 주소 조회는 wrangler 가 쥔 토큰으로 계정 API 를 부른다",
	apiSeen.some((entry) => entry.headers.Authorization === "Bearer cf-token") && apiSeen.some((entry) => entry.url.includes("/accounts/acc1/workers/subdomain")),
	JSON.stringify(apiSeen.map((entry) => entry.url))
);
check("cf 주소만 필요할 때는 secret put 을 하지 않는다", !cfUrlSource.ran.some((entry) => entry.args.includes("secret")), JSON.stringify(cfUrlSource.ran.map((entry) => entry.args)));

const cfTokenSource = locateCtx("cfbot", {}, (command, args) =>
	args.includes("token") ? { code: 0, output: JSON.stringify({ type: "oauth", token: "cf-token" }) } : { code: 1, output: "" }
);
globalThis.fetch = cfApi;
const foundCfToken = await realCf.locate(cfTokenSource.ctx, { token: true });
globalThis.fetch = realFetchForCf;
const cfPut = cfTokenSource.ran.find((entry) => entry.args.includes("secret") && entry.args.includes("put"));
check("cf 는 새 AUTH_TOKEN 을 secret put 으로 넣는다", cfPut !== undefined && cfPut.args.includes("AUTH_TOKEN") && cfPut.input === foundCfToken.token, JSON.stringify(cfTokenSource.ran));
check(
	"cf 는 새로 만든 토큰과 replacedToken 을 돌려준다",
	typeof foundCfToken.token === "string" && foundCfToken.token.length >= 40 && foundCfToken.replacedToken === true,
	JSON.stringify(foundCfToken)
);
check("cf 는 토큰만 필요할 때도 자기 주소를 찾는다", foundCfToken.url === "https://cfbot.gjc.workers.dev", JSON.stringify(foundCfToken));
cleanStages();

const cfNoUrl = locateCtx("cfbot", {}, () => ({ code: 1, output: "Not logged in. Please run `wrangler login`." }));
const noCfUrl = await errorOf(() => realCf.locate(cfNoUrl.ctx, { token: false }));
check(
	"cf 가 주소를 못 구하면 wrangler 로그인과 서브도메인을 안내한다 (--url 은 없다)",
	noCfUrl !== null && noCfUrl.message.includes("wrangler") && noCfUrl.message.includes("workers.dev") && !noCfUrl.message.includes("--url"),
	String(noCfUrl?.message)
);
rmSync(locateRoot, { recursive: true, force: true });

// ── cf 스테이징 (회귀: 놓인 번들과 wrangler 설정·인자가 같은 파일을 가리켜야 한다) ──
// 실제 cf 타깃의 stage()·명령 구성를 그대로 쓰고 실행만 가짜로 바꿔, 스테이징 폴더 안에서
// wrangler.jsonc 의 "main" 과 `wrangler deploy <entry>` 의 인자가 실제 있는 파일을 가리키는지 본다.
const stageRuns = [];
const stageCtx = {
	name: "stagetest",
	values: {},
	dryRun: false,
	cwd: packageRoot,
	packageRoot,
	geminiKey: "",
	run: async (command, args, shown, input, dir) => {
		stageRuns.push({ command, args, shown, dir });
		return { code: 0, output: "" };
	},
	capture: async () => ({ code: 1, output: "Worker stagetest does not exist" }),
	fail: (message) => {
		throw new Error(message);
	},
	askText: async () => "",
	confirm: async () => true,
	confirmNo: async () => false,
	approveDestroy: async () => false,
	findBinary: () => null,
	promptText: () => "",
	tokenText: () => ({ token: "test-token", generated: false }),
	modelText: () => undefined,
	portOf: () => 8787,
	textOf: () => "",
	stage,
	ensureBundle
};

for (const command of ["deploy", "upgrade"]) {
	const before = stageRuns.length;
	await realCf[command](stageCtx);
	const deployRun = stageRuns.slice(before).find((entry) => entry.args.includes("deploy"));
	check(`${command}: wrangler deploy 를 부른다`, deployRun !== undefined, JSON.stringify(stageRuns.slice(before)));
	if (deployRun === undefined) continue;
	const entry = deployRun.args[deployRun.args.indexOf("deploy") + 1];
	check(`${command}: deploy 인자가 dist/cf-worker.mjs 다`, entry === "dist/cf-worker.mjs", String(entry));
	check(`${command}: 스테이징 폴더에 그 번들이 있다`, existsSync(join(deployRun.dir, "dist/cf-worker.mjs")), deployRun.dir);
	const configPath = join(deployRun.dir, "wrangler.jsonc");
	const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
	check(`${command}: wrangler.jsonc 의 main 이 deploy 인자와 같다`, config.main === entry, `main=${String(config.main)} entry=${String(entry)}`);
	check(`${command}: main 이 스테이징 폴더의 실제 파일을 가리킨다`, existsSync(resolve(deployRun.dir, config.main ?? "")), String(config.main));
	check(`${command}: Worker 이름을 그대로 싣는다`, config.name === "stagetest", String(config.name));
}
cleanStages();

// ── create 는 이미 있는 에이전트를 덮어쓰지 않는다 (회귀) ──────────────
// 같은 이름 위로 create 가 다시 올라가면 agent.env(토큰·프롬프트)와 시크릿이 조용히
// 바뀐다. 세 타깃 모두 그 자리에서 멈추고 `ownagent upgrade <name> --target …` 을
// 안내해야 하고, upgrade 자체는 예전처럼 진행해야 한다.
/** One context that records the commands it asked for and never touches a real platform. */
function recordingCtx(name, values, answerCapture) {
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
			geminiKey: "test-gemini-key",
			run: async (command, args, shown) => {
				ran.push({ command, args, shown });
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
			modelText: () => undefined,
			portOf: () => 8123,
			textOf: (given, key) => (typeof given[key] === "string" ? given[key] : ""),
			stage,
			ensureBundle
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

cleanStages();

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
			ensureBundle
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
