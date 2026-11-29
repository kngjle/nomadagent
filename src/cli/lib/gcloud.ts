/**
 * `gcloud` as the CLI needs it: whether it is installed, who is signed in,
 * which project, a Gemini key, and an access token for the Firestore Admin
 * REST API. Only the `gcp` target uses this, and it reaches it through the
 * context it is handed, so tests can drive the target without a cloud.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { TargetContext } from "../kit.ts";

/** The service account the Gemini key is bound to, named after this tool. */
export const GEMINI_KEY_NAME = "ownagent-gemini";

/** The API the agent's model calls go through. */
export const GEMINI_API = "generativelanguage.googleapis.com";

/** Cloud Run and Firestore both have a free tier in these US regions. */
export const DEFAULT_REGION = "us-central1";

/** What a failed gcloud run usually means, as one hint. */
export function gcpHint(output: string): void {
	const text = output.toLowerCase();
	if (/apikeys|serviceaccount|serviceaccountapikeybindings|iam\.serviceaccounts/.test(text)) {
		console.log(
			"\n힌트: Gemini 키 발급 권한이 필요합니다. API Keys Admin, Service Usage Viewer,\n" +
				"      Service Account User, Service Account API Key Binding Admin 역할을 확인하세요."
		);
	} else if (/verify|verification|free tier/.test(text)) {
		console.log(
			"\n힌트: 이 프로젝트는 Gemini API 무료 티어를 아직 쓸 수 없습니다. AI Studio 에서\n" +
				"      프로젝트를 검증하거나 결제 계정을 연결하세요 (https://aistudio.google.com/apikey)."
		);
	} else if (/command not found|enoent|spawn gcloud/.test(text)) {
		console.log(
			"\n힌트: gcloud 를 찾지 못했습니다. https://cloud.google.com/sdk/docs/install 에서 설치한 뒤\n" +
				"      `gcloud auth login` 과 `gcloud config set project <프로젝트>` 를 한 번 실행하세요."
		);
	} else if (/permission|forbidden|required.*api|has not been used|serviceusage/.test(text)) {
		console.log(
			"\n힌트: 프로젝트 권한이나 API 사용 설정이 필요합니다. 필요한 API 를 켜고\n" +
				"      (https://console.cloud.google.com/apis/library) 결제 계정이 연결된 프로젝트인지 확인하세요\n" +
				"      (무료 티어도 결제 계정 연결이 필요합니다)."
		);
	} else if (/quota|resource_exhausted/.test(text)) {
		console.log("\n힌트: 무료 한도를 넘었습니다. 다른 리전(--region)을 쓰거나 한도를 확인하세요.");
	}
}

/** Make sure `gcloud` runs, installing it (interactively) when it is missing. */
export async function ensureGcloud(ctx: TargetContext): Promise<void> {
	const found = await ctx.capture("gcloud", ["--version"], "gcloud --version");
	if (found.code === 0) return;
	if (ctx.dryRun) {
		console.log("\n참고: gcloud 가 없습니다. 실제 실행할 때 설치 여부를 묻습니다.");
		return;
	}
	if (process.platform === "win32") {
		gcpHint(found.output);
		ctx.fail("gcloud 가 없습니다. Windows 설치 프로그램을 받아 설치한 뒤 다시 실행하세요.");
	}
	if (!process.stdin.isTTY) {
		gcpHint(found.output);
		ctx.fail(
			"gcloud 가 없습니다. 비대화형 셸에서는 자동 설치하지 않습니다.\n" +
				"  curl https://sdk.cloud.google.com | bash  (또는 brew install --cask gcloud-cli) 로 설치하세요."
		);
	}

	console.log("\ngcloud CLI 가 없습니다.");
	console.log("  공식 설치 스크립트(https://sdk.cloud.google.com)로 ~/google-cloud-sdk 에 설치합니다.");
	if (!(await ctx.confirm("설치할까요?"))) ctx.fail("gcloud 설치가 취소되었습니다. 설치 후 다시 실행하세요.");

	const temp = mkdtempSync(join(tmpdir(), "ownagent-gcloud-"));
	let downloaded;
	let installed;
	try {
		const script = join(temp, "install.sh");
		downloaded = await ctx.run("curl", ["-fsSL", "https://sdk.cloud.google.com", "-o", script], "curl https://sdk.cloud.google.com");
		if (downloaded.code === 0) installed = await ctx.run("bash", [script, "--disable-prompts"], "bash install.sh --disable-prompts");
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
	if (downloaded === undefined || downloaded.code !== 0) ctx.fail("gcloud 설치 스크립트를 받지 못했습니다.");
	if (installed === undefined || installed.code !== 0) ctx.fail("gcloud 설치가 실패했습니다. 수동으로 설치한 뒤 다시 실행하세요.");

	const bin = join(homedir(), "google-cloud-sdk", "bin");
	if (!existsSync(join(bin, "gcloud"))) ctx.fail("gcloud 를 설치했지만 실행 파일을 찾지 못했습니다.");
	process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;

	const verified = await ctx.capture("gcloud", ["--version"], "gcloud --version");
	if (verified.code !== 0) {
		gcpHint(verified.output);
		ctx.fail("gcloud 설치 후에도 실행할 수 없습니다.");
	}
	console.log(`gcloud 설치 완료: ${verified.output.trim().split("\n")[0]}`);
}

/** The accounts `gcloud` has signed in. */
async function activeAccounts(ctx: TargetContext): Promise<string[]> {
	const listed = await ctx.capture(
		"gcloud",
		["auth", "list", "--filter=status:ACTIVE", "--format=value(account)"],
		"gcloud auth list --filter=status:ACTIVE --format=value(account)"
	);
	return listed.code === 0
		? listed.output
				.trim()
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line !== "")
		: [];
}

/** Sign in through the browser when no account is active. */
export async function ensureGcloudAuth(ctx: TargetContext): Promise<void> {
	if ((await activeAccounts(ctx)).length > 0) return;
	if (!process.stdin.isTTY) ctx.fail("활성 gcloud 계정이 없습니다. `gcloud auth login` 후 다시 실행하세요.");
	console.log("\n활성 gcloud 계정이 없습니다. 브라우저에서 Google 계정으로 로그인하세요.");
	const login = await ctx.run("gcloud", ["auth", "login"], "gcloud auth login");
	if (login.code !== 0) {
		gcpHint(login.output);
		ctx.fail("gcloud 로그인이 실패했습니다.");
	}
	if ((await activeAccounts(ctx)).length === 0) ctx.fail("gcloud 로그인 후에도 활성 계정이 없습니다.");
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
			"Google Cloud 프로젝트를 정하지 못했습니다.\n" +
				"  --project <프로젝트> 로 주거나 `gcloud config set project <프로젝트>` 를 먼저 실행하세요."
		);
	}
	const listed = await ctx.capture("gcloud", ["projects", "list", "--format=value(projectId)"], "gcloud projects list");
	const ids = listed.output
		.trim()
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	if (listed.code !== 0 || ids.length === 0) {
		gcpHint(listed.output);
		ctx.fail("사용할 수 있는 Google Cloud 프로젝트를 찾지 못했습니다.");
	}
	console.log("\n사용할 수 있는 Google Cloud 프로젝트:");
	for (const id of ids) console.log(`  - ${id}`);
	const chosen = await ctx.askText("프로젝트 ID: ");
	if (chosen === "") ctx.fail("프로젝트를 선택하지 않았습니다.");
	if (!ids.includes(chosen) && !(await ctx.confirm(`목록에 없는 프로젝트입니다. ${chosen} 를 사용할까요?`))) {
		ctx.fail("프로젝트 선택이 취소되었습니다.");
	}
	const set = await ctx.run("gcloud", ["config", "set", "project", chosen], `gcloud config set project ${chosen}`);
	if (set.code !== 0) {
		gcpHint(set.output);
		ctx.fail("기본 프로젝트를 설정하지 못했습니다.");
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
		ctx.fail("Gemini 키 발급에 필요한 API 를 켜지 못했습니다.");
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
			ctx.fail("Gemini 키에 쓸 서비스계정을 만들지 못했습니다.");
		}
	}

	const listed = await ctx.capture(
		"gcloud",
		["beta", "services", "api-keys", "list", `--filter=displayName=${GEMINI_KEY_NAME}`, "--format=json", flag],
		`gcloud beta services api-keys list --filter=displayName=${GEMINI_KEY_NAME} ${flag}`
	);
	if (listed.code !== 0) {
		gcpHint(listed.output);
		ctx.fail("기존 Gemini 키를 조회하지 못했습니다.");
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
		ctx.fail("Gemini API 키를 만들지 못했습니다.");
	}
	const key = jsonField(created.output, "keyString");
	if (key !== "") return key;
	const uid = jsonField(created.output, "uid");
	if (uid === "") ctx.fail("Gemini API 키 문자열을 읽지 못했습니다. 키가 만들어졌는지 확인하세요.");
	return keyString(ctx, uid, flag);
}

/** An access token for the Firestore Admin REST API, from the gcloud login. */
export async function accessToken(ctx: TargetContext): Promise<string> {
	const got = await ctx.capture("gcloud", ["auth", "print-access-token"], "gcloud auth print-access-token");
	const token = got.output.trim().split("\n").pop()?.trim() ?? "";
	if (got.code !== 0 || token === "") {
		gcpHint(got.output);
		ctx.fail("gcloud 접근 토큰을 얻지 못했습니다. `gcloud auth login` 상태를 확인하세요.");
	}
	return token;
}
