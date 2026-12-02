/**
 * `server`: any machine of the owner's — this laptop, a mini PC, a VPS — with
 * Node and a disk. The agent runs from the same bundle a container runs
 * (`dist/node-server.mjs`), keeps its conversations in SQLite under
 * `~/.ownagent/agents/<name>/data`, and is started in the background with a
 * pid file, so `upgrade` restarts it and `delete` stops it and removes the
 * directory.
 *
 * `--host user@host` does the same over SSH on another machine: the bundle and
 * the environment file are copied, the process starts there, and the health
 * check runs there.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { KEYED_PROVIDERS } from "../../agent/models.ts";
import {
	fail,
	type ProviderKeys,
	type SourceFound,
	type SourceLookup,
	type Target,
	type TargetContext,
	type TargetList,
	type TargetListContext,
	type TargetResult
} from "../kit.ts";

/** Where the agents sit: `--dir` (default `~/.ownagent`) + `/agents`. */
function agentsRoot(ctx: TargetContext | TargetListContext): string {
	const root = ctx.textOf(ctx.values, "dir", "--dir") || join(homedir(), ".ownagent");
	return join(root, "agents");
}
/** Where one agent's files live on its host. */
function agentDir(ctx: TargetContext): string {
	return join(agentsRoot(ctx), ctx.name);
}

/** The SSH destination, when the agent runs on another machine. */
function hostOf(ctx: TargetContext): string {
	return ctx.textOf(ctx.values, "host", "--host");
}

/** The machine part of `user@host`, for a URL. */
function hostName(host: string): string {
	const at = host.lastIndexOf("@");
	return at === -1 ? host : host.slice(at + 1);
}

/** `agent.env` in the shape the process reads it: one `KEY=value` per line, quoted. */
function envText(env: ReadonlyMap<string, string>): string {
	return `${[...env].map(([key, value]) => `${key}=${quote(value)}`).join("\n")}\n`;
}

/** Every `KEY=value` line of an `agent.env`; a line that is not one is dropped. */
function envPairs(text: string): Map<string, string> {
	const pairs = new Map<string, string>();
	for (const line of text.split("\n")) {
		const at = line.indexOf("=");
		if (at <= 0) continue;
		const key = line.slice(0, at).trim();
		if (!/^[A-Z0-9_]+$/.test(key)) continue;
		pairs.set(key, envValue(text, key));
	}
	return pairs;
}

/**
 * The environment to write: what the agent already had, with this run's values
 * over it. An upgrade keeps the port, the model, the prompt and every provider
 * key it was not asked to change; a create starts from the defaults.
 */
function deploymentEnv(input: {
	existing: string;
	port: number;
	name: string;
	/** `""` keeps the existing `DEFAULT_MODEL` (an upgrade) or the runtime's first model. */
	model: string;
	/** `""` keeps the existing prompt. */
	prompt: string;
	token: string;
	keys: ProviderKeys;
}): Map<string, string> {
	const env = envPairs(input.existing);
	for (const [key, value] of Object.entries({ STORAGE: "sqlite", HOST: "0.0.0.0", DATA_DIR: "./data" })) {
		if (!env.has(key)) env.set(key, value);
	}
	env.set("PORT", String(input.port));
	env.set("AGENT_NAME", input.name);
	env.set("AUTH_TOKEN", input.token);
	if (input.model !== "") env.set("DEFAULT_MODEL", input.model);
	if (input.prompt !== "") env.set("SYSTEM_PROMPT", input.prompt);
	// Only the keys this run names change; the ones already stored stay.
	for (const provider of KEYED_PROVIDERS) {
		const key = input.keys[provider.id];
		if (key !== undefined && key !== "") env.set(provider.env, key);
	}
	for (const [key, value] of [...env]) if (value === "") env.delete(key);
	return env;
}

/** One shell word. */
function quote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** One `KEY=value` of an `agent.env`, quoted by `quote()` or plain, or `""`. */
function envValue(text: string, key: string): string {
	const match = new RegExp(`^${key}='((?:[^']|'\\\\'')*)'$`, "m").exec(text);
	if (match?.[1] !== undefined) return match[1].replaceAll(`'\\''`, "'");
	const plain = new RegExp(`^${key}=(.+)$`, "m").exec(text);
	return plain?.[1]?.trim() ?? "";
}

/** The `AUTH_TOKEN` of an `agent.env`, or `""`. */
function tokenOf(text: string): string {
	return envValue(text, "AUTH_TOKEN");
}

/**
 * An agent's `agent.env` as text: on this machine, or over SSH on `--host`.
 * `""` when it cannot be read.
 */
async function envOf(ctx: TargetContext, dir: string): Promise<string> {
	const host = hostOf(ctx);
	if (host === "") {
		const path = join(dir, "agent.env");
		return existsSync(path) ? readFileSync(path, "utf8") : "";
	}
	const got = await ctx.capture(
		"ssh",
		[host, `cat ${quote(join(dir, "agent.env"))} 2>/dev/null`],
		`ssh ${host} cat agent.env`
	);
	return got.code === 0 ? got.output : "";
}

/** Wait for `GET /health` on a URL; `check` does the asking, so a remote one can run over SSH. */
async function waitForHealth(check: () => Promise<boolean>): Promise<boolean> {
	for (let attempt = 0; attempt < 20; attempt++) {
		if (await check()) return true;
		await new Promise((settle) => setTimeout(settle, 500));
	}
	return false;
}

/** Start the process in a directory and write its pid: the same command locally and over SSH. */
function startCommand(dir: string): string {
	return (
		`cd ${quote(dir)} && if [ -f pid ]; then kill "$(cat pid)" 2>/dev/null || true; sleep 0.2; fi; ` +
		`set -a; . ./agent.env; set +a; ` +
		`nohup node node-server.mjs >> ownagent.log 2>&1 & echo $! > pid`
	);
}

/** Write the bundle and `agent.env` into `dir` on this machine. */
function writeLocal(ctx: TargetContext, dir: string, env: string, bundle: string): void {
	mkdirSync(join(dir, "data"), { recursive: true });
	writeFileSync(join(dir, "node-server.mjs"), readFileSync(bundle));
	writeFileSync(join(dir, "agent.env"), env, { mode: 0o600 });
}

/** Copy the bundle and `agent.env` to `host:dir`. */
async function writeRemote(ctx: TargetContext, host: string, dir: string, env: string, bundle: string): Promise<void> {
	const made = await ctx.run("ssh", [host, `mkdir -p ${quote(join(dir, "data"))}`], `ssh ${host} mkdir -p ${dir}`);
	if (made.code !== 0) {
		ctx.fail("Could not create the directory on the remote server. Check the SSH connection and the path.");
	}
	const local = ctx.stage(ctx.packageRoot, [], { "agent.env": env }, "ownagent-env-");
	try {
		const copied = await ctx.run(
			"scp",
			["-q", bundle, join(local, "agent.env"), `${host}:${dir}/`],
			`scp ${basename(bundle)} agent.env ${host}:${dir}/`
		);
		if (copied.code !== 0) {
			ctx.fail("Could not copy the files to the remote server (scp). Check the SSH connection.");
		}
	} finally {
		rmSync(local, { recursive: true, force: true });
	}
	await ctx.run("ssh", [host, `chmod 600 ${quote(join(dir, "agent.env"))}`], `ssh ${host} chmod 600 agent.env`);
}

/**
 * Whether an agent already sits in `dir`: its `agent.env` or its `pid`, on this
 * machine or on the `--host` machine. `create` reads this to stay off an agent
 * that is already there.
 */
async function agentPresent(ctx: TargetContext, dir: string): Promise<boolean> {
	const host = hostOf(ctx);
	if (host === "") return existsSync(join(dir, "agent.env")) || existsSync(join(dir, "pid"));
	const found = await ctx.capture(
		"ssh",
		[host, `[ -e ${quote(join(dir, "agent.env"))} ] || [ -e ${quote(join(dir, "pid"))} ]`],
		`ssh ${host} test -e ${dir}/agent.env`
	);
	return found.code === 0;
}

/** Run a command line on the host: locally through `bash`, remotely through `ssh`. */
async function shellOn(ctx: TargetContext, shown: string): Promise<{ code: number; output: string }> {
	const host = hostOf(ctx);
	const line = startCommand(agentDir(ctx));
	if (host === "") return ctx.run("bash", ["-c", line], shown);
	return ctx.run("ssh", [host, line], `ssh ${host} ${shown}`);
}

/** Ask the process for `/health`: on this machine with fetch, on a remote one over SSH. */
async function healthy(ctx: TargetContext, port: number): Promise<boolean> {
	const host = hostOf(ctx);
	if (host === "") {
		try {
			const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
			return response.ok;
		} catch {
			return false;
		}
	}
	const got = await ctx.capture(
		"ssh",
		[host, `curl -fsS http://127.0.0.1:${port}/health`],
		`ssh ${host} curl http://127.0.0.1:${port}/health`
	);
	return got.code === 0 && got.output.includes('"ok":true');
}

/** An agent's `agent.env` as text; a dry run reads a local file, never a remote host. */
async function existingEnv(ctx: TargetContext, dir: string): Promise<string> {
	if (!ctx.dryRun) return envOf(ctx, dir);
	if (hostOf(ctx) !== "") return "";
	const path = join(dir, "agent.env");
	return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/** Both `create` and `upgrade` land here; `keep` is what tells them apart. */
async function install(ctx: TargetContext, keep: boolean): Promise<TargetResult> {
	if (process.platform === "win32") {
		fail("The server target supports Linux and macOS, or a remote host through --host. Use the cf target instead.");
	}
	const dir = agentDir(ctx);
	const host = hostOf(ctx);
	const existing = await existingEnv(ctx, dir);
	const stored = envPairs(existing);
	// An upgrade keeps the port the agent listens on unless --port names another;
	// a create starts from 8787.
	const port =
		keep && ctx.values.port === undefined && stored.get("PORT") !== undefined
			? Number(stored.get("PORT"))
			: ctx.portOf(ctx.values);
	const model = ctx.modelText(ctx.values) ?? "";
	const prompt = ctx.promptText(ctx.values);
	let given = ctx.tokenText(ctx.values, keep ? "none" : "generate");
	if (keep && given.token === "") given = { token: stored.get("AUTH_TOKEN") ?? "", generated: false };
	const env = deploymentEnv({
		existing,
		port,
		name: ctx.name,
		model,
		prompt,
		token: given.token,
		keys: ctx.keys
	});
	const storedModel = env.get("DEFAULT_MODEL") ?? "";
	const providers = KEYED_PROVIDERS.filter((provider) => (env.get(provider.env) ?? "") !== "").map(
		(provider) => `${provider.label} (${provider.env})`
	);

	console.log(keep ? "\nUpgrade plan" : "\nDeploy plan");
	console.log("  - Target: server (Node + SQLite)");
	console.log(`  - Location: ${host === "" ? "this machine" : host} ${dir}`);
	console.log(`  - URL: http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}/`);
	console.log(`  - Storage: ${dir}/data (SQLite — conversations and memory stay here)`);
	console.log(
		`  - Default model: ${model !== "" ? model : storedModel !== "" ? storedModel : "the first model of the first provider"}`
	);
	console.log(
		`  - Providers: ${providers.length === 0 ? "none yet (the agent exits until a key is set)" : providers.join(" · ")}`
	);
	console.log(
		`  - System prompt: ${
			prompt !== ""
				? `${prompt.split("\n").length} lines · ${prompt.length} chars`
				: env.get("SYSTEM_PROMPT") !== undefined
					? "unchanged"
					: "none (pi's default prompt)"
		}`
	);
	console.log(
		`  - Auth token: ${
			given.token === "" ? "none (anyone with the URL can use it)" : given.generated ? "generated" : `given (…${given.token.slice(-4)})`
		}`
	);

	// `create` stops on an agent that is already there: writing its `agent.env`
	// would replace the token and the prompt that agent runs with. Replacing only
	// the code is what `upgrade` is for. A dry run reads a local directory only.
	if (!keep) {
		const present = host === "" || !ctx.dryRun ? await agentPresent(ctx, dir) : false;
		if (present && !ctx.dryRun) {
			ctx.fail(
				`An agent named ${ctx.name} already exists at ${dir} (its agent.env or pid is there).\n` +
					"  Nothing was written and no process was started. To replace only its code, keeping the\n" +
					"  conversations, memory and AUTH_TOKEN:\n" +
					`    ownagent upgrade ${ctx.name} --target server\n` +
					`  Or delete it first: ownagent delete ${ctx.name} --target server\n` +
					"  Or pick another name: ownagent create <other-name> --target server"
			);
		}
		if (present) {
			console.log(
				`\nNote: ${dir} already holds an agent named ${ctx.name}. A real create stops there;\n` +
					`  \`ownagent upgrade ${ctx.name} --target server\` replaces only its code.`
			);
		}
	}

	if (ctx.dryRun) {
		console.log("\nDry run. No file was written and no process was started.");
		return { url: `http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}`, token: given.token, generated: given.generated };
	}

	if (given.token === "" && !keep) {
		// A server on the owner's own machine is reachable to whoever it is opened
		// to; without a token the API is open, so say so rather than lock it silently.
		console.log("\nNote: deploying without AUTH_TOKEN — anyone who can reach the port can use it. Lock it with `--token` or `--generate-token`.");
	}

	const bundle = await ctx.ensureBundle(ctx.packageRoot, "node-server.mjs");
	const text = envText(env);
	if (host === "") writeLocal(ctx, dir, text, bundle);
	else await writeRemote(ctx, host, dir, text, bundle);

	const started = await shellOn(ctx, `cd ${dir} && nohup node node-server.mjs >> ownagent.log 2>&1 & echo $! > pid`);
	if (started.code !== 0) ctx.fail("Could not start the agent. Check the output above.");
	const up = await waitForHealth(() => healthy(ctx, port));
	console.log(`\n${keep ? "Upgraded" : "Deployed"}: ${ctx.name}`);
	console.log(`  - URL: http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}/`);
	console.log(`  - Check: ${up ? "GET /health responded" : "no response yet — check ownagent.log"}`);
	console.log(`  - Log: ${host === "" ? `${dir}/ownagent.log` : `ssh ${host} tail -f ${dir}/ownagent.log`}`);
	if (given.token !== "") console.log(`  - API: curl -H "Authorization: Bearer <token>" http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}/threads`);
	return { url: `http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}`, token: given.token, generated: given.generated };
}

async function destroy(ctx: TargetContext): Promise<void> {
	const dir = agentDir(ctx);
	const host = hostOf(ctx);
	console.log("\nDelete plan");
	console.log("  - Target: server (Node + SQLite)");
	console.log(`  - Location: ${host === "" ? "this machine" : host} ${dir}`);
	console.log("  - Stops the process and deletes the SQLite conversations, memory and environment file (token included)");

	if (!(await ctx.approveDestroy(ctx.name, ctx.values))) {
		console.log("\nDry run. Nothing was deleted.");
		return;
	}

	if (host === "") {
		const pidPath = join(dir, "pid");
		if (existsSync(pidPath)) {
			const pid = Number(readFileSync(pidPath, "utf8").trim());
			if (Number.isInteger(pid) && pid > 0) {
				try {
					process.kill(pid, "SIGTERM");
				} catch {
					// It was already gone.
				}
			}
		}
		rmSync(dir, { recursive: true, force: true });
	} else {
		const stopped = await ctx.run(
			"ssh",
			[host, `cd ${quote(dir)} 2>/dev/null && { [ -f pid ] && kill "$(cat pid)" 2>/dev/null || true; }; rm -rf ${quote(dir)}`],
			`ssh ${host} rm -rf ${dir}`
		);
		if (stopped.code !== 0) ctx.fail("Could not delete on the remote server. Check the SSH connection.");
	}
	console.log(`\nDeleted: ${ctx.name}`);
}

/**
 * Find the agent that already runs in its directory: `PORT` and `AUTH_TOKEN`
 * are in the `agent.env` a deploy wrote there, on this machine or over SSH.
 */
async function locate(ctx: TargetContext, want: SourceLookup): Promise<SourceFound> {
	const dir = agentDir(ctx);
	const host = hostOf(ctx);
	const text = await envOf(ctx, dir);
	if (text === "") {
		ctx.fail(
			`No agent.env at ${host === "" ? dir : `${host}:${dir}`}, so the agent's URL could not be read.\n` +
				"  (If it was created with --dir or --host, give the same --dir or --host here.)"
		);
	}
	const port = envValue(text, "PORT") || String(ctx.portOf(ctx.values));
	return {
		url: `http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}`,
		token: want.token ? tokenOf(text) : ""
	};
}

/** One agent found under `agents/`: its directory, its `agent.env` text, and whether its process answers. */
interface Scanned {
	dir: string;
	env: string;
	running: boolean;
}

/** Whether the process a `pid` file names is still there: `kill -0` only asks. */
function pidAlive(pidPath: string): boolean {
	if (!existsSync(pidPath)) return false;
	const pid = Number(readFileSync(pidPath, "utf8").trim());
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// A process of another user answers EPERM: it is there, just not ours to signal.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * The scan a remote host runs: every `agents/<name>` holding an `agent.env`, its
 * text, and whether its pid answers — one SSH round trip for the whole list.
 */
function scanScript(root: string): string {
	return (
		`for dir in ${quote(root)}/*; do ` +
		`[ -f "$dir/agent.env" ] || continue; ` +
		`printf '@@agent %s\\n' "$dir"; ` +
		`cat "$dir/agent.env"; ` +
		`printf '@@pid '; ` +
		`if [ -f "$dir/pid" ] && kill -0 "$(cat "$dir/pid" 2>/dev/null)" 2>/dev/null; then echo running; else echo stopped; fi; ` +
		`done`
	);
}

/** What `scanScript` printed, back as agents. */
function scanned(text: string): Scanned[] {
	const found: Scanned[] = [];
	let current: Scanned | undefined;
	let env: string[] = [];
	const keep = (): void => {
		if (current === undefined) return;
		found.push({ ...current, env: env.join("\n") });
	};
	for (const line of text.split("\n")) {
		if (line.startsWith("@@agent ")) {
			keep();
			current = { dir: line.slice("@@agent ".length).trim(), env: "", running: false };
			env = [];
		} else if (line.startsWith("@@pid ") && current !== undefined) {
			current.running = line.slice("@@pid ".length).trim() === "running";
		} else if (current !== undefined) {
			env.push(line);
		}
	}
	keep();
	return found;
}

/** Every agent on this machine, or on `--host`: the directories that hold an `agent.env`, and their state. */
async function scan(ctx: TargetListContext): Promise<{ found: Scanned[]; problem?: string }> {
	const root = agentsRoot(ctx);
	const host = ctx.textOf(ctx.values, "host", "--host");
	if (host === "") {
		if (!existsSync(root)) return { found: [] };
		let entries;
		try {
			entries = readdirSync(root, { withFileTypes: true });
		} catch {
			return { found: [], problem: `${root} could not be read` };
		}
		const found: Scanned[] = [];
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const dir = join(root, entry.name);
			const envPath = join(dir, "agent.env");
			if (!existsSync(envPath)) continue;
			found.push({ dir, env: readFileSync(envPath, "utf8"), running: pidAlive(join(dir, "pid")) });
		}
		return { found: found.sort((one, two) => one.dir.localeCompare(two.dir)) };
	}
	const got = await ctx.capture("ssh", [host, scanScript(root)], `ssh ${host} scan ${root}`, undefined, false);
	if (got.code !== 0) return { found: [], problem: `ssh ${host} could not read ${root}` };
	return { found: scanned(got.output) };
}

/**
 * `list`: the agents under `agents/` — `--dir`, default `~/.ownagent` — on this
 * machine or on `--host`. Each `agent.env` gives the name, port and model; its
 * `pid` says whether the process still answers.
 */
async function list(ctx: TargetListContext): Promise<TargetList> {
	const host = ctx.textOf(ctx.values, "host", "--host");
	const all = await scan(ctx);
	if (all.problem !== undefined) return { agents: [], skipped: all.problem };
	const where = `http://${host === "" ? "127.0.0.1" : hostName(host)}`;
	const agents = all.found.map((entry) => {
		const port = envValue(entry.env, "PORT") || String(ctx.portOf(ctx.values));
		const model = envValue(entry.env, "DEFAULT_MODEL");
		return {
			name: envValue(entry.env, "AGENT_NAME") || basename(entry.dir),
			url: `${where}:${port}`,
			details: [entry.running ? "running" : "stopped", ...(model === "" ? [] : [`model ${model}`])]
		};
	});
	return { agents };
}

export const server: Target = {
	key: "server",
	title: "Your server (Node + SQLite)",
	detail: "Runs as a Node process on this machine or on a server given by --host. Conversations stay in that machine's SQLite file. The only cost is the server.",
	builtIn: [],
	requiresKey: true,
	deploy: (ctx) => install(ctx, false),
	upgrade: (ctx) => install(ctx, true),
	destroy,
	locate,
	list
};
