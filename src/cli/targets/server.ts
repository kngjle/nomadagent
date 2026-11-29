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
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { GEMINI_MODELS } from "../../agent/models.ts";
import { fail, type Target, type TargetContext, type TargetResult } from "../kit.ts";

/** The Gemini models a plain server runs; the first is the default. */
const MODELS = GEMINI_MODELS.map((model) => model.id);

/** Where one agent's files live on its host. */
function agentDir(ctx: TargetContext): string {
	const root = ctx.textOf(ctx.values, "dir", "--dir") || join(homedir(), ".ownagent");
	return `${root}/agents/${ctx.name}`;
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
		`OWN_STORAGE=sqlite`,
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

/** The `AUTH_TOKEN` of an `agent.env`, or `""`. */
function tokenOf(text: string): string {
	const match = /^AUTH_TOKEN='((?:[^']|'\\'')*)'$/m.exec(text);
	if (match?.[1] !== undefined) return match[1].replaceAll(`'\\''`, "'");
	const plain = /^AUTH_TOKEN=(.+)$/m.exec(text);
	return plain?.[1]?.trim() ?? "";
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
		ctx.fail("원격 서버에 디렉터리를 만들지 못했습니다. SSH 접속과 경로를 확인하세요.");
	}
	const local = ctx.stage(ctx.packageRoot, [], { "agent.env": env }, "ownagent-env-");
	try {
		const copied = await ctx.run(
			"scp",
			["-q", bundle, join(local, "agent.env"), `${host}:${dir}/`],
			`scp ${basename(bundle)} agent.env ${host}:${dir}/`
		);
		if (copied.code !== 0) {
			ctx.fail("원격 서버로 파일을 복사하지 못했습니다 (scp). SSH 접속을 확인하세요.");
		}
	} finally {
		rmSync(local, { recursive: true, force: true });
	}
	await ctx.run("ssh", [host, `chmod 600 ${quote(join(dir, "agent.env"))}`], `ssh ${host} chmod 600 agent.env`);
}

/** The token an existing deployment already uses, so `upgrade` keeps it. */
async function existingToken(ctx: TargetContext, dir: string): Promise<string> {
	const host = hostOf(ctx);
	if (host === "") {
		const path = join(dir, "agent.env");
		return existsSync(path) ? tokenOf(readFileSync(path, "utf8")) : "";
	}
	const got = await ctx.capture("ssh", [host, `cat ${quote(join(dir, "agent.env"))} 2>/dev/null`], `ssh ${host} cat agent.env`);
	return got.code === 0 ? tokenOf(got.output) : "";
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
		fail("server 구성은 Linux·macOS 또는 --host 의 원격 서버에서 지원합니다. Cloudflare(cf) 구성을 쓰세요.");
	}
	const dir = agentDir(ctx);
	const host = hostOf(ctx);
	const port = ctx.portOf(ctx.values);
	const model = ctx.modelText(ctx.values, MODELS) ?? MODELS[0];
	const prompt = ctx.promptText(ctx.values);
	let given = ctx.tokenText(ctx.values, keepToken ? "none" : "generate");

	console.log(keepToken ? "\n업그레이드 계획" : "\n배포 계획");
	console.log("  - 구성: server (Node + SQLite)");
	console.log(`  - 위치: ${host === "" ? "이 기기" : host} ${dir}`);
	console.log(`  - 주소: http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}/`);
	console.log(`  - 저장: ${dir}/data (SQLite — 대화·기억이 여기에 남는다)`);
	console.log(`  - 기본 모델: ${model}`);
	console.log(
		`  - 시스템 프롬프트: ${prompt === "" ? "없음 (pi 기본 프롬프트)" : `${prompt.split("\n").length}줄 · ${prompt.length}자`}`
	);
	const existing = ctx.dryRun ? "" : await existingToken(ctx, dir);
	if (keepToken && given.token === "") given = { token: existing, generated: false };
	console.log(
		`  - 인증 토큰: ${
			given.token === "" ? "없음 (주소를 아는 누구나 쓸 수 있다)" : given.generated ? "새로 생성" : `지정됨 (…${given.token.slice(-4)})`
		}`
	);

	if (ctx.dryRun) {
		console.log("\n드라이런입니다. 파일도 만들지 않고, 프로세스도 띄우지 않았습니다.");
		return { url: `http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}`, token: given.token, generated: given.generated };
	}

	if (given.token === "" && !keepToken) {
		// A server on the owner's own machine is reachable to whoever it is opened
		// to; without a token the API is open, so say so rather than lock it silently.
		console.log("\n주의: AUTH_TOKEN 없이 배포합니다 — 포트를 여는 누구나 쓸 수 있습니다. `--token` 또는 `--generate-token` 으로 잠글 수 있습니다.");
	}

	const bundle = await ctx.ensureBundle(ctx.packageRoot, "node-server.mjs");
	const env = envText({ port, geminiKey: ctx.geminiKey, token: given.token, model, prompt, name: ctx.name });
	if (host === "") writeLocal(ctx, dir, env, bundle);
	else await writeRemote(ctx, host, dir, env, bundle);

	const started = await shellOn(ctx, `cd ${dir} && nohup node node-server.mjs >> ownagent.log 2>&1 & echo $! > pid`);
	if (started.code !== 0) ctx.fail("에이전트를 시작하지 못했습니다. 위 출력을 확인하세요.");
	const up = await waitForHealth(() => healthy(ctx, port));
	console.log(`\n${keepToken ? "업그레이드" : "배포"} 완료: ${ctx.name}`);
	console.log(`  - 주소: http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}/`);
	console.log(`  - 확인: ${up ? "GET /health 응답함" : "아직 응답하지 않음 — ownagent.log 를 확인하세요"}`);
	console.log(`  - 로그: ${host === "" ? `${dir}/ownagent.log` : `ssh ${host} tail -f ${dir}/ownagent.log`}`);
	if (given.token !== "") console.log(`  - API: curl -H "Authorization: Bearer <토큰>" http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}/sessions`);
	return { url: `http://${host === "" ? "127.0.0.1" : hostName(host)}:${port}`, token: given.token, generated: given.generated };
}

async function destroy(ctx: TargetContext): Promise<void> {
	const dir = agentDir(ctx);
	const host = hostOf(ctx);
	console.log("\n삭제 계획");
	console.log("  - 구성: server (Node + SQLite)");
	console.log(`  - 위치: ${host === "" ? "이 기기" : host} ${dir}`);
	console.log("  - 프로세스를 멈추고, SQLite 대화·기억과 환경변수(토큰 포함)를 함께 지운다");

	if (!(await ctx.approveDestroy(ctx.name, ctx.values))) {
		console.log("\n드라이런입니다. 아무것도 지우지 않았습니다.");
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
		if (stopped.code !== 0) ctx.fail("원격 서버에서 지우지 못했습니다. SSH 접속을 확인하세요.");
	}
	console.log(`\n삭제 완료: ${ctx.name}`);
}

export const server: Target = {
	key: "server",
	title: "내 서버 (Node + SQLite)",
	detail: "이 기기나 --host 의 서버에서 Node 프로세스로 상시 실행한다. 대화는 그 기기의 SQLite 파일에 남는다. 비용은 서버 값뿐이다.",
	models: MODELS,
	needsKey: true,
	deploy: (ctx) => install(ctx, false),
	upgrade: (ctx) => install(ctx, true),
	destroy
};
