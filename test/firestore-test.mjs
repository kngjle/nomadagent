#!/usr/bin/env node
// Firestore 스토리지의 이름 규칙 시험 (`src/runtimes/firestore.ts` 를 가짜 REST 위에서 돌린다):
//   node test/firestore-test.mjs
//  - pi 의 문서는 모두 `pi_` 접두사가 붙은 컬렉션에 쓴다 (pi_meta·pi_ids·pi_conversations·
//    pi_entries·pi_entryIds·pi_convHeads·pi_tasks·pi_submissions·pi_submissionRequests·
//    pi_documents·pi_documentIds). 접두사 없는 `conversations/…` 같은 자리는 쓰지 않는다.
//  - 에이전트 자신의 표(`aguiThreads`·`mcpServers`)는 접두사 없이 같은 데이터베이스에 둔다.
//  - 스레드의 대화·상태·제목은 `aguiThreads/{threadId}` 문서 하나에 있고, 쓰기는 자기 필드만
//    (`updateMask`), 목록·제목 읽기는 `state` 를 빼고 고른다(`select`·`mask.fieldPaths`).
//  - 질의(runQuery)·읽기(GET)도 그 이름을 쓴다.
//  - 배포 CLI 의 인덱스(FIRESTORE_INDEXES)가 그 컬렉션 이름들과 같다 — 어긋나면 인덱스가 헛돈다.
// 데이터베이스는 에이전트마다 하나(`agent-<name>`)이고, 이 시험은 그 안의 이름만 본다.
import { FIRESTORE_INDEXES } from "../src/cli/lib/firestore-admin.ts";
import { FirestoreClient, FirestoreExtensionStore, FirestoreMcpStore, FirestoreThreads, openFirestoreStorage } from "../src/runtimes/firestore.ts";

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

const PROJECT = "test-project";
const DATABASE = "agent-mybot";
const BASE = "https://firestore.test/v1";
/** 문서 이름의 앞부분 (요청 본문의 `update.name`). */
const NAMES = `projects/${PROJECT}/databases/${DATABASE}/documents/`;
/** 같은 자리의 요청 경로 (URL 의 pathname). */
const ROOT = `/v1/${NAMES}`;

/** A fake Firestore REST endpoint: it keeps the documents it is given and records every request. */
function fakeFirestore() {
	/** 문서 이름(상대 경로) → 필드. */
	const documents = new Map();
	const calls = [];
	const answer = (status, body) => ({
		ok: status >= 200 && status < 300,
		status,
		statusText: String(status),
		text: async () => (body === undefined ? "" : JSON.stringify(body))
	});
	const relativeOf = (name) => (typeof name === "string" && name.startsWith(NAMES) ? name.slice(NAMES.length) : "");
	const handler = async (url, init = {}) => {
		const parsed = new URL(String(url));
		const path = parsed.pathname;
		// `mask.fieldPaths` 는 질의 문자열로 온다 — 그 필드만 돌려준다.
		const mask = parsed.searchParams.getAll("mask.fieldPaths");
		const masked = (fields) => {
			if (mask.length === 0) return fields;
			const only = {};
			for (const field of mask) if (field in fields) only[field] = fields[field];
			return only;
		};
		const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
		calls.push({ method: init.method ?? "GET", path, body, mask });
		if (path.endsWith(":commit")) {
			for (const write of body?.writes ?? []) {
				if (typeof write.delete === "string") {
					documents.delete(relativeOf(write.delete));
					continue;
				}
				const relative = relativeOf(write.update?.name);
				if (relative === "") continue;
				if (write.currentDocument?.exists === false && documents.has(relative)) return answer(409, {});
				// `updateMask` 가 있으면 그 필드만 바꾼다(없던 문서면 그 필드만 가진 문서를 만든다).
				const paths = write.updateMask?.fieldPaths;
				const fields =
					Array.isArray(paths) && paths.length > 0
						? { ...(documents.get(relative) ?? {}), ...write.update.fields }
						: (write.update.fields ?? {});
				documents.set(relative, fields);
			}
			return answer(200, {});
		}
		if (path.endsWith(":batchGet")) {
			const rows = [];
			for (const name of body?.documents ?? []) {
				const relative = relativeOf(name);
				const only = Array.isArray(body?.mask?.fieldPaths) && body.mask.fieldPaths.length > 0
					? Object.fromEntries(Object.entries(documents.get(relative) ?? {}).filter(([field]) => body.mask.fieldPaths.includes(field)))
					: undefined;
				rows.push(documents.has(relative) ? { found: { name, fields: only ?? documents.get(relative), updateTime: "t1" } } : { missing: name });
			}
			return answer(200, rows);
		}
		if (path.endsWith(":runQuery")) {
			const query = body?.structuredQuery;
			const collection = query?.from?.[0]?.collectionId ?? "";
			const select = (query?.select?.fields ?? []).map((field) => field.fieldPath);
			const rows = [];
			for (const relative of [...documents.keys()].sort()) {
				if (!relative.startsWith(`${collection}/`)) continue;
				const start = query?.startAt?.values?.[0]?.referenceValue;
				if (typeof start === "string" && relativeOf(start) > relative) continue;
				const fields = documents.get(relative);
				const only = select.length === 0 ? fields : Object.fromEntries(Object.entries(fields).filter(([field]) => select.includes(field)));
				rows.push({ document: { name: `${NAMES}${relative}`, fields: only, updateTime: "t1" } });
				if (rows.length >= (query?.limit ?? rows.length)) break;
			}
			return answer(200, rows);
		}
		const relative = path.startsWith(ROOT) ? decodeURIComponent(path.slice(ROOT.length)) : "";
		if (relative !== "" && documents.has(relative)) {
			return answer(200, { name: `${NAMES}${relative}`, fields: masked(documents.get(relative)), updateTime: "t1" });
		}
		return answer(404, {});
	};
	return { documents, calls, handler };
}

/** Every document name a commit wrote, as the path after `/documents/`. */
function written(calls) {
	const names = [];
	for (const call of calls) {
		if (!call.path.endsWith(":commit")) continue;
		for (const write of call.body?.writes ?? []) {
			const name = typeof write.delete === "string" ? write.delete : write.update?.name;
			if (typeof name === "string" && name.includes("/documents/")) names.push(name.slice(name.indexOf("/documents/") + "/documents/".length));
		}
	}
	return names;
}

/** The root collection of a written name (`pi_entries/…` → `pi_entries`). */
function rootOf(name) {
	return name.split("/")[0];
}

const fake = fakeFirestore();
const realFetch = globalThis.fetch;
globalThis.fetch = fake.handler;

try {
	const client = new FirestoreClient({ projectId: PROJECT, databaseId: DATABASE, baseUrl: BASE, accessToken: "test-token" });
	const storage = await openFirestoreStorage(client);

	// ── 저장소를 연다: 메타 문서 ────────────────────────────────────────────
	check("새 저장소의 메타 문서는 pi_meta/global 이다", written(fake.calls).includes("pi_meta/global"), written(fake.calls).join(", "));
	check(
		"메타 문서를 읽는 경로도 그 이름이다",
		fake.calls.some((call) => call.path === `${ROOT}pi_meta/global`),
		fake.calls.map((call) => call.path).join(" ")
	);

	// ── 쓰기: 대화·엔트리·태스크·제출·문서 ─────────────────────────────────
	const seeded = fake.calls.length;
	await storage.commit([[{ type: "conversation", value: { id: 2 } }]], () => {}, undefined);
	await storage.commit(
		[
			[
				{
					type: "entry",
					value: {
						id: 4,
						conversationId: 2,
						kind: "assistant",
						head: 4,
						model: [{ role: "assistant", content: [{ type: "text", text: "안녕하세요" }], timestamp: 1 }]
					}
				},
				{ type: "task", value: { id: 5, conversationId: 2, kind: "test", state: { status: "terminal" } } },
				{ type: "submission", value: { id: 6, conversationId: 2, requestId: "req-1", status: "done" } }
			]
		],
		() => {},
		undefined
	);
	await storage.commit(
		[
			[
				{
					type: "document.create",
					record: { id: 7, kind: "pi.agent", scope: { kind: "session" } },
					content: { version: 1, kind: "base", value: { model: "test" } }
				}
			]
		],
		() => {},
		undefined
	);
	const writes = written(fake.calls.slice(seeded));
	const pad = (value) => String(value).padStart(16, "0");
	const expected = [
		`pi_conversations/${pad(2)}`,
		`pi_entries/${pad(2)}~${pad(4)}`,
		`pi_entryIds/${pad(4)}`,
		`pi_convHeads/${pad(2)}~${pad(4)}`,
		`pi_tasks/${pad(5)}`,
		`pi_submissions/${pad(6)}`,
		`pi_submissionRequests/${pad(2)}~req-1`,
		`pi_documentIds/${pad(7)}`,
		`pi_meta/global`
	];
	for (const name of expected) {
		check(`쓰기가 ${name} 로 간다`, writes.includes(name), writes.join(", "));
	}
	check(
		"문서와 그 리비전도 pi_documents 아래다",
		writes.some((name) => name.startsWith("pi_documents/") && !name.includes("/revisions/")) &&
			writes.some((name) => name.startsWith("pi_documents/") && name.includes("/revisions/")),
		writes.filter((name) => name.startsWith("pi_documents/")).join(", ")
	);
	check(
		"pi 의 id 색인도 pi_ids 아래다",
		writes.some((name) => name.startsWith("pi_ids/")),
		writes.filter((name) => name.startsWith("pi_ids/")).join(", ")
	);
	check(
		"접두사 없는 컬렉션에는 쓰지 않는다",
		!writes.some((name) => ["conversations", "entries", "tasks", "submissions", "documents", "ids", "meta"].includes(rootOf(name))),
		writes.join(", ")
	);

	// ── 읽기·질의 ─────────────────────────────────────────────────────────
	const queries = () => fake.calls.filter((call) => call.path.endsWith(":runQuery")).map((call) => call.body.structuredQuery);
	const collections = () => queries().map((query) => query?.from?.[0]?.collectionId);

	await storage.scanConversations({}, 10, undefined, undefined);
	await storage.scanEntries({ conversationId: 2 }, 10, undefined, undefined);
	await storage.scanTasks({}, 10, undefined, undefined);
	await storage.scanDocuments({ scope: { kind: "session" }, at: "current" }, 10, undefined, undefined);
	check(
		"질의는 pi_ 컬렉션에 한다",
		["pi_conversations", "pi_entries", "pi_tasks", "pi_documents"].every((name) => collections().includes(name)),
		collections().join(", ")
	);
	const conversationQuery = queries().find((query) => query?.from?.[0]?.collectionId === "pi_conversations");
	check(
		"질의 범위도 그 컬렉션의 문서 이름이다",
		String(conversationQuery?.startAt?.values?.[0]?.referenceValue ?? "").endsWith(`/documents/pi_conversations/${pad(0)}`),
		JSON.stringify(conversationQuery?.startAt ?? null)
	);
	check(
		"문서 리비전 질의는 pi_documents/<문서>/revisions 다",
		fake.calls.some((call) => call.path.endsWith(":runQuery") && call.path.includes("/documents/pi_documents/")),
		fake.calls.filter((call) => call.path.endsWith(":runQuery")).map((call) => call.path).join(" ")
	);
	check(
		"대화 레코드를 읽는 경로도 pi_conversations 다",
		fake.calls.some((call) => call.path === `${ROOT}pi_conversations/${pad(2)}`),
		fake.calls.map((call) => call.path).join(" ")
	);

	// ── 에이전트 자신의 표 ────────────────────────────────────────────────
	const agentWrites = fake.calls.length;
	await new FirestoreMcpStore(client).put({
		id: "srv_1",
		name: "예시",
		url: "https://example.com/mcp",
		headers: "{}",
		enabled: 1,
		tools: "[]",
		error: null,
		updated_at: 1
	});
	const threads = new FirestoreThreads(client);
	// 링크가 먼저 오는 순서: 만든 문서에 제목·상태를 필드별로 더한다.
	await threads.link("thread-1", "2");
	await threads.saveTitle("thread-1", "첫 질문");
	await threads.saveState("thread-1", { lastRun: "run-1" });
	// 상태·제목이 먼저 오는 순서(`POST /_import`): 나중 링크가 그 둘을 지우지 않는다.
	await threads.saveState("thread-2", { imported: true });
	await threads.saveTitle("thread-2", "가져온 대화");
	await threads.link("thread-2", "3");
	const own = written(fake.calls.slice(agentWrites));
	check("MCP 서버 표는 mcpServers 아래다", own.includes("mcpServers/srv_1"), own.join(", "));
	check("AG-UI 스레드 표는 aguiThreads 문서 하나다", own.includes("aguiThreads/thread-1"), own.join(", "));
	check(
		"스레드는 threads·threadStates·threadTitles 문서를 쓰지 않는다",
		!own.some((name) => ["threads", "threadStates", "threadTitles"].includes(rootOf(name))),
		own.join(", ")
	);
	check("에이전트 자신의 표에는 pi_ 접두사가 없다", !own.some((name) => rootOf(name).startsWith("pi_")), own.join(", "));
	check("스레드 상태를 되읽는다", JSON.stringify(await threads.state("thread-1")) === JSON.stringify({ lastRun: "run-1" }));
	check("스레드의 대화를 되읽는다", (await threads.conversation("thread-1")) === "2");
	check(
		"상태·제목이 먼저 온 스레드도 링크가 그 둘을 지우지 않는다",
		(await threads.conversation("thread-2")) === "3" &&
			JSON.stringify(await threads.state("thread-2")) === JSON.stringify({ imported: true }) &&
			(await threads.titles(["thread-2"])).get("thread-2") === "가져온 대화"
	);
	const fieldsOfThread = (threadId) => Object.keys(fake.documents.get(`aguiThreads/${threadId}`) ?? {});
	check(
		"대화·상태·제목이 한 문서에 공존한다",
		["conversationId", "state", "title"].every((name) => fieldsOfThread("thread-1").includes(name) && fieldsOfThread("thread-2").includes(name)),
		`thread-1=${fieldsOfThread("thread-1")} thread-2=${fieldsOfThread("thread-2")}`
	);
	// 스레드 쓰기는 자기 필드만 쓴다(`updateMask`): 상태 저장이 제목을 지우지 않는다.
	const maskedWrites = fake.calls
		.filter((call) => call.path.endsWith(":commit"))
		.flatMap((call) => call.body?.writes ?? [])
		.filter((write) => typeof write.update?.name === "string" && write.update.name.includes("/aguiThreads/") && Array.isArray(write.updateMask?.fieldPaths))
		.map((write) => write.updateMask.fieldPaths.join(","));
	check(
		"스레드 쓰기는 updateMask 로 자기 필드만 쓴다",
		["conversationId", "title", "state", "state", "title", "conversationId"].every((field) => maskedWrites.includes(field)),
		JSON.stringify(maskedWrites)
	);
	const maskedWrite = fake.calls
		.filter((call) => call.path.endsWith(":commit"))
		.flatMap((call) => call.body?.writes ?? [])
		.find((write) => write.updateMask !== undefined);
	check(
		"updateMask 는 update 옆에 붙는다 (Document 안이 아니다)",
		maskedWrite !== undefined && maskedWrite.update?.updateMask === undefined && Array.isArray(maskedWrite.updateMask.fieldPaths),
		JSON.stringify(maskedWrite)
	);
	check(
		"제목은 state 를 내려받지 않고 읽는다",
		fake.calls.some((call) => call.path.endsWith(":batchGet") && JSON.stringify(call.body?.mask?.fieldPaths) === JSON.stringify(["title"])),
		JSON.stringify(fake.calls.filter((call) => call.path.endsWith(":batchGet")).map((call) => call.body))
	);
	check("제목을 되읽는다", (await threads.titles(["thread-1"])).get("thread-1") === "첫 질문");
	const listed = await threads.list();
	check("list() 는 이어진 스레드만 준다", JSON.stringify(listed) === '["thread-1","thread-2"]', JSON.stringify(listed));
	const listQuery = queries().filter((query) => query?.from?.[0]?.collectionId === "aguiThreads").at(-1);
	check(
		"list() 질의는 state 를 빼고 고른다",
		JSON.stringify((listQuery?.select?.fields ?? []).map((field) => field.fieldPath)) === JSON.stringify(["threadId", "conversationId"]),
		JSON.stringify(listQuery?.select ?? null)
	);

	// ── 패키지 확장: 스위치와 설정 ───────────────────────────────────────
	const extensions = new FirestoreExtensionStore(client);
	await extensions.put({ name: "hello", enabled: 0, config: JSON.stringify({ channel: "#ops", apiKey: "k" }), updated_at: 2 });
	const extensionWrite = fake.calls.filter((call) => call.path.endsWith(":commit")).at(-1);
	const extensionFields = extensionWrite.body.writes[0].update.fields;
	check("확장은 extensions/<이름> 아래다", extensionWrite.body.writes[0].update.name.endsWith("extensions/hello"));
	check("설정은 맵으로 들어간다", extensionFields.config.mapValue.fields.channel.stringValue === "#ops", JSON.stringify(extensionFields));
	const readBack = await extensions.get("hello");
	check(
		"저장한 설정을 JSON 으로 되읽는다",
		readBack?.enabled === 0 && readBack?.config === JSON.stringify({ channel: "#ops", apiKey: "k" }),
		JSON.stringify(readBack)
	);

	// A document from the build before settings: no `config` field at all.
	await client.commit([client.fieldsOf("extensions/legacy", { name: "legacy", enabled: true, updatedAt: 1 })]);
	const legacy = await extensions.get("legacy");
	check("설정이 없던 문서는 {} 로 읽힌다", legacy?.enabled === 1 && legacy?.config === "{}", JSON.stringify(legacy));
} finally {
	globalThis.fetch = realFetch;
}

// ── 인덱스 ────────────────────────────────────────────────────────────────
const indexed = FIRESTORE_INDEXES.map((entry) => entry.collection);
check(
	"내림차순 인덱스는 pi_ 컬렉션 여섯 개다",
	JSON.stringify(indexed) ===
		JSON.stringify(["pi_documents", "pi_convHeads", "pi_entries", "pi_conversations", "pi_tasks", "pi_submissions"]),
	indexed.join(", ")
);
check(
	"인덱스마다 무엇이 쓰는지 적혀 있다",
	FIRESTORE_INDEXES.every((entry) => typeof entry.usedBy === "string" && entry.usedBy !== ""),
	JSON.stringify(FIRESTORE_INDEXES)
);

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
