#!/usr/bin/env node
/**
 * `ownagent` — the agent's own command line, and the only thing its owner touches:
 *
 *   ownagent create <name>   where it runs, the key, the token — then the URL and token
 *   ownagent upgrade <name>  replace the code, keep the conversations and the token
 *   ownagent list            what each target holds now: name, URL, state
 *   ownagent move <name>     export there, create here, import here, delete there
 *   ownagent delete <name>   remove the agent and its data completely
 *
 * The agent itself is `src/agent/` and the three runtimes are `src/runtimes/`;
 * a target (`src/cli/targets/`) is the only place that knows a platform. A
 * command never talks to a platform's database: moving an agent is the agent's
 * own `/_export` and `/_import`, so any two targets move between each other.
 */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ImportResult, Snapshot } from "../agent/ownership.ts";
import {
	NAME,
	approveDestroy,
	askText,
	capture,
	chooseModel,
	cleanStages,
	confirm,
	ensureBundle,
	confirmNo,
	fail,
	findBinary,
	modelText,
	packageRootOf,
	portOf,
	promptText,
	providerKeys,
	run,
	runInteractive,
	stage,
	textOf,
	tokenText,
	type ProviderKeys,
	type Target,
	type TargetContext,
	type TargetList,
	type TargetListContext,
	type TargetResult,
	type Values
} from "./kit.ts";
import { KEYED_PROVIDERS, modelsFor, providerIdsFrom, providerInfo } from "../agent/models.ts";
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
	/**
	 * The count the move check compares with the source's conversations: the
	 * destination's `GET /threads` list.
	 */
	threads(url: string, token: string): Promise<number>;
}

/** A window of tries: how many, and how long between them. */
export interface Tries {
	attempts: number;
	delayMs: number;
}

/**
 * The waits `move` makes around a destination it just created, each a count of
 * tries and the pause between them (a test sets the pause to 0).
 */
export interface MoveTiming {
	/** `/_export`, when the source's `AUTH_TOKEN` was just replaced. */
	exportRetry: Tries;
	/** `/health`, until a just-created destination answers. */
	ready: Tries;
	/** `/_import`, which a destination can still refuse while it settles. */
	importRetry: Tries;
}

/** What `run` needs; everything not given is the real one. */
export interface RunOptions {
	targets?: readonly Target[];
	move?: MoveTransport;
	/**
	 * How often to retry `/​_export` after `move` had to replace the source's
	 * `AUTH_TOKEN`, and how long to wait between tries (a test sets 0).
	 */
	moveRetry?: Tries;
	/**
	 * How long `move` waits for a just-created destination's `/health` before
	 * `/_import`, and between checks (a test sets the delay to 0).
	 */
	moveReady?: Tries;
	/**
	 * How often `move` retries `/_import` when a just-created destination answers
	 * 404/502/503/504 or the connection fails, and how long between tries.
	 */
	moveImportRetry?: Tries;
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
		if (arg.startsWith("-") && arg !== "-") return { values: {}, positionals: [], error: `Unknown option: ${arg}` };
		positionals.push(arg);
	}
	return { values, positionals };
}

/** The help text, with the targets this build carries. */
export function usage(targets: readonly Target[] = TARGETS): string {
	const lines = [
		`ownagent ${PACKAGE.version} — your own agent`,
		"",
		"Create an agent in your cloud or on your server, replace only its code, move it whole, delete it completely.",
		"The agent speaks AG-UI; conversations and memory stay in your account, locked with AUTH_TOKEN.",
		"",
		"Usage (run 'npx ownagent …' when not installed)",
		"  ownagent create <name> [options]          Create an agent and print its URL and AUTH_TOKEN",
		"  ownagent upgrade <name> [options]         Replace the code, keeping memory, conversations, settings and AUTH_TOKEN",
		"  ownagent list [--target a] [options]      Show the agents that run now (every target when --target is left out)",
		"  ownagent move <name> [--from a] [--to b]  Move it whole (source /_export → create → /_import → verify → delete source)",
		"  ownagent delete <name> [options]          Delete the agent and its data completely",
		"  ownagent help                             This help (-h, --help)",
		"  ownagent --version                        Version (-v)",
		"",
		"Targets (--target)",
		...targets.flatMap((target) => [
			`  ${target.key.padEnd(7)} ${target.title}`,
			`          ${target.detail}`,
			`          Providers: ${providerSummary(target)}`
		]),
		"  Without --target, the targets are listed with their descriptions so you can pick one.",
		"",
		"Common options",
		"  --model <id>        Default model (DEFAULT_MODEL) — any model id, listed or custom",
		"  --prompt <text>     System prompt (SYSTEM_PROMPT)",
		"  --prompt-file <p>   Read the system prompt from a file",
		"  --token <secret>    Use this value as AUTH_TOKEN (on move: the source's token; otherwise one is generated and printed)",
		"  --generate-token    Generate a new AUTH_TOKEN",
		"  --dry-run           Print the plan without creating or deleting anything",
		"  -h, --help          This help",
		"  -v, --version       Version",
		"",
		"Provider keys (any number; every provider given is registered)",
		...KEYED_PROVIDERS.map(
			(provider) => `  ${`${provider.flag} <key>`.padEnd(23)} ${provider.label.padEnd(11)} else ${provider.env}`
		),
		"  A create without a key flag asks for one per provider; an empty answer skips that provider.",
		"  Every registered provider is in GET /models, and a chat may switch between them — or type any model id.",
		"",
		"Target options",
		"  cf       -- (requires a Wrangler login: npx wrangler login)",
		"  gcp      --project <id> --region <region>  (default region us-central1)",
		"  server   --port <port> --host <user@host> --dir <agent folder root>",
		"",
		"Move",
		"  ownagent move mybot                       Ask which target holds it and where to move it",
		"  ownagent move mybot --from cf --to gcp    Move it, reading the address and token from cf",
		"  The source hands over its memory through /_export; the destination issues its own new AUTH_TOKEN and receives it through /_import.",
		"  Without --from/--to the target is asked for. The source target always supplies the address:",
		"    server reads PORT from agent.env, gcp reads the service's status.url, cf reads the account's workers.dev subdomain",
		"  The source keeps its own AUTH_TOKEN. A cf Worker's secret cannot be read, so a new one is put on it",
		"    unless --token gives the source's token; the destination's new token is what is printed at the end.",
		"  A destination that was just created is given up to 30s to answer /health, and /_import is retried briefly,",
		"    so a new Worker's edge propagation does not fail the move.",
		"  Health and threads are then checked, and the source is deleted with --yes or after you confirm.",
		"",
		"Delete",
		"  --yes               Proceed without typing the name again",
		"  Every target takes the agent's data with it: cf's Durable Object, server's folder,",
		"  and gcp's own Firestore database agent-<name> (documents and indexes). No separate flag.",
		"",
		"List",
		"  ownagent list                     Ask every target what it holds and print name, URL and state",
		"  ownagent list --target gcp        Only that target — an unusable one is an error there, not a skip",
		"  A target tells its own agents apart without a local cache: cf by the AGENT Durable Object binding,",
		"    gcp by FIRESTORE_DATABASE (<name>-db or agent-<name>), server by agents/<name>/agent.env (--dir, --host)"
	];
	return `${lines.join("\n")}\n`;
}

/** The providers a target can run: the ones built in, and the keyed ones it takes. */
function providerSummary(target: Target): string {
	const builtIn = target.builtIn.map((id) => `${providerInfo(id).label} (built in, no key)`);
	const keyed = KEYED_PROVIDERS.filter((provider) => !target.builtIn.includes(provider.id)).map(
		(provider) => provider.label
	);
	return [...builtIn, ...keyed].join(" · ");
}

/** The tools every target is handed; a command adds the agent's name and, if it needs them, the keys. */
function toolsFor(values: Values, keys: ProviderKeys): TargetListContext {
	return {
		values,
		dryRun: values["dry-run"] === true,
		cwd: WORK_DIR,
		packageRoot: PACKAGE_ROOT,
		keys,
		run,
		runInteractive,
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

/** The context a target is handed: this CLI's tools, with the package root filled in. */
export function contextFor(
	target: Target,
	name: string,
	values: Values,
	keys: ProviderKeys
): TargetContext {
	return { name, ...toolsFor(values, keys) };
}

/** The context `list` is handed: the same tools, with no single agent to name. */
export function listContextFor(values: Values): TargetListContext {
	return toolsFor(values, {});
}

/** The name, from the positionals or a question. */
async function nameOf(command: string, positionals: readonly string[]): Promise<string> {
	const [name, ...rest] = positionals;
	if (rest.length > 0) fail(`Only one name is allowed: ${positionals.join(" ")}`);
	if (name !== undefined) {
		if (!NAME.test(name)) {
			fail(
				`Invalid agent name: ${JSON.stringify(name)}\n` +
					"Use lowercase letters, digits and hyphens only, within 63 characters, and do not start or end with a hyphen."
			);
		}
		return name;
	}
	if (!process.stdin.isTTY) fail(`An agent name is required.\nExample: ownagent ${command} my-agent`);
	return askText("Agent name (for example my-agent): ");
}

/** The target `--target` names, or one chosen from a numbered list. */
async function chooseTarget(
	targets: readonly Target[],
	values: Values,
	purpose: "deploy" | "delete"
): Promise<Target> {
	const given = values.target;
	if (given === true) fail(`--target needs a target: ${targets.map((target) => target.key).join(" | ")}`);
	if (typeof given === "string") {
		const found = targets.find((target) => target.key === given);
		if (found !== undefined) return found;
		fail(`--target must be one of ${targets.map((target) => target.key).join(" | ")}: ${given}`);
	}
	if (targets.length === 0) fail("No targets are available in this build.");
	if (!process.stdin.isTTY) {
		fail(
			`--target is required to choose where to ${purpose === "deploy" ? "deploy" : "delete"}.\n` +
				`  Example: ownagent ${purpose === "deploy" ? "create" : "delete"} my-agent --target ${targets[0].key}\n` +
				`  Available: ${targets.map((target) => target.key).join(", ")}`
		);
	}
	console.log(purpose === "deploy" ? "\nWhere should it run?" : "\nWhich target holds this agent?");
	for (const [index, target] of targets.entries()) {
		console.log(`\n  ${index + 1}) ${target.title} (${target.key})`);
		console.log(`     ${target.detail}`);
	}
	const answer = (await askText("\nNumber [1]: ")) || "1";
	const picked = targets[Number(answer) - 1];
	if (picked === undefined) fail(`Choose a number from 1 to ${targets.length}: ${answer}`);
	return picked;
}

/** The tail every command prints: where it is, and the one token that opens it. */
function announce(name: string, target: Target, result: TargetResult): void {
	console.log("\n────────────────────────────");
	console.log(`  ${name} · ${target.key}`);
	console.log(`  URL:   ${result.url}`);
	if (result.token !== undefined && result.token !== "") {
		console.log(`  TOKEN: ${result.token}`);
		if (result.generated === true) console.log("  (Shown only once — keep it somewhere safe.)");
	} else if (result.token === "") {
		console.log("  TOKEN: none (anyone with the URL can use it)");
	}
	console.log(`  Chat:  ${result.url}/`);
	console.log("────────────────────────────");
}

async function create(
	positionals: readonly string[],
	values: Values,
	targets: readonly Target[]
): Promise<CommandResult> {
	const name = await nameOf("create", positionals);
	const target = await chooseTarget(targets, values, "deploy");
	// Keys, then the model they make available: the picker is the providers this
	// run registered, not a fixed list per target.
	const keys = await providerKeys(values, {
		ask: values["dry-run"] !== true,
		google: target.key === "gcp" ? "issue" : target.key === "server" ? "ask" : "skip",
		requireOne: target.requiresKey
	});
	const model = await chooseModel(values, modelsFor(providerIdsFrom(keys, target.builtIn)), values["dry-run"] !== true);
	if (model !== "") values.model = model;
	const result = await target.deploy(contextFor(target, name, values, keys));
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
	// Only what the flags and the environment give: an upgrade keeps the keys a
	// deployment already has, and asks nothing.
	const keys = await providerKeys(values, { ask: false, google: "skip", requireOne: false });
	const result = await target.upgrade(contextFor(target, name, values, keys));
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
	await target.destroy(contextFor(target, name, values, {}));
	return { code: 0 };
}

/**
 * The targets `--target` picked for a list: the keys it names, or every target
 * when it is left out.
 */
function listTargetsOf(
	targets: readonly Target[],
	values: Values
): { picked: readonly Target[]; error?: string } {
	const keys = targets.map((target) => target.key).join(" | ");
	const given = values.target;
	if (given === true) return { picked: [], error: `--target needs a target: ${keys}` };
	if (given === undefined) return { picked: targets };
	const picked: Target[] = [];
	for (const key of Array.isArray(given) ? given : [given]) {
		const found = targets.find((target) => target.key === key);
		if (found === undefined) return { picked: [], error: `--target must be one of ${keys}: ${String(key)}` };
		picked.push(found);
	}
	return { picked };
}

/** One target's agents: a name and URL a line, and what is known about it under that. */
function printList(key: string, title: string, found: TargetList): void {
	console.log(`\n${key} · ${title}`);
	if (found.skipped !== undefined) {
		console.log(`  skipped: ${found.skipped}`);
		return;
	}
	if (found.agents.length === 0) {
		console.log("  (none)");
		return;
	}
	const width = Math.min(24, Math.max(...found.agents.map((agent) => agent.name.length)));
	for (const agent of found.agents) {
		console.log(`  ${agent.name.padEnd(width)}  ${agent.url}`);
		if (agent.details.length > 0) console.log(`  ${" ".repeat(width)}  ${agent.details.join(" · ")}`);
	}
}

/**
 * `list`: every target says what it holds now, read from the platform itself
 * (no local cache). A target that cannot be read — no Wrangler login, no
 * `gcloud`, an SSH host that does not answer — is one line saying why, and the
 * other targets still answer. When `--target` named it, that target is the one
 * thing the command was asked about, so a target it cannot read fails.
 */
async function listAgents(targets: readonly Target[], values: Values): Promise<CommandResult> {
	const chosen = listTargetsOf(targets, values);
	if (chosen.error !== undefined) {
		console.error(`\n${chosen.error}`);
		return { code: 1 };
	}
	const explicit = values.target !== undefined;
	for (const target of chosen.picked) {
		const found: TargetList =
			target.list === undefined
				? { agents: [], skipped: "this build has no list for it" }
				: await target.list(listContextFor(values));
		if (found.skipped !== undefined && explicit) {
			console.error(`\nCould not list ${target.key} agents: ${found.skipped}`);
			return { code: 1 };
		}
		printList(target.key, target.title, found);
	}
	return { code: 0 };
}

/** `fetch` with a bearer token, and the error body as the message. */
async function call(url: string, token: string, init: RequestInit = {}): Promise<Response> {
	const headers = new Headers(init.headers);
	headers.set("Authorization", `Bearer ${token}`);
	return fetch(url, { ...init, headers });
}

/** An agent's refusal, with the HTTP status `move` looks at (a 401 right after a secret was set). */
export class HttpStatusError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.name = "HttpStatusError";
		this.status = status;
	}
}

/** The real transport `move` uses: the two agents' own HTTP surface. */
const transport: MoveTransport = {
	async export(url, token) {
		const response = await call(`${url}/_export`, token);
		if (!response.ok) {
			const body = (await response.json().catch(() => ({}))) as { error?: string };
			throw new HttpStatusError(`Source /_export failed: HTTP ${response.status} ${body.error ?? ""}`.trim(), response.status);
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
			throw new HttpStatusError(`Destination /_import failed: HTTP ${response.status} ${body.error ?? ""}`.trim(), response.status);
		}
		return (await response.json()) as ImportResult;
	},
	async health(url) {
		try {
			// Bounded, so one unreachable address cannot hold up the readiness wait.
			const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(10_000) });
			return response.ok;
		} catch {
			return false;
		}
	},
	async threads(url, token) {
		const response = await call(`${url}/threads`, token);
		if (!response.ok) return -1;
		const body = (await response.json()) as { threads?: unknown[] };
		return Array.isArray(body.threads) ? body.threads.length : -1;
	}
};

/** One target picked from a numbered list; a shell that cannot answer is told what to pass. */
async function pickTarget(
	targets: readonly Target[],
	question: string,
	flag: "--from" | "--to"
): Promise<Target> {
	if (!process.stdin.isTTY) {
		const first = targets[0]?.key ?? "cf";
		const second = targets[1]?.key ?? "gcp";
		fail(
			`${flag} is required: ${flag === "--from" ? "which target holds the agent" : "where to move it"}.\n` +
				`  Example: ownagent move my-agent --from ${first} --to ${second}\n` +
				`  Available: ${targets.map((target) => target.key).join(", ")}`
		);
	}
	console.log(`\n${question}`);
	for (const [index, target] of targets.entries()) {
		console.log(`\n  ${index + 1}) ${target.title} (${target.key})`);
		console.log(`     ${target.detail}`);
	}
	const answer = (await askText("\nNumber [1]: ")) || "1";
	const picked = targets[Number(answer) - 1];
	if (picked === undefined) fail(`Choose a number from 1 to ${targets.length}: ${answer}`);
	return picked;
}

/** The target the agent runs on now: `--from`, or one chosen from every target. */
async function fromTarget(targets: readonly Target[], values: Values): Promise<Target> {
	const given = values.from;
	const keys = targets.map((target) => target.key).join(" | ");
	if (given === true) fail(`--from needs a target: ${keys}`);
	if (typeof given === "string") {
		const found = targets.find((target) => target.key === given);
		if (found === undefined) fail(`--from must be one of ${keys}: ${given}`);
		return found;
	}
	return pickTarget(targets, "Which target holds this agent now?", "--from");
}

/** The target to move it to: `--to`, or one chosen from the targets other than the source. */
async function toTarget(targets: readonly Target[], values: Values, origin: Target): Promise<Target> {
	const given = values.to;
	const keys = targets.map((target) => target.key).join(" | ");
	if (given === true) fail(`--to needs a target: ${keys}`);
	if (typeof given === "string") {
		const found = targets.find((target) => target.key === given);
		if (found === undefined) fail(`--to must be one of ${keys}: ${given}`);
		if (found.key === origin.key) fail("--from and --to are the same target — there is nowhere to move.");
		return found;
	}
	return pickTarget(
		targets.filter((target) => target.key !== origin.key),
		`Where should ${origin.key} move it to?`,
		"--to"
	);
}

/** The tries `move` makes when the source's token was just replaced: a secret takes a moment to reach the edge. */
const MOVE_EXPORT_RETRY: Tries = { attempts: 6, delayMs: 2000 };

/**
 * How long a destination that was just created gets to answer `/health`: a new
 * Worker's `https://<name>.workers.dev` address can take a few seconds to reach
 * every edge.
 */
const MOVE_READY: Tries = { attempts: 30, delayMs: 1000 };

/**
 * How often `/_import` is retried right after `create`: `/health` may be answered
 * by one edge node while the next request still lands on another.
 */
const MOVE_IMPORT_RETRY: Tries = { attempts: 6, delayMs: 500 };

/** One pause between tries; no call at all when a test asks for none. */
function sleep(ms: number): Promise<void> {
	return ms > 0 ? new Promise((settle) => setTimeout(settle, ms)) : Promise.resolve();
}

/**
 * Waits for a destination that was just created to answer `/health`, which is
 * the one signal both this CLI and the agent agree on. The wait ends at the
 * first answer, so a destination that is already up costs one request.
 */
async function waitForHealth(
	calls: MoveTransport,
	url: string,
	tries: Tries
): Promise<{ answered: boolean; checks: number }> {
	const attempts = Math.max(1, tries.attempts);
	for (let check = 1; ; check++) {
		let answered = false;
		try {
			answered = await calls.health(url);
		} catch {
			answered = false;
		}
		if (answered) return { answered: true, checks: check };
		if (check >= attempts) return { answered: false, checks: check };
		console.log(
			`  no answer yet (${check}/${attempts}) — a new destination can take a few seconds to reach its edge; checking again in ${tries.delayMs / 1000}s`
		);
		await sleep(tries.delayMs);
	}
}

/** The answers that mean "not here yet" from a destination that was just created. */
const TRANSIENT_IMPORT_STATUSES = new Set([404, 502, 503, 504]);

/** Whether `/_import` is worth another try: an edge that has not caught up, or a connection that failed. */
function isTransientImport(error: unknown): boolean {
	return error instanceof HttpStatusError ? TRANSIENT_IMPORT_STATUSES.has(error.status) : true;
}

/**
 * `/_import`, retrying a destination that is still settling: a 404 or a refused
 * connection in the seconds after `create` says where it is not yet, not that
 * the move cannot happen.
 */
async function importSnapshot(
	calls: MoveTransport,
	url: string,
	token: string,
	snapshot: Snapshot,
	tries: Tries
): Promise<ImportResult> {
	const attempts = Math.max(1, tries.attempts);
	for (let attempt = 1; ; attempt++) {
		try {
			return await calls.import(url, token, snapshot);
		} catch (error) {
			if (attempt >= attempts || !isTransientImport(error)) throw error;
			const said = error instanceof HttpStatusError ? `HTTP ${error.status}` : "a network error";
			console.log(
				`  /_import answered ${said} — the destination may still be settling; retrying in ${tries.delayMs / 1000}s (${attempt}/${attempts - 1})`
			);
			await sleep(tries.delayMs);
		}
	}
}

/**
 * `/_export`, waiting out the moment a just-replaced `AUTH_TOKEN` takes to reach
 * the edge: only a 401 is retried, and only when `retry` is given.
 */
async function exportSnapshot(
	calls: MoveTransport,
	url: string,
	token: string,
	retry?: Tries
): Promise<Snapshot> {
	const attempts = retry === undefined ? 1 : Math.max(1, retry.attempts);
	for (let attempt = 1; ; attempt++) {
		try {
			return await calls.export(url, token);
		} catch (error) {
			const status = error instanceof HttpStatusError ? error.status : 0;
			if (status !== 401 || attempt >= attempts) throw error;
			const delay = retry?.delayMs ?? 0;
			console.log(
				`  /_export answered 401 — the new AUTH_TOKEN may not have reached the edge yet; retrying in ${delay / 1000}s (${attempt}/${attempts - 1})`
			);
			await sleep(delay);
		}
	}
}

/**
 * What `move` says when the destination exists but holds none of the memory:
 * the source still has all of it, so nothing was lost, and the empty
 * destination is the one thing that has to be cleaned up.
 */
function destinationLeftBehind(
	run: { name: string; destinationKey: string; token: string; originKey: string; replacedToken: boolean; sourceToken: string },
	reason: string
): void {
	console.error(`\n${reason}`);
	console.error(
		`  It was created on ${run.destinationKey}${run.token === "" ? " without an AUTH_TOKEN" : ` with this AUTH_TOKEN: ${run.token}`}`
	);
	console.error(`  The source (${run.originKey}) was left in place and still holds all of its memory.`);
	console.error(`  To remove the destination: ownagent delete ${run.name} --target ${run.destinationKey}`);
	if (run.replacedToken) console.error(`  The source Worker's AUTH_TOKEN is now the new one: ${run.sourceToken}`);
}

async function move(
	positionals: readonly string[],
	values: Values,
	targets: readonly Target[],
	calls: MoveTransport,
	timing: MoveTiming
): Promise<CommandResult> {
	const name = await nameOf("move", positionals);
	const origin = await fromTarget(targets, values);
	const destination = await toTarget(targets, values, origin);
	const dryRun = values["dry-run"] === true;
	let sourceToken = textOf(values, "token", "--token");
	const wantToken = sourceToken === "";

	console.log("\nMove plan");
	console.log(`  - Agent: ${name}`);
	console.log(`  - From: ${origin.key} → to: ${destination.key}`);
	console.log(
		"  - Order: source /_export → create destination (its own new AUTH_TOKEN) → wait for its /health → destination /_import → threads check → delete source"
	);
	console.log(
		`  - Source token: ${
			wantToken
				? `read from the ${origin.key} target and kept on the source${
						origin.key === "cf" ? " (a Worker secret cannot be read, so this run puts a new one on it and the source keeps that)" : ""
					}`
				: "given with --token and kept on the source"
		}`
	);
	console.log("  - Destination token: a new AUTH_TOKEN issued by the destination itself, printed below");

	if (dryRun) {
		console.log("\nDry run. Nothing was looked up, exported, created or deleted.");
		return { code: 0 };
	}

	console.log(`\nReading the agent's address from the ${origin.key} target…`);
	const found = await origin.locate(contextFor(origin, name, values, {}), { token: wantToken });
	const sourceUrl = found.url.replace(/\/+$/, "");
	if (wantToken) sourceToken = found.token;
	const replacedToken = found.replacedToken === true;
	if (sourceUrl === "") {
		fail(
			`The ${origin.key} target did not say where the agent answers, so nothing was exported.\n` +
				"  Check that the agent still runs there, or that its platform can describe it."
		);
	}
	if (sourceToken === "") {
		console.log("\nThe source runs without AUTH_TOKEN — /_export is called with none, and the destination still gets a new one.");
	}

	console.log(`\nExporting memory from the source: ${sourceUrl}/_export`);
	const snapshot = await exportSnapshot(calls, sourceUrl, sourceToken, replacedToken ? timing.exportRetry : undefined);
	console.log(
		`  conversations ${snapshot.conversations.length} · entries ${snapshot.entries.length} · documents ${snapshot.documents.length} · MCP ${snapshot.mcp.length}`
	);

	// The destination issues its own AUTH_TOKEN: moving an agent creates a new one
	// on a new platform, so nothing carries the source's secret across.
	const valuesForTarget: Values = { ...values };
	delete valuesForTarget.token;
	delete valuesForTarget.from;
	delete valuesForTarget.to;
	const keys = await providerKeys(valuesForTarget, {
		ask: false,
		google: destination.key === "gcp" ? "issue" : "skip",
		requireOne: destination.requiresKey
	});
	// A move carries conversations, not keys: the destination runs on what this
	// command's flags and environment gave it (or what it can issue itself).
	const providers = providerIdsFrom(keys, destination.builtIn);
	console.log(
		`\nCreating the destination with ${
			providers.length === 0 ? "the target's own default provider" : providers.map((id) => providerInfo(id).label).join(" · ")
		}…`
	);
	const created = await destination.deploy(contextFor(destination, name, valuesForTarget, keys));
	const destinationToken = created.token ?? "";
	if (destinationToken === "") {
		console.log("\nThe destination was created without an AUTH_TOKEN — anyone with its URL can use it.");
	}

	// A destination created a moment ago is not necessarily reachable yet — a new
	// Worker's address can take a few seconds to reach every edge — so the memory
	// waits for it instead of arriving as a 404.
	console.log(`\nWaiting for the destination to answer: ${created.url}/health`);
	const readiness = await waitForHealth(calls, created.url, timing.ready);
	const about = {
		name,
		destinationKey: destination.key,
		token: destinationToken,
		originKey: origin.key,
		replacedToken,
		sourceToken
	};
	if (!readiness.answered) {
		const waited = ((timing.ready.attempts - 1) * timing.ready.delayMs) / 1000;
		destinationLeftBehind(about, `The destination did not answer /health within ${waited}s: ${created.url}/health`);
		return { code: 1 };
	}
	if (readiness.checks > 1) {
		const took = ((readiness.checks - 1) * timing.ready.delayMs) / 1000;
		console.log(`  ready after ${took}s (${readiness.checks} checks)`);
	}

	console.log(`\nImporting memory into the destination: ${created.url}/_import`);
	let imported: ImportResult;
	try {
		imported = await importSnapshot(calls, created.url, destinationToken, snapshot, timing.importRetry);
	} catch (error) {
		const said = error instanceof Error ? error.message : String(error);
		destinationLeftBehind(about, `The destination refused to import the memory: ${said}`);
		return { code: 1 };
	}
	console.log(
		`  conversations ${imported.conversations} · entries ${imported.entries} · documents ${imported.documents} · MCP ${imported.mcp} (${imported.skipped} already present, untouched)`
	);

	const healthy = await calls.health(created.url);
	const threads = await calls.threads(created.url, destinationToken);
	const verified = healthy && (threads < 0 || threads >= snapshot.conversations.length);
	console.log(
		`\nCheck: /health ${healthy ? "responded" : "no response"} · /threads ${threads < 0 ? "unreadable" : `${threads}`} (source had ${snapshot.conversations.length} conversations) — ${verified ? "move complete" : "verification failed"}`
	);
	if (!verified) {
		if (replacedToken) console.log(`\nThe source Worker's AUTH_TOKEN is now the new one: ${sourceToken}`);
		fail(
			"The moved agent does not answer as much as the source. The source was left in place.\n" +
				`  Check: ${created.url}/health · ${created.url}/threads\n` +
				`  To delete the source: ownagent delete ${name} --target ${origin.key}`
		);
	}

	announce(name, destination, { url: created.url, token: destinationToken, generated: created.generated });

	console.log("\nDelete the source?");
	const answer =
		values.yes === true ||
		(process.stdin.isTTY && (await confirmNo(`Delete the source ${origin.key} (${sourceUrl})?`)));
	if (!answer) {
		console.log(`  The source was left in place. To delete it later: ownagent delete ${name} --target ${origin.key}`);
		if (replacedToken) {
			console.log(`  The source Worker's AUTH_TOKEN is now ${sourceToken} — anything that still calls the source needs it.`);
		}
		return { code: 0, url: created.url, token: destinationToken };
	}
	const originValues: Values = { ...values, yes: true };
	delete originValues.from;
	delete originValues.to;
	await origin.destroy(contextFor(origin, name, originValues, {}));
	return { code: 0, url: created.url, token: destinationToken };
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
	if (command === "list") return listAgents(targets, values);
	if (command === "upgrade") return upgrade(rest, values, targets);
	if (command === "delete" || command === "remove") return remove(rest, values, targets);
	if (command === "move")
		return move(rest, values, targets, calls, {
			exportRetry: options.moveRetry ?? MOVE_EXPORT_RETRY,
			ready: options.moveReady ?? MOVE_READY,
			importRetry: options.moveImportRetry ?? MOVE_IMPORT_RETRY
		});
	console.error(`\nUnknown command: ${command}`);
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
