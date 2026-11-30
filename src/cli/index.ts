#!/usr/bin/env node
/**
 * `ownagent` — the agent's own command line, and the only thing its owner touches:
 *
 *   ownagent create <name>   where it runs, the key, the token — then the URL and token
 *   ownagent upgrade <name>  replace the code, keep the conversations and the token
 *   ownagent move <name>     export there, create here, import here, delete there
 *   ownagent delete <name>   remove the agent and its data completely
 *   ownagent dev             run it here, in memory, leaving nothing behind
 *
 * The agent itself is `src/agent/` and the three runtimes are `src/runtimes/`;
 * a target (`src/cli/targets/`) is the only place that knows a platform. A
 * command never talks to a platform's database: moving an agent is the agent's
 * own `/_export` and `/_import`, so any two targets move between each other.
 */
import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GEMINI_MODELS } from "../agent/models.ts";
import type { ImportResult, Snapshot } from "../agent/ownership.ts";
import {
	NAME,
	approveDestroy,
	askText,
	capture,
	cleanStages,
	confirm,
	ensureBundle,
	confirmNo,
	fail,
	findBinary,
	geminiKeyFor,
	modelText,
	packageRootOf,
	portOf,
	promptText,
	run,
	stage,
	textOf,
	tokenText,
	type Target,
	type TargetContext,
	type TargetResult,
	type Values
} from "./kit.ts";
import { cf } from "./targets/cf.ts";
import { gcp } from "./targets/gcp.ts";
import { server } from "./targets/server.ts";

const PACKAGE_ROOT = packageRootOf(dirname(fileURLToPath(import.meta.url)));
const PACKAGE = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, "package.json"), "utf8")) as {
	name: string;
	version: string;
};
const WORK_DIR = process.cwd();

/** The targets this build carries, in the order `create` offers them. */
export const TARGETS: readonly Target[] = [cf, gcp, server];

/** Flags that never take a value. */
const BOOLEAN_FLAGS = new Set([
	"dry-run",
	"yes",
	"delete-data",
	"generate-token",
	"help",
	"version",
	"emit-secret"
]);

/** What one command prints, so a test can read the same lines a person does. */
export interface CommandResult {
	code: number;
	url?: string;
	token?: string;
}

/** The two calls `move` makes to the two agents, injectable so a test needsno network. */
export interface MoveTransport {
	export(url: string, token: string): Promise<Snapshot>;
	import(url: string, token: string, snapshot: Snapshot): Promise<ImportResult>;
	health(url: string): Promise<boolean>;
	sessions(url: string, token: string): Promise<number>;
}

/** What `run` needs; everything not given is the real one. */
export interface RunOptions {
	targets?: readonly Target[];
	move?: MoveTransport;
}

/**
 * `--name value`, `--name=value`, `--boolean`, and positionals. Unknown flags
 * take the value that follows them, or `true` when there is none, so a target
 * can add its own (`--project`, `--region`, …) without touching this parser.
 * A flag given twice becomes an array.
 */
export function parse(argv: readonly string[]): {
	values: Values;
	positionals: string[];
	error?: string;
} {
	const values: Values = {};
	const positionals: string[] = [];
	const put = (name: string, value: string | boolean): void => {
		const current = values[name];
		if (current === undefined) values[name] = value;
		else if (Array.isArray(current)) current.push(value);
		else values[name] = [current, value];
	};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		if (arg === "--") {
			positionals.push(...argv.slice(index + 1));
			break;
		}
		if (arg === "-h") {
			put("help", true);
			continue;
		}
		if (arg === "-v") {
			put("version", true);
			continue;
		}
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			if (eq !== -1) {
				put(arg.slice(2, eq), arg.slice(eq + 1));
				continue;
			}
			const name = arg.slice(2);
			if (BOOLEAN_FLAGS.has(name)) {
				put(name, true);
				continue;
			}
			const next = argv[index + 1];
			if (next === undefined || (next.startsWith("-") && next !== "-")) {
				put(name, true);
				continue;
			}
			put(name, next);
			index++;
			continue;
		}
		if (arg.startsWith("-") && arg !== "-") return { values: {}, positionals: [], error: `알 수 없는 옵션입니다: ${arg}` };
		positionals.push(arg);
	}
	return { values, positionals };
}

/** The help text, with the targets this build carries. */
export function usage(targets: readonly Target[] = TARGETS): string {
	const lines = [
		`ownagent ${PACKAGE.version} — 자기 소유 에이전트`,
		"",
		"내 클라우드·내 서버에 에이전트를 만들고, 코드만 바꾸고, 통째로 옮기고, 완전히 지운다.",
		"에이전트는 AG-UI 를 말하고, 대화·기억은 내 계정 안에 남으며, AUTH_TOKEN 으로 잠근다.",
		"",
		"사용법 (설치하지 않았다면 'npx ownagent …')",
		"  ownagent create <이름> [옵션]            에이전트를 만들고 접속 URL 과 AUTH_TOKEN 을 출력한다",
		"  ownagent upgrade <이름> [옵션]           기억·대화·AUTH_TOKEN 은 두고 코드만 최신으로 바꾼다",
		"  ownagent move <이름> --from a --to b     통째로 옮긴다 (원본 /_export → 새로 만들기 → /_import → 확인 → 원본 삭제)",
		"  ownagent delete <이름> [옵션]            에이전트와 그 데이터를 완전히 지운다",
		"  ownagent dev [옵션]                      이 기기에서 메모리 모드로 띄운다 (디스크에 흔적을 남기지 않는다)",
		"  ownagent help                            이 도움말 (-h, --help)",
		"  ownagent --version                       버전 (-v)",
		"",
		"구성 (--target)",
		...targets.flatMap((target) => [
			`  ${target.key.padEnd(7)} ${target.title}`,
			`          ${target.detail}`,
			`          모델: ${target.models.join(", ")} (기본 ${target.models[0]})`
		]),
		"  --target 을 주지 않으면 위 구성을 설명과 함께 보여 주고 고르게 한다.",
		"",
		"공통 옵션",
		"  --model <id>        이 에이전트의 기본 모델 (DEFAULT_MODEL)",
		"  --prompt <text>     시스템 프롬프트 (SYSTEM_PROMPT)",
		"  --prompt-file <p>   시스템 프롬프트를 파일에서 읽는다",
		"  --token <secret>    AUTH_TOKEN 으로 쓸 토큰 (없으면 새로 만들어 출력한다)",
		"  --generate-token    AUTH_TOKEN 을 새로 만든다",
		"  --gemini-key <key>  Gemini API 키 (gcp·server). 없으면 GEMINI_API_KEY, 그것도 없으면 묻는다",
		"  --dry-run           아무것도 만들지·지우지 않고 계획만 출력한다",
		"  -h, --help          이 도움말",
		"  -v, --version       버전",
		"",
		"구성별 옵션",
		"  cf       -- (Wrangler 로그인이 필요하다: npx wrangler login)",
		"  gcp      --project <id> --region <리전>  (기본 리전 us-central1)",
		"  server   --port <포트> --host <user@host> --dir <에이전트 폴더 뿌리>",
		"",
		"이사 (move)",
		"  ownagent move mybot --from cf --to gcp --url https://mybot.xxx.workers.dev --token <원본 토큰>",
		"  원본은 자기 /_export 로 기억을 내주고, 새 곳은 같은 토큰으로 만들어 /_import 로 받는다.",
		"  옮긴 뒤 헬스·세션을 확인하고, --yes 가 있거나 확인을 받으면 원본을 지운다.",
		"  로컬 캐시 파일은 두지 않는다 — 원본 URL 과 토큰은 --url·--token 으로 받는다.",
		"",
		"삭제 (delete)",
		"  --yes               이름을 다시 받지 않고 진행한다",
		"  --delete-data       Firestore 데이터베이스까지 지운다 (--target gcp)",
		"",
		"개발 (dev)",
		"  ownagent dev --gemini-key <키> --port 8787",
		"  메모리 저장소로만 돈다 — 대화도 파일도 끝나면 사라진다."
	];
	return `${lines.join("\n")}\n`;
}

/** The context a target is handed: this CLI's tools, with the package root filled in. */
export function contextFor(
	target: Target,
	name: string,
	values: Values,
	geminiKey: string
): TargetContext {
	return {
		name,
		values,
		dryRun: values["dry-run"] === true,
		cwd: WORK_DIR,
		packageRoot: PACKAGE_ROOT,
		geminiKey,
		run,
		capture,
		fail,
		askText,
		confirm,
		confirmNo,
		approveDestroy,
		findBinary,
		promptText,
		tokenText,
		modelText,
		portOf,
		textOf,
		stage,
		ensureBundle
	};
}

/** The name, from the positionals or a question. */
async function nameOf(command: string, positionals: readonly string[]): Promise<string> {
	const [name, ...rest] = positionals;
	if (rest.length > 0) fail(`이름은 하나만 줍니다: ${positionals.join(" ")}`);
	if (name !== undefined) {
		if (!NAME.test(name)) {
			fail(
				`에이전트 이름이 올바르지 않습니다: ${JSON.stringify(name)}\n` +
					"소문자·숫자·하이픈만 쓰고, 하이픈으로 시작하거나 끝나지 않게 63자 이내로 지으세요."
			);
		}
		return name;
	}
	if (!process.stdin.isTTY) fail(`에이전트 이름이 필요합니다.\n예: ownagent ${command} my-agent`);
	return askText("에이전트 이름 (예: my-agent): ");
}

/** The target `--target` names, or one chosen from a numbered list. */
async function chooseTarget(
	targets: readonly Target[],
	values: Values,
	purpose: "deploy" | "delete"
): Promise<Target> {
	const given = values.target;
	if (given === true) fail(`--target 에는 구성을 넣으세요: ${targets.map((target) => target.key).join(" | ")}`);
	if (typeof given === "string") {
		const found = targets.find((target) => target.key === given);
		if (found !== undefined) return found;
		fail(`--target 은 ${targets.map((target) => target.key).join(" | ")} 중 하나다: ${given}`);
	}
	if (targets.length === 0) fail("쓸 수 있는 구성이 없습니다.");
	if (!process.stdin.isTTY) {
		fail(
			`${purpose === "deploy" ? "배포" : "삭제"}할 구성을 고르려면 --target 이 필요합니다.\n` +
				`  예: ownagent ${purpose === "deploy" ? "create" : "delete"} my-agent --target ${targets[0].key}\n` +
				`  고를 수 있는 것: ${targets.map((target) => target.key).join(", ")}`
		);
	}
	console.log(purpose === "deploy" ? "\n어디에 올릴까요?" : "\n어느 구성에 만든 에이전트인가요?");
	for (const [index, target] of targets.entries()) {
		console.log(`\n  ${index + 1}) ${target.title} (${target.key})`);
		console.log(`     ${target.detail}`);
	}
	const answer = (await askText("\n번호 [1]: ")) || "1";
	const picked = targets[Number(answer) - 1];
	if (picked === undefined) fail(`1~${targets.length} 중에서 고르세요: ${answer}`);
	return picked;
}

/** The tail every command prints: where it is, and the one token that opens it. */
function announce(name: string, target: Target, result: TargetResult): void {
	console.log("\n────────────────────────────");
	console.log(`  ${name} · ${target.key}`);
	console.log(`  URL:   ${result.url}`);
	if (result.token !== undefined && result.token !== "") {
		console.log(`  TOKEN: ${result.token}`);
		if (result.generated === true) console.log("  (이 토큰은 지금 한 번만 보여 줍니다 — 따로 보관하세요)");
	} else if (result.token === "") {
		console.log("  TOKEN: 없음 (주소를 아는 누구나 쓸 수 있습니다)");
	}
	console.log(`  채팅:  ${result.url}/`);
	console.log("────────────────────────────");
}

async function create(
	positionals: readonly string[],
	values: Values,
	targets: readonly Target[]
): Promise<CommandResult> {
	const name = await nameOf("create", positionals);
	const target = await chooseTarget(targets, values, "deploy");
	const geminiKey = target.needsKey ? await geminiKeyFor(values, values["dry-run"] === true) : "";
	const result = await target.deploy(contextFor(target, name, values, geminiKey));
	announce(name, target, result);
	return { code: 0, url: result.url, token: result.token };
}

async function upgrade(
	positionals: readonly string[],
	values: Values,
	targets: readonly Target[]
): Promise<CommandResult> {
	const name = await nameOf("upgrade", positionals);
	const target = await chooseTarget(targets, values, "deploy");
	const result = await target.upgrade(contextFor(target, name, values, ""));
	announce(name, target, result);
	return { code: 0, url: result.url };
}

async function remove(
	positionals: readonly string[],
	values: Values,
	targets: readonly Target[]
): Promise<CommandResult> {
	const name = await nameOf("delete", positionals);
	const target = await chooseTarget(targets, values, "delete");
	await target.destroy(contextFor(target, name, values, ""));
	return { code: 0 };
}

/** `fetch` with a bearer token, and the error body as the message. */
async function call(url: string, token: string, init: RequestInit = {}): Promise<Response> {
	const headers = new Headers(init.headers);
	headers.set("Authorization", `Bearer ${token}`);
	return fetch(url, { ...init, headers });
}

/** The real transport `move` uses: the two agents' own HTTP surface. */
const transport: MoveTransport = {
	async export(url, token) {
		const response = await call(`${url}/_export`, token);
		if (!response.ok) {
			const body = (await response.json().catch(() => ({}))) as { error?: string };
			throw new Error(`원본 /_export 실패: HTTP ${response.status} ${body.error ?? ""}`.trim());
		}
		return (await response.json()) as Snapshot;
	},
	async import(url, token, snapshot) {
		const response = await call(`${url}/_import`, token, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(snapshot)
		});
		if (!response.ok) {
			const body = (await response.json().catch(() => ({}))) as { error?: string };
			throw new Error(`대상 /_import 실패: HTTP ${response.status} ${body.error ?? ""}`.trim());
		}
		return (await response.json()) as ImportResult;
	},
	async health(url) {
		try {
			const response = await fetch(`${url}/health`);
			return response.ok;
		} catch {
			return false;
		}
	},
	async sessions(url, token) {
		const response = await call(`${url}/sessions`, token);
		if (!response.ok) return -1;
		const body = (await response.json()) as { sessions?: unknown[] };
		return Array.isArray(body.sessions) ? body.sessions.length : -1;
	}
};

async function move(
	positionals: readonly string[],
	values: Values,
	targets: readonly Target[],
	calls: MoveTransport
): Promise<CommandResult> {
	const name = await nameOf("move", positionals);
	const fromKey = values.from;
	const toKey = values.to;
	if (typeof fromKey !== "string" || typeof toKey !== "string") {
		fail("--from 과 --to 가 필요합니다.\n  예: ownagent move mybot --from cf --to gcp --url https://… --token <원본 토큰>");
	}
	const origin = targets.find((target) => target.key === fromKey);
	const destination = targets.find((target) => target.key === toKey);
	if (origin === undefined) fail(`--from 은 ${targets.map((target) => target.key).join(" | ")} 중 하나다: ${fromKey}`);
	if (destination === undefined) fail(`--to 는 ${targets.map((target) => target.key).join(" | ")} 중 하나다: ${toKey}`);
	if (origin.key === destination.key) fail("--from 과 --to 가 같습니다 — 옮길 곳이 아닙니다.");
	const sourceUrl = textOf(values, "url", "--url").replace(/\/+$/, "");
	const sourceToken = textOf(values, "token", "--token");
	if (sourceUrl === "") {
		fail(
			"원본 에이전트의 주소가 필요합니다: --url https://<이름>.xxx.workers.dev\n" +
				"  (ownagent 는 로컬 캐시를 두지 않습니다 — 주소와 토큰은 배포할 때 출력한 값을 그대로 넣으세요.)"
		);
	}
	if (sourceToken === "" && values["dry-run"] !== true) {
		fail("원본 에이전트의 AUTH_TOKEN 이 필요합니다: --token <토큰>");
	}

	const dryRun = values["dry-run"] === true;
	console.log("\n이사 계획");
	console.log(`  - 에이전트: ${name}`);
	console.log(`  - 원본: ${origin.key} (${sourceUrl}) → 대상: ${destination.key}`);
	console.log("  - 순서: 원본 /_export → 대상에 만들기(같은 AUTH_TOKEN 유지) → 대상 /_import → 헬스·세션 확인 → 원본 삭제");
	console.log("  - 토큰: 원본과 같은 토큰을 대상에 그대로 쓴다 — 북마크와 클라이언트가 그대로 이어진다");

	if (dryRun) {
		console.log("\n드라이런입니다. 내보내지도, 만들지도, 지우지도 않았습니다.");
		return { code: 0, url: sourceUrl };
	}

	console.log(`\n원본에서 기억을 내보냅니다: ${sourceUrl}/_export`);
	const snapshot = await calls.export(sourceUrl, sourceToken);
	console.log(
		`  대화 ${snapshot.conversations.length} · 기록 ${snapshot.entries.length} · 문서 ${snapshot.documents.length} · MCP ${snapshot.mcp.length}`
	);

	// The destination is created with the source's token, so the agent the owner
	// already bookmarked keeps opening with what they have.
	const valuesForTarget: Values = { ...values, token: sourceToken };
	delete valuesForTarget.from;
	delete valuesForTarget.to;
	delete valuesForTarget.url;
	const geminiKey = destination.needsKey ? await geminiKeyFor(valuesForTarget, false) : "";
	const created = await destination.deploy(contextFor(destination, name, valuesForTarget, geminiKey));

	console.log(`\n대상에 기억을 넣습니다: ${created.url}/_import`);
	const imported = await calls.import(created.url, sourceToken, snapshot);
	console.log(
		`  대화 ${imported.conversations} · 기록 ${imported.entries} · 문서 ${imported.documents} · MCP ${imported.mcp} (이미 있던 ${imported.skipped}개는 그대로)`
	);

	const healthy = await calls.health(created.url);
	const sessions = await calls.sessions(created.url, sourceToken);
	const verified = healthy && (sessions < 0 || sessions >= snapshot.conversations.length);
	console.log(
		`\n확인: /health ${healthy ? "응답함" : "응답 없음"} · /sessions ${sessions < 0 ? "읽지 못함" : `${sessions}개`} (원본 대화 ${snapshot.conversations.length}개) — ${verified ? "이사 완료" : "확인 실패"}`
	);
	if (!verified) {
		fail(
			"이사한 에이전트가 원본만큼 답하지 않습니다. 원본은 그대로 두었습니다.\n" +
				`  확인: ${created.url}/health · ${created.url}/sessions\n` +
				`  원본을 지우려면: ownagent delete ${name} --target ${origin.key}`
		);
	}

	announce(name, destination, { url: created.url, token: sourceToken });

	console.log("\n원본을 지울까요?");
	const answer =
		values.yes === true ||
		(process.stdin.isTTY && (await confirmNo(`원본 ${origin.key} (${sourceUrl}) 을 지울까요?`)));
	if (!answer) {
		console.log(`  원본은 그대로 두었습니다. 나중에 지우려면: ownagent delete ${name} --target ${origin.key}`);
		return { code: 0, url: created.url, token: sourceToken };
	}
	const originValues: Values = { ...values, yes: true };
	delete originValues.from;
	delete originValues.to;
	delete originValues.url;
	await origin.destroy(contextFor(origin, name, originValues, ""));
	return { code: 0, url: created.url, token: sourceToken };
}

/** `ownagent dev`: the server in memory mode, in this terminal, gone when it stops. */
async function dev(values: Values): Promise<CommandResult> {
	if (values["dry-run"] === true) {
		console.log("\n개발 실행 계획");
		console.log("  - 저장: memory (이 프로세스 안 — 끝나면 사라진다)");
		console.log(`  - 주소: http://127.0.0.1:${portOf(values)}/`);
		console.log(`  - 기본 모델: ${modelText(values, GEMINI_MODELS.map((model) => model.id)) ?? GEMINI_MODELS[0].id}`);
		console.log("\n드라이런입니다. 실행하지 않았습니다.");
		return { code: 0 };
	}
	const key = await geminiKeyFor(values, false);
	if (key === "") fail("Gemini API 키가 필요합니다.");
	const bundle = await ensureBundle(PACKAGE_ROOT, "node-server.mjs");
	const port = portOf(values);
	const model = typeof values.model === "string" ? values.model : "";
	const prompt = promptText(values);
	console.log(`\nownagent dev — 메모리 모드 (디스크에 아무것도 남기지 않는다)`);
	console.log(`  주소: http://127.0.0.1:${port}/`);
	console.log("  Ctrl+C 로 끝냅니다.\n");
	const child = spawn(process.execPath, [bundle], {
		cwd: WORK_DIR,
		stdio: "inherit",
		env: {
			...process.env,
			OWN_STORAGE: "memory",
			HOST: "127.0.0.1",
			PORT: String(port),
			GEMINI_API_KEY: key,
			...(model === "" ? {} : { DEFAULT_MODEL: model }),
			...(prompt === "" ? {} : { SYSTEM_PROMPT: prompt }),
			AUTH_TOKEN: process.env.AUTH_TOKEN ?? ""
		}
	});
	const code = await new Promise<number>((settle) => {
		child.on("error", (error) => {
			console.error(error.message);
			settle(1);
		});
		child.on("close", (exit) => settle(exit ?? 1));
	});
	return { code };
}

/**
 * Run one command line. `options.targets` and `options.move` are what a test
 * swaps; a person gets the real targets and the real HTTP calls.
 */
export async function runCli(argv: readonly string[], options: RunOptions = {}): Promise<CommandResult> {
	const targets = options.targets ?? TARGETS;
	const calls = options.move ?? transport;
	const parsed = parse(argv);
	if (parsed.error !== undefined) {
		console.error(`\n${parsed.error}`);
		console.log(usage(targets));
		return { code: 1 };
	}
	const values = parsed.values;
	if (values.help === true) {
		console.log(usage(targets));
		return { code: 0 };
	}
	if (values.version === true) {
		console.log(PACKAGE.version);
		return { code: 0 };
	}
	const [command, ...rest] = parsed.positionals;
	if (command === undefined || command === "help") {
		console.log(usage(targets));
		return { code: 0 };
	}
	if (command === "create") return create(rest, values, targets);
	if (command === "upgrade") return upgrade(rest, values, targets);
	if (command === "delete" || command === "remove") return remove(rest, values, targets);
	if (command === "move") return move(rest, values, targets, calls);
	if (command === "dev") return dev(values);
	console.error(`\n알 수 없는 명령입니다: ${command}`);
	console.log(usage(targets));
	return { code: 1 };
}

// Nothing is left in a temporary directory, however the run ends.
process.on("exit", cleanStages);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => {
		cleanStages();
		process.exit(signal === "SIGINT" ? 130 : 143);
	});
}

/**
 * Whether this file is what was run. The two paths are compared after
 * `realpath`, because npm installs a `bin` as a symlink: `node_modules/.bin/ownagent`
 * and the bundle it points at are the same program.
 */
function isEntry(): boolean {
	const invoked = process.argv[1];
	if (invoked === undefined) return false;
	try {
		return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return import.meta.url === pathToFileURL(invoked).href;
	}
}

if (isEntry()) {
	const code = (await runCli(process.argv.slice(2)))?.code ?? 0;
	if (code !== 0) process.exitCode = code;
}
