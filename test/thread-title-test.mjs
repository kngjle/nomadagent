#!/usr/bin/env node
// 대화 제목 시험:
//   node test/thread-title-test.mjs
//  - 첫 질문이 threads 의 title 로 저장된다 (공백은 하나로, 120자까지).
//  - 두 번째 질문은 이미 있는 title 을 덮어쓰지 않는다 (저장소가 첫 제목을 지킨다).
//  - GET /threads 는 제목을 threads 에서 한 번에 읽고, 기록은 읽지 않는다(제목이 없는 옛 대화는 빈 제목).
//  - Firestore 스레드 표가 제목을 저장하고 한 번에 읽는다.
//  - ctx.run(확장 실행)도 첫 질문을 제목으로 저장하고, 뒤의 메시지가 덮어쓰지 않는다.
//  - 채팅 페이지는 title 만 보여 주고, 없는 대화는 New conversation 이다.
import { Agent } from "../src/agent/core.ts";
import { modelsFor } from "../src/agent/models.ts";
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
/** 이 배포가 실행할 수 있는 모델: pi-ai 의 Gemini 목록이면 충분하다. */
const models = modelsFor(["google"]);
/** 요청된 id 가 이 배포의 모델이면 그것을, 아니면 `undefined`(기본 모델)를 준다. */
function resolveModel(value) {
	const id = typeof value === "string" ? value : value.modelId;
	return id === DEFAULT_MODEL.id ? DEFAULT_MODEL : undefined;
}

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
 * pi's conversations and the agent's thread table, in memory, with the calls they
 * receive counted: a title check has to see that no transcript is read.
 */
function world() {
	const conversations = new Map();
	const links = new Map();
	const states = new Map();
	const titles = new Map();
	const entriesCalls = new Map();
	const titleSaves = [];
	/** 제목이 언제 저장됐는지 보려고, submit 이 불린 순간의 제목을 적는다. */
	const titlesAtSubmit = [];
	let created = 0;

	function open(id) {
		const conversation = {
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
				conversation.configured.push(change);
			},
			setModel: async (model) => {
				conversation.model = model.id;
			},
			messages: async () => conversation.history,
			entries: async (_query, limit) => {
				entriesCalls.set(id, (entriesCalls.get(id) ?? 0) + 1);
				return { items: conversation.page.slice(0, limit) };
			},
			watch: async () => ({ start: async () => undefined, stop: async () => undefined }),
			submit: async (text) => {
				conversation.submitted.push(text);
				titlesAtSubmit.push({ conversation: id, titles: new Map(titles) });
				return { operationId: `op-${conversation.submitted.length}` };
			},
			wait: async () => ({ status: "done", text: "알겠습니다" })
		};
		conversations.set(id, conversation);
		return conversation;
	}

	/** The conversation `id` already has, so a second look is the same conversation. */
	function conversation(id) {
		return conversations.get(id) ?? open(id);
	}

	const conversationsApi = {
		async create() {
			created += 1;
			return open(String(created));
		},
		get(id) {
			const known = conversations.get(id);
			if (known !== undefined) return known;
			// A handle on a conversation that does not exist yet: pi answers `false`.
			const stub = open(id);
			conversations.delete(id);
			return { ...stub, exists: async () => false };
		},
		async list() {
			return [...conversations.keys()].map((id) => ({ id, busy: false }));
		}
	};

	const threads = {
		async conversation(threadId) {
			return links.get(threadId);
		},
		async link(threadId, conversationId) {
			if (!links.has(threadId)) links.set(threadId, conversationId);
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
		async titles(threadIds) {
			const found = new Map();
			for (const threadId of threadIds) {
				if (titles.has(threadId)) found.set(threadId, titles.get(threadId));
			}
			return found;
		},
		async saveTitle(threadId, title) {
			titleSaves.push({ threadId, title });
			if (!titles.has(threadId)) titles.set(threadId, title);
		}
	};

	return { conversations: conversationsApi, threads, conversation, titles, titleSaves, titlesAtSubmit, entriesCalls };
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
	const parsed = runAgentInput({ threadId, runId, messages: [{ id: `${runId}-1`, role: "user", content: text }], ...extra });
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
	conversations: w.conversations,
	threads: w.threads,
	models,
	resolveModel,
	defaultModel: DEFAULT_MODEL,
	systemPrompt: ""
});

await run(agent, request("thr-1", "r-1", "첫  질문입니다\n반가워요", { context: [{ description: "위치", value: "수원" }] }));
const first = w.conversation("1");
check("첫 실행의 대화가 열렸다", first.id === "1" && first.submitted.length === 1, JSON.stringify(first.submitted));
check(
	"첫 질문이 공백을 하나로 접혀 제목이 된다",
	w.titles.get("thr-1") === "첫 질문입니다 반가워요",
	JSON.stringify(w.titles.get("thr-1"))
);
check("제목은 참고 정보 없이 사용자 글에서 온다", !(w.titles.get("thr-1") ?? "").includes("위치"), w.titles.get("thr-1"));

// The second turn of a conversation that already has a transcript.
first.history.push(answer(1, "네, 알겠습니다"));
await run(agent, request("thr-1", "r-2", "두 번째 질문"));
check("두 번째 질문은 제목을 덮어쓰지 않는다", w.titles.get("thr-1") === "첫 질문입니다 반가워요", w.titles.get("thr-1"));
check(
	"두 번째 실행의 제목 저장은 저장소가 무시한다",
	w.titleSaves.filter((save) => save.threadId === "thr-1" && save.title === "두 번째 질문").length === 1 &&
		w.titles.get("thr-1") === "첫 질문입니다 반가워요",
	JSON.stringify(w.titleSaves)
);

// A title store that already holds one keeps it even when the write is tried again.
await w.threads.saveTitle("thr-1", "다른 질문");
check("이미 있는 제목은 저장소가 지킨다", w.titles.get("thr-1") === "첫 질문입니다 반가워요", w.titles.get("thr-1"));

// ── 120자까지 ─────────────────────────────────────────────────────────
const long = "가".repeat(118) + "나다라";
await run(agent, request("thr-2", "r-3", long));
const longTitle = w.titles.get("thr-2") ?? "";
check("제목은 120자에서 자른다", longTitle.length === 120 && longTitle === "가".repeat(118) + "나다", `len=${longTitle.length}`);

// ── 재개만 있는 실행은 제목을 만들지 않는다 ────────────────────────────
const resumeOnly = runAgentInput(
	{
		threadId: "thr-3",
		runId: "r-4",
		messages: [],
		resume: [{ interruptId: "i-1", status: "resolved" }]
	}
);
check("재개만 있는 실행도 받는다", !("error" in resumeOnly) && resumeOnly.userText === "", JSON.stringify(resumeOnly));
await run(agent, resumeOnly);
check("재개만 있는 실행은 제목을 남기지 않는다", !w.titles.has("thr-3"), JSON.stringify([...w.titles]));

// ── GET /threads ──────────────────────────────────────────────────────
// Conversation 4 is older than saved titles: a transcript, and no title.
const old = w.conversation("4");
old.page.push(answer(4, "  옛  대화의\n마지막 답 "));

const list = await agent.listThreads();
// /threads 는 대화를 그 실행이 받은 threadId 로 부르고, threadId 가 없는 옛 대화만 conversation id 로 남는다.
const byId = new Map(list.map((info) => [info.id, info]));
check("대화는 실행이 받은 threadId 로 온다", byId.has("thr-1") && byId.has("thr-2"), list.map((info) => info.id).join(","));
check("제목이 있는 대화는 title 로 온다", byId.get("thr-1")?.title === "첫 질문입니다 반가워요", JSON.stringify(byId.get("thr-1")));
check("제목은 목록에서 우선이다", byId.get("thr-2")?.title?.length === 120, JSON.stringify(byId.get("thr-2")));
check("제목이 없는 옛 대화는 빈 제목으로 온다", byId.get("4")?.title === "", JSON.stringify(byId.get("4")));
check("어떤 대화도 lastAnswer 를 갖지 않는다", list.every((info) => !("lastAnswer" in info)), JSON.stringify(list));
check("GET /threads 는 기록을 한 번도 읽지 않는다", w.entriesCalls.size === 0, `${[...w.entriesCalls]}회`);

// ── 숫자 threadId (pi 대화 id) 로 온 실행 ──────────────────────────────
// 링크가 없는 대화라도 제목은 그 이름(conversation id)으로 목록에 보인다.
await run(agent, request("4", "r-5", "옛  대화의 질문"));
const relisted = new Map((await agent.listThreads()).map((info) => [info.id, info]));
check(
	"대화 id 로 온 실행의 제목도 목록에 보인다",
	relisted.get("4")?.title === "옛 대화의 질문",
	JSON.stringify(relisted.get("4"))
);

// ── ctx.run (확장 실행) ────────────────────────────────────────────────
// 확장이 ctx.run 으로 연 대화도 POST /run 과 같은 앞단을 지나 첫 질문이 제목이 된다.
const ext = world();
const extAgent = new Agent({
	conversations: ext.conversations,
	threads: ext.threads,
	models,
	resolveModel,
	defaultModel: DEFAULT_MODEL,
	systemPrompt: ""
});

const hooked = await extAgent.runForExtension({ threadId: "ext-1", message: "슬랙  요약해 줘\n고마워" });
check("ctx.run 이 스레드의 답을 돌려준다", hooked.status === "done" && hooked.text === "알겠습니다", JSON.stringify(hooked));
const hookedConversation = ext.conversation("1");
check("ctx.run 의 첫 질문이 제목이 된다", ext.titles.get("ext-1") === "슬랙 요약해 줘 고마워", JSON.stringify([...ext.titles]));
check(
	"ctx.run 은 메시지를 그대로 프롬프트로 보낸다",
	hookedConversation.submitted[0] === "슬랙  요약해 줘\n고마워",
	JSON.stringify(hookedConversation.submitted)
);
check(
	"ctx.run 은 제목을 모델이 답하기 전에 저장한다",
	ext.titlesAtSubmit.at(-1)?.titles.get("ext-1") === "슬랙 요약해 줘 고마워",
	JSON.stringify(ext.titlesAtSubmit.at(-1))
);

await extAgent.runForExtension({ threadId: "ext-1", message: "두 번째 메시지" });
check("ctx.run 의 두 번째 메시지는 제목을 덮어쓰지 않는다", ext.titles.get("ext-1") === "슬랙 요약해 줘 고마워", ext.titles.get("ext-1"));
check(
	"ctx.run 의 두 번째 저장도 저장소가 무시한다",
	ext.titleSaves.filter((save) => save.threadId === "ext-1" && save.title === "두 번째 메시지").length === 1 &&
		ext.titles.get("ext-1") === "슬랙 요약해 줘 고마워",
	JSON.stringify(ext.titleSaves)
);

// POST /run 이 먼저 연 대화에 확장이 이어서 말해도 그 대화의 첫 제목이 남는다.
await run(extAgent, request("ext-2", "r-ext-1", "웹에서 온 첫 질문"));
await extAgent.runForExtension({ threadId: "ext-2", message: "확장에서 온 메시지" });
check(
	"ctx.run 은 POST /run 이 저장한 제목을 지킨다",
	ext.titles.get("ext-2") === "웹에서 온 첫 질문",
	JSON.stringify([...ext.titles])
);

// ── Firestore 스레드 표 ────────────────────────────────────────────────
/** 문서 하나에서 `mask` 가 고른 필드만 남긴다 — `mask.fieldPaths` 와 같다. */
function masked(document, mask) {
	if (mask === undefined) return document;
	const fields = {};
	for (const field of mask) if (field in document.fields) fields[field] = document.fields[field];
	return { ...document, fields };
}

/** Firestore REST 클라이언트의 문서·커밋·질의 표면을 흉내 낸다. */
class FakeFirestore {
	constructor() {
		this.docs = new Map();
		this.batchReads = [];
		this.queries = [];
		this.patched = [];
		this.clock = 0;
	}
	full(relative) {
		return `projects/p/databases/(default)/documents/${relative}`;
	}
	create(relative, fields) {
		return { kind: "update", path: relative, fields, create: true };
	}
	fieldsOf(relative, fields) {
		return { kind: "update", path: relative, fields };
	}
	patch(relative, fields, precondition) {
		this.patched.push({ path: relative, fields: Object.keys(fields) });
		return { kind: "update", path: relative, fields, updateMask: Object.keys(fields), precondition };
	}
	async commit(writes) {
		for (const write of writes) {
			if (write.kind !== "update") continue;
			const held = this.docs.get(write.path);
			if (write.create && held !== undefined) throw new FirestoreError(409, `${write.path} already exists`);
			if (write.precondition?.updateTime !== undefined && held?.updateTime !== write.precondition.updateTime) {
				// 실서버는 읽은 판이 바뀌면 400 FAILED_PRECONDITION("the stored version … does not match")로 거절한다.
				throw new FirestoreError(400, `the stored version does not match the required base version`);
			}
			// updateMask 가 있으면 그 필드만 바꾼다 — 덮어쓰기(마스크 없음)만 문서를 갈아 끼운다.
			const fields = write.updateMask === undefined ? { ...write.fields } : { ...(held?.fields ?? {}), ...write.fields };
			this.clock += 1;
			this.docs.set(write.path, { name: this.full(write.path), fields, updateTime: `t${this.clock}` });
		}
	}
	async get(relative, mask) {
		const document = this.docs.get(relative);
		return document === undefined ? undefined : masked(document, mask);
	}
	async getMany(relatives, mask) {
		this.batchReads.push({ paths: [...relatives], mask });
		const found = new Map();
		for (const relative of relatives) {
			const document = this.docs.get(relative);
			if (document !== undefined) found.set(relative, masked(document, mask));
		}
		return found;
	}
	async query(spec) {
		this.queries.push(spec);
		const rows = [];
		for (const [relative, document] of this.docs) {
			if (!relative.startsWith(`${spec.collection}/`)) continue;
			if (spec.lower !== undefined && relative <= spec.lower) continue;
			rows.push({ ...masked(document, spec.fields), id: relative.slice(spec.collection.length + 1) });
		}
		return rows.slice(0, spec.limit);
	}
}

const firestore = new FakeFirestore();
const store = new FirestoreThreads(firestore);
await store.saveTitle("7", "첫 질문");
await store.saveTitle("7", "다른 질문");
const firestoreTitles = await store.titles(["6", "7"]);
check("Firestore: 첫 제목이 남는다", firestoreTitles.get("7") === "첫 질문", JSON.stringify([...firestoreTitles]));
check("Firestore: 없는 스레드는 빼고 준다", !firestoreTitles.has("6"), JSON.stringify([...firestoreTitles]));
check(
	"Firestore: 제목은 스레드 문서에 산다",
	firestore.docs.get("aguiThreads/7")?.fields.title === "첫 질문" &&
		firestore.docs.get("aguiThreads/7")?.fields.threadId === "7",
	JSON.stringify(firestore.docs.get("aguiThreads/7")?.fields)
);
check(
	"Firestore: 여러 스레드 제목을 한 번에 읽는다",
	firestore.batchReads.length === 1 && firestore.batchReads[0].paths.length === 2,
	JSON.stringify(firestore.batchReads)
);
check(
	"Firestore: 제목을 읽을 때 state 는 내려받지 않는다",
	JSON.stringify(firestore.batchReads[0]?.mask) === JSON.stringify(["title"]),
	JSON.stringify(firestore.batchReads[0]?.mask)
);

// 세 필드가 한 문서에 모여도 서로를 지우지 않는다.
await store.link("7", "3");
await store.saveState("7", { lastRun: "run-1" });
const one = firestore.docs.get("aguiThreads/7")?.fields ?? {};
check(
	"Firestore: 대화·상태·제목이 한 문서에 함께 있다",
	one.conversationId === "3" && one.title === "첫 질문" && one.state === JSON.stringify({ lastRun: "run-1" }),
	JSON.stringify(one)
);
check(
	"Firestore: 상태 저장은 state 필드만 쓴다",
	JSON.stringify(firestore.patched.at(-1)) === JSON.stringify({ path: "aguiThreads/7", fields: ["state"] }),
	JSON.stringify(firestore.patched.at(-1))
);
await store.saveTitle("7", "세 번째 질문");
check("Firestore: 제목 저장도 상태를 지우지 않는다", firestore.docs.get("aguiThreads/7")?.fields.state !== undefined, JSON.stringify(firestore.docs.get("aguiThreads/7")?.fields));
check("Firestore: 첫 제목은 지킨다", firestore.docs.get("aguiThreads/7")?.fields.title === "첫 질문");

// 목록은 state 없이 읽고, 이어지지 않은(제목만 있는) 문서는 스레드가 아니다.
await store.saveTitle("8", "제목만 있는 스레드");
const listed = await store.list();
const listQuery = firestore.queries.filter((spec) => spec.collection === "aguiThreads").at(-1);
// 읽은 뒤 다른 쪽이 먼저 써서 판이 바뀌면(400 FAILED_PRECONDITION) 조용히 넘긴다.
class RacingFirestore extends FakeFirestore {
	async get(relative) {
		const document = await super.get(relative);
		// 제목이 아직 없다고 본 그 순간, 다른 쪽이 먼저 쓴 것으로 둔다.
		return document === undefined ? undefined : { ...document, fields: {}, updateTime: "stale" };
	}
}
const racing = new RacingFirestore();
await new FirestoreThreads(racing).saveTitle("9", "먼저 쓴 제목");
await new FirestoreThreads(racing).saveTitle("9", "늦은 제목");
check(
	"Firestore: 판이 바뀌면 늦은 제목은 조용히 버린다",
	racing.docs.get("aguiThreads/9")?.fields.title === "먼저 쓴 제목",
	JSON.stringify(racing.docs.get("aguiThreads/9")?.fields)
);

check("Firestore: list() 는 이어진 스레드만 준다", JSON.stringify(listed) === '["7"]', JSON.stringify(listed));
check(
	"Firestore: list() 질의는 state 를 빼고 고른다",
	JSON.stringify(listQuery?.fields) === JSON.stringify(["threadId", "conversationId"]),
	JSON.stringify(listQuery?.fields)
);

// ── 채팅 페이지 ────────────────────────────────────────────────────────
const html = page("mybot");
check(
	"사이드바는 저장된 title 로 부르고 기록에서 답을 찾지 않는다",
	html.includes('var title=(info.title||"")') && !html.includes("lastAnswer"),
	"renderThreads"
);

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
