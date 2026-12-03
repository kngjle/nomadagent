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
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { KEYED_PROVIDERS } from "../../agent/models.ts";
import { EXTENSIONS_VAR, bundleExtensions, carriedSpecs, extensionsValue, specsOfValue } from "../lib/extensions.ts";
import {
	fail,
	type AgentReach,
	type ProviderKeys,
	type SourceFound,
	type SourceLookup,
	type StoredExtensions,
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
	/** The `--ext` list as JSON text (`extensionsValue`); `""` clears the record. */
	extensions: string;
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
	// The list this bundle carries is the one the next upgrade reads back.
	if (input.extensions === "") env.delete(EXTENSIONS_VAR);
	else env.set(EXTENSIONS_VAR, input.extensions);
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

/** Whether a TCP connect to `127.0.0.1:port` is answered: another process already listens there. */
function inUseHere(port: number): Promise<boolean> {
	return new Promise((settle) => {
		const socket = createConnection({ host: "127.0.0.1", port });
		let answered = false;
		const answer = (open: boolean): void => {
			if (answered) return;
			answered = true;
			socket.destroy();
			settle(open);
		};
		socket.on("connect", () => answer(true));
		socket.on("error", () => answer(false));
		socket.setTimeout(1000, () => answer(false));
	});
}

/** How many ports a `create` with no `--port` tries: 8787 through 8806. */
const PORT_SPAN = 20;

/** Every port an `ss`/`netstat` listening-socket listing names (`0.0.0.0:8787`, `[::]:8787`, `*.8787`). */
function listeningPorts(listing: string): Set<number> {
	const ports = new Set<number>();
	for (const match of listing.matchAll(/[:.](\d+)(?=\s|$)/gm)) {
		const port = Number(match[1]);
		if (port >= 1 && port <= 65535) ports.add(port);
	}
	return ports;
}

/**
 * Which of the `span` ports from `first` another process already holds: on this
 * machine a loopback TCP connect answers for each, and on the `--host` machine
 * one listing of its listening sockets answers for all of them.
 */
async function takenPorts(ctx: TargetContext, first: number, span: number): Promise<Set<number>> {
	const candidates = Array.from({ length: span }, (_given, step) => first + step).filter((port) => port <= 65535);
	const host = hostOf(ctx);
	if (host === "") {
		const answers = await Promise.all(candidates.map(inUseHere));
		return new Set(candidates.filter((_port, index) => answers[index] === true));
	}
	const got = await ctx.capture("ssh", [host, "{ ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null; }"], `ssh ${host} ss -ltn`);
	const listening = listeningPorts(got.output);
	return new Set(candidates.filter((port) => listening.has(port)));
}

/**
 * The port to deploy on. `--port` names one and it is kept as given: a taken
 * port stops the deploy instead of quietly moving to another. Without it the
 * default 8787 and the 19 ports after it are tried in order, so an agent — or
 * anything else — already on 8787 does not keep a new one from starting.
 *
 * This runs before `agent.env` and `data/` are written: a port another process
 * holds would leave a directory that can never serve, and that process'
 * `/health` would answer for it.
 */
async function portFor(ctx: TargetContext, wanted: number, named: boolean): Promise<{ port: number; shifted: boolean }> {
	const span = named ? 1 : PORT_SPAN;
	const taken = await takenPorts(ctx, wanted, span);
	const last = Math.min(wanted + span - 1, 65535);
	let port = wanted;
	while (port <= last && taken.has(port)) port++;
	if (port > last) {
		const host = hostOf(ctx);
		const range = named ? String(wanted) : `${wanted}-${last}`;
		ctx.fail(
			(named
				? `Port ${wanted} is already in use. Stop the other process or pass --port <port>.\n`
				: `Ports ${wanted} to ${last} are all in use, so there is no port for ${ctx.name}.\n` +
					"  Pass --port <port> to use a port you know is free.\n") +
				"  Nothing was written and no process was started.\n" +
				`  To see what holds ${named ? "it" : "them"}: ${host === "" ? `lsof -nP -iTCP:${range} -sTCP:LISTEN` : `ssh ${host} ss -ltnp`}`
		);
	}
	return { port, shifted: port !== wanted };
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

/**
 * Whether `pid` is a running process. A process that exited but was never reaped
 * (`Z`) is not running: a machine whose init does not reap would otherwise see
 * its own crashed agent as alive.
 */
function stillRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return !stat.slice(stat.lastIndexOf(")") + 1).trim().startsWith("Z");
	} catch {
		// No `/proc` (macOS): the signal was answered, so it is running.
		return true;
	}
}

/** The pid in `dir/pid`, while that process is still there; `null` when it is gone or was never written. */
async function runningPid(ctx: TargetContext, dir: string): Promise<number | null> {
	const host = hostOf(ctx);
	if (host === "") {
		const path = join(dir, "pid");
		if (!existsSync(path)) return null;
		const pid = Number(readFileSync(path, "utf8").trim());
		if (!Number.isInteger(pid) || pid <= 0) return null;
		return stillRunning(pid) ? pid : null;
	}
	const got = await ctx.capture(
		"ssh",
		[host, `pid=$(cat ${quote(join(dir, "pid"))} 2>/dev/null) && [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && echo "$pid"`],
		`ssh ${host} cat ${dir}/pid`
	);
	if (got.code !== 0) return null;
	const pid = Number(got.output.trim());
	return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** The last lines of the agent's `ownagent.log` (as much as a failure message shows). */
async function logTail(ctx: TargetContext, dir: string): Promise<string> {
	const host = hostOf(ctx);
	let text = "";
	if (host === "") {
		const path = join(dir, "ownagent.log");
		if (existsSync(path)) text = readFileSync(path, "utf8");
	} else {
		const got = await ctx.capture(
			"ssh",
			[host, `tail -n 10 ${quote(join(dir, "ownagent.log"))} 2>/dev/null`],
			`ssh ${host} tail -n 10 ${dir}/ownagent.log`
		);
		if (got.code === 0) text = got.output;
	}
	return text
		.trimEnd()
		.split("\n")
		.filter((line) => line.trim() !== "")
		.slice(-10)
		.join("\n");
}

/** What came of starting the process: serving, gone, or still coming up without an answer. */
type StartState = "up" | "down" | "slow";

/**
 * Wait until the process this run started answers `GET /health`, watching its pid
 * at the same time. Another server on the same port answers `/health` just as
 * happily, so a pid that died on its way up — a port it could not take, a key it
 * could not use — ends the wait instead of passing it.
 */
async function waitForStart(ctx: TargetContext, dir: string, port: number): Promise<StartState> {
	for (let attempt = 0; attempt < 20; attempt++) {
		if ((await runningPid(ctx, dir)) === null) return "down";
		if (await healthy(ctx, port)) {
			// Something answered, but only the pid says whether it is this agent: a
			// process that cannot take the port is still alive for a moment while it dies.
			await new Promise((settle) => setTimeout(settle, 300));
			return (await runningPid(ctx, dir)) === null ? "down" : "up";
		}
		await new Promise((settle) => setTimeout(settle, 500));
	}
	return (await runningPid(ctx, dir)) === null ? "down" : "slow";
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

/** Both `create` and `upgrade` land here; `keepToken` is what tells them apart. */
async function install(ctx: TargetContext, keepToken: boolean): Promise<TargetResult> {
	if (process.platform === "win32") {
		fail("The server target supports Linux and macOS, or a remote host through --host. Use the cf target instead.");
	}
	const dir = agentDir(ctx);
	const host = hostOf(ctx);
	// `upgrade` replaces only the code of an agent that is already there, so its
	// `agent.env` is read before anything is planned: PORT, the model, the prompt,
	// the provider keys and AUTH_TOKEN are carried over, and only an option given
	// on this command line (--port, --model, --prompt/--prompt-file, a key flag,
	// --token) replaces one. Rewriting the file from this run's defaults would
	// reset a running agent's port, model, prompt, keys and token.
	const previous = keepToken ? await existingEnv(ctx, dir) : "";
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
	// A --port given here replaces the old one; without it an upgrade keeps the
	// port the agent already listens on, rather than resetting it to the default.
	const wanted = !portGiven && previous !== "" ? portOfEnv(previous, givenPort) : givenPort;
	// `upgrade` keeps the port it runs on, and a dry run writes nothing, so only a
	// new agent of a real run looks for the free port it will listen on: an
	// explicit --port is only checked, a default one may step up to 20 ports.
	const chosen = keepToken || ctx.dryRun ? { port: wanted, shifted: false } : await portFor(ctx, wanted, portGiven);
	const port = chosen.port;
	// `""` asks the runtime for the first model of the first registered provider:
	// this build has no fixed list, any catalog or custom id is allowed.
	const model = ctx.modelText(ctx.values) ?? "";
	const promptGiven = ctx.values.prompt !== undefined || ctx.values["prompt-file"] !== undefined;
	const prompt = promptGiven || previous === "" ? ctx.promptText(ctx.values) : envValue(previous, "SYSTEM_PROMPT");
	// Only a key this run was given replaces a stored one; on an upgrade the
	// Gemini key the agent already has stays unless a flag names another.
	const previousKey = envValue(previous, "GEMINI_API_KEY");
	const givenKeys: ProviderKeys = { ...ctx.keys };
	const givenKey = (givenKeys.google ?? "").trim();
	const geminiKey = givenKey !== "" || previous === "" ? givenKey : previousKey;
	let given = ctx.tokenText(ctx.values, keepToken ? "none" : "generate");
	const tokenGiven = ctx.values.token !== undefined || ctx.values["generate-token"] === true;
	if (keepToken && given.token === "") given = { token: tokenOf(previous), generated: false };
	const keys: ProviderKeys = { ...givenKeys };
	if (geminiKey !== "") keys.google = geminiKey;
	// An upgrade without --ext keeps the list the agent's agent.env records, so
	// the code it bundles and the record it writes stay in step.
	const extensions = carriedSpecs(ctx.values, specsOfValue(envValue(previous, EXTENSIONS_VAR)));
	const recordedExtensions = extensionsValue(extensions);
	const env = deploymentEnv({
		existing: previous,
		port,
		name: ctx.name,
		model,
		prompt,
		token: given.token,
		keys,
		extensions: recordedExtensions
	});
	const providers = KEYED_PROVIDERS.filter((provider) => (env.get(provider.env) ?? "") !== "").map(
		(provider) => `${provider.label} (${provider.env})`
	);

	console.log(keepToken ? "\nUpgrade plan" : "\nDeploy plan");
	console.log("  - Target: server (Node + SQLite)");
	console.log(`  - Location: ${host === "" ? "this machine" : host} ${dir}`);
	console.log(`  - URL: http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}/`);
	if (chosen.shifted) console.log(`  - Port: ${wanted} is already in use, so the first free one is taken: ${port}`);
	console.log(`  - Storage: ${dir}/data (SQLite — conversations and memory stay here)`);
	console.log(`  - Port: ${port}${mark(envValue(previous, "PORT"), String(port))}`);
	const storedModel = envValue(previous, "DEFAULT_MODEL");
	const modelLabel = model !== "" ? model : storedModel !== "" ? storedModel : "the first model of the first provider";
	console.log(`  - Default model: ${modelLabel}${mark(storedModel, modelLabel)}`);
	console.log(
		`  - Providers: ${providers.length === 0 ? "none yet (the agent exits until a key is set)" : providers.join(" · ")}`
	);
	console.log(
		`  - Extensions: ${
			extensions.length === 0
				? `none${ctx.values["no-ext"] === true ? " (--no-ext: the list is cleared)" : ""}`
				: `${extensions.join(", ")} (bundled into node-server.mjs)${
						ctx.values.ext === undefined ? ` — kept from ${EXTENSIONS_VAR} in agent.env` : ""
					}`
		}`
	);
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

	const bundle =
		extensions.length === 0
			? await ctx.ensureBundle(ctx.packageRoot, "node-server.mjs")
			: await bundleExtensions({
					packageRoot: ctx.packageRoot,
					specs: extensions,
					target: "node-server",
					cwd: ctx.cwd
				});
	const text = envText(env);
	if (host === "") writeLocal(ctx, dir, text, bundle);
	else await writeRemote(ctx, host, dir, text, bundle);

	const started = await shellOn(ctx, `cd ${dir} && nohup node node-server.mjs >> ownagent.log 2>&1 & echo $! > pid`);
	if (started.code !== 0) ctx.fail("Could not start the agent. Check the output above.");
	const state = await waitForStart(ctx, dir, port);
	if (state === "down") {
		// The process this run started is gone, so a `/health` that answered on the
		// port belongs to someone else and says nothing about this agent.
		const tail = await logTail(ctx, dir);
		const conflict = tail.includes("EADDRINUSE");
		ctx.fail(
			`The agent ${ctx.name} exited right after it started, so it is not running.\n` +
				(conflict ? `  Port ${port} was already in use (EADDRINUSE). Stop the other process or pass --port <port>.\n` : "") +
				(tail === ""
					? `  Log: ${host === "" ? `${dir}/ownagent.log` : `ssh ${host} tail -n 10 ${dir}/ownagent.log`} (empty)\n`
					: `  Log: ${host === "" ? `${dir}/ownagent.log` : `ssh ${host} tail -n 10 ${dir}/ownagent.log`} (last lines):\n${tail
							.split("\n")
							.map((line) => `    ${line}`)
							.join("\n")}\n`) +
				`  What holds the port: ${host === "" ? `lsof -nP -iTCP:${port} -sTCP:LISTEN` : `ssh ${host} ss -ltnp`}`
		);
	}
	console.log(`\n${keepToken ? "Upgraded" : "Deployed"}: ${ctx.name}`);
	console.log(`  - URL: http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}/`);
	console.log(`  - Check: ${state === "up" ? "GET /health responded" : "no response yet — check ownagent.log"}`);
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

/**
 * The `--ext` list this agent records: `PACKAGE_EXTENSIONS` in the `agent.env`
 * a deploy wrote in its directory, on this machine or over SSH.
 */
async function installedExtensions(ctx: TargetContext): Promise<StoredExtensions> {
	const dir = agentDir(ctx);
	const host = hostOf(ctx);
	const text = await envOf(ctx, dir);
	const at = host === "" ? dir : `${host}:${dir}`;
	const from = `agent.env in ${at} (${EXTENSIONS_VAR})`;
	if (text === "") return { specs: [], from, error: `no agent.env at ${at}` };
	return { specs: specsOfValue(envValue(text, EXTENSIONS_VAR)), from };
}

/** Where this agent answers and the token that opens it, without stopping when it cannot be read. */
async function reach(ctx: TargetContext): Promise<AgentReach> {
	const dir = agentDir(ctx);
	const host = hostOf(ctx);
	const text = await envOf(ctx, dir);
	const at = host === "" ? dir : `${host}:${dir}`;
	if (text === "") return { url: "", token: "", error: `no agent.env at ${at}` };
	const where = host === "" ? "127.0.0.1" : hostName(host);
	return { url: `http://${where}:${envValue(text, "PORT") || String(ctx.portOf(ctx.values))}`, token: tokenOf(text) };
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
	list,
	installedExtensions,
	reach
};
