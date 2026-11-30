/**
 * `cf`: Cloudflare Workers + Durable Objects.
 *
 * What goes up is one prebuilt bundle (`dist/cf-worker.mjs` — the Worker and
 * the `Assistant` Durable Object, no install on the target) beside a generated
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
import { fail, type Target, type TargetContext, type TargetResult } from "../kit.ts";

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
	"main": "cf-worker.mjs",
	"compatibility_date": "2026-11-20",
	"compatibility_flags": ["nodejs_compat"],
	"ai": { "binding": "AI" },
	"durable_objects": {
		"bindings": [{ "name": "ASSISTANT", "class_name": "Assistant" }]
	},
	"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Assistant"] }],
	"observability": { "enabled": true }
}
`;
}

/** `wrangler` next to this package when it is installed, else `npx wrangler@<version>`. */
function wranglerOf(ctx: TargetContext): { command: string; prefix: string[]; shown: string } {
	const near = ctx.findBinary(ctx.packageRoot, "wrangler");
	if (near !== null) return { command: near, prefix: [], shown: "wrangler" };
	return { command: "npx", prefix: ["--yes", WRANGLER_SPEC], shown: "npx wrangler" };
}

/** The usual reasons a wrangler run fails, as one line each. */
function hint(output: string): void {
	const text = output.toLowerCase();
	if (/not authenticated|wrangler login|cloudflare_api_token|non-interactive environment|authentication|10000/.test(text)) {
		console.log("\n힌트: wrangler 로그인이 필요합니다. `npx wrangler login` 을 하거나 CLOUDFLARE_API_TOKEN 을 설정하세요.");
	} else if (/enoent|command not found|not found: npx/.test(text)) {
		console.log("힌트: wrangler 를 찾지 못했습니다. 네트워크를 확인하거나 `npm i -g wrangler` 로 설치하세요.");
	} else if (/does not exist|no worker found|worker .* not found|not found \(10090\)/.test(text)) {
		console.log("\n힌트: 그 이름의 Worker 가 없습니다. `wrangler deployments list` 로 실제 이름을 확인하세요.");
	} else if (/code: 10007|already exists|duplicate/.test(text)) {
		console.log("\n힌트: 같은 이름의 Worker 가 이미 있습니다. `ownagent upgrade` 로 코드만 바꾸거나 다른 이름을 쓰세요.");
	} else if (/compatibility|bundle|esbuild/.test(text)) {
		console.log("\n힌트: 번들 단계에서 실패했습니다. `npm run build` 와 `wrangler deploy --dry-run` 으로 먼저 확인하세요.");
	}
}

/** Everything both `create` and `upgrade` need staged for wrangler. */
async function prepare(ctx: TargetContext): Promise<{ dir: string; wrangler: ReturnType<typeof wranglerOf> }> {
	await ctx.ensureBundle(ctx.packageRoot, "cf-worker.mjs");
	const dir = ctx.stage(ctx.packageRoot, ["dist/cf-worker.mjs"], { "wrangler.jsonc": wranglerConfig(ctx.name) });
	// wrangler reads `main` from this copy, so the staged bundle keeps its name.
	return { dir, wrangler: wranglerOf(ctx) };
}

/** The `.workers.dev` URL wrangler printed, or the shape one would have. */
function urlOf(output: string, name: string): string {
	return (
		output.match(/https:\/\/[^\s"'<>]+\.workers\.dev[^\s"'<>]*/)?.[0] ??
		`https://${name}.<계정-서브도메인>.workers.dev`
	);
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
			`${key} 등록이 실패했습니다.\n` +
				`  Worker 는 이미 올라갔습니다. 다시 실행: ${wrangler.shown} secret put ${key} --name ${ctx.name}`
		);
	}
}

async function deploy(ctx: TargetContext): Promise<TargetResult> {
	const model = ctx.modelText(ctx.values, MODELS);
	const prompt = ctx.promptText(ctx.values);
	const { token, generated } = ctx.tokenText(ctx.values);
	const { dir, wrangler } = await prepare(ctx);

	const args = [...wrangler.prefix, "deploy", "cf-worker.mjs", "--name", ctx.name, "--var", `AGENT_NAME:${ctx.name}`];
	if (model !== undefined) args.push("--var", `DEFAULT_MODEL:${model}`);
	const shown = `${wrangler.shown} deploy cf-worker.mjs --name ${ctx.name}`;

	console.log("\n배포 계획");
	console.log("  - 구성: cf (Cloudflare Workers + Durable Objects)");
	console.log(`  - Worker: ${ctx.name}`);
	console.log(`  - 저장: 이 Worker 의 Durable Object SQLite (대화·기억이 여기에 남는다)`);
	console.log(`  - 기본 모델: ${model ?? `${MODELS[0]} (저장소 기본값)`}`);
	console.log(
		`  - 시스템 프롬프트: ${prompt === "" ? "없음 (pi 기본 프롬프트)" : `${prompt.split("\n").length}줄 · ${prompt.length}자`}`
	);
	console.log(`  - 인증 토큰: ${generated ? "새로 생성" : `지정됨 (…${token.slice(-4)})`}`);
	console.log(`  - 작업 디렉터리: ${dir} (끝나면 지운다)`);
	console.log("\n실행할 명령");
	console.log(`  ${shown}`);
	if (prompt !== "") console.log(`  ${wrangler.shown} secret put SYSTEM_PROMPT --name ${ctx.name}   (값은 표준입력)`);
	console.log(`  ${wrangler.shown} secret put AUTH_TOKEN --name ${ctx.name}   (값은 표준입력)`);

	if (ctx.dryRun) {
		console.log("\n드라이런입니다. 배포도, 시크릿 등록도 하지 않았습니다.");
		return { url: `https://${ctx.name}.<계정-서브도메인>.workers.dev`, token, generated };
	}

	const deployed = await ctx.run(wrangler.command, args, shown, undefined, dir);
	if (deployed.code !== 0) {
		hint(deployed.output);
		ctx.fail("배포가 실패했습니다.");
	}

	if (prompt !== "") await putSecret(ctx, wrangler, dir, "SYSTEM_PROMPT", prompt);
	await putSecret(ctx, wrangler, dir, "AUTH_TOKEN", token);

	const url = urlOf(deployed.output, ctx.name);
	console.log(`\n배포 완료: ${ctx.name}`);
	console.log(`  - 주소: ${url}`);
	console.log(`  - 확인: ${(await waitForHealth(url)) ? "GET /health 응답함" : "아직 응답하지 않음 — 잠시 뒤 다시 확인하세요"}`);
	return { url, token, generated };
}

async function upgrade(ctx: TargetContext): Promise<TargetResult> {
	const model = ctx.modelText(ctx.values, MODELS);
	const { dir, wrangler } = await prepare(ctx);

	// Secrets stay on the Worker: they are not part of a deploy and are not touched here.
	const args = [...wrangler.prefix, "deploy", "cf-worker.mjs", "--name", ctx.name, "--var", `AGENT_NAME:${ctx.name}`];
	if (model !== undefined) args.push("--var", `DEFAULT_MODEL:${model}`);
	const shown = `${wrangler.shown} deploy cf-worker.mjs --name ${ctx.name}`;

	console.log("\n업그레이드 계획");
	console.log("  - 구성: cf (Cloudflare Workers + Durable Objects)");
	console.log(`  - Worker: ${ctx.name}`);
	console.log("  - 유지: Durable Object SQLite 의 대화·기억, AUTH_TOKEN, 시스템 프롬프트");
	console.log("  - 교체: Worker 코드(dist/cf-worker.mjs)");
	console.log(`  - 기본 모델: ${model ?? "그대로 (새 세션은 저장소 기본값)"}`);
	console.log("\n실행할 명령");
	console.log(`  ${shown}`);

	if (ctx.dryRun) {
		console.log("\n드라이런입니다. 배포하지 않았습니다.");
		return { url: `https://${ctx.name}.<계정-서브도메인>.workers.dev` };
	}

	const deployed = await ctx.run(wrangler.command, args, shown, undefined, dir);
	if (deployed.code !== 0) {
		hint(deployed.output);
		if (/does not exist|not found|10090/.test(deployed.output)) {
			fail(`그 이름의 Worker 가 없습니다: ${ctx.name}\n  새로 만들려면: ownagent create ${ctx.name} --target cf`);
		}
		ctx.fail("업그레이드가 실패했습니다.");
	}

	const url = urlOf(deployed.output, ctx.name);
	console.log(`\n업그레이드 완료: ${ctx.name}`);
	console.log(`  - 주소: ${url}`);
	console.log(`  - 확인: ${(await waitForHealth(url)) ? "GET /health 응답함" : "아직 응답하지 않음 — 잠시 후 다시 확인하세요"}`);
	return { url };
}

async function destroy(ctx: TargetContext): Promise<void> {
	const wrangler = wranglerOf(ctx);
	const args = [...wrangler.prefix, "delete", "--name", ctx.name, "--force"];
	// wrangler reads a config even to delete, so it runs against a staged copy.
	const dir = ctx.stage(ctx.packageRoot, [], { "wrangler.jsonc": wranglerConfig(ctx.name) });

	console.log("\n삭제 계획");
	console.log("  - 구성: cf (Cloudflare Workers + Durable Objects)");
	console.log(`  - Worker: ${ctx.name}`);
	console.log("  - Durable Object SQLite 대화·기억과 시크릿(AUTH_TOKEN·SYSTEM_PROMPT)도 함께 사라진다");
	console.log("\n실행할 명령");
	console.log(`  ${wrangler.shown} ${args.join(" ")}`);

	if (!(await ctx.approveDestroy(ctx.name, ctx.values))) {
		console.log("\n드라이런입니다. 아무것도 지우지 않았습니다.");
		return;
	}

	const deleted = await ctx.run(wrangler.command, args, `${wrangler.shown} ${args.join(" ")}`, undefined, dir);
	if (deleted.code !== 0) {
		hint(deleted.output);
		ctx.fail("Worker 삭제가 실패했습니다.");
	}
	console.log(`\n삭제 완료: ${ctx.name}`);
	console.log(`  - 확인: ${wrangler.shown} deployments list  (목록에 없으면 지워진 것이다)`);
}

export const cf: Target = {
	key: "cf",
	title: "Cloudflare Workers + Durable Objects",
	detail: "카드 등록 없이 무료 사용 한도 안에서 바로 시작한다. 대화는 Worker 의 Durable Object SQLite 에 남는다.",
	models: MODELS,
	needsKey: false,
	deploy,
	upgrade,
	destroy
};
