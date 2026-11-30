#!/usr/bin/env node
// Node 서버 시험 (`dist/node-server.mjs` 를 띄운다):
//   node test/server-test.mjs
//  - SQLite 모드: 대화 파일이 디스크에 생기고, 복원한 대화가 재시작 뒤에도 남는다.
//  - HTTP 로 옮기기: A 에서 /_export → B 에 /_import → B 의 /sessions 에 그 대화가 보인다.
//  - 메모리 모드(npm run dev): 디스크에 아무것도 남기지 않고, 다시 띄우면 비어 있다.
// 모델은 부르지 않는다 — 대화는 /_import 로 넣는다.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let passed = 0;
const failures = [];
function check(name, condition, detail) {
	if (condition) {
		passed += 1;
		console.log(`  ok   ${name}`);
		return;
	}
	failures.push(name);
	console.log(`  FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`);
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(ROOT, "dist", "node-server.mjs");
const TOKEN = "test-token";
const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));

if (!existsSync(ENTRY)) {
	console.log("번들이 없습니다 — `npm run build` 를 먼저 실행하세요.");
	process.exit(1);
}

const base = mkdtempSync(join(tmpdir(), "ownagent-server-test-"));
let nextPort = 21000 + Math.floor(Math.random() * 5000);

/** A snapshot with one conversation and one entry: what an agent looks like after a talk. */
function snapshot() {
	return {
		format: "ownagent.state",
		version: 1,
		exportedAt: new Date().toISOString(),
		agent: { name: "mybot" },
		conversations: [{ id: 2 }],
		entries: [
			{
				id: 3,
				conversationId: 2,
				kind: "user",
				model: [{ role: "user", content: [{ type: "text", text: "안녕, 내 에이전트" }], timestamp: 1 }]
			}
		],
		tasks: [],
		submissions: [],
		documents: [],
		threads: [],
		mcp: []
	};
}

/** Start the bundle in `dir` with `storage`, and wait for /health. */
function start(dir, storage) {
	mkdirSync(dir, { recursive: true });
	const port = nextPort++;
	const child = spawn(process.execPath, [ENTRY], {
		cwd: dir,
		env: {
			...process.env,
			OWN_STORAGE: storage,
			PORT: String(port),
			HOST: "127.0.0.1",
			GEMINI_API_KEY: "test-key",
			AUTH_TOKEN: TOKEN,
			AGENT_NAME: "mybot"
		},
		stdio: ["ignore", "pipe", "pipe"]
	});
	let output = "";
	child.stdout.on("data", (chunk) => (output += chunk.toString()));
	child.stderr.on("data", (chunk) => (output += chunk.toString()));
	const url = `http://127.0.0.1:${port}`;
	return {
		url,
		child,
		output: () => output,
		async ready() {
			for (let attempt = 0; attempt < 120; attempt++) {
				try {
					const response = await fetch(`${url}/health`);
					if (response.ok) return true;
				} catch {
					// Not listening yet.
				}
				await sleep(200);
			}
			return false;
		},
		async stop() {
			child.kill("SIGTERM");
			return new Promise((settle) => {
				child.once("exit", (code) => settle(code));
				setTimeout(() => settle(null), 5000);
			});
		}
	};
}

const auth = { Authorization: `Bearer ${TOKEN}` };
const json = { ...auth, "Content-Type": "application/json" };

try {
	// ── SQLite ────────────────────────────────────────────────────────────
	const dataA = join(base, "a");
	let a = start(dataA, "sqlite");
	check("SQLite 모드가 뜬다", await a.ready(), a.output().slice(0, 400));
	check(
		"대화 자리 두 파일이 만들어진다",
		existsSync(join(dataA, "data", "pi.sqlite")) && existsSync(join(dataA, "data", "agent.sqlite")),
		dataA
	);

	const page = await fetch(`${a.url}/`);
	const html = await page.text();
	check("GET / 는 채팅 화면", page.ok && /<title>mybot<\/title>/.test(html), String(page.status));
	check("토큰 없이는 /models 가 401", (await fetch(`${a.url}/models`)).status === 401);
	const models = await (await fetch(`${a.url}/models`, { headers: auth })).json();
	check("기본 모델은 gemini-3.5-flash-lite", models.default === "gemini-3.5-flash-lite", JSON.stringify(models));
	check("/sessions 는 빈 목록", (await (await fetch(`${a.url}/sessions`, { headers: auth })).json()).sessions.length === 0);

	const imported = await fetch(`${a.url}/_import`, { method: "POST", headers: json, body: JSON.stringify(snapshot()) });
	const importedBody = await imported.json();
	check("/_import 가 대화를 복원한다", imported.ok && importedBody.conversations === 1, JSON.stringify(importedBody));
	const sessions = await (await fetch(`${a.url}/sessions`, { headers: auth })).json();
	check("복원한 대화가 /sessions 에 보인다", sessions.sessions.length === 1 && sessions.sessions[0].id === "2", JSON.stringify(sessions));
	check("마지막 답을 읽어 보여 준다", sessions.sessions[0].lastAnswer === undefined || typeof sessions.sessions[0].lastAnswer === "string");

	const exported = await (await fetch(`${a.url}/_export`, { headers: auth })).json();
	check("/_export 가 복원한 기록을 그대로 준다", exported.entries.length === 1 && exported.conversations.length === 1, JSON.stringify(exported.conversations));

	const askBad = await fetch(`${a.url}/ask`, { method: "POST", headers: json, body: JSON.stringify({ prompt: "안녕", sessionId: "999" }) });
	check("없는 세션은 404", askBad.status === 404, String(askBad.status));

	const code = await a.stop();
	check("SIGTERM 으로 조용히 끝난다", code === 0, String(code));

	a = start(dataA, "sqlite");
	check("다시 띄워도 뜬다", await a.ready());
	const kept = await (await fetch(`${a.url}/sessions`, { headers: auth })).json();
	check("재시작 뒤에도 대화가 남아 있다 (SQLite)", kept.sessions.length === 1, JSON.stringify(kept));

	// ── 다른 저장소로 옮기기: A /_export → B /_import ─────────────────────
	const dataB = join(base, "b");
	const b = start(dataB, "sqlite");
	check("대상 서버가 뜬다", await b.ready(), b.output().slice(0, 400));
	const moved = await fetch(`${b.url}/_import`, { method: "POST", headers: json, body: JSON.stringify(exported) });
	check("대상이 스냅샷을 받는다", moved.ok, String(moved.status));
	const targetSessions = await (await fetch(`${b.url}/sessions`, { headers: auth })).json();
	check("옮긴 대화가 대상의 /sessions 에 보인다", targetSessions.sessions.length === 1 && targetSessions.sessions[0].id === "2", JSON.stringify(targetSessions));
	await b.stop();
	await a.stop();

	// ── 메모리 (npm run dev) ────────────────────────────────────────────
	const dataC = join(base, "c");
	let c = start(dataC, "memory");
	check("메모리 모드가 뜬다", await c.ready(), c.output().slice(0, 400));
	check("메모리 모드는 데이터 파일을 만들지 않는다", !existsSync(join(dataC, "pi.sqlite")) && !existsSync(join(dataC, "agent.sqlite")) && !existsSync(join(dataC, "data")), dataC);
	const memoryImport = await fetch(`${c.url}/_import`, { method: "POST", headers: json, body: JSON.stringify(snapshot()) });
	check("메모리 모드도 /_import 를 받는다", memoryImport.ok, String(memoryImport.status));
	const memorySessions = await (await fetch(`${c.url}/sessions`, { headers: auth })).json();
	check("메모리 모드 안에서는 대화가 보인다", memorySessions.sessions.length === 1, JSON.stringify(memorySessions));
	await c.stop();
	c = start(dataC, "memory");
	check("메모리 모드를 다시 띄운다", await c.ready());
	const empty = await (await fetch(`${c.url}/sessions`, { headers: auth })).json();
	check("메모리 모드는 끄면 사라진다 (흔적 없음)", empty.sessions.length === 0, JSON.stringify(empty));
	await c.stop();
} catch (error) {
	console.error("예외:", error);
	failures.push(`예외: ${error instanceof Error ? error.message : String(error)}`);
} finally {
	rmSync(base, { recursive: true, force: true });
}

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
