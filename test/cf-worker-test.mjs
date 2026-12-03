#!/usr/bin/env node
// Cloudflare Durable Object 의 AG-UI 스레드 표 시험 (`src/runtimes/durable-threads.ts`):
//   node test/cf-worker-test.mjs
//  - 새 Durable Object(`DurableThreads`)에서 `state()` 를 한 번도 부르지 않고 `saveState()`·`link()` 를
//    불러도 된다. 예전에는 표를 `session()`·`list()`·`state()` 안에서만 만들어서, 새 객체가
//    `POST /_import` 를 받으면 `saveState()` 가 `no such table: agui_state` 로 실패했다.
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
	check("새 DurableThreads 에 session() 없이 link 한다", linkError === undefined, linkError);
	check("link 한 세션을 읽는다", (await threads.session("thr-new")) === "7");
	check("list() 에 그 스레드가 있다", JSON.stringify(await threads.list()) === '["thr-new"]');
	check("모르는 스레드의 state 는 {}", JSON.stringify(await threads.state("thr-other")) === "{}");
	sql.close();
}

// ── /_import: 빈 표에 스레드가 들어온다 ──────────────────────────────────────
{
	const sql = sqlOver(":memory:");
	const state = emptyState(sql);
	const snapshot = snapshotWith([
		{ threadId: "thr-imported", sessionId: "3", state: { topic: "이사" } },
		{ threadId: "thr-empty", sessionId: "4", state: {} }
	]);

	let imported;
	const importError = await failureOf(async () => {
		imported = await importSnapshot(state, snapshot);
	});
	check("새 객체가 /_import 를 받는다 (no such table 없이)", importError === undefined, importError);
	check("스레드 2개를 넣었다", imported?.threads === 2, `threads=${imported?.threads}`);
	check("넣은 스레드의 세션", (await state.threads.session("thr-imported")) === "3");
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

	const later = snapshotWith([{ threadId: "thr-later", sessionId: "5", state: { again: true } }]);
	const added = await importSnapshot(state, later);
	check("새 스레드만 더한다", added.threads === 1, `threads=${added.threads}`);
	check(
		"먼저 넣은 state 는 그대로",
		JSON.stringify(await state.threads.state("thr-imported")) === '{"topic":"이사"}'
	);
	sql.close();
}

// ── 다시 열린 객체(재시작): 표가 이미 있으면 그대로 쓴다 ──────────────────────
{
	const dir = mkdtempSync(join(tmpdir(), "nomadagent-do-"));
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
