/**
 * `gcp`: Cloud Run + Firestore.
 *
 * One container runs `dist/node-server.mjs` (the same bundle a plain server
 * runs), and its conversations live in Firestore — this agent's own database,
 * `agent-<name>`, at its root. The database is created with the indexes the
 * Firestore storage reads by, and `delete` takes the database with the
 * service, so nothing of this agent is left in the project.
 *
 * `--max-instances=1` is not a cost choice: pi keeps one process writing a
 * storage at a time, so the agent runs as one instance.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEYED_PROVIDERS, type ProviderId } from "../../agent/models.ts";
import { EXTENSIONS_VAR, bundleExtensions, carriedSpecs, extensionsValue, specsOfValue } from "../lib/extensions.ts";
import {
	fail,
	type AgentReach,
	type ListedAgent,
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
import {
	FIRESTORE_INDEXES,
	type IndexResult,
	databaseIdError,
	databaseIdFor,
	deleteDatabase,
	ensureIndexes
} from "../lib/firestore-admin.ts";
import {
	DEFAULT_REGION,
	accessToken,
	ensureGcloud,
	ensureGcloudAuth,
	ensureGeminiKey,
	gcloudProblem,
	gcpHint,
	projectOr,
	resolveProject
} from "../lib/gcloud.ts";

/** Cloud Build reads this to decide what not to upload. */
const GCLOUDIGNORE = `# Left out of the Cloud Build upload — the image needs only dist/node-server.mjs, which the Dockerfile copies.
node_modules
.git
.gitignore
data
*.log
tmp
`;

/** The agent's own Firestore database, or stop: an unusable name cannot be deployed or deleted. */
function databaseOf(ctx: TargetContext): string {
	const database = databaseIdFor(ctx.name);
	const problem = databaseIdError(database);
	if (problem !== null) {
		ctx.fail(
			`Cannot use the Firestore database ${JSON.stringify(database)} for agent name ${JSON.stringify(ctx.name)}.\n` +
				`  Reason: ${problem}\n` +
				"  This target gives each agent its own database (agent-<name>).\n" +
				"  Rename the agent, or use --target cf or --target server."
		);
	}
	return database;
}

/** The `gcloud run deploy` environment, as YAML a container reads. Values are JSON strings, so a multi-line prompt survives. */
function envFileText(env: Record<string, string>): string {
	return `${Object.entries(env)
		.map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
		.join("\n")}\n`;
}

/** The variables whose value is a secret, so a plan shows `***` instead. */
const SECRET_VARS: ReadonlySet<string> = new Set(["AUTH_TOKEN", ...KEYED_PROVIDERS.map((provider) => provider.env)]);

/** `env` with every secret masked, for the plan a person reads. */
function masked(env: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(env).map(([key, value]) => [key, SECRET_VARS.has(key) ? "***" : value]));
}

/** The environment a fresh deployment runs with. */
function createEnv(input: {
	project: string;
	database: string;
	model: string;
	prompt: string;
	token: string;
	keys: ProviderKeys;
	name: string;
	/** The `--ext` list as JSON text (`extensionsValue`), or `""` when there are none. */
	extensions: string;
}): Record<string, string> {
	const env: Record<string, string> = {
		STORAGE: "firestore",
		FIRESTORE_PROJECT_ID: input.project,
		FIRESTORE_DATABASE: input.database,
		AUTH_TOKEN: input.token,
		AGENT_NAME: input.name
	};
	if (input.model !== "") env.DEFAULT_MODEL = input.model;
	if (input.prompt !== "") env.SYSTEM_PROMPT = input.prompt;
	for (const provider of KEYED_PROVIDERS) {
		const key = input.keys[provider.id];
		if (key !== undefined && key !== "") env[provider.env] = key;
	}
	if (input.extensions !== "") env[EXTENSIONS_VAR] = input.extensions;
	return env;
}

/** The provider keys this run was given, in `--help` order. */
function keyedProviders(ctx: TargetContext): readonly ProviderId[] {
	return KEYED_PROVIDERS.filter((provider) => (ctx.keys[provider.id] ?? "") !== "").map((provider) => provider.id);
}

/** The commands a create plans, in the order it runs them. */
function plannedSteps(input: { name: string; project: string; region: string; database: string }): string[] {
	const flag = ` --project=${input.project}`;
	const indexes = `https://firestore.googleapis.com/v1/projects/${input.project}/databases/${input.database}/collectionGroups/<collection>/indexes`;
	return [
		`gcloud run services describe ${input.name} --region=${input.region}${flag} --format=value(status.url)  (first: stops if the service already exists)`,
		`gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com firestore.googleapis.com${flag}`,
		`gcloud firestore databases create --database=${input.database} --location=${input.region} --type=firestore-native${flag}  (only when missing)`,
		`POST ${indexes}  (${FIRESTORE_INDEXES.length} × __name__ DESCENDING · ask for them, do not wait)`,
		`gcloud run deploy ${input.name} --source . --region=${input.region}${flag} --allow-unauthenticated --max-instances=1 --timeout=3600 --memory=512Mi --env-vars-file=<temp file>  (builds while the indexes build)`,
		`GET ${indexes}  (only the ones still building · wait until READY)`,
		`gcloud run services describe ${input.name} --region=${input.region}${flag} --format=value(status.url)`
	];
}

/** The `Extensions:` line of a deploy or upgrade plan. */
function extensionLine(specs: readonly string[]): string {
	return specs.length === 0 ? "none" : `${specs.join(", ")} (bundled into dist/node-server.mjs)`;
}

/** Where a plan's extension list came from: given on this command line, kept, or cleared. */
function extensionSource(ctx: TargetContext, specs: readonly string[]): string {
	if (ctx.values["no-ext"] === true) return " (--no-ext: the extension list is cleared)";
	if (ctx.values.ext !== undefined) return " (given with --ext: it replaces the old list)";
	if (specs.length === 0) return " (none recorded on this service)";
	return ` (kept from the service's ${EXTENSIONS_VAR} environment: an upgrade without --ext keeps them)`;
}

/**
 * A `--update-env-vars` that carries `value` whole: gcloud separates entries
 * with commas unless a delimiter is named (`^<char>^`), so one the JSON cannot
 * contain is chosen — a JSON list has commas in it whenever it has two entries.
 */
function envUpdateArg(name: string, value: string): string {
	for (const delimiter of [";", "|", "!", "#", "%", "&", "+"]) {
		if (!value.includes(delimiter)) return `--update-env-vars=^${delimiter}^${name}=${value}`;
	}
	return `--update-env-vars=${name}=${value.replace(/,/g, "\\,")}`;
}

/**
 * gcloud's wording when a Cloud Run API is off in the project: the API "has not
 * been used in project … before or it is disabled", "[run.googleapis.com] not
 * enabled on project", `SERVICE_DISABLED`, and so on.
 */
const API_NOT_ENABLED = /not enabled|has not been used in project|service_disabled|is disabled/i;

/**
 * Whether a Cloud Run service with this name is already there. `describe` exits 0
 * when it is; anything else is either "no such service" or a real error, which
 * `create` must not turn into a deploy. A disabled Cloud Run API also means no
 * service with this name can be there, so `create` goes on to enable the APIs —
 * its next step — instead of stopping on a check that cannot answer yet.
 */
async function servicePresent(
	ctx: TargetContext,
	input: { project: string; region: string }
): Promise<{ present: boolean; unknown: string }> {
	const projectArgs = input.project === "" ? [] : [`--project=${input.project}`];
	const described = await ctx.capture(
		"gcloud",
		[
			"run",
			"services",
			"describe",
			ctx.name,
			`--region=${input.region}`,
			...projectArgs,
			"--format=value(status.url)"
		],
		`gcloud run services describe ${ctx.name} --region=${input.region}${input.project === "" ? "" : ` --project=${input.project}`} --format=value(status.url)`
	);
	if (described.code === 0) return { present: true, unknown: "" };
	if (/could not be found|cannot find|not found|not_found|does not exist/i.test(described.output)) return { present: false, unknown: "" };
	if (API_NOT_ENABLED.test(described.output)) return { present: false, unknown: "" };
	return { present: false, unknown: described.output };
}

/** Wait for a service that just came up to answer `GET /health`. */
async function waitForHealth(url: string): Promise<boolean> {
	for (let attempt = 0; attempt < 20; attempt++) {
		try {
			const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5000) });
			if (response.ok) return true;
		} catch {
			// Not listening yet.
		}
		await new Promise((settle) => setTimeout(settle, 3000));
	}
	return false;
}

/** Create the API services and the agent's database, and ask for its indexes; report each. */
async function prepareProject(
	ctx: TargetContext,
	input: { project: string; region: string; database: string }
): Promise<IndexResult> {
	const gcloud = ctx.run;
	const services = await gcloud(
		"gcloud",
		[
			"services",
			"enable",
			"run.googleapis.com",
			"cloudbuild.googleapis.com",
			"artifactregistry.googleapis.com",
			"firestore.googleapis.com",
			`--project=${input.project}`
		],
		`gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com firestore.googleapis.com --project=${input.project}`
	);
	if (services.code !== 0) {
		gcpHint(services.output);
		ctx.fail("Failed to enable the APIs.");
	}

	console.log(`\nChecking the Firestore database ${input.database}…`);
	const described = await ctx.capture(
		"gcloud",
		["firestore", "databases", "describe", `--database=${input.database}`, `--project=${input.project}`],
		`gcloud firestore databases describe --database=${input.database} --project=${input.project}`
	);
	if (described.code === 0) {
		console.log(`Using the existing ${input.database} database.`);
	} else {
		const created = await gcloud(
			"gcloud",
			[
				"firestore",
				"databases",
				"create",
				`--database=${input.database}`,
				`--location=${input.region}`,
				"--type=firestore-native",
				`--project=${input.project}`
			],
			`gcloud firestore databases create --database=${input.database} --location=${input.region} --project=${input.project}`
		);
		if (created.code !== 0) {
			gcpHint(created.output);
			ctx.fail(`Could not create the Firestore database ${input.database}.`);
		}
		console.log(`Created the ${input.database} database (${input.region}, FIRESTORE_NATIVE).`);
	}

	// Ask for the indexes and go straight on to the deploy: building them takes a
	// few minutes, and the Cloud Run build takes about as long, so the two run in
	// the same time. `finishIndexes` looks at what is left once the deploy is done.
	console.log(`\nRequesting the Firestore indexes… (__name__ descending in ${input.database})`);
	const indexes = await ensureIndexes({
		project: input.project,
		database: input.database,
		token: await accessToken(ctx),
		log: (line) => console.log(line),
		waitMs: 0
	});
	if (indexes.created.length > 0) {
		console.log(`  ${indexes.created.length} new indexes — building while the Cloud Run build runs`);
	}
	if (indexes.kept.length > 0) console.log(`  ${indexes.kept.length} indexes already present — skipped`);
	reportIndexFailures({ project: input.project, database: input.database, failed: indexes.failed });
	return indexes;
}

/** Which indexes could not be made, and where to make them by hand. */
function reportIndexFailures(input: {
	project: string;
	database: string;
	failed: { collection: string; reason: string }[];
}): void {
	if (input.failed.length === 0) return;
	console.log("  Indexes that could not be created:");
	for (const { collection, reason } of input.failed) console.log(`    - ${collection}: ${reason}`);
	console.log("  Without them, newest-first reads fail with 400. You can create them in the console:");
	console.log(`    https://console.cloud.google.com/firestore/databases/${input.database}/indexes?project=${input.project}`);
	console.log("  (Needed role: Cloud Datastore Index Admin roles/datastore.indexAdmin, or Editor)");
}

/**
 * Check the indexes whose build overlapped the deploy. `prepareProject` only
 * asked for them; the Cloud Run build took about as long as they need, so most
 * are `READY` by now. Whatever is not is waited for — an index that is there
 * but still building is not "done" — and a failure is reported with the console
 * link, as before.
 */
async function finishIndexes(ctx: TargetContext, input: { project: string; database: string } & IndexResult): Promise<void> {
	if (input.pending.length === 0) {
		reportIndexFailures(input);
		return;
	}
	console.log(`\nChecking the ${input.pending.length} indexes the deploy left building…`);
	const checked = await ensureIndexes({
		project: input.project,
		database: input.database,
		token: await accessToken(ctx),
		collections: input.pending,
		// Already asked for: wait for the ones that are not `READY`, do not skip them.
		waitForReady: true,
		log: (line) => console.log(line)
	});
	if (checked.kept.length > 0) console.log(`  ${checked.kept.length} indexes READY`);
	if (checked.pending.length > 0) {
		console.log(
			`  Still building: ${checked.pending.join(", ")} — usually a few minutes.\n` +
				"  The agent is deployed either way. Until they are READY, newest-first reads in those collections can fail with 400."
		);
	}
	reportIndexFailures({ project: input.project, database: input.database, failed: [...input.failed, ...checked.failed] });
}

/** `gcloud run deploy` from a staged source tree. The env file is written outside it under mode 0600. */
async function runDeploy(
	ctx: TargetContext,
	input: {
		project: string;
		region: string;
		/** The environment to deploy with; `undefined` keeps the service's current one (an upgrade). */
		env?: Record<string, string>;
		/** The extensions this image bundles, which the service records in `PACKAGE_EXTENSIONS`. */
		extensions: readonly string[];
	}
): Promise<string> {
	await ctx.ensureBundle(ctx.packageRoot, "node-server.mjs");
	const extensions = input.extensions;
	// `--ext`: a bundle carrying the extensions replaces the prebuilt server in
	// the build context, so the image needs nothing else.
	const server =
		extensions.length === 0
			? null
			: await bundleExtensions({
					packageRoot: ctx.packageRoot,
					specs: extensions,
					target: "node-server",
					cwd: ctx.cwd
				});
	const files = server === null ? ["dist/node-server.mjs", "Dockerfile", ".dockerignore"] : ["Dockerfile", ".dockerignore"];
	const dir = ctx.stage(ctx.packageRoot, files, {
		".gcloudignore": GCLOUDIGNORE,
			...(server === null ? {} : { "dist/node-server.mjs": readFileSync(server, "utf8") })
		});
	const args = [
		"run",
		"deploy",
		ctx.name,
		"--source",
		".",
		`--region=${input.region}`,
		`--project=${input.project}`,
		"--allow-unauthenticated",
		"--max-instances=1",
		"--timeout=3600",
		"--memory=512Mi"
	];
	// An upgrade writes no env file, so the one value this run changes — the
	// extension list — is updated on its own; every other variable stays as the
	// service has it.
	if (input.env === undefined) {
		const recorded = extensionsValue(input.extensions);
		args.push(recorded === "" ? `--remove-env-vars=${EXTENSIONS_VAR}` : envUpdateArg(EXTENSIONS_VAR, recorded));
	}
	let envDir: string | undefined;
	try {
		if (input.env !== undefined) {
			envDir = mkdtempSync(join(tmpdir(), "ownagent-env-"));
			const envPath = join(envDir, "env.yaml");
			writeFileSync(envPath, envFileText(input.env), { mode: 0o600 });
			args.push("--env-vars-file", envPath);
		}
		const deployed = await ctx.run(
			"gcloud",
			args,
			`gcloud run deploy ${ctx.name} --source . --region=${input.region} --project=${input.project} --allow-unauthenticated --max-instances=1${input.env === undefined ? "" : " --env-vars-file <temp file>"}`,
			undefined,
			dir
		);
		if (deployed.code !== 0) {
			gcpHint(deployed.output);
			ctx.fail("Cloud Run deployment failed.");
		}
	} finally {
		if (envDir !== undefined) rmSync(envDir, { recursive: true, force: true });
	}

	const url = (
		await ctx.capture(
			"gcloud",
			["run", "services", "describe", ctx.name, `--region=${input.region}`, `--project=${input.project}`, "--format=value(status.url)"],
			`gcloud run services describe ${ctx.name} --format=value(status.url)`
		)
	).output
		.trim()
		.split("\n")
		.pop()
		?.trim();
	if (url === undefined || url === "") fail("The service is up but its URL could not be read. Check with `gcloud run services describe`.");
	return url;
}

/** Every `NAME`/`value` pair in a `gcloud run services describe --format=json` tree. */
function envPairs(tree: unknown, into: Record<string, string> = {}): Record<string, string> {
	if (Array.isArray(tree)) {
		for (const item of tree) envPairs(item, into);
		return into;
	}
	if (typeof tree !== "object" || tree === null) return into;
	const record = tree as Record<string, unknown>;
	if (Array.isArray(record.env)) {
		for (const entry of record.env) {
			if (typeof entry !== "object" || entry === null) continue;
			const { name, value } = entry as { name?: unknown; value?: unknown };
			if (typeof name === "string" && typeof value === "string") into[name] = value;
		}
	}
	for (const value of Object.values(record)) envPairs(value, into);
	return into;
}

/** Whether any container env entry comes from a secret reference instead of a plain value. */
function hasEnvRefs(tree: unknown): boolean {
	if (Array.isArray(tree)) return tree.some(hasEnvRefs);
	if (typeof tree !== "object" || tree === null) return false;
	const record = tree as Record<string, unknown>;
	if (Array.isArray(record.env)) {
		for (const entry of record.env) {
			if (typeof entry === "object" && entry !== null && "valueFrom" in entry) return true;
		}
	}
	return Object.values(record).some(hasEnvRefs);
}

/** A Cloud Run service's environment as it stands now, or why it cannot be merged as it is. */
async function serviceEnv(
	ctx: TargetContext,
	input: { project: string; region: string }
): Promise<{ env: Record<string, string>; refs: boolean } | undefined> {
	const projectArgs = input.project === "" ? [] : [`--project=${input.project}`];
	const described = await ctx.capture(
		"gcloud",
		["run", "services", "describe", ctx.name, `--region=${input.region}`, ...projectArgs, "--format=json"],
		`gcloud run services describe ${ctx.name} --region=${input.region} --format=json`
	);
	if (described.code !== 0) return undefined;
	const start = described.output.indexOf("{");
	if (start === -1) return undefined;
	try {
		const tree: unknown = JSON.parse(described.output.slice(start));
		return { env: envPairs(tree), refs: hasEnvRefs(tree) };
	} catch {
		return undefined;
	}
}

async function deploy(ctx: TargetContext): Promise<TargetResult> {
	const model = ctx.modelText(ctx.values) ?? "";
	const prompt = ctx.promptText(ctx.values);
	const { token, generated } = ctx.tokenText(ctx.values);
	const region = ctx.textOf(ctx.values, "region", "--region") || DEFAULT_REGION;
	const database = databaseOf(ctx);
	const extensions = carriedSpecs(ctx.values, []);
	await ensureGcloud(ctx);
	if (!ctx.dryRun) await ensureGcloudAuth(ctx);
	const project = await resolveProject(ctx, ctx.textOf(ctx.values, "project", "--project"));
	const shownProject = project === "" ? "<gcloud default project>" : project;
	const given = keyedProviders(ctx);
	// With no key at all, `ensureGeminiKey` issues one in this project after the
	// plan, so a key never has to travel through the terminal.
	const issueGemini = given.length === 0;
	const preview = createEnv({
		project: shownProject,
		database,
		model,
		prompt,
		token,
		keys: ctx.keys,
		name: ctx.name,
		extensions: extensionsValue(extensions)
	});
	if (issueGemini) preview.GEMINI_API_KEY = "issued in this project";

	console.log("\nCloud Run + Firestore deploy plan");
	console.log(`  - Service: ${ctx.name} (${region}, project ${shownProject})`);
	console.log("  - Runtime: 1 Cloud Run instance (max-instances=1) · 3600 s request timeout · 512Mi memory");
	console.log(`  - Storage: Firestore database ${database} (${region}, FIRESTORE_NATIVE) — documents at the database root`);
	console.log("  - Isolation: this agent's own database — it never uses (default) or another agent's agent-* database");
	console.log(`  - Indexes: ${FIRESTORE_INDEXES.length} × __name__ descending in ${database} (only missing ones · asked for before the deploy, READY checked after it)`);
	console.log("  - Auth: Cloud Run is public, the API is locked with the AUTH_TOKEN bearer");
	console.log(`  - Default model: ${model !== "" ? model : "the first model of the first provider"}`);
	console.log(
		`  - Providers: ${
			issueGemini
				? "a Gemini key is issued in this project (bound to a service account)"
				: KEYED_PROVIDERS.filter((provider) => given.includes(provider.id))
						.map((provider) => `${provider.label} (${provider.env})`)
						.join(" · ")
		}`
	);
	console.log(`  - Extensions: ${extensionLine(extensions)}${extensionSource(ctx, extensions)}`);
	console.log(
		`  - System prompt: ${prompt === "" ? "none (pi's default prompt)" : `${prompt.split("\n").length} lines · ${prompt.length} chars`}`
	);
	console.log(`  - Auth token: ${generated ? "generated" : `given (…${token.slice(-4)})`}`);
	console.log("  - Cost: free within Cloud Run and Firestore monthly free tiers, billed only for what exceeds them");
	console.log("\ngcloud commands to run");
	for (const line of plannedSteps({ name: ctx.name, project: shownProject, region, database })) console.log(`  ${line}`);
	console.log("\nEnvironment file (--env-vars-file)");
	for (const [key, value] of Object.entries(masked(preview))) {
		console.log(`  ${key}: ${JSON.stringify(value)}`);
	}

	if (ctx.dryRun) {
		console.log("\nDry run. No API was enabled, no Firestore database was created, nothing was deployed.");
		return { url: `https://${ctx.name}-<hash>.${region}.run.app`, token, generated };
	}

	// `create` stops on a service that is already there: deploying would replace
	// its environment (AUTH_TOKEN, provider keys, prompt) and start a second line
	// of data. `upgrade` replaces only the image. This runs before any API is
	// enabled, any key is issued and any database is created.
	const existing = await servicePresent(ctx, { project, region });
	if (existing.present) {
		ctx.fail(
			`A Cloud Run service named ${ctx.name} already exists in ${shownProject} (${region}) — nothing was changed.\n` +
				"  To replace only its image, keeping the conversations, memory, environment and AUTH_TOKEN:\n" +
				`    ownagent upgrade ${ctx.name} --target gcp\n` +
				`  Or delete it first: ownagent delete ${ctx.name} --target gcp\n` +
				"  Or pick another name: ownagent create <other-name> --target gcp"
		);
	}
	if (existing.unknown !== "") {
		gcpHint(existing.unknown);
		ctx.fail(
			`Could not check whether a Cloud Run service named ${ctx.name} already exists, so nothing was changed.\n` +
				`  gcloud said: ${existing.unknown.trim()}\n` +
				`  Check it yourself: gcloud run services describe ${ctx.name} --region=${region}${project === "" ? "" : ` --project=${project}`}\n` +
				"  If no service with that name is there, run the same create again."
		);
	}

	const keys: ProviderKeys = { ...ctx.keys };
	if (issueGemini) {
		keys.google = await ensureGeminiKey(ctx, project);
		console.log("Issued a Gemini key in the same project and injected it (never printed).");
	}

	const prepared = await prepareProject(ctx, { project, region, database });
	const url = await runDeploy(ctx, {
		project,
		region,
		env: createEnv({ project, database, model, prompt, token, keys, name: ctx.name, extensions: extensionsValue(extensions) }),
		extensions
	});
	await finishIndexes(ctx, { project, database, ...prepared });

	console.log(`\nDeployed: ${ctx.name}`);
	console.log(`  - URL: ${url}`);
	console.log(`  - Check: ${(await waitForHealth(url)) ? "GET /health responded" : "no response yet — check again in 1-2 minutes"}`);
	console.log(`  - Conversations: Firestore ${project} · database ${database}`);
	console.log(`  - Logs: gcloud run services logs read ${ctx.name} --region=${region} --project=${project}`);
	return { url, token, generated };
}

async function upgrade(ctx: TargetContext): Promise<TargetResult> {
	const model = ctx.modelText(ctx.values);
	const prompt = ctx.promptText(ctx.values);
	const region = ctx.textOf(ctx.values, "region", "--region") || DEFAULT_REGION;
	const database = databaseIdFor(ctx.name);
	if (databaseIdError(database) !== null) databaseOf(ctx);
	await ensureGcloud(ctx);
	if (!ctx.dryRun) await ensureGcloudAuth(ctx);
	const project = await resolveProject(ctx, ctx.textOf(ctx.values, "project", "--project"));
	const shownProject = project === "" ? "<gcloud default project>" : project;
	const given = keyedProviders(ctx);
	// The list this service records is what an upgrade without --ext keeps.
	const read = await readService(ctx, { project, region });
	const stored = "service" in read ? specsOfValue(envIn(read.service, EXTENSIONS_VAR)) : [];
	const extensions = carriedSpecs(ctx.values, stored);
	// Without a flag there is nothing to change in the environment, so the
	// service keeps it as it is; with one, it is read, merged and written back.
	// The extension list is the exception: it rides `--update-env-vars` on its own.
	const changes = model !== undefined || prompt !== "" || given.length > 0;
	if ("error" in read && ctx.values.ext === undefined && ctx.values["no-ext"] !== true) {
		const detail = read.error;
		if (!ctx.dryRun) {
			ctx.fail(
				`${detail}\n` +
					"  Nothing was deployed: an upgrade without --ext keeps the extensions the service records,\n" +
					"  and without reading that list it would drop them.\n" +
					`  Name the list yourself: ownagent upgrade ${ctx.name} --target gcp --ext <pkg|path> ...\n` +
					"  Or upgrade without extensions: --no-ext\n" +
					`  Or create it: ownagent create ${ctx.name} --target gcp`
			);
		}
		console.log(`\nNote: ${detail} A real run stops here instead of dropping the extension list.`);
	}

	console.log("\nUpgrade plan");
	console.log("  - Target: gcp (Cloud Run + Firestore)");
	console.log(`  - Service: ${ctx.name} (${region}, project ${shownProject})`);
	console.log(`  - Kept: conversations and memory in Firestore database ${database}`);
	console.log(
		`  - Environment: ${
			changes
				? "read from the service, then written back with this run's changes"
				: "unchanged (AUTH_TOKEN, provider keys, prompt and model stay as they are)"
		}`
	);
	console.log("  - Replaced: the container image (dist/node-server.mjs)");
	console.log(`  - Default model: ${model ?? "unchanged"}`);
	console.log(
		`  - Provider keys: ${
			given.length === 0 ? "unchanged" : `set ${given.map((id) => KEYED_PROVIDERS.find((p) => p.id === id)?.env).join(" · ")}`
		}`
	);
	console.log(`  - Extensions: ${extensionLine(extensions)}${extensionSource(ctx, extensions)}`);
	console.log("\nCommands to run");
	console.log(
		`  gcloud run deploy ${ctx.name} --source . --region=${region} --project=${shownProject} --allow-unauthenticated --max-instances=1 --timeout=3600 --memory=512Mi${changes ? " --env-vars-file <temp file>" : ""}`
	);
	if (!changes) {
		if (extensionsValue(extensions) === "") console.log(`  --remove-env-vars=${EXTENSIONS_VAR}  (only if the service records a list)`);
		else console.log(`  ${envUpdateArg(EXTENSIONS_VAR, extensionsValue(extensions))}  (the only environment value this run changes)`);
	}

	if (ctx.dryRun) {
		console.log("\nDry run. Nothing was deployed.");
		return { url: `https://${ctx.name}-<hash>.${region}.run.app` };
	}

	let env: Record<string, string> | undefined;
	if (changes) {
		const current = await serviceEnv(ctx, { project, region });
		if (current === undefined || current.refs) {
			ctx.fail(
				(current?.refs === true
					? "This service's environment takes some values from secret references, which a merge would drop.\n"
					: "Could not read the service's environment, so nothing was deployed.\n") +
					"  An upgrade keeps the keys and the token it already has, and writing the environment\n" +
					"  without reading it would replace them.\n" +
					`  Check it yourself: gcloud run services describe ${ctx.name} --region=${region}${project === "" ? "" : ` --project=${project}`} --format=json`
			);
		}
		env = { ...current.env };
		if (model !== undefined) env.DEFAULT_MODEL = model;
		if (prompt !== "") env.SYSTEM_PROMPT = prompt;
		for (const provider of KEYED_PROVIDERS) {
			const key = ctx.keys[provider.id];
			if (key !== undefined && key !== "") env[provider.env] = key;
		}
		// The list this image bundles is the one the next upgrade will read back.
		{
			const recorded = extensionsValue(extensions);
			if (recorded === "") delete env[EXTENSIONS_VAR];
			else env[EXTENSIONS_VAR] = recorded;
		}
	}

	const url = await runDeploy(ctx, { project, region, env, extensions });
	console.log(`\nUpgraded: ${ctx.name}`);
	console.log(`  - URL: ${url}`);
	console.log(`  - Check: ${(await waitForHealth(url)) ? "GET /health responded" : "no response yet — check again in 1-2 minutes"}`);
	return { url };
}

async function destroy(ctx: TargetContext): Promise<void> {
	const region = ctx.textOf(ctx.values, "region", "--region") || DEFAULT_REGION;
	await ensureGcloud(ctx);
	if (!ctx.dryRun) await ensureGcloudAuth(ctx);
	const project = await resolveProject(ctx, ctx.textOf(ctx.values, "project", "--project"));
	const shownProject = project === "" ? "<gcloud default project>" : project;
	const projectArgs = project === "" ? [] : [`--project=${project}`];
	// This target always gives an agent its own database, so delete takes it too —
	// the same one-shot delete `cf` and `server` do. A name that cannot be a
	// database id never had one (`create` would have stopped), so only the service
	// is left to delete.
	const database = databaseIdFor(ctx.name);
	const databaseProblem = databaseIdError(database);
	const projectFlag = project === "" ? "" : ` --project ${project}`;

	console.log("\nDelete plan");
	console.log("  - Target: gcp (Cloud Run + Firestore)");
	console.log(`  - Service: ${ctx.name} (${region}, project ${shownProject})`);
	console.log(
		`  - Firestore database: ${
			databaseProblem !== null
				? `none — no dedicated database under this name (${databaseProblem})`
				: `delete — ${database} whole (documents and indexes; cannot be undone)`
		}`
	);
	console.log("    (The (default) database and other agents' agent-* databases are not touched)");
	console.log("\ngcloud commands to run");
	console.log(`  gcloud run services delete ${ctx.name} --region=${region}${project === "" ? "" : ` --project=${project}`} --quiet`);
	if (databaseProblem === null) {
		console.log(
			`  DELETE https://firestore.googleapis.com/v1/projects/${shownProject}/databases/${database}  (the database, its documents and indexes)`
		);
	}

	if (!(await ctx.approveDestroy(ctx.name, ctx.values))) {
		console.log("\nDry run. Neither the service nor the database was deleted.");
		return;
	}

	const deleted = await ctx.run(
		"gcloud",
		["run", "services", "delete", ctx.name, `--region=${region}`, ...projectArgs, "--quiet"],
		`gcloud run services delete ${ctx.name} --region=${region} --quiet`
	);
	const missing = /could not be found|not found|NOT_FOUND/.test(deleted.output);
	if (deleted.code !== 0 && !missing) {
		gcpHint(deleted.output);
		ctx.fail("Failed to delete the Cloud Run service.");
	}
	console.log(deleted.code === 0 ? `\nDeleted the service: ${ctx.name}` : `\nThe service is already gone: ${ctx.name}`);

	if (databaseProblem !== null) {
		console.log("  - Firestore: no dedicated database under this name — nothing to delete");
		console.log(`\nDeleted: ${ctx.name}`);
		return;
	}

	console.log(`\nDeleting the Firestore database ${database}…`);
	try {
		const result = await deleteDatabase({
			project,
			database,
			token: await accessToken(ctx),
			log: (line) => console.log(line)
		});
		console.log(`\nDeleted: ${ctx.name}`);
		console.log("  - Service: deleted");
		console.log(
			result.missing
				? `  - Firestore: database ${database} was already gone (skipped)`
				: `  - Firestore: deleted database ${database} — documents and indexes went with it`
		);
		if (!result.missing) console.log(`  - Note: the deleted database name ${database} can be reused in about 5 minutes`);
	} catch (error) {
		console.error(`\n${error instanceof Error ? error.message : String(error)}`);
		fail(
			`Could not delete the Firestore database ${database}. The service is already deleted.\n` +
				`  Remaining: database ${database} in project ${project} (documents and indexes)\n` +
				`  Retry: ownagent delete ${ctx.name} --target gcp${projectFlag}  (the service is gone, so this deletes only the database)`
		);
	}
}

/**
 * One Cloud Run service as `describe --format=json` answers it, or why it could
 * not be read. No message and no stop: `locate` turns a failure into its own
 * advice, and `ext` reads the same service for its extension list.
 */
async function readService(
	ctx: TargetContext,
	input: { project: string; region: string }
): Promise<{ service: unknown; url: string } | { error: string; missing: boolean }> {
	const projectArgs = input.project === "" ? [] : [`--project=${input.project}`];
	const shown = `gcloud run services describe ${ctx.name} --region=${input.region}${input.project === "" ? "" : ` --project=${input.project}`} --format=json`;
	const described = await ctx.capture(
		"gcloud",
		["run", "services", "describe", ctx.name, `--region=${input.region}`, ...projectArgs, "--format=json"],
		shown
	);
	const missing = /could not be found|not found|not_found|does not exist/i.test(described.output);
	if (described.code !== 0 || missing) {
		if (!missing) gcpHint(described.output);
		const last = described.output.trim().split("\n").filter((line) => line.trim() !== "").pop() ?? "";
		return {
			error: missing ? `no Cloud Run service named ${ctx.name} was found` : `gcloud could not read the service${last === "" ? "" : `: ${last}`}`,
			missing
		};
	}
	const start = described.output.indexOf("{");
	let service: unknown;
	try {
		service = JSON.parse(start === -1 ? "" : described.output.slice(start));
	} catch {
		service = undefined;
	}
	const url = (at(service, ["status", "url"]) || at(service, ["status", "address", "url"])).replace(/\/+$/, "");
	return { service, url };
}

/**
 * Find the agent that already runs as a Cloud Run service: `status.url` is where
 * it answers, and the `AUTH_TOKEN` is one of the container's environment values
 * (`--env-vars-file` is what `deploy` writes, so a `describe` reads it back).
 */
async function locate(ctx: TargetContext, want: SourceLookup): Promise<SourceFound> {
	const region = ctx.textOf(ctx.values, "region", "--region") || DEFAULT_REGION;
	await ensureGcloud(ctx);
	await ensureGcloudAuth(ctx);
	const project = await resolveProject(ctx, ctx.textOf(ctx.values, "project", "--project"));
	const read = await readService(ctx, { project, region });
	if ("error" in read) {
		ctx.fail(
			`Could not read the Cloud Run service ${ctx.name} in ${region}${project === "" ? "" : ` (project ${project})`}, so its URL is unknown.\n` +
				`  ${read.error}\n` +
				"  If it runs in another region or project, give --region or --project."
		);
	}
	const url = read.url;
	const token = envIn(read.service, "AUTH_TOKEN");
	if (url === "") {
		ctx.fail(`The Cloud Run service ${ctx.name} was read but has no URL in it.\n  Check it: gcloud run services describe ${ctx.name} --region=${region}`);
	}
	return { url, token: want.token ? token : "" };
}

/** One string field of a `--format=json` tree, by path; `""` when it is not there. */
function at(tree: unknown, path: readonly string[]): string {
	let node: unknown = tree;
	for (const key of path) {
		if (typeof node !== "object" || node === null) return "";
		node = (node as Record<string, unknown>)[key];
	}
	return typeof node === "string" ? node : "";
}

/** A container environment `value` named `key`, wherever the describe JSON holds it. */
function envIn(tree: unknown, key: string): string {
	if (Array.isArray(tree)) {
		for (const item of tree) {
			const found = envIn(item, key);
			if (found !== "") return found;
		}
		return "";
	}
	if (typeof tree !== "object" || tree === null) return "";
	const record = tree as Record<string, unknown>;
	if (Array.isArray(record.env)) {
		for (const entry of record.env) {
			if (typeof entry !== "object" || entry === null) continue;
			const { name, value } = entry as { name?: unknown; value?: unknown };
			if (name === key && typeof value === "string") return value;
		}
	}
	for (const value of Object.values(record)) {
		const found = envIn(value, key);
		if (found !== "") return found;
	}
	return "";
}

/**
 * Whether a Cloud Run service is one of this tool's agents: its container talks
 * to the Firestore database an agent gets — `<name>-db`, or `agent-<name>` when
 * a build puts the prefix in front. A service on `(default)` or on a database
 * that is not its own name is the project's own and is left out.
 */
function isAgentService(name: string, database: string): boolean {
	return database === `${name}-db` || database === `agent-${name}`;
}

/** A JSON array from a command's output, which may print a banner first; `undefined` when it is not one. */
function jsonArray(output: string): unknown[] | undefined {
	const start = output.indexOf("[");
	if (start === -1) return undefined;
	try {
		const parsed: unknown = JSON.parse(output.slice(start));
		return Array.isArray(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * `list`: the Cloud Run services whose container holds an agent's own Firestore
 * database — every region, or the one `--region` names. Nothing local is kept:
 * the service list and its environment are what gcloud answers now.
 */
async function list(ctx: TargetListContext): Promise<TargetList> {
	const problem = await gcloudProblem(ctx);
	if (problem !== "") return { agents: [], skipped: problem };
	const project = await projectOr(ctx, ctx.textOf(ctx.values, "project", "--project"));
	if (project === "") {
		return { agents: [], skipped: "no Google Cloud project — pass --project or run `gcloud config set project <id>`" };
	}
	const region = ctx.textOf(ctx.values, "region", "--region");
	const place = region === "" ? "--platform=managed" : `--region=${region}`;
	const listed = await ctx.capture(
		"gcloud",
		["run", "services", "list", `--project=${project}`, place, "--format=json"],
		`gcloud run services list --project=${project} ${place} --format=json`,
		undefined,
		false
	);
	if (listed.code !== 0) {
		gcpHint(listed.output);
		return { agents: [], skipped: "gcloud could not list the Cloud Run services" };
	}
	const services = jsonArray(listed.output);
	if (services === undefined) return { agents: [], skipped: "gcloud's answer was not a JSON list" };
	const agents: ListedAgent[] = [];
	for (const service of services) {
		const name = at(service, ["metadata", "name"]);
		const database = envIn(service, "FIRESTORE_DATABASE");
		if (name === "" || !isAgentService(name, database)) continue;
		const model = envIn(service, "DEFAULT_MODEL");
		const where =
			at(service, ["metadata", "labels", "cloud.googleapis.com/location"]) ||
			at(service, ["metadata", "labels", "run.googleapis.com/region"]);
		agents.push({
			name,
			url: at(service, ["status", "url"]) || at(service, ["status", "address", "url"]),
			details: [
				...(where === "" ? [] : [where]),
				...(model === "" ? [] : [`model ${model}`]),
				`Firestore ${database}`
			]
		});
	}
	return { agents };
}

/**
 * The `--ext` list this service records: the `PACKAGE_EXTENSIONS` environment
 * value `deploy` writes and `upgrade` updates, read back from `describe`.
 */
async function installedExtensions(ctx: TargetContext): Promise<StoredExtensions> {
	const region = ctx.textOf(ctx.values, "region", "--region") || DEFAULT_REGION;
	await ensureGcloud(ctx);
	await ensureGcloudAuth(ctx);
	const project = await resolveProject(ctx, ctx.textOf(ctx.values, "project", "--project"));
	const read = await readService(ctx, { project, region });
	const from = `the service's environment (${EXTENSIONS_VAR})`;
	if ("error" in read) return { specs: [], from, error: read.error };
	return { specs: specsOfValue(envIn(read.service, EXTENSIONS_VAR)), from };
}

/** Where this service answers and the token that opens it, without stopping when it cannot be read. */
async function reach(ctx: TargetContext): Promise<AgentReach> {
	const region = ctx.textOf(ctx.values, "region", "--region") || DEFAULT_REGION;
	await ensureGcloud(ctx);
	await ensureGcloudAuth(ctx);
	const project = await resolveProject(ctx, ctx.textOf(ctx.values, "project", "--project"));
	const read = await readService(ctx, { project, region });
	if ("error" in read) return { url: "", token: "", error: read.error };
	return { url: read.url, token: envIn(read.service, "AUTH_TOKEN") };
}

export const gcp: Target = {
	key: "gcp",
	title: "GCP Cloud Run + Firestore",
	detail:
		"Needs a billing account, and runs serverless within the monthly free tier. Conversations stay in this agent's own Firestore database (agent-<name>).",
	builtIn: [],
	// A create with no key at all is fine: the target issues a Gemini key in the project itself.
	requiresKey: false,
	deploy,
	upgrade,
	destroy,
	locate,
	list,
	installedExtensions,
	reach
};
