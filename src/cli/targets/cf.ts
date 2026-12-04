/**
 * `cf`: Cloudflare Workers + Durable Objects.
 *
 * What goes up is one prebuilt bundle (`dist/cf-worker.mjs` — the Worker and
 * the `Agent` Durable Object, no install on the target) beside a generated
 * `wrangler.jsonc` that binds Workers AI, the object's SQLite, and the agent's
 * settings. The agent's conversations live in that object's SQLite, so
 * upgrading the bundle keeps them and deleting the Worker deletes them.
 *
 * `AUTH_TOKEN`, `AGENT_NAME`, `DEFAULT_MODEL` and `SYSTEM_PROMPT` ride as Worker
 * `vars` (plain environment bindings) in that `wrangler.jsonc`, so one
 * `wrangler deploy` sets them all. Unlike a secret, a var can be read back
 * through the Cloudflare API: `upgrade` keeps the ones it was not asked to
 * change, and `move` reads the source's `AUTH_TOKEN` instead of replacing it.
 * The provider API keys (`GEMINI_API_KEY`, `OPENAI_API_KEY`, …) stay **secrets**:
 * they are put over standard input, so no key is ever on the command line or in
 * `wrangler.jsonc`.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { KEYED_PROVIDERS, WORKERS_AI_MODELS } from "../../agent/models.ts";
import { EXTENSIONS_VAR, bundleExtensions, carriedSpecs, extensionsValue, specsOfValue } from "../lib/extensions.ts";
import {
	fail,
	type AgentReach,
	type ListedAgent,
	type SourceFound,
	type SourceLookup,
	type StoredExtensions,
	type Target,
	type TargetContext,
	type TargetList,
	type TargetListContext,
	type TargetResult
} from "../kit.ts";

/** The `wrangler` this package was built against, fetched through npx when it is not installed. */
const WRANGLER_SPEC = `wrangler@${wranglerVersion()}`;

/** The wrangler version named in this package's devDependencies, or `latest`. */
function wranglerVersion(): string {
	try {
		const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../package.json"), "utf8"));
		return manifest.devDependencies?.wrangler ?? "latest";
	} catch {
		return "latest";
	}
}

/** The agent's settings that ride as Worker `vars`, by name. */
type Vars = Record<string, string>;

/**
 * The Worker's own `wrangler.jsonc`. The migration tag is fixed (`v1`): the
 * Durable Object class and its SQLite storage are what a later `upgrade`
 * finds again, so the tag must never change for an existing agent. `vars` is
 * where the agent's settings are written; a Worker without any has no block.
 */
function wranglerConfig(name: string, vars: Vars = {}): string {
	const entries = Object.entries(vars);
	const varsBlock =
		entries.length === 0
			? ""
			: `\t"vars": {\n${entries.map(([key, value]) => `\t\t${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(",\n")}\n\t},\n`;
	return `{
	"name": ${JSON.stringify(name)},
	"main": "dist/cf-worker.mjs",
${varsBlock}	"compatibility_date": "2026-11-20",
	"compatibility_flags": ["nodejs_compat"],
	"ai": { "binding": "AI" },
	"durable_objects": {
		"bindings": [{ "name": "AGENT", "class_name": "Agent" }]
	},
	"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Agent"] }],
	"observability": { "enabled": true }
}
`;
}

/** `wrangler` next to this package when it is installed, else `npx wrangler@<version>`. */
function wranglerOf(ctx: TargetContext | TargetListContext): { command: string; prefix: string[]; shown: string } {
	const near = ctx.findBinary(ctx.packageRoot, "wrangler");
	if (near !== null) return { command: near, prefix: [], shown: "wrangler" };
	return { command: "npx", prefix: ["--yes", WRANGLER_SPEC], shown: "npx wrangler" };
}

/** The usual reasons a wrangler run fails, as one line each. */
function hint(output: string): void {
	const text = output.toLowerCase();
	if (/not authenticated|wrangler login|cloudflare_api_token|non-interactive environment|authentication|10000/.test(text)) {
		console.log("\nHint: wrangler needs a login. Run `npx wrangler login` or set CLOUDFLARE_API_TOKEN.");
	} else if (/enoent|command not found|not found: npx/.test(text)) {
		console.log("Hint: wrangler was not found. Check your network, or install it with `npm i -g wrangler`.");
	} else if (/does not exist|no worker found|worker .* not found|not found \(10090\)/.test(text)) {
		console.log("\nHint: no Worker with that name. Check the real name with `wrangler deployments list`.");
	} else if (/code: 10053|already in use/.test(text)) {
		console.log(
			"\nHint: a secret and a var cannot share a name. Delete the secret first\n" +
				"  (`npx wrangler secret delete AUTH_TOKEN --name <worker>`), or let `ownagent upgrade --generate-token` do it."
		);
	} else if (/code: 10007|already exists|duplicate/.test(text)) {
		console.log("\nHint: a Worker with that name already exists. Use `ownagent upgrade` to replace only its code, or pick another name.");
	} else if (/compatibility|bundle|esbuild/.test(text)) {
		console.log("\nHint: the bundle step failed. Check it first with `npm run build` and `wrangler deploy --dry-run`.");
	}
}

/** Everything both `create` and `upgrade` need staged for wrangler. */
async function prepare(
	ctx: TargetContext,
	vars: Vars,
	specs: readonly string[]
): Promise<{ dir: string; wrangler: ReturnType<typeof wranglerOf>; extensions: readonly string[] }> {
	const extensions = specs;
	const wrangler = wranglerOf(ctx);
	// `--ext`: one bundle carrying the extensions replaces the prebuilt Worker.
	// A dry run plans only, so it stages the config without building anything.
	if (extensions.length > 0 && !ctx.dryRun) {
		console.log(
			`\nBundling ${extensions.length} extension${extensions.length === 1 ? "" : "s"} into dist/cf-worker.mjs: ${extensions.join(", ")}`
		);
		const bundle = await bundleExtensions({
			packageRoot: ctx.packageRoot,
			specs: extensions,
			target: "cf-worker",
			cwd: ctx.cwd
		});
		const dir = ctx.stage(ctx.packageRoot, [], {
			"wrangler.jsonc": wranglerConfig(ctx.name, vars),
			"dist/cf-worker.mjs": readFileSync(bundle, "utf8")
		});
		return { dir, wrangler, extensions };
	}
	if (extensions.length === 0) await ctx.ensureBundle(ctx.packageRoot, "cf-worker.mjs");
	const dir = ctx.stage(ctx.packageRoot, extensions.length === 0 ? ["dist/cf-worker.mjs"] : [], {
		"wrangler.jsonc": wranglerConfig(ctx.name, vars)
	});
	// wrangler reads `main` from this copy, so the staged bundle keeps its path (`dist/cf-worker.mjs`).
	return { dir, wrangler, extensions };
}

/** The `Extensions:` line of a deploy or upgrade plan. */
function extensionLine(specs: readonly string[]): string {
	return specs.length === 0 ? "none" : `${specs.join(", ")} (bundled into dist/cf-worker.mjs)`;
}

/** Where a plan's extension list came from: given on this command line, kept, or cleared. */
function extensionSource(ctx: TargetContext, specs: readonly string[]): string {
	if (ctx.values["no-ext"] === true) return " (--no-ext: the extension list is cleared)";
	if (ctx.values.ext !== undefined) return " (given with --ext: it replaces the old list)";
	if (specs.length === 0) return " (none recorded on this Worker)";
	return ` (kept from the Worker's ${EXTENSIONS_VAR} var: an upgrade without --ext keeps them)`;
}

/** The `.workers.dev` URL wrangler printed, or the shape one would have. */
function urlOf(output: string, name: string): string {
	return (
		output.match(/https:\/\/[^\s"'<>]+\.workers\.dev[^\s"'<>]*/)?.[0] ??
		`https://${name}.<account-subdomain>.workers.dev`
	);
}

/** Whether a Worker with this name is already deployed: `deployments list` exits 0 when it is. */
async function workerPresent(
	ctx: TargetContext,
	wrangler: ReturnType<typeof wranglerOf>,
	dir: string
): Promise<{ present: boolean; unknown: string }> {
	const listed = await ctx.capture(
		wrangler.command,
		[...wrangler.prefix, "deployments", "list", "--name", ctx.name],
		`${wrangler.shown} deployments list --name ${ctx.name}`,
		dir
	);
	if (listed.code === 0) return { present: true, unknown: "" };
	if (/does not exist|not found|10090|10007|no deployments/i.test(listed.output)) return { present: false, unknown: "" };
	return { present: false, unknown: listed.output };
}

/** Wait for the deployed Worker to answer `GET /health`. */
async function waitForHealth(url: string): Promise<boolean> {
	if (url.includes("<")) return false;
	for (let attempt = 0; attempt < 12; attempt++) {
		try {
			const response = await fetch(`${url}/health`);
			if (response.ok) return true;
		} catch {
			// Not up yet.
		}
		await new Promise((settle) => setTimeout(settle, 2500));
	}
	return false;
}

/** Put one secret on the Worker over standard input; `false` when wrangler refused. */
async function putSecret(
	ctx: TargetContext,
	wrangler: ReturnType<typeof wranglerOf>,
	dir: string,
	key: string,
	value: string
): Promise<boolean> {
	const args = [...wrangler.prefix, "secret", "put", key, "--name", ctx.name];
	const put = await ctx.run(wrangler.command, args, `${wrangler.shown} secret put ${key} --name ${ctx.name}`, value, dir);
	return put.code === 0;
}

/** `putSecret`, stopping the run: a provider key that did not land must not look deployed. */
async function setKey(
	ctx: TargetContext,
	wrangler: ReturnType<typeof wranglerOf>,
	dir: string,
	key: string,
	value: string
): Promise<void> {
	if (await putSecret(ctx, wrangler, dir, key, value)) return;
	ctx.fail(
		`Failed to set ${key}.\n` +
			`  The Worker is already deployed. Retry: ${wrangler.shown} secret put ${key} --name ${ctx.name}`
	);
}

/** The providers this run was given a key for, in the order `--help` lists them. */
function keyedProviders(ctx: TargetContext): typeof KEYED_PROVIDERS {
	return KEYED_PROVIDERS.filter((provider) => (ctx.keys[provider.id] ?? "") !== "");
}

async function deploy(ctx: TargetContext): Promise<TargetResult> {
	const model = ctx.modelText(ctx.values);
	const prompt = ctx.promptText(ctx.values);
	const { token, generated } = ctx.tokenText(ctx.values);
	const keys = keyedProviders(ctx);
	const vars: Vars = { AGENT_NAME: ctx.name, AUTH_TOKEN: token };
	if (model !== undefined) vars.DEFAULT_MODEL = model;
	if (prompt !== "") vars.SYSTEM_PROMPT = prompt;
	// The build's own record of `--ext`, so a later upgrade keeps the extensions
	// and `GET /extensions` can name the specifier behind each one.
	const specs = carriedSpecs(ctx.values, []);
	const recorded = extensionsValue(specs);
	if (recorded !== "") vars[EXTENSIONS_VAR] = recorded;
	const { dir, wrangler, extensions } = await prepare(ctx, vars, specs);

	const args = [...wrangler.prefix, "deploy", "dist/cf-worker.mjs", "--name", ctx.name];
	const shown = `${wrangler.shown} deploy dist/cf-worker.mjs --name ${ctx.name}`;

	console.log("\nDeploy plan");
	console.log("  - Target: cf (Cloudflare Workers + Durable Objects)");
	console.log(`  - Worker: ${ctx.name}`);
	console.log("  - Storage: this Worker's Durable Object SQLite (conversations and memory stay here)");
	console.log(`  - Default model: ${model ?? `${WORKERS_AI_MODELS[0]?.id ?? "the first Workers AI model"} (runtime default)`}`);
	console.log(
		`  - Providers: Workers AI (built in)${keys.length === 0 ? "" : ` · ${keys.map((provider) => provider.label).join(" · ")}`}`
	);
	console.log(`  - Extensions: ${extensionLine(extensions)}${extensionSource(ctx, extensions)}`);
	console.log(
		`  - System prompt: ${prompt === "" ? "none (pi's default prompt)" : `${prompt.split("\n").length} lines · ${prompt.length} chars`}`
	);
	console.log(`  - Auth token: ${generated ? "generated" : `given (…${token.slice(-4)})`}`);
	console.log(`  - Vars: ${Object.keys(vars).join(" · ")} (written into wrangler.jsonc, one deploy sets them)`);
	console.log(`  - Work directory: ${dir} (removed afterwards)`);
	console.log("\nCommands to run");
	console.log(`  ${wrangler.shown} deployments list --name ${ctx.name}   (stops if the Worker already exists)`);
	console.log(`  ${shown}`);
	// Provider keys ride as secrets, never as vars: a secret is not on the command
	// line and not readable back, and the Worker only has to read it as a binding.
	for (const provider of keys) {
		console.log(`  ${wrangler.shown} secret put ${provider.env} --name ${ctx.name}   (value over stdin)`);
	}

	if (ctx.dryRun) {
		console.log("\nDry run. Nothing was deployed.");
		return { url: `https://${ctx.name}.<account-subdomain>.workers.dev`, token, generated };
	}

	// `create` stops on a Worker that is already there: deploying would replace the
	// code and the vars of a live agent. `upgrade` replaces only the code.
	const existing = await workerPresent(ctx, wrangler, dir);
	if (existing.present) {
		ctx.fail(
			`A Worker named ${ctx.name} already exists — it was not deployed and no var was replaced.\n` +
				"  To replace only its code, keeping the conversations, memory and AUTH_TOKEN:\n" +
				`    ownagent upgrade ${ctx.name} --target cf\n` +
				`  Or delete it first: ownagent delete ${ctx.name} --target cf\n` +
				"  Or pick another name: ownagent create <other-name> --target cf"
		);
	}
	if (existing.unknown !== "") {
		hint(existing.unknown);
		ctx.fail(
			`Could not check whether a Worker named ${ctx.name} already exists, so nothing was deployed.\n` +
				`  Check it yourself: ${wrangler.shown} deployments list --name ${ctx.name}\n` +
				"  If no Worker with that name is there, run the same create again."
		);
	}

	const deployed = await ctx.run(wrangler.command, args, shown, undefined, dir);
	if (deployed.code !== 0) {
		hint(deployed.output);
		ctx.fail("Deployment failed.");
	}

	for (const provider of keys) {
		await setKey(ctx, wrangler, dir, provider.env, ctx.keys[provider.id] ?? "");
	}

	const url = urlOf(deployed.output, ctx.name);
	console.log(`\nDeployed: ${ctx.name}`);
	console.log(`  - URL: ${url}`);
	console.log(`  - Check: ${(await waitForHealth(url)) ? "GET /health responded" : "no response yet — check again in a moment"}`);
	return { url, token, generated };
}

async function upgrade(ctx: TargetContext): Promise<TargetResult> {
	const model = ctx.modelText(ctx.values);
	const keys = keyedProviders(ctx);
	const prompt = ctx.promptText(ctx.values);
	// Only `--token`/`--generate-token` replace the token; an upgrade on its own keeps it.
	const { token } = ctx.tokenText(ctx.values, "none");
	const wrangler = wranglerOf(ctx);
	const read = await workerBindings(ctx, wrangler);

	if ("error" in read) {
		const detail = read.notFound
			? `No Worker named ${ctx.name} was found.`
			: `The Worker's settings could not be read: ${read.error}`;
		if (!ctx.dryRun) {
			ctx.fail(
				`${detail}\n` +
					"  Nothing was deployed: an upgrade writes the Worker's vars, and without reading them the\n" +
					"  token and the system prompt would be replaced.\n" +
					(read.notFound
						? `  To create it: ownagent create ${ctx.name} --target cf`
						: "  Check `npx wrangler login` (or set CLOUDFLARE_API_TOKEN) and try again.")
			);
		}
		console.log(`\nNote: ${detail} A real run stops here instead of replacing the Worker's vars.`);
	}

	const kept: Vars = "bindings" in read ? { ...read.bindings.vars } : {};
	const secretToken = "bindings" in read && read.bindings.secrets.includes("AUTH_TOKEN");
	const specs = carriedSpecs(ctx.values, specsOfValue(kept[EXTENSIONS_VAR] ?? ""));
	const vars: Vars = { ...kept, AGENT_NAME: ctx.name };
	if (model !== undefined) vars.DEFAULT_MODEL = model;
	if (prompt !== "") vars.SYSTEM_PROMPT = prompt;
	if (token !== "") vars.AUTH_TOKEN = token;
	// A secret keeps its name: a var cannot be written beside it, and its value
	// cannot be read, so it is left exactly as it is.
	else if (secretToken) delete vars.AUTH_TOKEN;
	// The list this deploy bundles is the one the next upgrade will read back.
	const recorded = extensionsValue(specs);
	if (recorded === "") delete vars[EXTENSIONS_VAR];
	else vars[EXTENSIONS_VAR] = recorded;
	const switching = secretToken && token !== "";
	const { dir, extensions } = await prepare(ctx, vars, specs);

	const args = [...wrangler.prefix, "deploy", "dist/cf-worker.mjs", "--name", ctx.name];
	const shown = `${wrangler.shown} deploy dist/cf-worker.mjs --name ${ctx.name}`;

	console.log("\nUpgrade plan");
	console.log("  - Target: cf (Cloudflare Workers + Durable Objects)");
	console.log(`  - Worker: ${ctx.name}`);
	console.log("  - Kept: conversations and memory in the Durable Object SQLite");
	console.log(
		`  - Kept vars: ${"bindings" in read ? Object.keys(kept).length === 0 ? "none yet" : Object.keys(kept).join(" · ") : "unknown (not readable)"}`
	);
	console.log(
		`  - Default model: ${model ?? (kept.DEFAULT_MODEL === undefined ? "unchanged (new conversations use the runtime default)" : `unchanged (${kept.DEFAULT_MODEL})`)}`
	);
	console.log(`  - System prompt: ${prompt !== "" ? "replaced" : kept.SYSTEM_PROMPT === undefined ? "unchanged (none set)" : "unchanged"}`);
	console.log(
		`  - AUTH_TOKEN: ${
			token !== ""
				? switching
					? "new value, moved from a secret into a var"
					: "new value (var)"
				: secretToken
					? "unchanged (still a secret on the Worker)"
					: kept.AUTH_TOKEN === undefined
						? "unchanged (none set)"
						: "unchanged (var)"
		}`
	);
	console.log(
		`  - Provider keys: ${keys.length === 0 ? "unchanged" : `set ${keys.map((provider) => provider.env).join(" · ")}`} (secrets stay on the Worker)`
	);
	console.log("  - Replaced: the Worker code (dist/cf-worker.mjs)");
	console.log(`  - Extensions: ${extensionLine(extensions)}${extensionSource(ctx, extensions)}`);
	console.log("\nCommands to run");
	console.log(`  ${shown}`);
	for (const provider of keys) {
		console.log(`  ${wrangler.shown} secret put ${provider.env} --name ${ctx.name}   (value over stdin)`);
	}
	if (switching) console.log("  DELETE /accounts/<id>/workers/scripts/" + ctx.name + "/secrets/AUTH_TOKEN   (only its name, not its value, comes off)");

	if (secretToken && token === "") {
		console.log(
			"\n  This Worker keeps AUTH_TOKEN as a secret, and a secret can never be read back, so it stays as it is.\n" +
				"  To move it into vars (what `ownagent move` reads), run:\n" +
				`    ownagent upgrade ${ctx.name} --target cf --generate-token\n` +
				"  or --token <the value this agent answers to>."
		);
	}
	if (switching) {
		console.log(
			"\n  A var cannot share its name with a secret, so the secret is deleted just before the deploy.\n" +
				"  For the few seconds the deploy takes, the Worker answers without a token (/health stays up)."
		);
	}

	if (ctx.dryRun) {
		console.log("\nDry run. Nothing was deployed and no secret was deleted.");
		return { url: `https://${ctx.name}.<account-subdomain>.workers.dev` };
	}

	if (switching) await deleteSecret(ctx, "AUTH_TOKEN");

	const deployed = await ctx.run(wrangler.command, args, shown, undefined, dir);
	if (deployed.code !== 0) {
		hint(deployed.output);
		if (switching) {
			// The secret is gone; put the new value back so the Worker is not left open.
			if (await putSecret(ctx, wrangler, dir, "AUTH_TOKEN", token)) console.log("\n  The AUTH_TOKEN secret was put back, so the Worker is still locked.");
			else
				console.log(
					`\n  WARNING: the AUTH_TOKEN secret is deleted and the deploy failed — the Worker answers without a token until you run:\n    ${wrangler.shown} secret put AUTH_TOKEN --name ${ctx.name}`
				);
		}
		if (/does not exist|not found|10090/.test(deployed.output)) {
			fail(`No Worker with that name: ${ctx.name}\n  To create it: ownagent create ${ctx.name} --target cf`);
		}
		ctx.fail("Upgrade failed.");
	}

	for (const provider of keys) {
		await setKey(ctx, wrangler, dir, provider.env, ctx.keys[provider.id] ?? "");
	}

	const url = urlOf(deployed.output, ctx.name);
	console.log(`\nUpgraded: ${ctx.name}`);
	console.log(`  - URL: ${url}`);
	if (switching) console.log("  - AUTH_TOKEN: now a var on the Worker (the secret was removed)");
	console.log(`  - Check: ${(await waitForHealth(url)) ? "GET /health responded" : "no response yet — check again in a moment"}`);
	return { url };
}

async function destroy(ctx: TargetContext): Promise<void> {
	const wrangler = wranglerOf(ctx);
	const args = [...wrangler.prefix, "delete", "--name", ctx.name, "--force"];
	// wrangler reads a config even to delete, so it runs against a staged copy.
	const dir = ctx.stage(ctx.packageRoot, [], { "wrangler.jsonc": wranglerConfig(ctx.name) });

	console.log("\nDelete plan");
	console.log("  - Target: cf (Cloudflare Workers + Durable Objects)");
	console.log(`  - Worker: ${ctx.name}`);
	console.log("  - The Durable Object SQLite conversations and memory, and the vars (AUTH_TOKEN, system prompt), go with it");
	console.log("\nCommands to run");
	console.log(`  ${wrangler.shown} ${args.join(" ")}`);

	if (!(await ctx.approveDestroy(ctx.name, ctx.values))) {
		console.log("\nDry run. Nothing was deleted.");
		return;
	}

	const deleted = await ctx.run(wrangler.command, args, `${wrangler.shown} ${args.join(" ")}`, undefined, dir);
	if (deleted.code !== 0) {
		hint(deleted.output);
		ctx.fail("Failed to delete the Worker.");
	}
	console.log(`\nDeleted: ${ctx.name}`);
	console.log(`  - Check: ${wrangler.shown} deployments list  (gone from the list means deleted)`);
}

/** The JSON an output starts at: a command may print a banner before it. */
function jsonOf(output: string): unknown {
	const start = output.indexOf("{");
	if (start === -1) return undefined;
	try {
		return JSON.parse(output.slice(start));
	} catch {
		return undefined;
	}
}

/** One string field of a TOML file, by key; `""` when it is not there. */
function tomlString(raw: string, key: string): string {
	const found = raw.match(new RegExp(`^\\s*${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`, "m"));
	return found?.[1] === undefined ? "" : found[1].replace(/\\(.)/g, "$1");
}

/**
 * Where `wrangler login` keeps its OAuth token. `wrangler` picks its directory
 * by OS: `$XDG_CONFIG_HOME/.wrangler` when set, else `~/.config/.wrangler` on
 * Linux, `~/Library/Preferences/.wrangler` on macOS and
 * `%APPDATA%/xdg.config/.wrangler` on Windows, with `~/.wrangler` kept for an
 * older install. The file is `<dir>/config/default.toml`; a current wrangler
 * may hold the credentials in the OS keychain instead (`default.enc`), and
 * then `wrangler auth token` is the way to them.
 */
function wranglerConfigFiles(): string[] {
	const home = homedir();
	const dirs: string[] = [];
	const xdg = (process.env.XDG_CONFIG_HOME ?? "").trim();
	if (xdg !== "") dirs.push(join(xdg, ".wrangler"));
	if (process.platform === "darwin") dirs.push(join(home, "Library", "Preferences", ".wrangler"));
	else if (process.platform === "win32") {
		const appData = (process.env.APPDATA ?? "").trim();
		if (appData !== "") dirs.push(join(appData, "xdg.config", ".wrangler"));
	} else dirs.push(join(home, ".config", ".wrangler"));
	dirs.push(join(home, ".wrangler"));
	return dirs.map((dir) => join(dir, "config", "default.toml"));
}

/** The OAuth token wrangler has on disk, when it has one that has not expired. */
function wranglerOAuthToken(): string {
	for (const path of wranglerConfigFiles()) {
		let raw: string;
		try {
			raw = readFileSync(path, "utf8");
		} catch {
			continue;
		}
		const token = tomlString(raw, "oauth_token");
		if (token === "") continue;
		const expiry = Date.parse(tomlString(raw, "expiration_time"));
		// An expired token is wrangler's to refresh (`wrangler auth token` does), not this run's to send.
		if (Number.isNaN(expiry) || expiry <= Date.now()) continue;
		return token;
	}
	return "";
}

/**
 * The headers the Cloudflare API takes: `CLOUDFLARE_API_TOKEN` when it is set,
 * else the login wrangler holds (`wrangler auth token --json`, which also
 * refreshes an expired OAuth token), else the OAuth token on disk. `null` when
 * there is none — every caller then stops and says what to do.
 */
async function authHeaders(
	ctx: TargetContext | TargetListContext,
	wrangler: ReturnType<typeof wranglerOf>
): Promise<Record<string, string> | null> {
	const envToken = (process.env.CLOUDFLARE_API_TOKEN ?? "").trim();
	if (envToken !== "") return { Authorization: `Bearer ${envToken}` };
	const shown = await ctx.capture(
		wrangler.command,
		[...wrangler.prefix, "auth", "token", "--json"],
		`${wrangler.shown} auth token --json`,
		undefined,
		false
	);
	if (shown.code === 0) {
		const auth = jsonOf(shown.output) as { token?: unknown; key?: unknown; email?: unknown } | undefined;
		if (typeof auth?.token === "string" && auth.token !== "") return { Authorization: `Bearer ${auth.token}` };
		if (typeof auth?.key === "string" && typeof auth.email === "string") {
			return { "X-Auth-Key": auth.key, "X-Auth-Email": auth.email };
		}
	}
	const local = wranglerOAuthToken();
	return local === "" ? null : { Authorization: `Bearer ${local}` };
}

/** One Cloudflare API call: `result` when it succeeded, the API's own message when it did not. */
interface CfAnswer {
	ok: boolean;
	status: number;
	result: unknown;
	message: string;
}

async function cfCall(headers: Record<string, string>, path: string, init: RequestInit = {}): Promise<CfAnswer> {
	try {
		const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
			...init,
			headers: { ...headers, ...((init.headers as Record<string, string> | undefined) ?? {}) }
		});
		const body = (await response.json().catch(() => ({}))) as { result?: unknown; errors?: { message?: unknown }[] };
		const message = Array.isArray(body.errors)
			? body.errors.map((error) => String(error?.message ?? "")).filter((line) => line !== "").join("; ")
			: "";
		return { ok: response.ok, status: response.status ?? 0, result: body.result, message };
	} catch (error) {
		return { ok: false, status: 0, result: undefined, message: error instanceof Error ? error.message : String(error) };
	}
}

/** The account the API calls go to: `CLOUDFLARE_ACCOUNT_ID`, else the one wrangler is logged in to. */
async function accountIdOf(
	ctx: TargetContext | TargetListContext,
	wrangler: ReturnType<typeof wranglerOf>,
	headers: Record<string, string>
): Promise<string> {
	const given = (process.env.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
	if (given !== "") return given;
	const shown = await ctx.capture(
		wrangler.command,
		[...wrangler.prefix, "whoami", "--json"],
		`${wrangler.shown} whoami --json`,
		undefined,
		false
	);
	if (shown.code === 0) {
		const info = jsonOf(shown.output) as { accounts?: { id?: unknown }[] } | undefined;
		const id = info?.accounts?.[0]?.id;
		if (typeof id === "string" && id !== "") return id;
	}
	// A login that cannot read the user still lists the accounts it may act on.
	const answer = await cfCall(headers, "/accounts");
	const list = Array.isArray(answer.result) ? (answer.result as { id?: unknown }[]) : [];
	const id = list[0]?.id;
	return typeof id === "string" ? id : "";
}

/** The account the API calls go to: the login, the id, and the workers.dev host it answers on. */
interface CfAccount {
	headers: Record<string, string>;
	id: string;
	/** `<subdomain>.workers.dev`, or `""` when the account has none. */
	host: string;
}

/**
 * The account behind this machine's Wrangler login: the headers the API takes
 * (`authHeaders`), the account id (`accountIdOf`), and the account's
 * `workers.dev` subdomain. `null` when there is no login or no account id, so
 * every caller stops and says what to do.
 */
async function accountOf(
	ctx: TargetContext | TargetListContext,
	wrangler: ReturnType<typeof wranglerOf>
): Promise<CfAccount | null> {
	const headers = await authHeaders(ctx, wrangler);
	if (headers === null) return null;
	const id = await accountIdOf(ctx, wrangler, headers);
	if (id === "") return null;
	const answer = await cfCall(headers, `/accounts/${id}/workers/subdomain`);
	const subdomain = (answer.result as { subdomain?: unknown } | undefined)?.subdomain;
	const name = typeof subdomain === "string" ? subdomain : "";
	return { headers, id, host: name === "" ? "" : name.endsWith(".workers.dev") ? name : `${name}.workers.dev` };
}

/** One binding of a Worker's settings, as the API gives it. */
interface Binding {
	name?: unknown;
	type?: unknown;
	class_name?: unknown;
	text?: unknown;
}

/** The `bindings` of a Worker's settings, or `[]`. */
function bindingsOf(settings: unknown): Binding[] {
	if (typeof settings !== "object" || settings === null) return [];
	const bindings = (settings as { bindings?: unknown }).bindings;
	return Array.isArray(bindings) ? (bindings as Binding[]) : [];
}

/** A Worker's own environment: the `vars` by value, the names of its secrets only. */
interface WorkerBindings {
	vars: Vars;
	secrets: string[];
}

/**
 * Read a deployed Worker's bindings. A `plain_text` binding comes back with its
 * value; a `secret_text` one only with its name (Cloudflare never returns a
 * secret's value). `error` means the API could not be asked at all — the caller
 * must not deploy over settings it could not read.
 */
async function workerBindings(
	ctx: TargetContext,
	wrangler: ReturnType<typeof wranglerOf>
): Promise<{ bindings: WorkerBindings } | { error: string; notFound: boolean }> {
	const headers = await authHeaders(ctx, wrangler);
	if (headers === null) return { error: "wrangler has no Cloudflare login to read it with", notFound: false };
	const accountId = await accountIdOf(ctx, wrangler, headers);
	if (accountId === "") return { error: "the Cloudflare account id could not be read", notFound: false };
	const answer = await cfCall(headers, `/accounts/${accountId}/workers/scripts/${ctx.name}/settings`);
	if (!answer.ok) {
		return {
			error: answer.message === "" ? `the API answered HTTP ${answer.status}` : answer.message,
			notFound: answer.status === 404
		};
	}
	const result = answer.result as { bindings?: unknown } | undefined;
	const vars: Vars = {};
	const secrets: string[] = [];
	for (const binding of bindingsOf(result)) {
		if (typeof binding?.name !== "string") continue;
		if (binding.type === "plain_text" && typeof binding.text === "string") vars[binding.name] = binding.text;
		else if (binding.type === "secret_text") secrets.push(binding.name);
	}
	return { bindings: { vars, secrets } };
}

/** Take the secret off the Worker so a var of the same name can take its place. */
async function deleteSecret(ctx: TargetContext, name: string): Promise<void> {
	const wrangler = wranglerOf(ctx);
	const headers = await authHeaders(ctx, wrangler);
	const accountId = headers === null ? "" : await accountIdOf(ctx, wrangler, headers);
	const answer =
		headers === null || accountId === ""
			? { ok: false, message: "wrangler has no Cloudflare login to delete it with" }
			: await cfCall(headers, `/accounts/${accountId}/workers/scripts/${ctx.name}/secrets/${name}?url_encoded=true`, {
					method: "DELETE"
				});
	if (!answer.ok) {
		ctx.fail(
			`Could not delete the old ${name} secret: ${answer.message}\n` +
				"  Nothing was deployed, and the secret is still on the Worker."
		);
	}
}

/**
 * The account's `workers.dev` subdomain, or `""`: `wrangler 4.166.0` has no
 * `subdomain` command, and neither `deployments list` nor `deployments status
 * --json` carries the Worker's URL, so this read-only API call is the stable way
 * to the address.
 */
async function workersDevSubdomain(ctx: TargetContext, wrangler: ReturnType<typeof wranglerOf>): Promise<string> {
	return (await accountOf(ctx, wrangler))?.host ?? "";
}

/**
 * Find the agent that already runs as this Worker. The address is the account's
 * `workers.dev` subdomain with the Worker's name in front; the `AUTH_TOKEN` is
 * read back from the Worker's vars, so the source keeps its own token. A Worker
 * that still keeps it as a secret cannot give it back — then only `--token` can.
 */
async function locate(ctx: TargetContext, want: SourceLookup): Promise<SourceFound> {
	const wrangler = wranglerOf(ctx);
	const subdomain = await workersDevSubdomain(ctx, wrangler);
	if (subdomain === "") {
		ctx.fail(
			"Could not find the Worker's address (the account's workers.dev subdomain).\n" +
				`  It is read through \`${wrangler.shown} auth token\` — check that wrangler is logged in\n` +
				"  (npx wrangler login) and that the account has a workers.dev subdomain,\n" +
				"  or name the account with CLOUDFLARE_ACCOUNT_ID."
		);
	}
	const host = subdomain.endsWith(".workers.dev") ? subdomain : `${subdomain}.workers.dev`;
	const url = `https://${ctx.name}.${host}`;
	if (!want.token) return { url, token: "" };

	const read = await workerBindings(ctx, wrangler);
	if ("error" in read) {
		ctx.fail(
			`Could not read the Worker's AUTH_TOKEN: ${read.error}\n` +
				"  Nothing was exported. Pass the source's token yourself:\n" +
				`    ownagent move ${ctx.name} --from cf --to <target> --token <AUTH_TOKEN>\n` +
				"  Check `npx wrangler login` (or set CLOUDFLARE_API_TOKEN) and try again."
		);
	}
	const token = read.bindings.vars.AUTH_TOKEN ?? "";
	if (token === "") {
		if (read.bindings.secrets.includes("AUTH_TOKEN")) {
			ctx.fail(
				"This Worker keeps AUTH_TOKEN as a secret, and a secret can never be read back.\n" +
					"  Nothing was exported. Pass the source's token yourself:\n" +
					`    ownagent move ${ctx.name} --from cf --to <target> --token <AUTH_TOKEN>\n` +
					"  Or move it into vars on the next upgrade, then it is read for you:\n" +
					`    ownagent upgrade ${ctx.name} --target cf --generate-token`
			);
		}
		console.log("  This Worker has no AUTH_TOKEN set, so /_export is called without one.");
	}
	return { url, token };
}

/**
 * Whether those bindings are this tool's agent: the `AGENT` Durable Object,
 * bound to class `Agent`. A Worker of the account's own (`assetry`, say) has no
 * such binding.
 */
function isAgent(bindings: readonly Binding[]): boolean {
	return bindings.some(
		(binding) => binding.type === "durable_object_namespace" && (binding.name === "AGENT" || binding.class_name === "Agent")
	);
}

/** A binding's plain-text value (what a var sets), or `""`. */
function varOf(bindings: readonly Binding[], name: string): string {
	const found = bindings.find((binding) => binding.name === name && typeof binding.text === "string");
	return typeof found?.text === "string" ? found.text : "";
}

/**
 * `list`: the account's Workers that hold this tool's agent — the ones whose
 * settings bind the `AGENT` Durable Object. Any other Worker is left out. The
 * address is the account's `workers.dev` subdomain with the Worker's name in
 * front; the model is the `DEFAULT_MODEL` the deploy set as a var.
 */
async function list(ctx: TargetListContext): Promise<TargetList> {
	const wrangler = wranglerOf(ctx);
	const account = await accountOf(ctx, wrangler);
	if (account === null) return { agents: [], skipped: "wrangler is not logged in (run `npx wrangler login`)" };
	if (account.host === "") return { agents: [], skipped: "the account has no workers.dev subdomain" };
	const scripts = (await cfCall(account.headers, `/accounts/${account.id}/workers/scripts`)).result;
	if (!Array.isArray(scripts)) return { agents: [], skipped: "the Cloudflare API did not return the Worker list" };
	const agents: ListedAgent[] = [];
	for (const script of scripts as { id?: unknown }[]) {
		const name = typeof script.id === "string" ? script.id : "";
		if (name === "") continue;
		const settings = (await cfCall(account.headers, `/accounts/${account.id}/workers/scripts/${encodeURIComponent(name)}/settings`))
			.result;
		const bindings = bindingsOf(settings);
		if (!isAgent(bindings)) continue;
		const model = varOf(bindings, "DEFAULT_MODEL");
		agents.push({
			name,
			url: `https://${name}.${account.host}`,
			details: model === "" ? ["Workers AI"] : ["Workers AI", `model ${model}`]
		});
	}
	return { agents };
}

/**
 * The `--ext` list this Worker was deployed with: the `PACKAGE_EXTENSIONS` var
 * `deploy` and `upgrade` write beside the token. It is read the same way an
 * upgrade reads the token, so a Worker the API cannot describe says why.
 */
async function installedExtensions(ctx: TargetContext): Promise<StoredExtensions> {
	const wrangler = wranglerOf(ctx);
	const read = await workerBindings(ctx, wrangler);
	const from = `the Worker's vars (${EXTENSIONS_VAR})`;
	if ("error" in read) {
		return {
			specs: [],
			from,
			error: read.notFound ? `no Worker named ${ctx.name} was found` : `the Worker's settings could not be read: ${read.error}`
		};
	}
	return { specs: specsOfValue(read.bindings.vars[EXTENSIONS_VAR] ?? ""), from };
}

/** Where this Worker answers and the token that opens it, without stopping when it cannot be read. */
async function reach(ctx: TargetContext): Promise<AgentReach> {
	const wrangler = wranglerOf(ctx);
	const subdomain = await workersDevSubdomain(ctx, wrangler);
	if (subdomain === "") return { url: "", token: "", error: "the account's workers.dev subdomain could not be read" };
	const host = subdomain.endsWith(".workers.dev") ? subdomain : `${subdomain}.workers.dev`;
	const url = `https://${ctx.name}.${host}`;
	const read = await workerBindings(ctx, wrangler);
	if ("error" in read) {
		return { url, token: "", error: read.notFound ? `no Worker named ${ctx.name} was found` : `the Worker's settings could not be read: ${read.error}` };
	}
	const token = read.bindings.vars.AUTH_TOKEN ?? "";
	if (read.bindings.secrets.includes("AUTH_TOKEN")) {
		return { url, token: "", error: `AUTH_TOKEN is a secret on this Worker, so it cannot be read back — pass --token to ask the agent for its switches` };
	}
	return { url, token };
}

export const cf: Target = {
	key: "cf",
	title: "Cloudflare Workers + Durable Objects",
	detail: "Starts right away on the free tier, no card needed. Conversations stay in the Worker's Durable Object SQLite.",
	builtIn: ["cloudflare-workers-ai"],
	requiresKey: false,
	deploy,
	upgrade,
	destroy,
	locate,
	list,
	installedExtensions,
	reach
};
