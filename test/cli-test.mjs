#!/usr/bin/env node
// CLI 시험 (`src/cli/index.ts` 를 직접 import 하고, 타깃·HTTP 만 가짜로 바꾼다):
//   node test/cli-test.mjs
//  - 인자 파싱: --이름 값 · --이름=값 · 불리언 · 위치 인자 · 모르는 옵션.
//  - create/upgrade/delete 가 고른 타깃의 그 명령을 부르고, AUTH_TOKEN 을 만들어 넘긴다.
//  - move 가 원본 /_export → 대상 create(같은 토큰) → /_import → 확인 → 원본 delete 순서로 움직인다.
//  - --dry-run 이면 아무것도 부르지 않는다.
//  - create 는 같은 이름의 에이전트가 이미 있으면 세 타깃 모두 멈추고 upgrade 를 안내한다
//    (server 는 기존 agent.env 를 그대로 두고, upgrade 는 그대로 진행해 토큰을 지킨다).
//  - cf 타깃의 스테이징: 놓인 번들 경로와 wrangler.jsonc 의 "main"·deploy 인자가 서로 맞는다.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { HttpStatusError, parse, runCli, usage } from "../src/cli/index.ts";
import { cf as realCf } from "../src/cli/targets/cf.ts";
import { gcp as realGcp } from "../src/cli/targets/gcp.ts";
import { server as realServer } from "../src/cli/targets/server.ts";
import { cleanStages, ensureBundle, stage } from "../src/cli/kit.ts";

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

calls.length = 0;
seen.length = 0;
timeline.length = 0;
const moved = await runCli(
	["move", "mybot", "--from", "cf", "--to", "gcp", "--url", "https://cf.test/mybot", "--token", "src-token", "--yes"],
	{ targets: [cf, gcp, server], move: moveTransport }
);
check(
	"move 순서: export → deploy → import → 확인 → 원본 정리",
	JSON.stringify(timeline) === JSON.stringify(["export", "deploy:gcp", "import", "health", "threads", "destroy:cf"]),
	timeline.join(" → ")
);
check("원본 토큰으로 내보낸다", seen[0].token === "src-token" && seen[0].url === "https://cf.test/mybot", JSON.stringify(seen[0]));
check("대상도 같은 토큰으로 만든다", calls[0].values.token === "src-token", JSON.stringify(calls[0].values));
check("대상에 같은 토큰으로 넣는다", seen[1].token === "src-token" && seen[1].url === "https://gcp.test/mybot", JSON.stringify(seen[1]));
check("이사한 주소를 돌려준다", moved.url === "https://gcp.test/mybot", String(moved.url));

calls.length = 0;
seen.length = 0;
await runCli(["move", "mybot", "--from", "cf", "--to", "server", "--url", "https://cf.test/mybot", "--token", "src-token"], {
	targets: [cf, gcp, server],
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
	["move", "mybot", "--from", "cf", "--to", "gcp", "--url", "https://cf.test/mybot", "--token", "src-token", "--dry-run"],
	{ targets: [cf, gcp, server], move: moveTransport }
);
check("move --dry-run 은 아무것도 부르지 않는다", calls.length === 0 && seen.length === 0, `${calls.length}/${seen.length}`);

// ── move: --from/--to 대화형 선택, --url/--token 자동 조회 (회귀) ──────
// 원본 타깃의 locate() 가 주소·토큰을 알려 주면 그 값으로 내보내고, 이사한 대상도 그 토큰으로
// 만들어야 한다. 값이 주어졌을 때는 묻지 않고, --dry-run 은 아무것도 조회·변경하지 않는다.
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
const lookedUpGcp = fakeTarget("gcp", lookedUpCalls, null, {
	locate: (want) => ({ url: "https://found.test/mybot", token: "found-token", want })
});
const lookedUpServer = fakeTarget("server", lookedUpCalls, null, {});
const lookedUp = await runCli(["move", "mybot", "--from", "gcp", "--to", "server", "--yes"], {
	targets: [lookedUpGcp, lookedUpServer],
	move: moveTransport
});
check(
	"원본 URL·토큰을 주지 않으면 원본 타깃에서 찾아 /_export 한다",
	seen[0].kind === "export" && seen[0].url === "https://found.test/mybot" && seen[0].token === "found-token",
	JSON.stringify(seen[0])
);
check(
	"찾은 토큰으로 대상을 만들고 /_import·/threads 도 그 토큰으로 한다",
	lookedUpCalls.some((entry) => entry.kind === "deploy" && entry.values.token === "found-token") &&
		seen.find((entry) => entry.kind === "import")?.token === "found-token" &&
		seen.find((entry) => entry.kind === "threads")?.token === "found-token",
	JSON.stringify({ calls: lookedUpCalls.map((entry) => entry.kind), seen })
);
check("찾은 주소로 이사한 결과를 돌려준다", lookedUp.url === "https://server.test/mybot", String(lookedUp.url));

seen.length = 0;
const givenCalls = [];
let givenLooked = false;
const givenCf = fakeTarget("cf", givenCalls, null, {
	locate: () => {
		givenLooked = true;
		return { url: "", token: "" };
	}
});
await runCli(
	["move", "mybot", "--from", "cf", "--to", "gcp", "--url", "https://given.test", "--token", "given-token", "--yes"],
	{ targets: [givenCf, fakeTarget("gcp", givenCalls, null, {})], move: moveTransport }
);
check("--url 과 --token 이 있으면 원본 타깃에 묻지 않는다", givenLooked === false);
check("준 주소·토큰을 그대로 쓴다", seen[0].url === "https://given.test" && seen[0].token === "given-token", JSON.stringify(seen[0]));

seen.length = 0;
const halfCalls = [];
let halfWant = null;
const halfCf = fakeTarget("cf", halfCalls, null, {
	locate: (want) => {
		halfWant = want;
		return { url: "https://halffound.test", token: "" };
	}
});
await runCli(
	["move", "mybot", "--from", "cf", "--to", "gcp", "--token", "given-token", "--yes"],
	{ targets: [halfCf, fakeTarget("gcp", halfCalls, null, {})], move: moveTransport }
);
check("--url 만 없으면 주소만 묻는다 (토큰은 주어진 값 그대로)", halfWant?.url === true && halfWant?.token === false, JSON.stringify(halfWant));
check("--url 은 찾고 --token 은 준 값을 쓴다", seen[0].url === "https://halffound.test" && seen[0].token === "given-token", JSON.stringify(seen[0]));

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
check("--dry-run 은 --url/--token 없이도 계획을 낸다", dryLines.some((line) => line.includes("Move plan")), dryLines.join(" | "));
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
	runCli(["move", "mybot", "--from", "gcp", "--to", "server", "--url", "https://x.test", "--token", "given", "--yes"], {
		targets: [fakeTarget("gcp", [], null, {}), fakeTarget("server", [], null, {})],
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
const foundLocal = await realServer.locate(localSource.ctx, { url: true, token: true });
check("server 는 agent.env 의 PORT 로 주소를 만든다", foundLocal.url === "http://127.0.0.1:9123", JSON.stringify(foundLocal));
check("server 는 agent.env 의 AUTH_TOKEN 을 읽는다", foundLocal.token === "a'b", JSON.stringify(foundLocal));

const remoteSource = locateCtx("locbot", { dir: locateRoot, host: "ubuntu@10.0.0.5" }, () => ({ code: 0, output: locateEnv }));
const foundRemote = await realServer.locate(remoteSource.ctx, { url: true, token: true });
check(
	"server --host 는 SSH 로 agent.env 을 읽어 원격 주소를 만든다",
	foundRemote.url === "http://10.0.0.5:9123" && foundRemote.token === "a'b" && remoteSource.captured.some((entry) => entry.command === "ssh"),
	JSON.stringify({ foundRemote, captured: remoteSource.captured.map((entry) => entry.command) })
);

const emptySource = locateCtx("nobot", { dir: locateRoot }, () => ({ code: 1, output: "" }));
const noEnv = await errorOf(() => realServer.locate(emptySource.ctx, { url: true, token: true }));
check("server 는 agent.env 이 없으면 --url/--token 을 안내한다", noEnv !== null && noEnv.message.includes("--url"), String(noEnv?.message));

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
const foundGcpSource = await realGcp.locate(gcpSource.ctx, { url: true, token: true });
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
const foundAddress = await realGcp.locate(addrSource.ctx, { url: true, token: false });
check("gcp 는 status.url 이 없으면 status.address.url 을 쓴다", foundAddress.url === "https://addr-only.a.run.app", JSON.stringify(foundAddress));

const missingGcp = locateCtx("locbot", { project: "my-project" }, (command, args) => {
	if (args.includes("--version")) return { code: 0, output: "Google Cloud SDK 500.0.0" };
	if (args[0] === "auth" && args[1] === "list") return { code: 0, output: "me@example.com" };
	if (args[0] === "run" && args[2] === "describe") return { code: 1, output: "ERROR: service locbot could not be found" };
	return { code: 0, output: "" };
});
const noService = await errorOf(() => realGcp.locate(missingGcp.ctx, { url: true, token: true }));
check("gcp 는 서비스를 못 찾으면 --url/--token·--region 을 안내한다", noService !== null && noService.message.includes("--url") && noService.message.includes("--region"), String(noService?.message));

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
const foundCfUrl = await realCf.locate(cfUrlSource.ctx, { url: true, token: false });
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

const cfTokenSource = locateCtx("cfbot", {}, () => ({ code: 1, output: "" }));
const foundCfToken = await realCf.locate(cfTokenSource.ctx, { url: false, token: true });
const cfPut = cfTokenSource.ran.find((entry) => entry.args.includes("secret") && entry.args.includes("put"));
check("cf 는 새 AUTH_TOKEN 을 secret put 으로 넣는다", cfPut !== undefined && cfPut.args.includes("AUTH_TOKEN") && cfPut.input === foundCfToken.token, JSON.stringify(cfTokenSource.ran));
check(
	"cf 는 새로 만든 토큰과 replacedToken 을 돌려준다",
	typeof foundCfToken.token === "string" && foundCfToken.token.length >= 40 && foundCfToken.replacedToken === true,
	JSON.stringify(foundCfToken)
);
check("cf 토큰만 필요할 때는 주소를 조회하지 않는다", cfTokenSource.captured.length === 0, JSON.stringify(cfTokenSource.captured));
cleanStages();

const cfNoUrl = locateCtx("cfbot", {}, () => ({ code: 1, output: "Not logged in. Please run `wrangler login`." }));
const noCfUrl = await errorOf(() => realCf.locate(cfNoUrl.ctx, { url: true, token: false }));
check("cf 가 주소를 못 구하면 --url 을 안내한다", noCfUrl !== null && noCfUrl.message.includes("--url"), String(noCfUrl?.message));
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

cleanStages();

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
