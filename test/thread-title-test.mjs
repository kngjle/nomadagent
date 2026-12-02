#!/usr/bin/env node
// 대화 제목 시험:
//   node test/thread-title-test.mjs
//  - 첫 질문이 threads 의 title 로 저장된다 (공백은 하나로, 120자까지).
//  - 두 번째 질문은 이미 있는 title 을 덮어쓰지 않는다 (저장소가 첫 제목을 지킨다).
//  - GET /threads 는 title 이 있으면 entries 를 읽지 않고, 없는 옛 대화만 lastAnswer 로 찾는다.
//  - Firestore 스레드 표가 제목을 저장하고 한 번에 읽는다.
//  - 채팅 페이지는 title 을 먼저, 없으면 lastAnswer 를 보여 준다.
import { Agent } from "../src/agent/core.ts";
import { GEMINI_MODELS } from "../src/agent/models.ts";
import { runAgentInput } from "../src/agent/agui.ts";
import { page } from "../src/agent/ui.ts";
import { FirestoreError, FirestoreThreads } from "../src/runtimes/firestore.ts";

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

const DEFAULT_MODEL = { id: "gemini-3.5-flash-lite", provider: "google", reasoning: false };
const switchable = new Map([[DEFAULT_MODEL.id, DEFAULT_MODEL]]);

/** A transcript entry holding one assistant answer text. */
function answer(conversationId, text) {
	return {
		id: conversationId * 10,
		conversationId,
		kind: "assistant",
		model: [{ role: "assistant", content: [{ type: "text", text }], timestamp: 1 }]
	};
}

/**
 * pi's sessions and the agent's thread table, in memory, with the calls they
 * receive counted: a title check has to see that no transcript is read.
 */
function world() {
	const sessions = new Map();
	const links = new Map();
	const states = new Map();
	const titles = new Map();
	const entriesCalls = new Map();
	const titleSaves = [];
	let created = 0;

	function open(id) {
		const session = {
			id,
			/** What `messages()` returns: the active transcript. */
			history: [],
			/** What `entries()` pages: newest first. */
			page: [],
			configured: [],
			submitted: [],
			exists: async () => true,
			settings: async () => ({}),
			configure: async (change) => {
				session.configured.push(change);
			},
			setModel: async (model) => {
				session.model = model.id;
			},
			messages: async () => session.history,
			entries: async (_query, limit) => {
				entriesCalls.set(id, (entriesCalls.get(id) ?? 0) + 1);
				return { items: session.page.slice(0, limit) };
			},
			watch: async () => ({ start: async () => undefined, stop: async () => undefined }),
			submit: async (text) => {
				session.submitted.push(text);
				return { operationId: `op-${session.submitted.length}` };
			},
			wait: async () => ({ status: "done", text: "알겠습니다" })
		};
		sessions.set(id, session);
		return session;
	}

	/** The session `id` already has, so a second look is the same conversation. */
	function session(id) {
		return sessions.get(id) ?? open(id);
	}

	const sessionsApi = {
		async create() {
			created += 1;
			return open(String(created));
		},
		get(id) {
			const known = sessions.get(id);
			if (known !== undefined) return known;
			// A handle on a conversation that does not exist yet: pi answers `false`.
			const stub = open(id);
			sessions.delete(id);
			return { ...stub, exists: async () => false };
		},
		async list() {
			return [...sessions.keys()].map((id) => ({ id, busy: false }));
		}
	};

	const threads = {
		async session(threadId) {
			return links.get(threadId);
		},
		async link(threadId, sessionId) {
			if (!links.has(threadId)) links.set(threadId, sessionId);
		},
		async list() {
			return [...links.keys()];
		},
		async state(threadId) {
			return states.get(threadId) ?? {};
		},
		async saveState(threadId, state) {
			states.set(threadId, state);
		},
		async titles(sessionIds) {
			const found = new Map();
			for (const sessionId of sessionIds) {
				if (titles.has(sessionId)) found.set(sessionId, titles.get(sessionId));
			}
			return found;
		},
		async saveTitle(sessionId, title) {
			titleSaves.push({ sessionId, title });
			if (!titles.has(sessionId)) titles.set(sessionId, title);
		}
	};

	return { sessions: sessionsApi, threads, session, titles, titleSaves, entriesCalls };
}

/** One AG-UI run against `agent`, with the events it emits collected. */
async function run(agent, input) {
	const events = [];
	await agent.runAgent(input, async (event) => {
		events.push(event);
	}, new AbortController().signal);
	return events;
}

/** The run input a client sends, as `/run` turns it into an `AgentRun`. */
function request(threadId, runId, text, extra = {}) {
	const parsed = runAgentInput(
		{ threadId, runId, messages: [{ id: `${runId}-1`, role: "user", content: text }], ...extra },
		GEMINI_MODELS
	);
	if ("error" in parsed) throw new Error(parsed.error);
	return parsed;
}

// ── 프롬프트의 userText ─────────────────────────────────────────────────
const withContext = request("thr-c", "r-c", "수원 날씨 어때?", {
	context: [{ description: "위치", value: "수원" }]
});
check("userText 는 접히기 전 사용자 글이다", withContext.userText === "수원 날씨 어때?", withContext.userText);
check("prompt 에는 참고 정보가 접힌다", withContext.prompt.includes("위치: 수원"), withContext.prompt);

// ── 첫 질문이 제목이 된다 ───────────────────────────────────────────────
const w = world();
const agent = new Agent({
	sessions: w.sessions,
	threads: w.threads,
	models: GEMINI_MODELS,
	switchable,
	defaultModel: DEFAULT_MODEL,
	systemPrompt: ""
});

await run(agent, request("thr-1", "r-1", "첫  질문입니다\n반가워요", { context: [{ description: "위치", value: "수원" }] }));
const first = w.session("1");
check("첫 실행의 세션이 열렸다", first.id === "1" && first.submitted.length === 1, JSON.stringify(first.submitted));
check(
	"첫 질문이 공백을 하나로 접혀 제목이 된다",
	w.titles.get("1") === "첫 질문입니다 반가워요",
	JSON.stringify(w.titles.get("1"))
);
check("제목은 참고 정보 없이 사용자 글에서 온다", !(w.titles.get("1") ?? "").includes("위치"), w.titles.get("1"));

// The second turn of a conversation that already has a transcript.
first.history.push(answer(1, "네, 알겠습니다"));
await run(agent, request("thr-1", "r-2", "두 번째 질문"));
check("두 번째 질문은 제목을 덮어쓰지 않는다", w.titles.get("1") === "첫 질문입니다 반가워요", w.titles.get("1"));
check(
	"두 번째 실행의 제목 저장은 저장소가 무시한다",
	w.titleSaves.filter((save) => save.sessionId === "1" && save.title === "두 번째 질문").length === 1 &&
		w.titles.get("1") === "첫 질문입니다 반가워요",
	JSON.stringify(w.titleSaves)
);

// A title store that already holds one keeps it even when the write is tried again.
await w.threads.saveTitle("1", "다른 질문");
check("이미 있는 제목은 저장소가 지킨다", w.titles.get("1") === "첫 질문입니다 반가워요", w.titles.get("1"));

// ── 120자까지 ─────────────────────────────────────────────────────────
const long = "가".repeat(118) + "나다라";
await run(agent, request("thr-2", "r-3", long));
const longTitle = w.titles.get("2") ?? "";
check("제목은 120자에서 자른다", longTitle.length === 120 && longTitle === "가".repeat(118) + "나다", `len=${longTitle.length}`);

// ── 재개만 있는 실행은 제목을 만들지 않는다 ────────────────────────────
const resumeOnly = runAgentInput(
	{
		threadId: "thr-3",
		runId: "r-4",
		messages: [],
		resume: [{ interruptId: "i-1", status: "resolved" }]
	},
	GEMINI_MODELS
);
check("재개만 있는 실행도 받는다", !("error" in resumeOnly) && resumeOnly.userText === "", JSON.stringify(resumeOnly));
await run(agent, resumeOnly);
check("재개만 있는 실행은 제목을 남기지 않는다", !w.titles.has("3"), JSON.stringify([...w.titles]));

// ── GET /threads ──────────────────────────────────────────────────────
// Conversation 4 is older than saved titles: a transcript, and no title.
const old = w.session("4");
old.page.push(answer(4, "  옛  대화의\n마지막 답 "));

const list = await agent.listThreads();
// /threads 는 대화를 그 실행이 받은 threadId 로 부르고, threadId 가 없는 옛 대화만 session id 로 남는다.
const byId = new Map(list.map((info) => [info.id, info]));
check("대화는 실행이 받은 threadId 로 온다", byId.has("thr-1") && byId.has("thr-2"), list.map((info) => info.id).join(","));
check("제목이 있는 대화는 title 로 온다", byId.get("thr-1")?.title === "첫 질문입니다 반가워요", JSON.stringify(byId.get("thr-1")));
check("제목이 있으면 기록을 읽지 않는다", !w.entriesCalls.has("1"), `${w.entriesCalls.get("1")}회`);
check("제목이 있으면 lastAnswer 도 쓰지 않는다", byId.get("thr-1")?.lastAnswer === undefined, JSON.stringify(byId.get("thr-1")));
check("제목은 목록에서 우선이다", byId.get("thr-2")?.title?.length === 120, JSON.stringify(byId.get("thr-2")));
check("제목이 없는 옛 대화는 마지막 답으로 온다", byId.get("4")?.lastAnswer === "옛 대화의 마지막 답", JSON.stringify(byId.get("4")));
check("제목이 없을 때만 기록을 한 번 읽는다", w.entriesCalls.get("4") === 1, `${w.entriesCalls.get("4")}회`);
check("제목이 없는 대화에는 title 이 없다", byId.get("4")?.title === undefined, JSON.stringify(byId.get("4")));

// ── Firestore 스레드 표 ────────────────────────────────────────────────
/** Firestore REST 클라이언트의 문서·커밋 표면만 흉내 낸다. */
class FakeFirestore {
	constructor() {
		this.docs = new Map();
		this.batchReads = [];
	}
	full(relative) {
		return `projects/p/databases/(default)/documents/${relative}`;
	}
	create(relative, fields) {
		return { path: relative, fields, create: true };
	}
	fieldsOf(relative, fields) {
		return { path: relative, fields, create: false };
	}
	async commit(writes) {
		for (const write of writes) {
			if (write.create && this.docs.has(write.path)) {
				throw new FirestoreError(409, `${write.path} already exists`);
			}
			const held = this.docs.get(write.path)?.fields ?? {};
			this.docs.set(write.path, { name: this.full(write.path), fields: { ...held, ...write.fields } });
		}
	}
	async get(relative) {
		return this.docs.get(relative);
	}
	async getMany(relatives) {
		this.batchReads.push([...relatives]);
		const found = new Map();
		for (const relative of relatives) {
			const document = this.docs.get(relative);
			if (document !== undefined) found.set(relative, document);
		}
		return found;
	}
}

const firestore = new FakeFirestore();
const store = new FirestoreThreads(firestore);
await store.saveTitle("7", "첫 질문");
await store.saveTitle("7", "다른 질문");
const firestoreTitles = await store.titles(["6", "7"]);
check("Firestore: 첫 제목이 남는다", firestoreTitles.get("7") === "첫 질문", JSON.stringify([...firestoreTitles]));
check("Firestore: 없는 세션은 빼고 준다", !firestoreTitles.has("6"), JSON.stringify([...firestoreTitles]));
check(
	"Firestore: 제목은 세션 id 문서에 산다",
	firestore.docs.get("threadTitles/7")?.fields.title === "첫 질문" &&
		firestore.docs.get("threadTitles/7")?.fields.sessionId === "7",
	JSON.stringify(firestore.docs.get("threadTitles/7")?.fields)
);
check(
	"Firestore: 여러 세션 제목을 한 번에 읽는다",
	firestore.batchReads.length === 1 && firestore.batchReads[0].length === 2,
	JSON.stringify(firestore.batchReads)
);

// ── 채팅 페이지 ────────────────────────────────────────────────────────
const html = page("mybot");
check("사이드바는 title 을 먼저, 없으면 lastAnswer 를 쓴다", html.includes("info.title||info.lastAnswer"), "renderThreads");

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
