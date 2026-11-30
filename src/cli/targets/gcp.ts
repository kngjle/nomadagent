/**
 * `gcp`: Cloud Run + Firestore.
 *
 * One container runs `dist/node-server.mjs` (the same bundle a plain server
 * runs), and its conversations live in Firestore — this agent's own database,
 * `<name>-db`, at its root. The database is created with the indexes the
 * Firestore storage reads by, and `delete` takes the database with the
 * service, so nothing of this agent is left in the project.
 *
 * `--max-instances=1` is not a cost choice: pi keeps one process writing a
 * storage at a time, so the agent runs as one instance.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GEMINI_MODELS } from "../../agent/models.ts";
import { fail, type Target, type TargetContext, type TargetResult } from "../kit.ts";
import {
	FIRESTORE_INDEXES,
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
	gcpHint,
	resolveProject
} from "../lib/gcloud.ts";

/** The Gemini models Cloud Run runs; the first is the default. */
const MODELS = GEMINI_MODELS.map((model) => model.id);

/** Cloud Build reads this to decide what not to upload. */
const GCLOUDIGNORE = `# Cloud Build 업로드에서 뺄 것 — 이미지에는 Dockerfile 이 복사하는 dist/node-server.mjs 만 필요하다.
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
			`에이전트 이름 ${JSON.stringify(ctx.name)} 의 전용 Firestore 데이터베이스 ${JSON.stringify(database)} 를 쓸 수 없습니다.\n` +
				`  이유: ${problem}\n` +
				"  이 구성은 에이전트마다 자기 데이터베이스(<이름>-db)를 만듭니다.\n" +
				"  이름을 바꾸거나 --target cf · --target server 를 쓰세요."
		);
	}
	return database;
}

/** The `gcloud run deploy` environment, as YAML a container reads. Values are JSON strings, so a multi-line prompt survives. */
function envFileText(input: {
	project: string;
	database: string;
	model: string;
	prompt: string;
	token: string;
	geminiKey: string;
	name: string;
	mask?: boolean;
}): string {
	const lines = [
		`OWN_STORAGE: "firestore"`,
		`FIRESTORE_PROJECT_ID: ${JSON.stringify(input.project)}`,
		`FIRESTORE_DATABASE: ${JSON.stringify(input.database)}`,
		`GEMINI_API_KEY: ${JSON.stringify(input.mask === true ? "***" : input.geminiKey)}`,
		`AUTH_TOKEN: ${JSON.stringify(input.mask === true ? "***" : input.token)}`,
		`DEFAULT_MODEL: ${JSON.stringify(input.model)}`,
		`AGENT_NAME: ${JSON.stringify(input.name)}`
	];
	if (input.prompt !== "") lines.push(`SYSTEM_PROMPT: ${JSON.stringify(input.prompt)}`);
	return `${lines.join("\n")}\n`;
}

/** The commands a create plans, in the order it runs them. */
function plannedSteps(input: { name: string; project: string; region: string; database: string }): string[] {
	const flag = ` --project=${input.project}`;
	const indexes = `https://firestore.googleapis.com/v1/projects/${input.project}/databases/${input.database}/collectionGroups/<컬렉션>/indexes`;
	return [
		`gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com firestore.googleapis.com${flag}`,
		`gcloud firestore databases create --database=${input.database} --location=${input.region} --type=firestore-native${flag}  (없을 때만)`,
		`GET/POST ${indexes}  (__name__ DESCENDING ${FIRESTORE_INDEXES.length}개 · READY 까지 대기)`,
		`gcloud run deploy ${input.name} --source . --region=${input.region}${flag} --allow-unauthenticated --max-instances=1 --timeout=3600 --memory=512Mi --env-vars-file=<임시 파일>`,
		`gcloud run services describe ${input.name} --region=${input.region}${flag} --format=value(status.url)`
	];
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

/** Create the API services, the agent's database, and its indexes; report each. */
async function prepareProject(
	ctx: TargetContext,
	input: { project: string; region: string; database: string }
): Promise<{ created: string[]; kept: string[]; failed: { collection: string; reason: string }[]; pending: string[] }> {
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
		ctx.fail("API 사용 설정이 실패했습니다.");
	}

	console.log(`\nFirestore 데이터베이스 ${input.database} 를 확인합니다…`);
	const described = await ctx.capture(
		"gcloud",
		["firestore", "databases", "describe", `--database=${input.database}`, `--project=${input.project}`],
		`gcloud firestore databases describe --database=${input.database} --project=${input.project}`
	);
	if (described.code === 0) {
		console.log(`이미 있는 ${input.database} 데이터베이스를 씁니다.`);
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
			ctx.fail(`Firestore 데이터베이스 ${input.database} 를 만들지 못했습니다.`);
		}
		console.log(`${input.database} 데이터베이스를 만들었습니다 (${input.region}, FIRESTORE_NATIVE).`);
	}

	console.log(`\nFirestore 인덱스를 확인합니다… (${input.database} 의 __name__ 내림차순)`);
	const indexes = await ensureIndexes({
		project: input.project,
		database: input.database,
		token: await accessToken(ctx),
		log: (line) => console.log(line)
	});
	if (indexes.created.length > 0) console.log(`  새로 만든 인덱스 ${indexes.created.length}개`);
	if (indexes.kept.length > 0) console.log(`  이미 있던 인덱스 ${indexes.kept.length}개 — 건너뜀`);
	if (indexes.pending.length > 0) {
		console.log(
			`  아직 만드는 중: ${indexes.pending.join(", ")} — 보통 몇 분 걸립니다.\n` +
				"  만드는 중이어도 배포는 계속합니다. 다 되기 전에는 최신 순(내림차순) 읽기가 400 으로 실패할 수 있습니다."
		);
	}
	if (indexes.failed.length > 0) {
		console.log("  만들지 못한 인덱스:");
		for (const { collection, reason } of indexes.failed) console.log(`    - ${collection}: ${reason}`);
		console.log("  인덱스가 없으면 최신 순 읽기가 400 으로 실패합니다. 콘솔에서 만들 수 있습니다:");
		console.log(`    https://console.cloud.google.com/firestore/databases/${input.database}/indexes?project=${input.project}`);
		console.log("  (필요한 역할: Cloud Datastore 색인 관리자 roles/datastore.indexAdmin 또는 편집자)");
	}
	return indexes;
}

/** `gcloud run deploy` from a staged source tree. The env file is written outside it under mode 0600. */
async function runDeploy(
	ctx: TargetContext,
	input: {
		project: string;
		region: string;
		model: string;
		prompt: string;
		token: string;
		geminiKey: string;
		/** `false` keeps the service's current environment (an upgrade). */
		withEnv: boolean;
	}
): Promise<string> {
	await ctx.ensureBundle(ctx.packageRoot, "node-server.mjs");
	const dir = ctx.stage(ctx.packageRoot, ["dist/node-server.mjs", "Dockerfile", ".dockerignore"], {
		".gcloudignore": GCLOUDIGNORE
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
	let envDir: string | undefined;
	try {
		if (input.withEnv) {
			envDir = mkdtempSync(join(tmpdir(), "ownagent-env-"));
			const envPath = join(envDir, "env.yaml");
			writeFileSync(
				envPath,
				envFileText({
					project: input.project,
					database: databaseIdFor(ctx.name),
					model: input.model,
					prompt: input.prompt,
					token: input.token,
					geminiKey: input.geminiKey,
					name: ctx.name
				}),
				{ mode: 0o600 }
			);
			args.push("--env-vars-file", envPath);
		}
		const deployed = await ctx.run(
			"gcloud",
			args,
			`gcloud run deploy ${ctx.name} --source . --region=${input.region} --project=${input.project} --allow-unauthenticated --max-instances=1${input.withEnv ? " --env-vars-file <임시 파일>" : ""}`,
			undefined,
			dir
		);
		if (deployed.code !== 0) {
			gcpHint(deployed.output);
			ctx.fail("Cloud Run 배포가 실패했습니다.");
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
	if (url === undefined || url === "") fail("서비스는 올라갔지만 주소를 읽지 못했습니다. `gcloud run services describe` 로 확인하세요.");
	return url;
}

async function deploy(ctx: TargetContext): Promise<TargetResult> {
	const model = ctx.modelText(ctx.values, MODELS) ?? MODELS[0];
	const prompt = ctx.promptText(ctx.values);
	const { token, generated } = ctx.tokenText(ctx.values);
	const region = ctx.textOf(ctx.values, "region", "--region") || DEFAULT_REGION;
	const database = databaseOf(ctx);
	await ensureGcloud(ctx);
	if (!ctx.dryRun) await ensureGcloudAuth(ctx);
	const project = await resolveProject(ctx, ctx.textOf(ctx.values, "project", "--project"));
	const shownProject = project === "" ? "<gcloud 기본 프로젝트>" : project;

	// An empty key means "make one in this project": `ensureGeminiKey` does that
	// after the plan, so the key itself is never printed.
	let geminiKey = ctx.geminiKey;

	console.log("\nCloud Run + Firestore 배포 계획");
	console.log(`  - 서비스: ${ctx.name} (${region}, 프로젝트 ${shownProject})`);
	console.log("  - 실행: Cloud Run 1 인스턴스 (max-instances=1) · 요청 제한시간 3600초 · 메모리 512Mi");
	console.log(`  - 저장: Firestore 데이터베이스 ${database} (${region}, FIRESTORE_NATIVE) — 문서는 DB 루트`);
	console.log("  - 분리: 이 에이전트만의 DB — (default) 와 다른 에이전트의 <이름>-db 를 쓰지 않는다");
	console.log(`  - 인덱스: ${database} 에 __name__ 내림차순 ${FIRESTORE_INDEXES.length}개 (없는 것만 생성 · READY 까지 대기)`);
	console.log("  - 인증: Cloud Run 은 공개, API 는 AUTH_TOKEN Bearer 로 잠금");
	console.log(`  - 기본 모델: ${model}`);
	console.log(
		`  - 시스템 프롬프트: ${prompt === "" ? "없음 (pi 기본 프롬프트)" : `${prompt.split("\n").length}줄 · ${prompt.length}자`}`
	);
	console.log(`  - 인증 토큰: ${generated ? "새로 생성" : `지정됨 (…${token.slice(-4)})`}`);
	console.log(`  - Gemini 키: ${geminiKey === "" ? "같은 프로젝트에 새로 발급 (서비스계정 바인딩)" : "지정됨 (--gemini-key 또는 GEMINI_API_KEY)"}`);
	console.log("  - 비용: Cloud Run·Firestore 월간 무료 사용량 안이면 0원, 넘은 만큼만 과금");
	console.log("\n실행할 gcloud 명령");
	for (const line of plannedSteps({ name: ctx.name, project: shownProject, region, database })) console.log(`  ${line}`);
	console.log("\n환경변수 파일 (--env-vars-file)");
	for (const line of envFileText({ project: shownProject, database, model, prompt, token, geminiKey, name: ctx.name, mask: true }).split("\n")) {
		if (line !== "") console.log(`  ${line}`);
	}

	if (ctx.dryRun) {
		console.log("\n드라이런입니다. API 도 켜지 않고, Firestore 도 만들지 않고, 배포도 하지 않았습니다.");
		return { url: `https://${ctx.name}-<해시>.${region}.run.app`, token, generated };
	}

	if (geminiKey === "") {
		geminiKey = await ensureGeminiKey(ctx, project);
		console.log("Gemini 키를 같은 프로젝트에 발급해 넣었습니다 (화면에 남기지 않는다).");
	}

	await prepareProject(ctx, { project, region, database });
	const url = await runDeploy(ctx, { project, region, model, prompt, token, geminiKey, withEnv: true });

	console.log(`\n배포 완료: ${ctx.name}`);
	console.log(`  - 주소: ${url}`);
	console.log(`  - 확인: ${(await waitForHealth(url)) ? "GET /health 응답함" : "아직 응답하지 않음 — 1~2분 뒤 다시 확인하세요"}`);
	console.log(`  - 대화: Firestore ${project} · 데이터베이스 ${database}`);
	console.log(`  - 로그: gcloud run services logs read ${ctx.name} --region=${region} --project=${project}`);
	return { url, token, generated };
}

async function upgrade(ctx: TargetContext): Promise<TargetResult> {
	const model = ctx.modelText(ctx.values, MODELS);
	const region = ctx.textOf(ctx.values, "region", "--region") || DEFAULT_REGION;
	const database = databaseIdFor(ctx.name);
	if (databaseIdError(database) !== null) databaseOf(ctx);
	await ensureGcloud(ctx);
	if (!ctx.dryRun) await ensureGcloudAuth(ctx);
	const project = await resolveProject(ctx, ctx.textOf(ctx.values, "project", "--project"));
	const shownProject = project === "" ? "<gcloud 기본 프로젝트>" : project;

	console.log("\n업그레이드 계획");
	console.log("  - 구성: gcp (Cloud Run + Firestore)");
	console.log(`  - 서비스: ${ctx.name} (${region}, 프로젝트 ${shownProject})`);
	console.log(`  - 유지: Firestore 데이터베이스 ${database} 의 대화·기억, 서비스의 환경변수(AUTH_TOKEN·Gemini 키·프롬프트)`);
	console.log("  - 교체: 컨테이너 이미지 (dist/node-server.mjs)");
	console.log(`  - 기본 모델: ${model ?? "그대로"}`);
	console.log("\n실행할 명령");
	console.log(
		`  gcloud run deploy ${ctx.name} --source . --region=${region} --project=${shownProject} --allow-unauthenticated --max-instances=1 --timeout=3600 --memory=512Mi`
	);

	if (ctx.dryRun) {
		console.log("\n드라이런입니다. 배포하지 않았습니다.");
		return { url: `https://${ctx.name}-<해시>.${region}.run.app` };
	}

	// No env file: Cloud Run keeps the environment the service already has, so
	// the token and the Gemini key survive the new image.
	const url = await runDeploy(ctx, {
		project,
		region,
		model: model ?? MODELS[0],
		prompt: "",
		token: "",
		geminiKey: "",
		withEnv: false
	});
	console.log(`\n업그레이드 완료: ${ctx.name}`);
	console.log(`  - 주소: ${url}`);
	console.log(`  - 확인: ${(await waitForHealth(url)) ? "GET /health 응답함" : "아직 응답하지 않음 — 1~2분 뒤 다시 확인하세요"}`);
	return { url };
}

async function destroy(ctx: TargetContext): Promise<void> {
	const region = ctx.textOf(ctx.values, "region", "--region") || DEFAULT_REGION;
	await ensureGcloud(ctx);
	if (!ctx.dryRun) await ensureGcloudAuth(ctx);
	const project = await resolveProject(ctx, ctx.textOf(ctx.values, "project", "--project"));
	const shownProject = project === "" ? "<gcloud 기본 프로젝트>" : project;
	const projectArgs = project === "" ? [] : [`--project=${project}`];
	const database = databaseIdFor(ctx.name);
	const databaseProblem = databaseIdError(database);

	let deleteData = ctx.values["delete-data"] === true;
	if (deleteData && databaseProblem !== null) {
		ctx.fail(
			`에이전트 이름 ${JSON.stringify(ctx.name)} 의 전용 Firestore 데이터베이스 ${JSON.stringify(database)} 를 쓸 수 없습니다.\n` +
				`  이유: ${databaseProblem}\n` +
				"  이 이름으로는 전용 데이터베이스가 만들어지지 않았으니 지울 데이터도 없습니다.\n" +
				"  서비스만 지우려면 --delete-data 를 빼고 다시 실행하세요."
		);
	}
	if (!deleteData && !ctx.dryRun && databaseProblem === null && process.stdin.isTTY) {
		deleteData = await ctx.confirmNo(
			`전용 Firestore 데이터베이스 ${database} 도 지울까요? (대화·인덱스가 함께 사라지고, (default)·다른 에이전트 DB 는 그대로)`
		);
	}

	console.log("\n삭제 계획");
	console.log("  - 구성: gcp (Cloud Run + Firestore)");
	console.log(`  - 서비스: ${ctx.name} (${region}, 프로젝트 ${shownProject})`);
	console.log(
		`  - Firestore 데이터베이스: ${
			databaseProblem !== null
				? `지울 전용 데이터베이스가 없다 (${databaseProblem})`
				: deleteData
					? `지운다 — ${database} 를 통째로 (문서·인덱스 함께, 되돌릴 수 없다)`
					: `그대로 둔다 — ${database} (다시 배포하면 그대로 이어진다)`
		}`
	);
	console.log("    (default) 데이터베이스와 다른 에이전트의 <다른 이름>-db 는 건드리지 않는다");
	console.log("\n실행할 gcloud 명령");
	console.log(`  gcloud run services delete ${ctx.name} --region=${region}${project === "" ? "" : ` --project=${project}`} --quiet`);

	if (!(await ctx.approveDestroy(ctx.name, ctx.values))) {
		console.log("\n드라이런입니다. 서비스도 데이터베이스도 지우지 않았습니다.");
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
		ctx.fail("Cloud Run 서비스를 지우지 못했습니다.");
	}
	console.log(deleted.code === 0 ? `\n서비스를 지웠습니다: ${ctx.name}` : `\n서비스가 이미 없습니다: ${ctx.name}`);

	if (!deleteData) {
		console.log(
			databaseProblem === null
				? `  - Firestore 데이터베이스는 그대로 둡니다: ${database}`
				: "  - Firestore: 이 이름의 전용 데이터베이스가 없다 — 지울 것도 없다"
		);
		return;
	}

	console.log(`\nFirestore 데이터베이스 ${database} 를 지웁니다…`);
	try {
		const result = await deleteDatabase({
			project,
			database,
			token: await accessToken(ctx),
			log: (line) => console.log(line)
		});
		console.log(`\n삭제 완료: ${ctx.name}`);
		console.log("  - 서비스: 지움");
		console.log(
			result.missing
				? `  - Firestore: 데이터베이스 ${database} 가 이미 없습니다 (건너뜀)`
				: `  - Firestore: 데이터베이스 ${database} 지움 — 문서와 인덱스가 함께 사라졌다`
		);
		if (!result.missing) console.log(`  - 참고: 지운 DB 이름 ${database} 는 약 5분 뒤 다시 쓸 수 있다`);
	} catch (error) {
		console.error(`\n${error instanceof Error ? error.message : String(error)}`);
		fail(
			`Firestore 데이터베이스 ${database} 를 지우지 못했습니다. 서비스는 이미 지워졌습니다.\n` +
				`  남은 곳: 프로젝트 ${project} 의 데이터베이스 ${database} (문서·인덱스)\n` +
				`  다시 실행: ownagent delete ${ctx.name} --target gcp --project ${project} --delete-data`
		);
	}
}

export const gcp: Target = {
	key: "gcp",
	title: "GCP Cloud Run + Firestore",
	detail:
		"결제 수단 등록이 필요하고, 월간 무료 사용량 안에서 서버리스로 돌린다. 대화는 이 에이전트만의 Firestore 데이터베이스(<이름>-db)에 남는다.",
	models: MODELS,
	needsKey: true,
	deploy,
	upgrade,
	destroy
};
