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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, runCli, usage } from "../src/cli/index.ts";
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
