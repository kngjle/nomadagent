/**
 * The pieces every command and every target shares, and the shape a target
 * has: the CLI knows what an agent is, a target knows where it runs.
 *
 * Node's own modules only — `ownagent` is run through `npx` out of someone else's
 * `node_modules`, so it installs nothing and writes nothing there.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { KEYED_PROVIDERS, PROVIDERS, providerInfo, type ModelInfo, type ProviderId } from "../agent/models.ts";

/** One flag's value: what it was given, or `true` when it was given alone. */
export type Flag = string | boolean;

/** Every flag of a command line, by name; a flag given twice is an array. */
export type Values = Record<string, Flag | Flag[]>;

/** What a command parsed from argv: flags by name, and the positionals. */
export interface Parsed {
	values: Values;
	positionals: string[];
}

/** An agent name: the service name (Worker, Cloud Run) and the head of its database. */
export const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Say why on stderr and stop; nothing was left changed. */
export function fail(message: string): never {
	console.error(`\n${message}`);
	process.exit(1);
}

/** 32 bytes of randomness as one token: what `AUTH_TOKEN` is made of. */
export function randomToken(): string {
	return randomBytes(32).toString("base64url");
}

/** A command run and its output streamed; `input` goes to stdin, never to argv. */
export interface RunResult {
	code: number;
	output: string;
}

/**
 * Run `command` in `cwd` (the directory the user ran `ownagent` in by default) and
 * pass its output through. `input` goes to standard input, so a secret value
 * stays out of the command line and the shell history.
 */
export function run(
	command: string,
	args: readonly string[],
	shown: string,
	input?: string,
	cwd: string = process.cwd()
): Promise<RunResult> {
	console.log(`\n$ ${shown}`);
	return new Promise((settle) => {
		const child = spawn(command, args, {
			cwd,
			env: { ...process.env, FORCE_COLOR: "0" },
			stdio: [input === undefined ? "inherit" : "pipe", "pipe", "pipe"]
		});
		let output = "";
		const write = (chunk: Buffer): void => {
			const text = chunk.toString();
			output += text;
			process.stdout.write(text);
		};
		child.stdout?.on("data", write);
		child.stderr?.on("data", write);
		child.on("error", (error) => settle({ code: 1, output: `${output}${error.message}` }));
		child.on("close", (code) => settle({ code: code ?? 1, output }));
		if (input !== undefined) child.stdin?.end(`${input}\n`);
	});
}

/**
 * `run`, but with the terminal itself attached — for a program that asks its own
 * questions (the gcloud installer asks where to install and whether to add
 * itself to the shell rc file). Nothing is collected; only the exit code is read.
 */
export function runInteractive(
	command: string,
	args: readonly string[],
	shown: string,
	cwd: string = process.cwd()
): Promise<RunResult> {
	console.log(`\n$ ${shown}`);
	return new Promise((settle) => {
		const child = spawn(command, args, {
			cwd,
			env: { ...process.env, FORCE_COLOR: "0" },
			stdio: "inherit"
		});
		child.on("error", (error) => settle({ code: 1, output: error.message }));
		child.on("close", (code) => settle({ code: code ?? 1, output: "" }));
	});
}

/**
 * `run`, but the output is collected instead of streamed (when a value is read
 * from it). `log` prints the `$ command` line first; a read that is part of a
 * larger one (`list`) keeps its output clean with `false`.
 */
export function capture(
	command: string,
	args: readonly string[],
	shown: string,
	cwd: string = process.cwd(),
	log = true
): Promise<RunResult> {
	if (log) console.log(`$ ${shown}`);
	return new Promise((settle) => {
		const child = spawn(command, args, {
			cwd,
			env: { ...process.env, FORCE_COLOR: "0" },
			stdio: ["ignore", "pipe", "pipe"]
		});
		let output = "";
		child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
		child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
		child.on("error", (error) => settle({ code: 1, output: error.message }));
		child.on("close", (code) => settle({ code: code ?? 0, output }));
	});
}

/** The temporary directories this run made, so none is left behind. */
const STAGES = new Set<string>();

/**
 * A temporary directory this run removes however it ends. `stage` builds its
 * deploy folders in one; `--ext` writes its generated entry and bundle in one.
 */
export function temporaryDir(prefix = "ownagent-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	STAGES.add(dir);
	return dir;
}

/**
 * A throwaway working directory holding only what one deploy uploads. A
 * package installed through `npx` sits inside someone's `node_modules`, so
 * every command that writes (`wrangler` leaves `.wrangler`, `gcloud` reads a
 * build context) runs against this copy and it is deleted afterwards.
 * `extra` adds generated files (`name → content`).
 */
export function stage(
	packageRoot: string,
	files: readonly string[],
	extra: Record<string, string> = {},
	prefix = "ownagent-"
): string {
	const dir = temporaryDir(prefix);
	for (const entry of files) {
		const from = resolve(packageRoot, entry);
		if (existsSync(from)) cpSync(from, resolve(dir, entry), { recursive: true });
	}
	for (const [name, content] of Object.entries(extra)) {
		const at = resolve(dir, name);
		mkdirSync(dirname(at), { recursive: true });
		writeFileSync(at, content);
	}
	return dir;
}

/** Delete every temporary directory this run made; one that will not go is left to the OS. */
export function cleanStages(): void {
	for (const dir of STAGES) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// A temporary directory — the OS clears it later.
		}
	}
	STAGES.clear();
}

/** This package's root: the bundle in `dist/` or the sources in `src/`. */
export function packageRootOf(start: string): string {
	let at = resolve(start);
	for (;;) {
		const manifest = resolve(at, "package.json");
		if (existsSync(manifest)) {
			try {
				if (JSON.parse(readFileSync(manifest, "utf8")).name === "ownagent") return at;
			} catch {
				// A broken package.json — keep walking up.
			}
		}
		const parent = dirname(at);
		if (parent === at) return resolve(start, "..");
		at = parent;
	}
}

/**
 * Make sure a prebuilt bundle is in `dist/`. An installed package always has
 * them (`files` carries `dist`); only a checkout where `npm run build` was
 * forgotten builds here.
 */
export async function ensureBundle(packageRoot: string, name: string): Promise<string> {
	const bundle = resolve(packageRoot, "dist", name);
	if (existsSync(bundle)) return bundle;
	const script = resolve(packageRoot, "scripts/build.mjs");
	if (!existsSync(script)) {
		fail(
			`The package has no bundle: dist/${name}\n` +
				`  ${packageRoot}\n` +
				"  Reinstall the package, or run `npm run build` in it."
		);
	}
	console.log(`\nBuilding the bundle: dist/${name}`);
	const built = await run(process.execPath, [script], "npm run build", undefined, packageRoot);
	if (built.code !== 0 || !existsSync(bundle)) fail("The bundle build failed. Check the output of `npm run build`.");
	return bundle;
}

/** `node_modules/.bin/<name>` above `dir`, or null when there is none. */
export function findBinary(dir: string, name: string): string | null {
	if (process.platform === "win32") return null;
	let at = resolve(dir);
	for (;;) {
		const candidate = resolve(at, "node_modules/.bin", name);
		if (existsSync(candidate)) return candidate;
		const parent = dirname(at);
		if (parent === at) return null;
		at = parent;
	}
}

/** One line from standard input; a non-interactive shell cannot answer, so it stops. */
export async function askText(question: string): Promise<string> {
	if (!process.stdin.isTTY) fail(`Input is required: ${question}`);
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return (await rl.question(question)).trim();
	} catch {
		// Ctrl+D (or a shell that closed the input) ends the questions instead of a stack trace.
		fail("Cancelled — no answer was given, so nothing was changed.");
	} finally {
		rl.close();
	}
}

/** A question whose default is "no". */
export async function confirmNo(question: string): Promise<boolean> {
	const answer = (await askText(`${question} [y/N]: `)).toLowerCase();
	return answer === "y" || answer === "yes";
}

/** A question whose default is "yes". */
export async function confirm(question: string): Promise<boolean> {
	const answer = (await askText(`${question} [Y/n]: `)).toLowerCase();
	return answer === "" || answer === "y" || answer === "yes";
}

/**
 * Whether to really delete: a dry run never does, `--yes` does without asking,
 * and otherwise the agent's name has to be typed again. A non-interactive
 * shell has nobody to ask, so it stops instead of guessing.
 */
export async function approveDestroy(name: string, values: Values): Promise<boolean> {
	if (values["dry-run"] === true) return false;
	if (values.yes === true) return true;
	if (!process.stdin.isTTY) {
		fail(
			"Refusing to delete in a non-interactive shell without --yes.\n" +
				"  Nobody can confirm, so nothing was deleted. Add --yes to delete."
		);
	}
	console.log("\nThis cannot be undone.");
	const answer = await askText(`Type the agent name to continue (${name}): `);
	if (answer !== name) fail(`The name does not match: ${JSON.stringify(answer)}\nNothing was deleted.`);
	return true;
}

/** `--prompt` or `--prompt-file`: the agent's own instructions, or `""`. */
export function promptText(values: Values): string {
	if (values.prompt !== undefined && values["prompt-file"] !== undefined) {
		fail("--prompt and --prompt-file cannot be used together.");
	}
	if (values["prompt-file"] !== undefined) {
		if (typeof values["prompt-file"] !== "string") fail("--prompt-file needs a path.");
		const path = resolve(process.cwd(), values["prompt-file"]);
		if (!existsSync(path)) fail(`Prompt file not found: ${path}`);
		const text = readFileSync(path, "utf8").trim();
		if (text === "") fail(`Prompt file is empty: ${path}`);
		return text;
	}
	if (values.prompt === undefined) return "";
	if (typeof values.prompt !== "string") fail("--prompt needs instructions.");
	return values.prompt.trim();
}

/**
 * The `AUTH_TOKEN` to deploy with. `--token` uses the owner's own, `--generate-token`
 * makes one, and neither (a fresh `create`) makes one too — an agent on a public
 * address is locked unless the owner said otherwise.
 */
export function tokenText(
	values: Values,
	fallback: "generate" | "none" = "generate"
): { token: string; generated: boolean } {
	if (values.token !== undefined && values["generate-token"] === true) {
		fail("--token and --generate-token cannot be used together.");
	}
	const given = values.token;
	if (given !== undefined) {
		if (typeof given !== "string" || given.trim() === "" || /\s/.test(given)) {
			fail("--token needs a value with no spaces or line breaks.");
		}
		return { token: given.trim(), generated: false };
	}
	if (values["generate-token"] === true) return { token: randomToken(), generated: true };
	if (fallback === "generate") return { token: randomToken(), generated: true };
	return { token: "", generated: false };
}

/**
 * `--ext`, repeatable: each value names a pi-durable extension — a package
 * (`@scope/ext`, `ext`) or a path to a module (`./my-ext.ts`). The values are
 * kept as given; a target resolves and bundles them.
 */
export function extensionSpecs(values: Values): string[] {
	const given = values.ext;
	if (given === undefined) return [];
	return (Array.isArray(given) ? given : [given]).map((value) => {
		if (typeof value !== "string" || value.trim() === "") fail("--ext needs a package or a path.");
		return value.trim();
	});
}

/**
 * `--model`, checked only for shape: any model id a deployment can resolve is
 * allowed — a listed one from any keyed provider, or a custom one.
 */
export function modelText(values: Values): string | undefined {
	const model = values.model;
	if (model === undefined) return undefined;
	if (typeof model !== "string" || model.trim() === "") fail("--model needs a model id.");
	const id = model.trim();
	if (/\s/.test(id)) fail(`Invalid model id: ${model}`);
	return id;
}

/**
 * The key each provider was given: `--gemini-key`, `--openai-key`,
 * `--anthropic-key` and `--openrouter-key` first, then the environment
 * (`GEMINI_API_KEY`, …), then — on a `create` — a question per provider. A key
 * the owner already has in the environment is used without asking.
 */
export type ProviderKeys = Partial<Record<ProviderId, string>>;

/** How `create` collects keys for one target. */
export interface KeyOptions {
	/** Ask on a terminal; `false` takes only what flags and the environment give. */
	ask: boolean;
	/**
	 * What an empty answer to the Google question means: `issue` when the target
	 * can make the key in its own project (`gcp`), `ask` for a plain server, and
	 * `skip` when nothing is needed before the provider menu (`cf`).
	 */
	google: "issue" | "ask" | "skip";
	/** Whether the deployment needs at least one key to have a model at all. */
	requireOne: boolean;
}

/** The message a run prints when a deployment would have no model to answer with. */
function noKeyMessage(): string {
	return (
		"No provider API key was given, so the agent would have nothing to answer with.\n" +
		`  Pass one of:  ${KEYED_PROVIDERS.map((provider) => `${provider.flag} <key>`).join("  ")}\n` +
		`  or set:       ${KEYED_PROVIDERS.map((provider) => provider.env).join("  ")}\n` +
		"  A Gemini key is free: https://aistudio.google.com/apikey"
	);
}

/** The keys this run deploys with, from flags, the environment, and — on a create — questions. */
export async function providerKeys(values: Values, options: KeyOptions): Promise<ProviderKeys> {
	const keys: ProviderKeys = {};
	for (const provider of KEYED_PROVIDERS) {
		const fromFlag = values[provider.flag.slice(2)];
		if (fromFlag !== undefined) {
			if (typeof fromFlag !== "string" || fromFlag.trim() === "") fail(`${provider.flag} needs a key.`);
			keys[provider.id] = fromFlag.trim();
			continue;
		}
		const fromEnv = (process.env[provider.env] ?? "").trim();
		if (fromEnv !== "") keys[provider.id] = fromEnv;
	}

	if (!options.ask || !process.stdin.isTTY) {
		if (options.requireOne && Object.keys(keys).length === 0) fail(noKeyMessage());
		return keys;
	}

	// Google first. On `gcp` an empty answer means "issue one in my project" — but
	// only when no other key is known: with one, there is nothing to issue.
	if (options.google !== "skip" && keys.google === undefined) {
		const issue = options.google === "issue" && Object.keys(keys).length === 0;
		const answer = await askText(
			issue
				? `Gemini API key — press enter to issue a new one in the same project (${providerInfo("google").keyUrl}): `
				: `Gemini API key (${providerInfo("google").keyUrl}), or press enter to skip: `
		);
		if (answer !== "") keys.google = answer;
	}

	// Then any other provider, one at a time, until the menu is declined.
	const declined = new Set<ProviderId>();
	for (;;) {
		const open = KEYED_PROVIDERS.filter(
			(provider) => keys[provider.id] === undefined && !declined.has(provider.id)
		);
		if (open.length === 0) break;
		const menu = open.map((provider, index) => `(${index + 1}) ${provider.label}`).join(" ");
		const answer = await askText(`\nAdd another provider key? ${menu} (0) no [0]: `);
		const index = answer === "" ? 0 : Number(answer);
		if (!Number.isInteger(index) || index < 0 || index > open.length) {
			console.log(`Choose 0 to ${open.length}.`);
			continue;
		}
		if (index === 0) break;
		const provider = open[index - 1] as (typeof open)[number];
		const key = await askText(`${provider.label} API key (${provider.keyUrl}), or press enter to skip: `);
		if (key !== "") keys[provider.id] = key;
		else declined.add(provider.id);
	}

	if (options.requireOne && Object.keys(keys).length === 0) fail(noKeyMessage());
	return keys;
}

/**
 * `--model`, else the model a new agent starts on: asked for by number from the
 * providers this run registered, or typed as any model id (a custom one
 * included). `""` when there is nothing to choose from.
 */
export async function chooseModel(
	values: Values,
	models: readonly ModelInfo[],
	ask: boolean
): Promise<string> {
	const given = modelText(values);
	if (given !== undefined) return given;
	if (models.length === 0) return "";
	if (!ask || !process.stdin.isTTY) return models[0]?.id ?? "";

	// A short list, not the whole catalog: each provider's head is what a default
	// is usually picked from, and any other id can be typed instead.
	console.log("\nDefault model");
	const numbered = new Map<number, ModelInfo>();
	for (const provider of PROVIDERS) {
		const group = models.filter((model) => model.provider === provider.id);
		if (group.length === 0) continue;
		console.log(`  ${provider.label}`);
		const shown = group.slice(0, provider.head);
		for (const model of shown) {
			numbered.set(numbered.size + 1, model);
			console.log(`    ${numbered.size}) ${model.label}  ${model.id}`);
		}
		if (group.length > shown.length) {
			console.log(
				`    … ${group.length - shown.length} more (type an id, e.g. ${provider.id}/<model-id>)`
			);
		}
	}
	const answer = await askText(`\nNumber [1], or type a model id: `);
	if (answer === "") return models[0]?.id ?? "";
	if (/^\d+$/.test(answer)) {
		const picked = numbered.get(Number(answer));
		if (picked === undefined) fail(`Choose a number from 1 to ${numbered.size}: ${answer}`);
		return picked.id;
	}
	// Anything else is a model id, a custom one included: the provider answers
	// for an id this build does not list, so a typo is the provider's to report.
	return answer;
}

/** `--port`: 1 to 65535. */
export function portOf(
	values: Values,
	fallback = 8787
): number {
	const raw = values.port;
	if (raw === undefined) return fallback;
	if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) fail(`Invalid --port: ${String(raw)}`);
	const port = Number(raw.trim());
	if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`Invalid --port: ${raw}`);
	return port;
}

/** One flag's value, which must be a string when present. */
export function textOf(
	values: Values,
	key: string,
	label: string
): string {
	const value = values[key];
	if (value === undefined) return "";
	if (typeof value !== "string") fail(`${label} needs a value.`);
	return value.trim();
}

/** What a target is handed to do its work. */
export interface TargetContext {
	/** The agent's name: its Worker, Cloud Run service, or directory on the server. */
	name: string;
	values: Values;
	dryRun: boolean;
	/** The directory `ownagent` was run in. */
	cwd: string;
	/** This package's root: the bundles in `dist/` are what a target uploads. */
	packageRoot: string;
	/** The provider API keys this run deploys with; a provider without one is not registered. */
	keys: ProviderKeys;
	run: typeof run;
	/** `run` with the terminal attached, for a program that asks its own questions. */
	runInteractive: typeof runInteractive;
	capture: typeof capture;
	fail: typeof fail;
	askText: typeof askText;
	confirm: typeof confirm;
	confirmNo: typeof confirmNo;
	approveDestroy: typeof approveDestroy;
	findBinary: typeof findBinary;
	promptText: typeof promptText;
	tokenText: typeof tokenText;
	modelText: typeof modelText;
	portOf: typeof portOf;
	textOf: typeof textOf;
	stage: typeof stage;
	ensureBundle: typeof ensureBundle;
}

/**
 * What `list` hands a target: the same tools a command hands it, with no
 * single agent to name — a list has none until the target answers.
 */
export type TargetListContext = Omit<TargetContext, "name">;

/** One agent a target found: its name, the address it answers at, and a word or two about it. */
export interface ListedAgent {
	/** Its Worker, Cloud Run service, or directory on the server. */
	name: string;
	/** Where it answers now. */
	url: string;
	/** What is worth saying about it — state, model, region — each a few words. */
	details: readonly string[];
}

/** What a target answered when asked what it holds. */
export interface TargetList {
	/** The agents it found, in the order it lists them. */
	agents: readonly ListedAgent[];
	/**
	 * Why this target could not be read at all: no login, no gcloud, an SSH
	 * host that does not answer. `list` prints it on the target's line and goes
	 * on to the next target; only a `--target` that names this one stops.
	 */
	skipped?: string;
}

/**
 * The package extensions a deployment was built with, as its target records
 * them — the `--ext` specifiers, so an upgrade with no `--ext` keeps them and
 * `ownagent ext` can show, add to and take from the list.
 */
export interface StoredExtensions {
	/** The specifiers in bundle order; `[]` when the deployment records none. */
	specs: readonly string[];
	/** Where the record was read, for the plan line ("the Worker's vars"). */
	from: string;
	/** Why it could not be read: `specs` is then empty because it is unknown, not because there are none. */
	error?: string;
}

/** An agent reached for its live state (`ext list`): where it answers, and why it could not be read. */
export interface AgentReach {
	/** Where it answers, or `""` when even that is unknown. */
	url: string;
	/** The `AUTH_TOKEN` it runs behind, or `""`. */
	token: string;
	/** Why the live state cannot be asked for; the caller prints it and goes on with the record. */
	error?: string;
}

/** What a `move` still needs from the target an agent already runs on. */
export interface SourceLookup {
	/** The agent's `AUTH_TOKEN` was left out and is to be found. */
	token: boolean;
}

/** An agent found on its own target: where it answers, and a token that opens it. */
export interface SourceFound {
	/** Where the agent answers — every target finds its own address. */
	url: string;
	/** The token that opens it, or `""` when this run was given one (or the agent has none). */
	token: string;
}

/** What a target says it did: where the agent answers, and the token it runs behind. */
export interface TargetResult {
	url: string;
	/** The token that locks the agent, when this run set one. */
	token?: string;
	/** Whether `token` was made by this run and has never been shown before. */
	generated?: boolean;
}

/**
 * One place an agent can run. The CLI hands a target the name and the options
 * and lets it deal with its platform; a target never decides what an agent is.
 */
export interface Target {
	/** `cf`, `gcp`, `server` — what `--target` takes. */
	key: string;
	title: string;
	detail: string;
	/** The providers this target runs with no key at all, such as Workers AI on cf. */
	builtIn: readonly ProviderId[];
	/** Whether `create` needs at least one provider key for this target. */
	requiresKey: boolean;
	/** Create the resources and put the agent on them. */
	deploy(ctx: TargetContext): Promise<TargetResult>;
	/** Replace the code, keeping conversations, settings and `AUTH_TOKEN`. */
	upgrade(ctx: TargetContext): Promise<TargetResult>;
	/** Delete the resources, and the agent's data with them. */
	destroy(ctx: TargetContext): Promise<void>;
	/**
	 * What this target holds now, without a local cache: the platform's own
	 * listing (`wrangler`/Cloudflare API, `gcloud`, the server's directories),
	 * narrowed to the agents this tool put there. A target that cannot be read
	 * says why in `skipped` instead of stopping the command.
	 */
	list?(ctx: TargetListContext): Promise<TargetList>;
	/**
	 * Find an agent that already runs here, for a `move`: where it answers, and
	 * — when `--token` was left out — the token that opens it, read where this
	 * target keeps it. The source is never changed: each target knows where its
	 * own agents live, so the address is always its own to find; one that cannot
	 * find it stops and says what to check.
	 */
	locate(ctx: TargetContext, want: SourceLookup): Promise<SourceFound>;
	/**
	 * The `--ext` specifiers this target's deployment records, read back from
	 * the platform itself (`wrangler` vars, Cloud Run's environment, the
	 * server's `agent.env`). This is what lets `upgrade` with no `--ext` keep
	 * them and `ownagent ext` change the list without naming it. A target that
	 * cannot read it says why in `error` instead of stopping the command.
	 */
	installedExtensions?(ctx: TargetContext): Promise<StoredExtensions>;
	/**
	 * Where an agent on this target answers and the token that opens it, for
	 * `ext list`, which asks the running agent for its switches. Never stops
	 * the command: an agent that cannot be reached says why in `error`.
	 */
	reach?(ctx: TargetContext): Promise<AgentReach>;
}
