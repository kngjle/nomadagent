#!/usr/bin/env node
// Node 서버 시험 (`dist/node-server.mjs` 를 띄운다):
//   node test/server-test.mjs
//  - SQLite 모드: 한 파일(`data/agent.sqlite`)만 생기고, pi 의 `pi_*` 테이블과 서버
//    자신의 `agui_threads`·`mcp_servers` 테이블이 그 파일에 함께 있다. 복원한 대화가
//  재시작 뒤에도 남는다.
//  - HTTP 로 옮기기: A 에서 /_export → B 에 /_import → B 의 /threads 에 그 대화가 보인다.
//  - 메모리 모드(npm run dev): 디스크에 아무것도 남기지 않고, 다시 띄우면 비어 있다.
//  - 번들 회귀: /run 이 모델을 부르는 자리에서 `Dynamic require of ...` 로 죽지 않는다.
// 대화는 /_import 로 넣고, 모델을 부르는 것은 마지막 회귀 한 번뿐이다(가짜 열쇠라 400 으로 끝난다).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { openSqliteRuntime } from "../src/runtimes/node-server.ts";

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
		// 대화의 제목: 첫 질문(첫 사용자 기록과 같은 글).
		titles: [{ conversationId: "2", title: "안녕, 내 에이전트" }],
		mcp: [],
		// 주인이 웹 UI 에서 저장한 프로바이더 설정: 키도 스냅샷과 함께 옮긴다.
		settings: { providers: { google: { enabled: true, apiKey: "test-key" } }, defaultModel: "" }
	};
}

/** A SQLite file's table names, read straight from `sqlite_master`. */
function tablesIn(file) {
	const db = new DatabaseSync(file);
	try {
		return db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
			.all()
			.map((row) => String(row.name));
	} finally {
		db.close();
	}
}

/** How many rows a SQLite file's table holds (0 when the table is not there). */
function rowsIn(file, table) {
	const db = new DatabaseSync(file);
	try {
		const known = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
		if (known === undefined) return 0;
		return Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
	} finally {
		db.close();
	}
}

/** Start the bundle in `dir` with `storage`; `extra` overrides the environment it gets. */
function start(dir, storage, extra = {}) {
	mkdirSync(dir, { recursive: true });
	const port = nextPort++;
	const child = spawn(process.execPath, [ENTRY], {
		cwd: dir,
			env: {
			...process.env,
			STORAGE: storage,
			PORT: String(port),
			HOST: "127.0.0.1",
			AUTH_TOKEN: TOKEN,
			AGENT_NAME: "mybot",
			...extra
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
		/** Wait for the process to end, without waiting for /health. */
		async exited() {
			return new Promise((settle) => {
				child.once("exit", (code) => settle(code));
				setTimeout(() => settle(null), 10000);
			});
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
		"대화 자리는 한 파일(data/agent.sqlite)이다",
		existsSync(join(dataA, "data", "agent.sqlite")) && !existsSync(join(dataA, "data", "pi.sqlite")),
		dataA
	);

	const page = await fetch(`${a.url}/`);
	const html = await page.text();
	check("GET / 는 채팅 화면", page.ok && /<title>mybot<\/title>/.test(html), String(page.status));
	check("토큰 없이는 /models 가 401", (await fetch(`${a.url}/models`)).status === 401);
	check("/threads 는 빈 목록", (await (await fetch(`${a.url}/threads`, { headers: auth })).json()).threads.length === 0);

	const imported = await fetch(`${a.url}/_import`, { method: "POST", headers: json, body: JSON.stringify(snapshot()) });
	const importedBody = await imported.json();
	check("/_import 가 대화를 복원한다", imported.ok && importedBody.conversations === 1, JSON.stringify(importedBody));
	check("/_import 가 프로바이더 설정도 복원한다", importedBody.settings === 1, JSON.stringify(importedBody));
	const models = await (await fetch(`${a.url}/models`, { headers: auth })).json();
	check("기본 모델은 Google 의 대표 모델 gemini-3.5-flash-lite", models.default === "gemini-3.5-flash-lite", JSON.stringify(models));
	const settingsAfterImport = await (await fetch(`${a.url}/settings`, { headers: auth })).json();
	check(
		"복원한 키는 저장되었다고만 나온다",
		settingsAfterImport.providers.find((provider) => provider.id === "google")?.hasKey === true &&
			!JSON.stringify(settingsAfterImport).includes("test-key"),
		JSON.stringify(settingsAfterImport.providers)
	);
	const threads = await (await fetch(`${a.url}/threads`, { headers: auth })).json();
	check("복원한 대화가 /threads 에 보인다", threads.threads.length === 1 && threads.threads[0].id === "2", JSON.stringify(threads));
	check(
		"제목이 있으면 첫 질문을 제목으로 준다",
		threads.threads[0].title === "안녕, 내 에이전트",
		JSON.stringify(threads.threads[0])
	);

	// One conversation read back whole: the request the chat page opens a
	// saved conversation with, over the real store.
	const stored401 = await fetch(`${a.url}/threads/2`);
	check("history: 401 without the token", stored401.status === 401, String(stored401.status));
	const stored = await fetch(`${a.url}/threads/2`, { headers: auth });
	const storedBody = await stored.json();
	check(
		"history: GET /threads/2 returns the restored transcript",
		stored.ok &&
			storedBody.id === "2" &&
			storedBody.messages.length === 1 &&
			storedBody.messages[0].content === "안녕, 내 에이전트",
		JSON.stringify(storedBody).slice(0, 300)
	);
	check(
		"history: GET /threads/2 returns the thread's state",
		storedBody.state !== null && typeof storedBody.state === "object",
		JSON.stringify(storedBody.state)
	);
	const absent = await fetch(`${a.url}/threads/999`, { headers: auth });
	check("history: an unknown thread is 404", absent.status === 404, String(absent.status));
	const afterMiss = await (await fetch(`${a.url}/threads`, { headers: auth })).json();
	check("history: a miss leaves no conversation behind", afterMiss.threads.length === 1, JSON.stringify(afterMiss));

	const exported = await (await fetch(`${a.url}/_export`, { headers: auth })).json();
	check("/_export 가 복원한 기록을 그대로 준다", exported.entries.length === 1 && exported.conversations.length === 1, JSON.stringify(exported.conversations));
	check("/_export 가 대화 제목을 담는다", exported.titles?.length === 1 && exported.titles[0].title === "안녕, 내 에이전트", JSON.stringify(exported.titles));
	check("/_export 가 프로바이더 설정을 담는다", exported.settings?.providers?.google?.apiKey === "test-key", JSON.stringify(exported.settings));

	const removedAsk = await fetch(`${a.url}/ask`, { method: "POST", headers: json, body: JSON.stringify({ prompt: "안녕" }) });
	check("없어진 /ask 는 404", removedAsk.status === 404, String(removedAsk.status));

	const code = await a.stop();
	check("SIGTERM 으로 조용히 끝난다", code === 0, String(code));

	const tables = tablesIn(join(dataA, "data", "agent.sqlite"));
	check(
		"pi 의 표가 `pi_` 접두사로 그 파일에 있다",
		["pi_conversations", "pi_entries", "pi_tasks", "pi_submissions", "pi_documents"].every((name) => tables.includes(name)),
		tables.join(", ")
	);
	check(
		"서버 자신의 표(agui_threads·mcp_servers)가 같은 파일에 공존한다",
		["agui_threads", "mcp_servers"].every((name) => tables.includes(name)),
		tables.join(", ")
	);
	check(
		"스레드의 상태·제목은 agui_threads 한 표에 있다",
		!["agui_state", "agui_titles"].some((name) => tables.includes(name)),
		tables.join(", ")
	);
	check("pi 의 표에 접두사 없는 사본이 없다", !tables.includes("conversations") && !tables.includes("entries"), tables.join(", "));

	// 예전 모양의 파일(이 변경 전 배포)을 열면 링크는 지키고 새 칸을 더한다.
	const legacyDir = mkdtempSync(join(tmpdir(), "ownagent-legacy-"));
	const legacy = new DatabaseSync(join(legacyDir, "agent.sqlite"));
	legacy.exec("CREATE TABLE agui_threads (thread_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL)");
	legacy.prepare("INSERT INTO agui_threads (thread_id, conversation_id) VALUES (?, ?)").run("thr-old", "3");
	legacy.close();
	const legacyRuntime = await openSqliteRuntime(legacyDir);
	check("예전 파일의 링크는 그대로다", (await legacyRuntime.threads.conversation("thr-old")) === "3");
	await legacyRuntime.threads.saveState("thr-old", { kept: true });
	await legacyRuntime.threads.saveTitle("thr-old", "예전 대화");
	const legacyState = await legacyRuntime.threads.state("thr-old");
	check(
		"예전 파일에 상태·제목을 쓴다",
		JSON.stringify(legacyState) === '{"kept":true}' &&
			(await legacyRuntime.threads.titles(["thr-old"])).get("thr-old") === "예전 대화",
		JSON.stringify(legacyState)
	);
	await legacyRuntime.close();
	rmSync(legacyDir, { recursive: true, force: true });

	a = start(dataA, "sqlite");
	check("다시 띄워도 뜬다", await a.ready());
	const kept = await (await fetch(`${a.url}/threads`, { headers: auth })).json();
	check("재시작 뒤에도 대화가 남아 있다 (SQLite)", kept.threads.length === 1, JSON.stringify(kept));
	check("재시작 뒤에도 제목이 남아 있다 (SQLite)", kept.threads[0].title === "안녕, 내 에이전트", JSON.stringify(kept.threads[0]));
	const reopened = tablesIn(join(dataA, "data", "agent.sqlite"));
	check(
		"재오픈 뒤에도 대화가 pi_conversations 에 있다",
		rowsIn(join(dataA, "data", "agent.sqlite"), "pi_conversations") === 1 && !existsSync(join(dataA, "data", "pi.sqlite")),
		`${reopened.join(", ")} · rows ${rowsIn(join(dataA, "data", "agent.sqlite"), "pi_conversations")}`
	);

	// ── 다른 저장소로 옮기기: A /_export → B /_import ─────────────────────
	const dataB = join(base, "b");
	const b = start(dataB, "sqlite");
	check("대상 서버가 뜬다", await b.ready(), b.output().slice(0, 400));
	const moved = await fetch(`${b.url}/_import`, { method: "POST", headers: json, body: JSON.stringify(exported) });
	check("대상이 스냅샷을 받는다", moved.ok, String(moved.status));
	const targetThreads = await (await fetch(`${b.url}/threads`, { headers: auth })).json();
	check("옮긴 대화가 대상의 /threads 에 보인다", targetThreads.threads.length === 1 && targetThreads.threads[0].id === "2", JSON.stringify(targetThreads));
	check("옮긴 대화의 제목도 따라간다", targetThreads.threads[0].title === "안녕, 내 에이전트", JSON.stringify(targetThreads.threads[0]));
	const movedSettings = await (await fetch(`${b.url}/settings`, { headers: auth })).json();
	check(
		"옮긴 프로바이더 설정(키 포함)도 대상에 적용된다",
		movedSettings.providers.find((provider) => provider.id === "google")?.hasKey === true,
		JSON.stringify(movedSettings.providers)
	);
	await b.stop();
	await a.stop();

	// ── 메모리 (npm run dev) ────────────────────────────────────────────
	const dataC = join(base, "c");
	let c = start(dataC, "memory");
	check("메모리 모드가 뜬다", await c.ready(), c.output().slice(0, 400));
	check("메모리 모드는 데이터 파일을 만들지 않는다", !existsSync(join(dataC, "pi.sqlite")) && !existsSync(join(dataC, "agent.sqlite")) && !existsSync(join(dataC, "data")), dataC);
	const memoryImport = await fetch(`${c.url}/_import`, { method: "POST", headers: json, body: JSON.stringify(snapshot()) });
	check("메모리 모드도 /_import 를 받는다", memoryImport.ok, String(memoryImport.status));
	const memoryThreads = await (await fetch(`${c.url}/threads`, { headers: auth })).json();
	check("메모리 모드 안에서는 대화가 보인다", memoryThreads.threads.length === 1, JSON.stringify(memoryThreads));
	check("메모리 모드에서도 제목이 보인다", memoryThreads.threads[0].title === "안녕, 내 에이전트", JSON.stringify(memoryThreads.threads[0]));
	await c.stop();
	c = start(dataC, "memory");
	check("메모리 모드를 다시 띄운다", await c.ready());
	const empty = await (await fetch(`${c.url}/threads`, { headers: auth })).json();
	check("메모리 모드는 끄면 사라진다 (흔적 없음)", empty.threads.length === 0, JSON.stringify(empty));
	await c.stop();

	// ── 웹 UI 설정: 프로바이더 켜기 · 키 저장 · 모델 선택 ─────────────────
	// 키는 환경변수가 아니라 에이전트의 DB(`agent_settings`)에 저장되고, 저장된
	// 키는 다시 내려오지 않는다. 설정이 바뀌면 /models 와 기본 모델이 따라온다.
	const dataE = join(base, "e");
	const e = start(dataE, "memory");
	check("설정이 없는 서버도 뜬다", await e.ready(), e.output().slice(0, 400));
	const emptyModels = await (await fetch(`${e.url}/models`, { headers: auth })).json();
	check("설정 전에는 모델이 없다", emptyModels.models.length === 0 && emptyModels.default === "", JSON.stringify(emptyModels));
	const noModelRun = await fetch(`${e.url}/run`, {
		method: "POST",
		headers: { ...json, Accept: "text/event-stream" },
		body: JSON.stringify({ threadId: "no-model", runId: "no-model-1", messages: [{ role: "user", content: "안녕" }] })
	});
	const noModelBody = await noModelRun.json().catch(() => ({}));
	check(
		"설정 전 /run 은 모델 시트 안내와 함께 400",
		noModelRun.status === 400 && /model sheet/.test(String(noModelBody.error)),
		`${noModelRun.status} ${JSON.stringify(noModelBody)}`
	);
	check("/settings 도 토큰 없이는 401", (await fetch(`${e.url}/settings`)).status === 401);
	const opened = await (await fetch(`${e.url}/settings`, { headers: auth })).json();
	check(
		"GET /settings 는 키 없이 프로바이더 목록을 준다",
		Array.isArray(opened.providers) && opened.providers.some((provider) => provider.id === "google" && provider.hasKey === false),
		JSON.stringify(opened.providers)
	);
	const saved = await (
		await fetch(`${e.url}/settings/providers/openai`, {
			method: "POST",
			headers: json,
			body: JSON.stringify({ apiKey: "test-openai-key" })
		})
	).json();
	const savedOpenai = saved.providers.find((provider) => provider.id === "openai");
	check("키를 저장하면 그 프로바이더가 켜진다", savedOpenai?.hasKey === true && savedOpenai?.enabled === true, JSON.stringify(saved.providers));
	check("저장 응답에 키 평문이 없다", !JSON.stringify(saved).includes("test-openai-key"), JSON.stringify(saved).slice(0, 200));
	const openaiOnly = await (await fetch(`${e.url}/models`, { headers: auth })).json();
	check(
		"키가 설정된 프로바이더의 모델만 목록에 있다",
		openaiOnly.models.length === 5 && openaiOnly.models.every((model) => model.provider === "openai"),
		JSON.stringify(openaiOnly.models.slice(0, 3))
	);
	check("키가 없으면 기본 모델도 그 프로바이더에서 고른다", openaiOnly.default.startsWith("gpt-"), openaiOnly.default);
	await fetch(`${e.url}/settings/providers/anthropic`, {
		method: "POST",
		headers: json,
		body: JSON.stringify({ apiKey: "test-anthropic-key" })
	});
	const pickedModel = await (
		await fetch(`${e.url}/settings/model`, {
			method: "POST",
			headers: json,
			body: JSON.stringify({ model: "anthropic/claude-sonnet-5.5" })
		})
	).json();
	check("고른 모델이 기본 모델이 된다", pickedModel.defaultModel === "claude-sonnet-5.5", JSON.stringify(pickedModel.defaultModel));
	const both = await (await fetch(`${e.url}/models`, { headers: auth })).json();
	const providers = [...new Set(both.models.map((model) => model.provider))].sort();
	check(
		"켜진 두 프로바이더의 모델이 모두 목록에 있다",
		JSON.stringify(providers) === JSON.stringify(["anthropic", "openai"]),
		JSON.stringify(providers)
	);
	check(
		"<provider>/<id> 로 고른 기본 모델이 그 프로바이더의 모델 id 로 풀린다",
		both.default === "claude-sonnet-5.5" && both.models.some((model) => model.id === "claude-sonnet-5.5" && model.provider === "anthropic"),
		both.default
	);
	const badModel = await fetch(`${e.url}/settings/model`, {
		method: "POST",
		headers: json,
		body: JSON.stringify({ model: "" })
	});
	check("빈 모델 이름은 400", badModel.status === 400, String(badModel.status));
	const customRun = await fetch(`${e.url}/run`, {
		method: "POST",
		headers: json,
		body: JSON.stringify({
			threadId: "custom-model",
			runId: "custom-model-1",
			messages: [{ role: "user", content: "안녕" }],
			forwardedProps: { model: "openai/gpt-9-ultra" }
		}),
		signal: AbortSignal.timeout(30000)
	});
	check(
		"목록에 없는 커스텀 모델 id 도 400 이 아니다 (실행은 프로바이더가 판단)",
		customRun.ok && (customRun.headers.get("content-type") ?? "").startsWith("text/event-stream"),
		String(customRun.status)
	);
	await customRun.body?.cancel();
	const toggled = await (
		await fetch(`${e.url}/settings/providers/anthropic`, {
			method: "POST",
			headers: json,
			body: JSON.stringify({ enabled: false })
		})
	).json();
	check("프로바이더를 끄면 모델 목록에서 빠진다", toggled.models.every((model) => model.provider !== "anthropic"), JSON.stringify(toggled.models.slice(0, 3)));
	const cleared = await (
		await fetch(`${e.url}/settings/providers/openai`, {
			method: "POST",
			headers: json,
			body: JSON.stringify({ apiKey: "" })
		})
	).json();
	check("키를 지우면 모델이 없다", cleared.models.length === 0 && cleared.providers.find((provider) => provider.id === "openai")?.hasKey === false, JSON.stringify(cleared.providers));
	await e.stop();

	// ── 번들 회귀: 동적 require ─────────────────────────────────────────────
	// dist/node-server.mjs 는 ESM 이라 `require` 가 없고, 번들 안의 CJS 의존성
	// (google-auth-library)이 첫 모델 호출에서 `require("child_process")` 를 부른다.
	// scripts/build.mjs 의 createRequire 배너가 빠지면 그 자리에서
	// `Dynamic require of "child_process" is not supported` 가 RUN_ERROR 로 온다.
	// 열쇠는 가짜라 모델 호출 자체는 실패한다 — 실패의 종류만 본다.
	const dataD = join(base, "d");
	const d = start(dataD, "memory");
	check("번들 회귀용 서버가 뜬다", await d.ready(), d.output().slice(0, 400));
	// 모델을 부르려면 설정이 있어야 한다: 가짜 키를 가진 설정만 복원해 둔다.
	const seeded = await fetch(`${d.url}/_import`, {
		method: "POST",
		headers: json,
		body: JSON.stringify({
			...snapshot(),
			conversations: [],
			entries: [],
			titles: [],
			threads: [],
			tasks: [],
			submissions: [],
			documents: [],
			mcp: []
		})
	});
	check("번들 회귀용 서버에 프로바이더 설정을 넣는다", seeded.ok, String(seeded.status));
	let runStream = "";
	let runCut = "";
	try {
		const runResponse = await fetch(`${d.url}/run`, {
			method: "POST",
			headers: json,
			body: JSON.stringify({
				threadId: "bundle-regression",
				runId: "bundle-regression-1",
				messages: [{ id: "bundle-regression-1", role: "user", content: "안녕" }]
			}),
			signal: AbortSignal.timeout(30000)
		});
		const reader = runResponse.body.getReader();
		const decoder = new TextDecoder();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			runStream += decoder.decode(value, { stream: true });
		}
	} catch (error) {
		// 스트림을 끝까지 못 읽어도(모델 응답이 늦거나 망이 없어도) 지금까지 온 줄로 판단한다.
		runCut = error instanceof Error ? error.name : String(error);
	}
	check("POST /run 이 스트림을 연다", runStream.includes("RUN_STARTED"), runCut === "" ? runStream.slice(0, 300) : `${runCut} — ${runStream.slice(0, 300)}`);
	check(
		"POST /run 이 동적 require 로 죽지 않는다",
		!runStream.includes("Dynamic require of"),
		`Dynamic require of ${runStream.match(/Dynamic require of \\?"([^"\\]*)/)?.[1] ?? "?"}`
	);
	// 실제 실행 한 번이 대화를 만들고, /run 이 시작하자마자 묶은 threadId 로 그 대화를
	// 보여 주며 첫 질문을 제목으로 남긴다 (모델은 가짜 열쇠로 실패해도).
	const runThreads = await (await fetch(`${d.url}/threads`, { headers: auth })).json();
	check(
		"POST /run 의 threadId 가 /threads 에 그대로 보인다",
		runThreads.threads.some((info) => info.id === "bundle-regression"),
		JSON.stringify(runThreads)
	);
	check(
		"첫 실행의 질문이 대화 제목으로 남는다",
		runThreads.threads.some((thread) => thread.title === "안녕"),
		JSON.stringify(runThreads)
	);
	// ── 비동기 실행(202)과 구독: 실제 번들에서 ─────────────────────────────
	// `POST /run` 을 `Accept: application/json` 으로 보내면 202 가 먼저 오고,
	// 턴의 이벤트는 `GET /threads/:id` 의 스트림으로 온다. 가짜 열쇠라 모델
	// 호출은 실패하므로 RUN_ERROR 로 끝날 때까지 본다 — 202 를 보낸 뒤에도
	// 턴이 끝까지 돌아 결과(여기서는 오류)를 스트림과 대화에 남긴다는 뜻이다.
	let asyncStream = "";
	const asyncAbort = new AbortController();
	try {
		const subscription = await fetch(`${d.url}/threads/async-run`, {
			headers: { ...auth, Accept: "text/event-stream" },
			signal: asyncAbort.signal
		});
		const accepted = await fetch(`${d.url}/run`, {
			method: "POST",
			headers: { ...auth, "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({
				threadId: "async-run",
				runId: "async-run-1",
				messages: [{ id: "async-run-1", role: "user", content: "안녕" }]
			})
		});
		const acceptedBody = await accepted.json();
		check(
			"비동기 /run 은 즉시 202 로 실행을 받는다",
			accepted.status === 202 && acceptedBody.threadId === "async-run" && typeof acceptedBody.operationId === "string",
			`${accepted.status} ${JSON.stringify(acceptedBody)}`
		);
		check(
			"202 는 따라갈 스트림을 Location 으로 준다",
			accepted.headers.get("location") === "/threads/async-run" && accepted.headers.get("vary") === "Accept",
			`${accepted.headers.get("location")} / ${accepted.headers.get("vary")}`
		);
		const reader = subscription.body.getReader();
		const decoder = new TextDecoder();
		const deadline = Date.now() + 30000;
		for (;;) {
			if (Date.now() > deadline) break;
			const { done, value } = await reader.read();
			if (done) break;
			asyncStream += decoder.decode(value, { stream: true });
			if (asyncStream.includes("RUN_ERROR") || asyncStream.includes("RUN_FINISHED")) break;
		}
		await reader.cancel().catch(() => undefined);
	} catch (error) {
		asyncStream += `\n(err ${error instanceof Error ? error.name : String(error)})`;
	} finally {
		asyncAbort.abort();
	}
	check(
		"구독은 저장된 스냅샷으로 시작한다",
		asyncStream.includes("MESSAGES_SNAPSHOT") && asyncStream.includes("STATE_SNAPSHOT"),
		asyncStream.slice(0, 300)
	);
	check(
		"202 뒤에도 턴이 끝까지 돌아 결과를 낸다",
		asyncStream.includes("RUN_STARTED") && (asyncStream.includes("RUN_ERROR") || asyncStream.includes("RUN_FINISHED")),
		asyncStream.slice(0, 600)
	);
	const asyncThreads = await (await fetch(`${d.url}/threads`, { headers: auth })).json();
	check(
		"비동기 실행의 threadId 도 /threads 에 남는다",
		asyncThreads.threads.some((info) => info.id === "async-run"),
		JSON.stringify(asyncThreads)
	);
	// ── 중단(abort): 실제 pi-durable 위에서 ─────────────────────────────
	// 그 턴은 가짜 열쇠라 이미 끝났다(대화가 idle). 그대로 `Conversation.abort()` 를
	// 부르는 것이 오류 없이 끝나는지, 그리고 없는 스레드가 404 인지 본다.
	const idleAbort = await fetch(`${d.url}/threads/async-run/abort`, { method: "POST", headers: auth });
	const idleBody = await idleAbort.json();
	check(
		"idle 대화의 abort 도 오류 없이 { aborted: true }",
		idleAbort.status === 200 && idleBody.aborted === true,
		`${idleAbort.status} ${JSON.stringify(idleBody)}`
	);
	const missingAbort = await fetch(`${d.url}/threads/no-such-thread/abort`, { method: "POST", headers: auth });
	check("없는 스레드의 abort 는 404", missingAbort.status === 404, String(missingAbort.status));
	const abortWithoutToken = await fetch(`${d.url}/threads/async-run/abort`, { method: "POST" });
	check("abort 도 토큰 없이는 401", abortWithoutToken.status === 401, String(abortWithoutToken.status));
	await d.stop();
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
