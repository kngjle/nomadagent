#!/usr/bin/env node
// 자기 소유 상태의 내보내기·복원 시험:
//   node test/ownership-test.mjs
//  - MemoryStorage 에 대화·기록·태스크·제출·문서를 넣고 /_export 로 스냅샷을 만든다.
//  - 그 스냅샷을 빈 저장소에 /_import 하면 같은 기록이 그대로 들어온다 (런타임이 달라도 같은 JSON).
//  - 두 번째 import 는 이미 있는 것을 건너뛴다 (같은 스냅샷을 두 번 넣어도 대화가 겹치지 않는다).
//  - 토큰 없이는 /_export·/_import 가 401, 있으면 200 이다.
import { MemoryStorage } from "@earendil-works/pi-durable";
import { handle } from "../src/agent/routes.ts";
import {
	exportSnapshot,
	importSnapshot,
	isSnapshot,
	SNAPSHOT_VERSION
} from "../src/agent/ownership.ts";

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

/** The agent's own two tables, in memory: what a runtime hands the snapshot. */
function memoryState(storage) {
	const conversations = new Map();
	const states = new Map();
	const titles = new Map();
	const mcp = new Map();
	return {
		storage,
		threads: {
			conversation: async (threadId) => conversations.get(threadId),
			link: async (threadId, conversationId) => {
				if (!conversations.has(threadId)) conversations.set(threadId, conversationId);
			},
			list: async () => [...conversations.keys()],
			state: async (threadId) => states.get(threadId) ?? {},
			saveState: async (threadId, state) => {
				states.set(threadId, state);
			},
			titles: async (threadIds) => {
				const found = new Map();
				for (const threadId of threadIds) {
					if (titles.has(threadId)) found.set(threadId, titles.get(threadId));
				}
				return found;
			},
			saveTitle: async (threadId, title) => {
				if (!titles.has(threadId)) titles.set(threadId, title);
			}
		},
		mcp: {
			list: async () => [...mcp.values()],
			get: async (id) => mcp.get(id),
			put: async (row) => {
				mcp.set(row.id, row);
			},
			delete: async (id) => {
				mcp.delete(id);
			}
		}
	};
}

/** Fill one storage with a small but varied agent: two conversations, a task, a document, a thread, an MCP server. */
async function seed(storage) {
	const ctx = undefined;
	await storage.commit(
		[[{ type: "conversation", value: { id: 2 } }, { type: "conversation", value: { id: 3 } }]],
		() => {},
		ctx
	);
	await storage.commit(
		[
			[
				{
					type: "entry",
					value: {
						id: 4,
						conversationId: 2,
						kind: "user",
						model: [{ role: "user", content: [{ type: "text", text: "안녕" }], timestamp: 1 }]
					}
				},
				{
					type: "entry",
					value: {
						id: 5,
						conversationId: 2,
						kind: "assistant",
						model: [
							{
								role: "assistant",
								content: [{ type: "text", text: "안녕하세요. 무엇을 도와드릴까요?" }],
								timestamp: 2
							}
						]
					}
				},
				{
					type: "entry",
					value: {
						id: 6,
						conversationId: 3,
						kind: "user",
						model: [{ role: "user", content: [{ type: "text", text: "두 번째 대화" }], timestamp: 3 }]
					}
				}
			]
		],
		() => {},
		ctx
	);
	await storage.commit(
		[
			[
				{
					type: "document.create",
					record: { id: 7, kind: "pi.agent", scope: { kind: "session" } },
					content: { version: 1, kind: "base", value: { model: { provider: "google", modelId: "gemini-3.5-flash-lite" } } }
				}
			]
		],
		() => {},
		ctx
	);
	return ctx;
}

/** Two records of the same shape, ignoring the order the backend reports them in. */
function same(left, right) {
	return JSON.stringify(left) === JSON.stringify(right);
}

const source = memoryState(new MemoryStorage());
await seed(source.storage);
await source.threads.link("thread-1", "2");
await source.threads.saveState("thread-1", { lastRun: "run-1" });
await source.threads.saveTitle("thread-1", "안녕");
await source.mcp.put({
	id: "srv_1",
	name: "예시",
	url: "https://example.com/mcp",
	headers: "{}",
	enabled: 1,
	tools: "[]",
	error: null,
	updated_at: 1
});

const snapshot = await exportSnapshot(source, { name: "mybot", model: "gemini-3.5-flash-lite" });
check("스냅샷은 자기 형식을 밝힌다", isSnapshot(snapshot) && snapshot.version === SNAPSHOT_VERSION, snapshot.format);
check("대화 둘을 내보낸다", snapshot.conversations.length === 2, String(snapshot.conversations.length));
check("기록 셋을 내보낸다", snapshot.entries.length === 3, String(snapshot.entries.length));
check("문서 하나를 값과 함께 내보낸다", snapshot.documents.length === 1 && snapshot.documents[0].value !== undefined);
check("스레드와 MCP 서버도 담는다", snapshot.threads.length === 1 && snapshot.mcp.length === 1);
check("대화 제목을 담는다", snapshot.titles.length === 1 && snapshot.titles[0].conversationId === "2" && snapshot.titles[0].title === "안녕", JSON.stringify(snapshot.titles));
check("에이전트 이름·모델을 남긴다", snapshot.agent.name === "mybot" && snapshot.agent.model === "gemini-3.5-flash-lite");

// The same JSON that goes over HTTP is what a target reads.
const wire = JSON.parse(JSON.stringify(snapshot));
check("JSON 으로 오가도 같은 모양", isSnapshot(wire));

const target = memoryState(new MemoryStorage());
const imported = await importSnapshot(target, wire);
check("대화 둘을 복원한다", imported.conversations === 2, JSON.stringify(imported));
check("기록 셋을 복원한다", imported.entries === 3, JSON.stringify(imported));
check("문서 하나를 복원한다", imported.documents === 1, JSON.stringify(imported));
check("스레드·MCP·태스크·제출도 센다", imported.threads === 1 && imported.mcp === 1 && imported.tasks === 0 && imported.skipped === 0);
check("대화 제목도 복원한다", imported.titles === 1, JSON.stringify(imported));

const again = await exportSnapshot(target, {});
check("복원한 저장소가 같은 대화를 갖는다", again.conversations.length === 2, String(again.conversations.length));
check("복원한 저장소가 같은 기록을 갖는다", again.entries.length === 3, String(again.entries.length));
check(
	"복원한 문서의 값이 그대로다",
	same(again.documents[0]?.value, snapshot.documents[0]?.value),
	JSON.stringify(again.documents[0]?.value)
);
check("복원한 스레드가 같은 대화를 가리킨다", (await target.threads.conversation("thread-1")) === "2");
check("복원한 스레드 상태가 그대로다", same(await target.threads.state("thread-1"), { lastRun: "run-1" }));
check("복원한 대화 제목이 그대로다", (await target.threads.titles(["thread-1"])).get("thread-1") === "안녕");
check("복원한 MCP 서버가 그대로다", (await target.mcp.get("srv_1"))?.url === "https://example.com/mcp");

const twice = await importSnapshot(target, wire);
check("같은 스냅샷을 다시 넣으면 전부 건너뛴다", twice.conversations === 0 && twice.entries === 0 && twice.documents === 0, JSON.stringify(twice));
check("건너뛴 수를 센다", twice.skipped === 2 + 3 + 1 + 1 + 1 + 1, JSON.stringify(twice));
check("이미 있는 제목은 덮어쓰지 않는다", twice.titles === 0, JSON.stringify(twice));

// The routes: /_export and /_import behind the token.
const fakeAgent = {
	modelList: () => ({ default: "m", models: [] }),
	listThreads: async () => [],
	mcpState: async () => ({ servers: [], tools: [] }),
	addMcp: async () => ({ servers: [], tools: [] }),
	toggleMcp: async () => ({ servers: [], tools: [] }),
	refreshMcp: async () => ({ servers: [], tools: [] }),
	removeMcp: async () => ({ servers: [], tools: [] }),
	runResponse: async () => new Response("")
};
const ownership = {
	export: async () => snapshot,
	import: async (body) => importSnapshot(memoryState(new MemoryStorage()), body)
};
const env = { AUTH_TOKEN: "secret-token", AGENT_NAME: "mybot" };

const page = await handle(new Request("https://agent/"), env, fakeAgent, ownership);
const html = await page.text();
check("GET / 는 에이전트 이름이 들어간 채팅 화면", page.ok && html.includes("<title>mybot</title>") && html.includes("<h1>mybot</h1>"));

const closed = await handle(new Request("https://agent/_export"), env, fakeAgent, ownership);
check("토큰 없이는 /_export 가 401", closed.status === 401, String(closed.status));

const closedImport = await handle(
	new Request("https://agent/_import", { method: "POST", body: JSON.stringify(snapshot) }),
	env,
	fakeAgent,
	ownership
);
check("토큰 없이는 /_import 도 401", closedImport.status === 401, String(closedImport.status));

const opened = await handle(
	new Request("https://agent/_export", { headers: { Authorization: "Bearer secret-token" } }),
	env,
	fakeAgent,
	ownership
);
const body = await opened.json();
check("토큰이 있으면 /_export 가 스냅샷을 준다", opened.ok && isSnapshot(body), String(opened.status));

const bad = await handle(
	new Request("https://agent/_import", {
		method: "POST",
		headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" },
		body: JSON.stringify({ hello: "world" })
	}),
	env,
	fakeAgent,
	ownership
);
check("스냅샷이 아닌 본문은 400", bad.status === 400, String(bad.status));

const good = await handle(
	new Request("https://agent/_import", {
		method: "POST",
		headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" },
		body: JSON.stringify(snapshot)
	}),
	env,
	fakeAgent,
	ownership
);
const result = await good.json();
check("토큰이 있으면 /_import 가 복원한다", good.ok && result.conversations === 2, JSON.stringify(result));

const open = await handle(new Request("https://agent/_export"), {}, fakeAgent, ownership);
check("AUTH_TOKEN 이 없는 배포는 토큰 없이도 연다", open.ok, String(open.status));

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
