/**
 * `gcloud` as the CLI needs it: whether it is installed, who is signed in,
 * which project, a Gemini key, and an access token for the Firestore Admin
 * REST API. Only the `gcp` target uses this, and it reaches it through the
 * context it is handed, so tests can drive the target without a cloud.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { RunResult, TargetContext } from "../kit.ts";

/** The service account the Gemini key is bound to, named after this tool. */
export const GEMINI_KEY_NAME = "nomadagent-gemini";

/** The API the agent's model calls go through. */
export const GEMINI_API = "generativelanguage.googleapis.com";

/** Cloud Run and Firestore both have a free tier in these US regions. */
export const DEFAULT_REGION = "us-central1";

/** The parts of a target context these reads use — a command and `list` both hand one. */
type Context = Pick<TargetContext, "capture">;

/** A Google Cloud project ID, as `gcloud projects list` prints one. */
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/**
 * An email-shaped account, as `gcloud auth list` prints an active one. `capture`
 * merges stderr into stdout, and a signed-out gcloud still exits 0 while writing
 * "No credentialed accounts." and the login instructions — so only lines that
 * look like an address are accounts.
 */
const ACCOUNT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Where the official installer unpacks gcloud: `~/google-cloud-sdk/bin`. */
export function sdkBin(home: string = homedir()): string {
	return join(home, "google-cloud-sdk", "bin");
}

/** What a failed gcloud run usually means, as one hint. */
export function gcpHint(output: string): void {
	const text = output.toLowerCase();
	if (/apikeys|serviceaccount|serviceaccountapikeybindings|iam\.serviceaccounts/.test(text)) {
		console.log(
			"\nHint: issuing a Gemini key needs permission. Check the API Keys Admin, Service Usage Viewer,\n" +
				"      Service Account User and Service Account API Key Binding Admin roles."
		);
	} else if (/verify|verification|free tier/.test(text)) {
		console.log(
			"\nHint: this project cannot use the Gemini API free tier yet. Verify the project in AI Studio\n" +
				"      or link a billing account (https://aistudio.google.com/apikey)."
		);
	} else if (/command not found|enoent|spawn gcloud/.test(text)) {
		console.log(
			"\nHint: gcloud was not found. Install it from https://cloud.google.com/sdk/docs/install, then run\n" +
				"      `gcloud auth login` and `gcloud config set project <project>` once."
		);
	} else if (/permission|forbidden|required.*api|has not been used|serviceusage/.test(text)) {
		console.log(
			"\nHint: project permission or API enablement is needed. Enable the required APIs\n" +
				"      (https://console.cloud.google.com/apis/library) and check that a billing account is linked\n" +
				"      (even the free tier needs one)."
		);
	} else if (/quota|resource_exhausted/.test(text)) {
		console.log("\nHint: the free quota is exhausted. Use another region (--region) or check the quota.");
	}
}

/**
 * `gcloud` as this run can reach it. `gcloud --version` failed is usually only
 * a missing PATH entry while the SDK itself is already unpacked in
 * `~/google-cloud-sdk`, so that `bin` goes in front of PATH and the question is
 * asked once more — instead of offering to install what is already there.
 * `log` prints the `Found gcloud at …` note; `list` passes false so its own
 * output stays clean.
 */
async function findGcloud(ctx: Context, log = true): Promise<RunResult> {
	const found = await ctx.capture("gcloud", ["--version"], "gcloud --version", undefined, log);
	if (found.code === 0) return found;
	const bin = sdkBin();
	if (!existsSync(join(bin, "gcloud"))) return found;
	if ((process.env.PATH ?? "").split(delimiter).includes(bin)) return found;
	process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
	if (log) {
		console.log(`\nFound gcloud at ${bin} — using it for this run (it was not on PATH).`);
		console.log(`  Other shells find it after you add it yourself: export PATH="${bin}:$PATH"`);
	}
	return ctx.capture("gcloud", ["--version"], "gcloud --version", undefined, log);
}

/** Make sure `gcloud` runs, installing it (interactively) when it is missing. */
export async function ensureGcloud(ctx: TargetContext): Promise<void> {
	let found = await findGcloud(ctx);
	if (found.code === 0) return;
	if (ctx.dryRun) {
		console.log("\nNote: gcloud is not installed. A real run would ask whether to install it.");
		return;
	}
	if (process.platform === "win32") {
		gcpHint(found.output);
		ctx.fail("gcloud is not installed. Install it with the Windows installer, then run again.");
	}
	if (!process.stdin.isTTY) {
		gcpHint(found.output);
		ctx.fail(
			"gcloud is not installed. It is not installed automatically in a non-interactive shell.\n" +
				"  Install it with: curl https://sdk.cloud.google.com | bash  (or brew install --cask gcloud-cli)."
		);
	}

	console.log("\ngcloud CLI is not installed.");
	console.log("  This runs the official installer (https://sdk.cloud.google.com) in this terminal, so its own");
	console.log("  questions — where to install, usage statistics, and adding it to your shell PATH — are answered");
	console.log("  by you there. nomadagent does not touch your shell rc files.");
	if (!(await ctx.confirm("Install it?"))) ctx.fail("gcloud installation was cancelled. Install it and run again.");

	const temp = mkdtempSync(join(tmpdir(), "nomadagent-gcloud-"));
	let downloaded;
	let installed;
	try {
		const script = join(temp, "install.sh");
		downloaded = await ctx.run("curl", ["-fsSL", "https://sdk.cloud.google.com", "-o", script], "curl https://sdk.cloud.google.com");
		if (downloaded.code === 0) installed = await ctx.runInteractive("bash", [script], "bash install.sh");
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
	if (downloaded === undefined || downloaded.code !== 0) ctx.fail("Could not download the gcloud install script.");
	if (installed === undefined || installed.code !== 0) ctx.fail("gcloud installation failed. Install it manually and run again.");

	const bin = sdkBin();
	if (!existsSync(join(bin, "gcloud"))) {
		ctx.fail(
			"gcloud was installed but ~/google-cloud-sdk/bin/gcloud is not there — the installer may have used another directory.\n" +
				"  Open a new shell (the installer can add it to PATH) and run again."
		);
	}
	process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;

	const verified = await ctx.capture("gcloud", ["--version"], "gcloud --version");
	if (verified.code !== 0) {
		gcpHint(verified.output);
		ctx.fail("gcloud still cannot run after installation.");
	}
	console.log(`gcloud installed: ${verified.output.trim().split("\n")[0]}`);
}

/**
 * The accounts `gcloud` has signed in, by address. `capture` merges stderr into
 * stdout, so the "No credentialed accounts." note a signed-out gcloud writes
 * (with exit code 0) must never be read as an account — otherwise the CLI
 * believes someone is signed in and never runs `gcloud auth login`.
 */
async function activeAccounts(ctx: Context, log = true): Promise<string[]> {
	const listed = await ctx.capture(
		"gcloud",
		["auth", "list", "--filter=status:ACTIVE", "--format=value(account)"],
		"gcloud auth list --filter=status:ACTIVE --format=value(account)",
		undefined,
		log
	);
	if (listed.code !== 0) return [];
	return listed.output
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => ACCOUNT.test(line));
}

/** Who a failed lookup was made as, for a message. */
async function signedInAs(ctx: TargetContext): Promise<string> {
	const accounts = await activeAccounts(ctx);
	return accounts.length === 0 ? "no active account" : accounts.join(", ");
}

/** What to do when a login sees no project: say who it was, and the two ways out. */
function noProjectMessage(account: string): string {
	return (
		`No Google Cloud project was found while signed in as ${account}.\n` +
		"  Sign in with another account: gcloud auth login\n" +
		"  Or create a project: gcloud projects create <project-id>\n" +
		"  Then run again — or name one directly: --project <project-id>"
	);
}

/** Sign in through the browser when no account is active. */
export async function ensureGcloudAuth(ctx: TargetContext): Promise<void> {
	if ((await activeAccounts(ctx)).length > 0) return;
	if (!process.stdin.isTTY) ctx.fail("No active gcloud account. Run `gcloud auth login` and try again.");
	console.log("\nNo active gcloud account. Sign in with your Google account in the browser.");
	const login = await ctx.run("gcloud", ["auth", "login"], "gcloud auth login");
	if (login.code !== 0) {
		gcpHint(login.output);
		ctx.fail("gcloud login failed.");
	}
	if ((await activeAccounts(ctx)).length === 0) ctx.fail("There is still no active account after logging in to gcloud.");
}

/** The project IDs `gcloud projects list` printed; a note on stderr is not one. */
async function listProjects(ctx: TargetContext): Promise<{ ids: string[]; output: string }> {
	const listed = await ctx.capture("gcloud", ["projects", "list", "--format=value(projectId)"], "gcloud projects list");
	const ids =
		listed.code === 0
			? listed.output
					.split("\n")
					.map((line) => line.trim())
					.filter((line) => PROJECT_ID.test(line))
			: [];
	return { ids, output: listed.output };
}

/** The project to deploy into: `--project`, else gcloud's default, else a question. */
export async function resolveProject(ctx: TargetContext, given: string): Promise<string> {
	if (given !== "" || ctx.dryRun) return given;
	const configured = await ctx.capture("gcloud", ["config", "get-value", "project"], "gcloud config get-value project");
	const value = configured.output.trim().split("\n").pop()?.trim() ?? "";
	if (configured.code === 0 && value !== "" && value !== "(unset)") return value;

	if (!process.stdin.isTTY) {
		gcpHint(configured.output);
		ctx.fail(
			`gcloud has no default project (signed in as ${await signedInAs(ctx)}).\n` +
				"  Pass --project <project>, or run `gcloud config set project <project>` first.\n" +
				"  To use another account: gcloud auth login"
		);
	}
	let listed = await listProjects(ctx);
	let ids = listed.ids;
	if (ids.length === 0) {
		// Nothing to pick: offer the ways out instead of only "not found".
		const account = await signedInAs(ctx);
		const said = listed.output.trim().split("\n")[0] ?? "";
		gcpHint(listed.output);
		console.log(`\nNo Google Cloud project was found while signed in as ${account}.`);
		if (said !== "") console.log(`  gcloud said: ${said}`);
		console.log("  1) Sign in with another Google account — gcloud auth login");
		console.log("  2) Create a new project — gcloud projects create <project-id>");
		console.log("  3) Type a project ID that is not in the list");
		const answer = (await ctx.askText("Choose 1-3 [1]: ")).trim() || "1";
		if (answer === "2") ctx.fail(noProjectMessage(account));
		if (answer !== "3") {
			const login = await ctx.run("gcloud", ["auth", "login"], "gcloud auth login");
			if (login.code !== 0) {
				gcpHint(login.output);
				ctx.fail("gcloud login failed.");
			}
			listed = await listProjects(ctx);
			ids = listed.ids;
			if (ids.length === 0) {
				gcpHint(listed.output);
				ctx.fail(noProjectMessage(await signedInAs(ctx)));
			}
		}
	}
	if (ids.length > 0) {
		console.log("\nAvailable Google Cloud projects:");
		for (const id of ids) console.log(`  - ${id}`);
	}
	const chosen = await ctx.askText("Project ID: ");
	if (chosen === "") ctx.fail("No project was chosen.");
	if (!ids.includes(chosen) && !(await ctx.confirm(`That project is not in the list. Use ${chosen} anyway?`))) {
		ctx.fail("Project selection was cancelled.");
	}
	const set = await ctx.run("gcloud", ["config", "set", "project", chosen], `gcloud config set project ${chosen}`);
	if (set.code !== 0) {
		gcpHint(set.output);
		ctx.fail("Could not set the default project.");
	}
	return chosen;
}

/** One string field of a JSON output. */
function jsonField(output: string, name: string): string {
	return output.match(new RegExp(`"${name}"\\s*:\\s*"([^"]+)"`))?.[1] ?? "";
}

/** The key string of one API key uid. */
async function keyString(ctx: TargetContext, uid: string, flag: string): Promise<string> {
	const got = await ctx.capture(
		"gcloud",
		["beta", "services", "api-keys", "get-key-string", uid, "--format=json", flag],
		`gcloud beta services api-keys get-key-string ${uid} ${flag}`
	);
	return got.code === 0 ? jsonField(got.output, "keyString") : "";
}

/**
 * A Gemini API key in the same project, bound to a service account, made once
 * and reused afterwards. This is what `create` offers when the owner presses
 * enter instead of pasting a key: the key then never leaves their project.
 */
export async function ensureGeminiKey(ctx: TargetContext, project: string): Promise<string> {
	const flag = `--project=${project}`;
	const enable = await ctx.capture(
		"gcloud",
		["services", "enable", GEMINI_API, "apikeys.googleapis.com", "iam.googleapis.com", flag],
		`gcloud services enable ${GEMINI_API} apikeys.googleapis.com iam.googleapis.com ${flag}`
	);
	if (enable.code !== 0) {
		gcpHint(enable.output);
		ctx.fail("Could not enable the APIs needed to issue a Gemini key.");
	}

	const email = `${GEMINI_KEY_NAME}@${project}.iam.gserviceaccount.com`;
	const described = await ctx.capture(
		"gcloud",
		["iam", "service-accounts", "describe", email, flag],
		`gcloud iam service-accounts describe ${email} ${flag}`
	);
	if (described.code !== 0) {
		const made = await ctx.capture(
			"gcloud",
			["iam", "service-accounts", "create", GEMINI_KEY_NAME, `--display-name=${GEMINI_KEY_NAME}`, flag],
			`gcloud iam service-accounts create ${GEMINI_KEY_NAME} ${flag}`
		);
		if (made.code !== 0) {
			gcpHint(made.output);
			ctx.fail("Could not create the service account for the Gemini key.");
		}
	}

	const listed = await ctx.capture(
		"gcloud",
		["beta", "services", "api-keys", "list", `--filter=displayName=${GEMINI_KEY_NAME}`, "--format=json", flag],
		`gcloud beta services api-keys list --filter=displayName=${GEMINI_KEY_NAME} ${flag}`
	);
	if (listed.code !== 0) {
		gcpHint(listed.output);
		ctx.fail("Could not list the existing Gemini keys.");
	}
	const oldUid = jsonField(listed.output, "uid");
	if (oldUid !== "") {
		const reused = await keyString(ctx, oldUid, flag);
		if (reused !== "") return reused;
	}

	const created = await ctx.capture(
		"gcloud",
		[
			"beta",
			"services",
			"api-keys",
			"create",
			`--display-name=${GEMINI_KEY_NAME}`,
			`--service-account=${email}`,
			`--api-target=service=${GEMINI_API}`,
			"--format=json",
			flag
		],
		`gcloud beta services api-keys create --display-name=${GEMINI_KEY_NAME} --service-account=${email} ${flag}`
	);
	if (created.code !== 0) {
		gcpHint(created.output);
		ctx.fail("Could not create the Gemini API key.");
	}
	const key = jsonField(created.output, "keyString");
	if (key !== "") return key;
	const uid = jsonField(created.output, "uid");
	if (uid === "") ctx.fail("Could not read the Gemini API key string. Check whether the key was created.");
	return keyString(ctx, uid, flag);
}

/** An access token for the Firestore Admin REST API, from the gcloud login. */
export async function accessToken(ctx: TargetContext): Promise<string> {
	const got = await ctx.capture("gcloud", ["auth", "print-access-token"], "gcloud auth print-access-token");
	const token = got.output.trim().split("\n").pop()?.trim() ?? "";
	if (got.code !== 0 || token === "") {
		gcpHint(got.output);
		ctx.fail("Could not get a gcloud access token. Check the `gcloud auth login` state.");
	}
	return token;
}

/**
 * Why gcloud cannot read a project right now, or `""` when it can. `list` asks
 * this instead of `ensureGcloud`, which would install or sign in on the spot.
 * It looks in `~/google-cloud-sdk/bin` the same way — quietly, without the
 * `Found gcloud at …` note, so the list output stays clean.
 */
export async function gcloudProblem(ctx: Context): Promise<string> {
	const found = await findGcloud(ctx, false);
	if (found.code !== 0) return "gcloud is not installed (https://cloud.google.com/sdk/docs/install)";
	if ((await activeAccounts(ctx, false)).length === 0) return "not signed in to gcloud (run `gcloud auth login`)";
	return "";
}

/**
 * The project a read-only command reads without asking: `--project`, else
 * gcloud's default. `""` when neither names one.
 */
export async function projectOr(ctx: Context, given: string): Promise<string> {
	if (given !== "") return given;
	const configured = await ctx.capture(
		"gcloud",
		["config", "get-value", "project"],
		"gcloud config get-value project",
		undefined,
		false
	);
	const value = configured.output.trim().split("\n").pop()?.trim() ?? "";
	return configured.code === 0 && value !== "" && value !== "(unset)" ? value : "";
}
