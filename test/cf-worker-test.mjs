#!/usr/bin/env node
// Cloudflare Durable Object 의 AG-UI 스레드 표 시험 (`src/runtimes/durable-threads.ts`):
//   node test/cf-worker-test.mjs
//  - 새 Durable Object(`DurableThreads`)에서 `state()` 를 한 번도 부르지 않고 `saveState()`·`link()` 를
//    불러도 된다. 표를 `conversation()`·`list()`·`state()` 안에서만 만들면, 새 객체가
//    `POST /_import` 를 받을 때 `saveState()` 가 `no such table: agui_threads` 로 실패했다.
//  - 스레드 하나는 `agui_threads` 한 줄(대화·상태·제목)이고, 세 쓰기는 서로의 칸을 지우지 않는다.
//    제목만 있는 줄(숫자 threadId 실행)은 대화가 이어지지 않아 `list()` 에 들지 않는다.
//  - 이 변경 전에 만든 표(thread_id, conversation_id NOT NULL)를 열면 링크는 지키고 칸을 더한다.
//  - `importSnapshot()` 이 빈 표 위에 스레드를 그대로 넣는다 (move 가 부르는 `/_import` 의 순서).
//  - 같은 스냅샷을 다시 넣으면 이미 있는 스레드를 건너뛴다.
// `ctx.storage.sql` 과 같은 `exec(query, ...bindings)` 만 흉내 낸다 — node:sqlite 를 그 자리에 끼운다.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { importSnapshot, SNAPSHOT_FORMAT, SNAPSHOT_VERSION } from "../src/agent/ownership.ts";
import { DurableThreads } from "../src/runtimes/durable-threads.ts";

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

/**
 * `SqlStorage` 의 `exec(query, ...bindings)` 를 node:sqlite 로 흉내 낸다.
 * 읽기는 `toArray()` 로 행을 주고, 쓰기는 빈 배열을 준다 — DurableThreads 가 쓰는 만큼만 있다.
 */
function sqlOver(file) {
	const db = new DatabaseSync(file);
	return {
		close: () => db.close(),
		exec(query, ...bindings) {
			const statement = db.prepare(query);
			if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)) {
				const rows = statement.all(...bindings);
				return { toArray: () => rows };
			}
			statement.run(...bindings);
			return { toArray: () => [] };
		}
	};
}

/** `importSnapshot()` 이 요구하는 나머지 둘: 빈 pi 저장소와 빈 MCP 표. */
function emptyState(sql) {
	const servers = new Map();
	return {
		storage: new MemoryStorage(),
		threads: new DurableThreads(sql),
		mcp: {
			list: async () => [...servers.values()],
			get: async (id) => servers.get(id),
			put: async (row) => void servers.set(row.id, row),
			delete: async (id) => void servers.delete(id)
		}
	};
}

function snapshotWith(threads) {
	return {
		format: SNAPSHOT_FORMAT,
		version: SNAPSHOT_VERSION,
		exportedAt: new Date().toISOString(),
		agent: {},
		conversations: [],
		entries: [],
		tasks: [],
		submissions: [],
		documents: [],
		threads,
		mcp: []
	};
}

async function failureOf(run) {
	try {
		await run();
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

// ── 새 객체: state() 를 부르지 않은 채 쓰기 ───────────────────────────────────
{
	const sql = sqlOver(":memory:");
	const threads = new DurableThreads(sql);

	const saveError = await failureOf(() => threads.saveState("thr-new", { count: 1 }));
	check("새 DurableThreads 에 state() 없이 saveState 한다", saveError === undefined, saveError);
	check("그 state 를 그대로 읽는다", JSON.stringify(await threads.state("thr-new")) === '{"count":1}');

	const linkError = await failureOf(() => threads.link("thr-new", "7"));
	check("새 DurableThreads 에 conversation() 없이 link 한다", linkError === undefined, linkError);
	check("link 한 대화를 읽는다", (await threads.conversation("thr-new")) === "7");
	check("list() 에 그 스레드가 있다", JSON.stringify(await threads.list()) === '["thr-new"]');
	check("모르는 스레드의 state 는 {}", JSON.stringify(await threads.state("thr-other")) === "{}");
	sql.close();
}

// ── /_import: 빈 표에 스레드가 들어온다 ──────────────────────────────────────
{
	const sql = sqlOver(":memory:");
	const state = emptyState(sql);
	const snapshot = snapshotWith([
		{ threadId: "thr-imported", conversationId: "3", state: { topic: "이사" } },
		{ threadId: "thr-empty", conversationId: "4", state: {} }
	]);

	let imported;
	const importError = await failureOf(async () => {
		imported = await importSnapshot(state, snapshot);
	});
	check("새 객체가 /_import 를 받는다 (no such table 없이)", importError === undefined, importError);
	check("스레드 2개를 넣었다", imported?.threads === 2, `threads=${imported?.threads}`);
	check("넣은 스레드의 대화", (await state.threads.conversation("thr-imported")) === "3");
	check(
		"넣은 스레드의 state",
		JSON.stringify(await state.threads.state("thr-imported")) === '{"topic":"이사"}'
	);
	check("list() 가 둘 다 준다", JSON.stringify(await state.threads.list()) === '["thr-empty","thr-imported"]');

	const again = await importSnapshot(state, snapshot);
	check(
		"같은 스냅샷을 다시 넣으면 건너뛴다",
		again.threads === 0 && again.skipped === 2,
		`threads=${again.threads} skipped=${again.skipped}`
	);

	const later = snapshotWith([{ threadId: "thr-later", conversationId: "5", state: { again: true } }]);
	const added = await importSnapshot(state, later);
	check("새 스레드만 더한다", added.threads === 1, `threads=${added.threads}`);
	check(
		"먼저 넣은 state 는 그대로",
		JSON.stringify(await state.threads.state("thr-imported")) === '{"topic":"이사"}'
	);
	sql.close();
}

// ── 한 줄에 대화·상태·제목: 서로를 지우지 않는다 ───────────────────────────
{
	const sql = sqlOver(":memory:");
	const threads = new DurableThreads(sql);

	// 상태가 먼저 오고(`POST /_import`) 링크·제목이 나중에 온다.
	await threads.saveState("thr-one", { count: 1 });
	await threads.link("thr-one", "7");
	await threads.saveTitle("thr-one", "첫 질문");
	check(
		"한 줄에 대화·상태·제목이 함께 있다",
		(await threads.conversation("thr-one")) === "7" &&
			JSON.stringify(await threads.state("thr-one")) === '{"count":1}' &&
			(await threads.titles(["thr-one"])).get("thr-one") === "첫 질문"
	);

	// 반대 순서: 나중에 온 링크·제목·상태가 다른 칸을 지우지 않고, 첫 링크와 첫 제목이 이긴다.
	await threads.link("thr-one", "9");
	await threads.saveTitle("thr-one", "두 번째 질문");
	await threads.saveState("thr-one", { count: 2 });
	check(
		"첫 링크와 첫 제목이 남고 상태만 바꿘다",
		(await threads.conversation("thr-one")) === "7" &&
			(await threads.titles(["thr-one"])).get("thr-one") === "첫 질문" &&
			JSON.stringify(await threads.state("thr-one")) === '{"count":2}'
	);

	// 숫자 threadId(pi 대화 id) 실행은 링크 없이 제목만 남긴다: 그 줄은 목록의 스레드가 아니다.
	await threads.saveTitle("42", "대화 id 로 붙인 제목");
	const listed = await threads.list();
	check("제목만 있는 줄은 list() 에 없다", JSON.stringify(listed) === '["thr-one"]', JSON.stringify(listed));
	check("그 제목은 그대로 읽힌다", (await threads.titles(["42"])).get("42") === "대화 id 로 붙인 제목");
	check("그 줄에는 대화가 없다", (await threads.conversation("42")) === undefined);
	sql.close();
}

// ── 예전 모양의 표(이 변경 전 배포)를 열면 링크를 지키고 칸을 더한다 ────────────
{
	const sql = sqlOver(":memory:");
	sql.exec("CREATE TABLE agui_threads (thread_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL)");
	sql.exec("INSERT INTO agui_threads (thread_id, conversation_id) VALUES (?, ?)", "thr-old", "3");
	const threads = new DurableThreads(sql);
	check("예전 표의 링크는 그대로다", (await threads.conversation("thr-old")) === "3");
	await threads.saveState("thr-old", { kept: true });
	await threads.saveTitle("thr-old", "예전 대화");
	check(
		"예전 표에 상태·제목을 쓴다",
		JSON.stringify(await threads.state("thr-old")) === '{"kept":true}' &&
			(await threads.titles(["thr-old"])).get("thr-old") === "예전 대화"
	);
	check("예전 표의 목록도 그대로다", JSON.stringify(await threads.list()) === '["thr-old"]');
	sql.close();
}

// ── 다시 열린 객체(재시작): 표가 이미 있으면 그대로 쓴다 ──────────────────────
{
	const dir = mkdtempSync(join(tmpdir(), "ownagent-do-"));
	const file = join(dir, "do.sqlite");
	const first = sqlOver(file);
	await new DurableThreads(first).saveState("thr-kept", { run: 1 });
	first.close();

	const reopened = sqlOver(file);
	let kept;
	const reopenError = await failureOf(async () => {
		kept = await new DurableThreads(reopened).state("thr-kept");
	});
	check("재시작한 객체도 표를 다시 만들고 값을 지킨다", reopenError === undefined && JSON.stringify(kept) === '{"run":1}', reopenError ?? JSON.stringify(kept));
	reopened.close();
	rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
