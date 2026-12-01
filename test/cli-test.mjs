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
//  - cf 타깃의 스테이징·vars: 놓인 번들 경로와 wrangler.jsonc 의 "main"·deploy 인자가 서로 맞고,
//    AUTH_TOKEN 은 secret put 이 아니라 wrangler.jsonc 의 vars 로 간다.
//  - cf 의 upgrade·locate 는 그 vars 를 Cloudflare API(.../workers/scripts/<name>/settings)로 되읽어
//    기존 토큰·모델·프롬프트를 지킨다 (예전 secret Worker 는 --token 을 안내하며 멈춘다).
//  - move 는 세 타깃 모두 원본 토큰을 지킨다: 원본이 읽어 준 토큰으로 /_export 하고, 원본은 바뀌지 않는다.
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
function cfCtx(name, values, capture = wranglerTells(), dryRun = false) {
	const runs = [];
	return {
		runs,
		ctx: {
			name,
			values,
			dryRun,
			cwd: packageRoot,
			packageRoot,
			geminiKey: "",
			run: async (command, args, shown, input, dir) => {
				runs.push({ command, args, shown, input, dir });
				return { code: 0, output: "" };
			},
			capture: async (command, args, shown) => capture(command, args, shown),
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
			ensureBundle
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
