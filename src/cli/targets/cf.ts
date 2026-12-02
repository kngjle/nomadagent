/**
 * `cf`: Cloudflare Workers + Durable Objects.
 *
 * What goes up is one prebuilt bundle (`dist/cf-worker.mjs` — the Worker and
 * the `Agent` Durable Object, no install on the target) beside a generated
 * `wrangler.jsonc` that binds Workers AI and the object's SQLite. The agent's
 * conversations live in that object's SQLite, so upgrading the bundle keeps
 * them and deleting the Worker deletes them.
 *
 * `AUTH_TOKEN` and the system prompt go in as Worker secrets over standard
 * input, so neither reaches the command line.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { WORKERS_AI_MODELS } from "../../agent/models.ts";
import { bundleExtensions } from "../lib/extensions.ts";
import {
	fail,
	randomToken,
	type ListedAgent,
	type SourceFound,
	type SourceLookup,
	type Target,
	type TargetContext,
	type TargetList,
	type TargetListContext,
	type TargetResult
} from "../kit.ts";

/** The models Workers AI runs on the free plan; the first is the default. */
const MODELS = WORKERS_AI_MODELS.map((model) => model.id);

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

/**
 * The Worker's own `wrangler.jsonc`. The migration tag is fixed (`v1`): the
 * Durable Object class and its SQLite storage are what a later `upgrade`
 * finds again, so the tag must never change for an existing agent.
 */
function wranglerConfig(name: string): string {
	return `{
	"name": "${name}",
	"main": "dist/cf-worker.mjs",
	"compatibility_date": "2026-11-20",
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
	} else if (/code: 10007|already exists|duplicate/.test(text)) {
		console.log("\nHint: a Worker with that name already exists. Use `ownagent upgrade` to replace only its code, or pick another name.");
	} else if (/compatibility|bundle|esbuild/.test(text)) {
		console.log("\nHint: the bundle step failed. Check it first with `npm run build` and `wrangler deploy --dry-run`.");
	}
}

/** Everything both `create` and `upgrade` need staged for wrangler. */
async function prepare(
	ctx: TargetContext
): Promise<{ dir: string; wrangler: ReturnType<typeof wranglerOf>; extensions: readonly string[] }> {
	const extensions = ctx.extensionSpecs(ctx.values);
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
			"wrangler.jsonc": wranglerConfig(ctx.name),
			"dist/cf-worker.mjs": readFileSync(bundle, "utf8")
		});
		return { dir, wrangler, extensions };
	}
	if (extensions.length === 0) await ctx.ensureBundle(ctx.packageRoot, "cf-worker.mjs");
	const dir = ctx.stage(ctx.packageRoot, extensions.length === 0 ? ["dist/cf-worker.mjs"] : [], {
		"wrangler.jsonc": wranglerConfig(ctx.name)
	});
	// wrangler reads `main` from this copy, so the staged bundle keeps its path (`dist/cf-worker.mjs`).
	return { dir, wrangler, extensions };
}

/** The `Extensions:` line of a deploy or upgrade plan. */
function extensionLine(specs: readonly string[]): string {
	return specs.length === 0 ? "none" : `${specs.join(", ")} (bundled into dist/cf-worker.mjs)`;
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

/** Put one secret on the Worker over standard input. */
async function putSecret(
	ctx: TargetContext,
	wrangler: ReturnType<typeof wranglerOf>,
	dir: string,
	key: string,
	value: string
): Promise<void> {
	const args = [...wrangler.prefix, "secret", "put", key, "--name", ctx.name];
	const put = await ctx.run(wrangler.command, args, `${wrangler.shown} secret put ${key} --name ${ctx.name}`, value, dir);
	if (put.code !== 0) {
		hint(put.output);
		ctx.fail(
			`Failed to set ${key}.\n` +
				`  The Worker is already deployed. Retry: ${wrangler.shown} secret put ${key} --name ${ctx.name}`
		);
	}
}

async function deploy(ctx: TargetContext): Promise<TargetResult> {
	const model = ctx.modelText(ctx.values, MODELS);
	const prompt = ctx.promptText(ctx.values);
	const { token, generated } = ctx.tokenText(ctx.values);
	const { dir, wrangler, extensions } = await prepare(ctx);

	const args = [...wrangler.prefix, "deploy", "dist/cf-worker.mjs", "--name", ctx.name, "--var", `AGENT_NAME:${ctx.name}`];
	if (model !== undefined) args.push("--var", `DEFAULT_MODEL:${model}`);
	const shown = `${wrangler.shown} deploy dist/cf-worker.mjs --name ${ctx.name}`;

	console.log("\nDeploy plan");
	console.log("  - Target: cf (Cloudflare Workers + Durable Objects)");
	console.log(`  - Worker: ${ctx.name}`);
	console.log(`  - Storage: this Worker's Durable Object SQLite (conversations and memory stay here)`);
	console.log(`  - Default model: ${model ?? `${MODELS[0]} (runtime default)`}`);
	console.log(`  - Extensions: ${extensionLine(extensions)}`);
	console.log(
		`  - System prompt: ${prompt === "" ? "none (pi's default prompt)" : `${prompt.split("\n").length} lines · ${prompt.length} chars`}`
	);
	console.log(`  - Auth token: ${generated ? "generated" : `given (…${token.slice(-4)})`}`);
	console.log(`  - Work directory: ${dir} (removed afterwards)`);
	console.log("\nCommands to run");
	console.log(`  ${wrangler.shown} deployments list --name ${ctx.name}   (stops if the Worker already exists)`);
	console.log(`  ${shown}`);
	if (prompt !== "") console.log(`  ${wrangler.shown} secret put SYSTEM_PROMPT --name ${ctx.name}   (value over stdin)`);
	console.log(`  ${wrangler.shown} secret put AUTH_TOKEN --name ${ctx.name}   (value over stdin)`);

	if (ctx.dryRun) {
		console.log("\nDry run. Nothing was deployed and no secret was set.");
		return { url: `https://${ctx.name}.<account-subdomain>.workers.dev`, token, generated };
	}

	// `create` stops on a Worker that is already there: deploying would replace the
	// code and the secrets of a live agent. `upgrade` replaces only the code.
	const existing = await workerPresent(ctx, wrangler, dir);
	if (existing.present) {
		ctx.fail(
			`A Worker named ${ctx.name} already exists — it was not deployed and no secret was replaced.\n` +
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

	if (prompt !== "") await putSecret(ctx, wrangler, dir, "SYSTEM_PROMPT", prompt);
	await putSecret(ctx, wrangler, dir, "AUTH_TOKEN", token);

	const url = urlOf(deployed.output, ctx.name);
	console.log(`\nDeployed: ${ctx.name}`);
	console.log(`  - URL: ${url}`);
	console.log(`  - Check: ${(await waitForHealth(url)) ? "GET /health responded" : "no response yet — check again in a moment"}`);
	return { url, token, generated };
}

async function upgrade(ctx: TargetContext): Promise<TargetResult> {
	const model = ctx.modelText(ctx.values, MODELS);
	const { dir, wrangler, extensions } = await prepare(ctx);

	// Secrets stay on the Worker: they are not part of a deploy and are not touched here.
	const args = [...wrangler.prefix, "deploy", "dist/cf-worker.mjs", "--name", ctx.name, "--var", `AGENT_NAME:${ctx.name}`];
	if (model !== undefined) args.push("--var", `DEFAULT_MODEL:${model}`);
	const shown = `${wrangler.shown} deploy dist/cf-worker.mjs --name ${ctx.name}`;

	console.log("\nUpgrade plan");
	console.log("  - Target: cf (Cloudflare Workers + Durable Objects)");
	console.log(`  - Worker: ${ctx.name}`);
	console.log("  - Kept: conversations and memory in the Durable Object SQLite, AUTH_TOKEN, system prompt");
	console.log("  - Replaced: the Worker code (dist/cf-worker.mjs)");
	console.log(`  - Default model: ${model ?? "unchanged (new sessions use the runtime default)"}`);
	console.log(`  - Extensions: ${extensionLine(extensions)} (a later upgrade without --ext removes them)`);
	console.log("\nCommands to run");
	console.log(`  ${shown}`);

	if (ctx.dryRun) {
		console.log("\nDry run. Nothing was deployed.");
		return { url: `https://${ctx.name}.<account-subdomain>.workers.dev` };
	}

	const deployed = await ctx.run(wrangler.command, args, shown, undefined, dir);
	if (deployed.code !== 0) {
		hint(deployed.output);
		if (/does not exist|not found|10090/.test(deployed.output)) {
			fail(`No Worker with that name: ${ctx.name}\n  To create it: ownagent create ${ctx.name} --target cf`);
		}
		ctx.fail("Upgrade failed.");
	}

	const url = urlOf(deployed.output, ctx.name);
	console.log(`\nUpgraded: ${ctx.name}`);
	console.log(`  - URL: ${url}`);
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
	console.log("  - The Durable Object SQLite conversations and memory, and the secrets (AUTH_TOKEN, SYSTEM_PROMPT), go with it");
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

/** The Cloudflare API. */
const API = "https://api.cloudflare.com/client/v4";

/** One read-only Cloudflare API call's `result`, or `undefined` when it fails. */
async function cfApi(headers: Record<string, string>, path: string): Promise<unknown> {
	try {
		const response = await fetch(`${API}${path}`, { headers });
		if (!response.ok) return undefined;
		return ((await response.json()) as { result?: unknown }).result;
	} catch {
		return undefined;
	}
}

/** The account Wrangler is signed in to: the headers its API wants, its id, and its workers.dev host. */
interface CfAccount {
	headers: Record<string, string>;
	id: string;
	/** `<subdomain>.workers.dev`, or `""` when the account has none. */
	host: string;
}

/**
 * The account behind this machine's Wrangler login: `wrangler auth token` hands
 * over the credentials wrangler already keeps (`CLOUDFLARE_ACCOUNT_ID` picks
 * the account when there are several), and the Cloudflare API answers with the
 * account's `workers.dev` subdomain. `null` when there is no login.
 */
async function accountOf(
	ctx: TargetContext | TargetListContext,
	wrangler: ReturnType<typeof wranglerOf>
): Promise<CfAccount | null> {
	const shown = await ctx.capture(
		wrangler.command,
		[...wrangler.prefix, "auth", "token", "--json"],
		`${wrangler.shown} auth token --json`,
		undefined,
		false
	);
	if (shown.code !== 0) return null;
	const auth = jsonOf(shown.output) as { token?: unknown; key?: unknown; email?: unknown } | undefined;
	const headers: Record<string, string> = {};
	if (typeof auth?.token === "string" && auth.token !== "") headers.Authorization = `Bearer ${auth.token}`;
	else if (typeof auth?.key === "string" && typeof auth.email === "string") {
		headers["X-Auth-Key"] = auth.key;
		headers["X-Auth-Email"] = auth.email;
	} else return null;

	const accounts = await cfApi(headers, "/accounts");
	const list = Array.isArray(accounts) ? (accounts as { id?: unknown }[]) : [];
	const wanted = (process.env.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
	const account = list.find((entry) => entry.id === wanted) ?? list[0];
	if (typeof account?.id !== "string") return null;
	const subdomain = (await cfApi(headers, `/accounts/${account.id}/workers/subdomain`)) as { subdomain?: unknown } | undefined;
	const name = typeof subdomain?.subdomain === "string" ? subdomain.subdomain : "";
	return {
		headers,
		id: account.id,
		host: name === "" ? "" : name.endsWith(".workers.dev") ? name : `${name}.workers.dev`
	};
}

/**
 * The account's `workers.dev` subdomain, or `""`. `wrangler 4.166.0` has no
 * `subdomain` command, and neither `deployments list` nor `deployments status
 * --json` carries the Worker's URL, so this read-only API call is the stable
 * way to the address.
 */
async function workersDevSubdomain(
	ctx: TargetContext,
	wrangler: ReturnType<typeof wranglerOf>
): Promise<string> {
	return (await accountOf(ctx, wrangler))?.host ?? "";
}

/**
 * Find the agent that already runs as this Worker. The address is the account's
 * `workers.dev` subdomain with the Worker's name in front. The `AUTH_TOKEN`
 * cannot be read (a Worker secret is write-only), so unless `--token` gave it, a
 * new one is put on the source and reported — the source keeps running with it.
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
	let token = "";
	if (want.token) {
		// A Worker secret can be written but never read, so a fresh token is put on
		// the source and used for /_export. The source keeps it from now on.
		token = randomToken();
		const dir = ctx.stage(ctx.packageRoot, [], { "wrangler.jsonc": wranglerConfig(ctx.name) });
		await putSecret(ctx, wrangler, dir, "AUTH_TOKEN", token);
		console.log(
			"  A Worker secret can be written but never read, so this new token replaces the source's AUTH_TOKEN.\n" +
				`  Source AUTH_TOKEN: ${token}\n` +
				"  The source keeps it; the destination issues a new one of its own."
		);
	}
	return { url, token, replacedToken: want.token };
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

/** A binding's plain-text value (what `--var` sets), or `""`. */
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
	const scripts = await cfApi(account.headers, `/accounts/${account.id}/workers/scripts`);
	if (!Array.isArray(scripts)) return { agents: [], skipped: "the Cloudflare API did not return the Worker list" };
	const agents: ListedAgent[] = [];
	for (const script of scripts as { id?: unknown }[]) {
		const name = typeof script.id === "string" ? script.id : "";
		if (name === "") continue;
		const settings = await cfApi(account.headers, `/accounts/${account.id}/workers/scripts/${encodeURIComponent(name)}/settings`);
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

export const cf: Target = {
	key: "cf",
	title: "Cloudflare Workers + Durable Objects",
	detail: "Starts right away on the free tier, no card needed. Conversations stay in the Worker's Durable Object SQLite.",
	models: MODELS,
	needsKey: false,
	deploy,
	upgrade,
	destroy,
	locate,
	list
};
