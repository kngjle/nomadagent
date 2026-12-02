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
import { GEMINI_MODELS } from "../../agent/models.ts";
import {
	fail,
	type SourceFound,
	type SourceLookup,
	type Target,
	type TargetContext,
	type TargetList,
	type TargetListContext,
	type TargetResult
} from "../kit.ts";

/** The Gemini models a plain server runs; the first is the default. */
const MODELS = GEMINI_MODELS.map((model) => model.id);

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
function envText(input: {
	port: number;
	geminiKey: string;
	token: string;
	model: string;
	prompt: string;
	name: string;
}): string {
	const lines = [
		`STORAGE=sqlite`,
		`HOST=0.0.0.0`,
		`PORT=${input.port}`,
		`AGENT_NAME=${input.name}`,
		`DEFAULT_MODEL=${input.model}`,
		`DATA_DIR=./data`,
		`GEMINI_API_KEY=${quote(input.geminiKey)}`,
		`AUTH_TOKEN=${quote(input.token)}`
	];
	if (input.prompt !== "") lines.push(`SYSTEM_PROMPT=${quote(input.prompt)}`);
	return `${lines.join("\n")}\n`;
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

/** The `PORT` an `agent.env` carried, or `fallback` when it has none that a port can be. */
function portOfEnv(text: string, fallback: number): number {
	const raw = envValue(text, "PORT");
	if (!/^\d+$/.test(raw)) return fallback;
	const port = Number(raw);
	return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback;
}

/**
 * How the plan marks a value an upgrade carries over from the existing
 * `agent.env`: `" (kept)"` when it is the same, `" (updated)"` when this run
 * replaces it, and nothing when there was no such value before.
 */
function mark(previous: string, now: string): string {
	if (previous === "") return "";
	return previous === now ? " (kept)" : " (updated)";
}

/** The plan's `Auth token` value: where the token comes from, and whether it changed. */
function authLine(
	given: { token: string; generated: boolean },
	state: { keepToken: boolean; tokenGiven: boolean; previousToken: string }
): string {
	if (given.token === "") return "none (anyone with the URL can use it)";
	if (!state.keepToken) return given.generated ? "generated" : `given (…${given.token.slice(-4)})`;
	if (!state.tokenGiven) return `kept (…${given.token.slice(-4)})`;
	return `${given.generated ? "generated" : `given (…${given.token.slice(-4)})`}${mark(state.previousToken, given.token)}`;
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

/** Both `create` and `upgrade` land here; `keepToken` is what tells them apart. */
async function install(ctx: TargetContext, keepToken: boolean): Promise<TargetResult> {
	if (process.platform === "win32") {
		fail("The server target supports Linux and macOS, or a remote host through --host. Use the cf target instead.");
	}
	const dir = agentDir(ctx);
	const host = hostOf(ctx);

	// `upgrade` replaces only the code of an agent that is already there, so its
	// `agent.env` is read before anything is planned: PORT, the model, the prompt,
	// the Gemini key and AUTH_TOKEN are carried over, and only an option given on
	// this command line (--port, --model, --prompt/--prompt-file, --gemini-key,
	// --token) replaces one. Rewriting the file from this run's defaults would
	// reset a running agent's port, model, prompt, key and token.
	const previous = keepToken ? await envOf(ctx, dir) : "";
	if (keepToken && previous === "" && !ctx.dryRun) {
		const at = host === "" ? dir : `${host}:${dir}`;
		ctx.fail(
			`No agent named ${ctx.name} at ${at}.\n` +
				`  To create it: ownagent create ${ctx.name} --target server\n` +
				"  (If it was created with --dir or --host, give the same --dir or --host here.)"
		);
	}
	const portGiven = ctx.values.port !== undefined;
	const givenPort = ctx.portOf(ctx.values);
	const port = !portGiven && previous !== "" ? portOfEnv(previous, givenPort) : givenPort;
	const givenModel = ctx.modelText(ctx.values, MODELS);
	const model = givenModel ?? (envValue(previous, "DEFAULT_MODEL") || MODELS[0]);
	const promptGiven = ctx.values.prompt !== undefined || ctx.values["prompt-file"] !== undefined;
	const prompt = promptGiven || previous === "" ? ctx.promptText(ctx.values) : envValue(previous, "SYSTEM_PROMPT");
	const previousKey = envValue(previous, "GEMINI_API_KEY");
	const geminiKey = ctx.geminiKey !== "" || previous === "" ? ctx.geminiKey : previousKey;
	let given = ctx.tokenText(ctx.values, keepToken ? "none" : "generate");
	const tokenGiven = ctx.values.token !== undefined || ctx.values["generate-token"] === true;
	if (keepToken && given.token === "") given = { token: tokenOf(previous), generated: false };

	console.log(keepToken ? "\nUpgrade plan" : "\nDeploy plan");
	console.log("  - Target: server (Node + SQLite)");
	console.log(`  - Location: ${host === "" ? "this machine" : host} ${dir}`);
	console.log(`  - URL: http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}/`);
	console.log(`  - Storage: ${dir}/data (SQLite — conversations and memory stay here)`);
	console.log(`  - Port: ${port}${mark(envValue(previous, "PORT"), String(port))}`);
	console.log(`  - Default model: ${model}${mark(envValue(previous, "DEFAULT_MODEL"), model)}`);
	console.log(
		`  - System prompt: ${prompt === "" ? "none (pi's default prompt)" : `${prompt.split("\n").length} lines · ${prompt.length} chars`}` +
			mark(envValue(previous, "SYSTEM_PROMPT"), prompt)
	);
	if (keepToken) {
		console.log(
			`  - Gemini key: ${
				geminiKey === "" ? "none" : geminiKey === previousKey ? "kept" : "updated"
			}`
		);
	} else {
		console.log(`  - Gemini key: ${geminiKey === "" ? "none" : "given (--gemini-key or GEMINI_API_KEY)"}`);
	}
	console.log(`  - Auth token: ${authLine(given, { keepToken, tokenGiven, previousToken: tokenOf(previous) })}`);
	if (keepToken && previous === "" && ctx.dryRun) {
		console.log(`  - Note: no agent.env at ${dir} — a real upgrade stops there (ownagent create ${ctx.name} --target server)`);
	}

	// `create` stops on an agent that is already there: writing its `agent.env`
	// would replace the token and the prompt that agent runs with. Replacing only
	// the code is what `upgrade` is for. A dry run reads a local directory only.
	if (!keepToken) {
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

	if (given.token === "" && !keepToken) {
		// A server on the owner's own machine is reachable to whoever it is opened
		// to; without a token the API is open, so say so rather than lock it silently.
		console.log("\nNote: deploying without AUTH_TOKEN — anyone who can reach the port can use it. Lock it with `--token` or `--generate-token`.");
	}

	const bundle = await ctx.ensureBundle(ctx.packageRoot, "node-server.mjs");
	const env = envText({ port, geminiKey, token: given.token, model, prompt, name: ctx.name });
	if (host === "") writeLocal(ctx, dir, env, bundle);
	else await writeRemote(ctx, host, dir, env, bundle);

	const started = await shellOn(ctx, `cd ${dir} && nohup node node-server.mjs >> ownagent.log 2>&1 & echo $! > pid`);
	if (started.code !== 0) ctx.fail("Could not start the agent. Check the output above.");
	const up = await waitForHealth(() => healthy(ctx, port));
	console.log(`\n${keepToken ? "Upgraded" : "Deployed"}: ${ctx.name}`);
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
	models: MODELS,
	needsKey: true,
	deploy: (ctx) => install(ctx, false),
	upgrade: (ctx) => install(ctx, true),
	destroy,
	locate,
	list
};
