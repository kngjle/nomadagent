#!/usr/bin/env node
// AG-UI 와 라우트 시험:
//   node test/routes-test.mjs
//  - `runAgentInput` 이 받아들이는 것과 거부하는 것 (threadId·runId·messages·model).
//  - `AgUiStream` 이 내는 이벤트의 순서 (RUN_STARTED → 추론 → 답 → RUN_FINISHED).
//  - `/run` 이 `MESSAGES_SNAPSHOT` 없이 상태 스냅샷만 보낸다.
//  - 두 번째 `/run` 이 이전 턴의 `toolResult` 를 다시 내지 않는다.
//  - `/run`·`/threads`·`/health` 의 응답 코드.
import {
	AgUiStream,
	agUiMessages,
	runAgentInput,
	stateDelta,
	CONVERSATION_ID
} from "../src/agent/agui.ts";
import { Agent } from "../src/agent/core.ts";
import { handle } from "../src/agent/routes.ts";
import { modelsFor } from "../src/agent/models.ts";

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

// ── 입력 ────────────────────────────────────────────────────────────────
// 모델 검사는 더 이상 목록으로 하지 않는다: 목록에 없는 커스텀 id 도 실행되고,
// 실행할 수 없으면 그 턴이 RUN_ERROR 로 끝난다. 빈 값만 400 이다.
const models = modelsFor(["google"]);
check("threadId 가 없으면 거부", "error" in runAgentInput({ runId: "r", messages: [] }, models));
check("runId 가 없으면 거부", "error" in runAgentInput({ threadId: "t", messages: [] }, models));
check("messages 가 없으면 거부", "error" in runAgentInput({ threadId: "t", runId: "r" }, models));
check(
	"사용자 메시지가 비면 거부",
	"error" in runAgentInput({ threadId: "t", runId: "r", messages: [{ role: "user", content: " " }] }, models)
);
check(
	"목록에 없는 커스텀 모델 id 도 받는다",
	!("error" in
		runAgentInput({
			threadId: "t",
			runId: "r",
			messages: [{ role: "user", content: "안녕" }],
			forwardedProps: { model: "openrouter/x-ai/grok-4.7" }
		}))
);
check(
	"빈 모델 id 는 거부",
	"error" in
		runAgentInput({ threadId: "t", runId: "r", messages: [{ role: "user", content: "안녕" }], forwardedProps: { model: " " } })
);

const run = runAgentInput(
	{
		threadId: "t",
		runId: "r",
		parentRunId: "p",
		messages: [
			{ role: "user", content: "먼저" },
			{ role: "assistant", content: "네" },
			{ role: "user", content: [{ type: "text", text: "나중" }] }
		],
		state: { count: 1 },
		context: [{ description: "위치", value: "수원" }],
		forwardedProps: { model: "gemini-2.5-flash" }
	}
);
check("마지막 사용자 메시지가 프롬프트다", !("error" in run) && run.prompt.includes("나중"), JSON.stringify(run));
check("context 는 프롬프트에 접힌다", !("error" in run) && run.prompt.includes("위치: 수원"), run.prompt);
check("모델을 고르면 그 모델이다", !("error" in run) && run.model === "gemini-2.5-flash");
check("모델 id 는 앞뒤 공백을 지운다", !("error" in runAgentInput({ threadId: "t", runId: "r", messages: [{ role: "user", content: "안녕" }], forwardedProps: { model: " openai/gpt-5.4 " } })) && runAgentInput({ threadId: "t", runId: "r", messages: [{ role: "user", content: "안녕" }], forwardedProps: { model: " openai/gpt-5.4 " } }).model === "openai/gpt-5.4");
check("state·parentRunId 를 그대로 받는다", !("error" in run) && run.state?.count === 1 && run.parentRunId === "p");

// ── 이벤트 ──────────────────────────────────────────────────────────────
const events = [];
const stream = new AgUiStream(async (event) => {
	events.push(event);
});
await stream.start(run);
await stream.openGeneration();
await stream.sync({
	entries: [],
	docs: {
		"pi.live": {
			generation: {
				message: {
					role: "assistant",
					timestamp: 10,
					usage: { input: 1, output: 1, totalTokens: 2 },
					content: [
						{ type: "thinking", thinking: "곰곰" },
						{ type: "text", text: "안녕" }
					]
				}
			}
		}
	}
});
await stream.settle([], "안녕");
await stream.close();
await stream.finish({ type: "RUN_FINISHED", threadId: "t", runId: "r", result: "안녕", outcome: { type: "success" } });

const types = events.map((event) => event.type);
check("RUN_STARTED 가 먼저", types[0] === "RUN_STARTED", types.join(","));
check("프로토콜 버전 1.0", events[0].protocolVersion === "1.0");
check("마지막이 RUN_FINISHED", types.at(-1) === "RUN_FINISHED", types.join(","));
check("추론은 START·MESSAGE_START·CONTENT·MESSAGE_END·END 순서", /REASONING_START,REASONING_MESSAGE_START,REASONING_MESSAGE_CONTENT,REASONING_MESSAGE_END,REASONING_END/.test(types.join(",")), types.join(","));
check("답은 TEXT_MESSAGE_START·CONTENT·END 로 온다", /TEXT_MESSAGE_START,TEXT_MESSAGE_CONTENT,TEXT_MESSAGE_END/.test(types.join(",")));
check("생각 과정이 먼저 닫히고 답이 온다", types.indexOf("TEXT_MESSAGE_START") > types.indexOf("REASONING_END"));
check("STEP_STARTED·FINISHED 가 짝을 이룬다", types.filter((type) => type === "STEP_STARTED").length === types.filter((type) => type === "STEP_FINISHED").length, types.join(","));

// ── 상태·메시지 ─────────────────────────────────────────────────────────
const delta = stateDelta({ a: 1, b: 2 }, { a: 1, b: 3, c: 4 });
check("바뀐 키만 delta 로 나온다", delta.length === 2 && delta.some((patch) => patch.path === "/c" && patch.op === "add"), JSON.stringify(delta));

const messages = agUiMessages([
	{
		id: 4,
		conversationId: 2,
		kind: "user",
		model: [{ role: "user", content: [{ type: "text", text: "안녕" }], timestamp: 1 }]
	}
]);
check("기록은 AG-UI 메시지가 된다", messages.length === 1 && messages[0].role === "user" && messages[0].content === "안녕", JSON.stringify(messages));
check("대화 id 규칙은 숫자만", CONVERSATION_ID.test("12") && !CONVERSATION_ID.test("abc") && !CONVERSATION_ID.test("0"));

// ── Dialogue history (`GET /threads/:id`) ───────────────────────────────
// A fake deployment over stored transcripts: the read finds a conversation by
// conversation id and by mapped thread id, slices the newest `limit` entries,
// carries the thread's state, and opens no conversation for an id it cannot find.
function entry(id, role, text) {
	return {
		id,
		conversationId: 1,
		kind: role,
		model: [{ role, content: [{ type: "text", text }], timestamp: id }]
	};
}

function fakeConversation(id, entries) {
	return {
		id,
		exists: async () => entries !== undefined,
		messages: async () => entries ?? [],
		entries: async () => ({ items: entries ?? [] }),
		settings: async () => ({}),
		configure: async () => undefined,
		setModel: async () => undefined,
		watch: async () => ({ start: () => undefined, stop: async () => undefined }),
		submit: async () => ({ operationId: "op" }),
		wait: async () => ({ status: "unanswered" })
	};
}

function fakeAgent(entriesByConversation, mapped, states) {
	const conversations = new Map(Object.entries(entriesByConversation));
	let created = 0;
	const agent = new Agent({
		conversations: {
			create: async () => {
				created += 1;
				throw new Error("a read must not create a conversation");
			},
			get: (id) => fakeConversation(id, conversations.get(id)),
			list: async () => []
		},
		threads: {
			conversation: async (threadId) => mapped[threadId],
			link: async () => undefined,
			list: async () => Object.keys(mapped),
			state: async (threadId) => states[threadId] ?? {},
			saveState: async () => undefined
		},
		models: [],
		resolveModel: () => undefined,
		defaultModel: { provider: "fake", id: "fake-model" },
		systemPrompt: ""
	});
	return { agent, created: () => created };
}

const stored = [entry(11, "user", "first"), entry(12, "assistant", "second"), entry(13, "user", "third")];
const deployment = fakeAgent({ "1": stored }, { "thr-a": "1" }, { "1": { count: 3 } });

const byId = await deployment.agent.threadHistory("1");
check(
	"history: a conversation id reads its transcript",
	byId !== undefined && byId.id === "1" && byId.messages.length === 3,
	JSON.stringify(byId)
);
check(
	"history: roles and text survive",
	byId.messages.map((message) => `${message.role}:${message.content}`).join("|") ===
		"user:first|assistant:second|user:third",
	JSON.stringify(byId.messages)
);
check("history: the thread's state comes along", byId.state.count === 3, JSON.stringify(byId.state));

const byThread = await deployment.agent.threadHistory("thr-a");
check(
	"history: a mapped thread id reads the same conversation",
	byThread !== undefined && byThread.id === "thr-a" && byThread.messages.length === 3,
	JSON.stringify(byThread)
);

const sliced = await deployment.agent.threadHistory("1", 2);
check(
	"history: ?limit keeps the newest entries",
	sliced.messages.map((message) => message.content).join("|") === "second|third",
	JSON.stringify(sliced.messages)
);

const missing = await deployment.agent.threadHistory("99");
check("history: an unknown id is not found", missing === undefined, JSON.stringify(missing));
check("history: a miss creates no conversation", deployment.created() === 0, String(deployment.created()));

const many = fakeAgent(
	{ "2": Array.from({ length: 600 }, (_, index) => entry(100 + index, "user", `m${index}`)) },
	{},
	{}
);
const defaulted = await many.agent.threadHistory("2");
check(
	"history: the default is the newest 50 entries",
	defaulted.messages.length === 50 && defaulted.messages[0].content === "m550",
	String(defaulted.messages.length)
);
const capped = await many.agent.threadHistory("2", 10000);
check(
	"history: a large limit is capped at 500",
	capped.messages.length === 500 && capped.messages[0].content === "m100",
	String(capped.messages.length)
);

// ── A run's events ──────────────────────────────────────────────────────
// A run sends no MESSAGES_SNAPSHOT: a client reads a conversation's whole
// transcript from GET /threads/:id, so a thread that already talked gets only
// its state document before the new turn.
const talker = fakeAgent({ "1": stored }, { "thr-a": "1" }, { "thr-a": { count: 1 } });
const runEvents = [];
await talker.agent.runAgent(
	{ threadId: "thr-a", runId: "r1", prompt: "이어서" },
	async (event) => {
		runEvents.push(event);
	},
	new AbortController().signal
);
const runTypes = runEvents.map((event) => event.type);
check("a run sends no MESSAGES_SNAPSHOT", !runTypes.includes("MESSAGES_SNAPSHOT"), runTypes.join(","));
check(
	"a stored thread's state still arrives as STATE_SNAPSHOT",
	runTypes.includes("STATE_SNAPSHOT") && runTypes[0] === "RUN_STARTED",
	runTypes.join(",")
);

// ── 이전 턴의 toolResult 재방출 ────────────────────────────────────────
// pi 의 watch 는 대화 전체의 창을 주고 `messages()` 도 같은 기록을 준다.
// 새 `/run` 은 새 `AgUiStream` 이라 reported 가 비어 있으므로, 이전 턴의
// toolResult 를 그대로 두면 TOOL_CALL_START·TOOL_CALL_RESULT 로 다시 나간다.
// 두 번째 턴은 첫 턴의 호출을 다시 내지 않고, 자기 도구 호출만 낸다.
const PRIOR_CALL = "call-prior";
const THIS_CALL = "call-now";
const callEntry = (id, callId) => ({
	id,
	conversationId: 1,
	kind: "assistant",
	model: [
		{
			role: "assistant",
			timestamp: id,
			content: [{ type: "toolCall", id: callId, name: "echo", arguments: { text: `turn ${id}` } }]
		}
	]
});
const resultEntry = (id, callId, text) => ({
	id,
	conversationId: 1,
	kind: "tool",
	model: [
		{ role: "toolResult", toolCallId: callId, toolName: "echo", content: [{ type: "text", text }], timestamp: id }
	]
});

/** A session that already holds one tool round and runs a second one on `submit()`. */
function toolTurnSession(prior) {
	const entries = [...prior];
	let listener;
	const view = (docs = {}) => ({ conversation: { id: 1 }, entries: [...entries], docs });
	const deliver = () => listener({ kind: "value", value: view(), ops: [], retired: false }, undefined);
	return {
		id: "1",
		exists: async () => true,
		settings: async () => ({}),
		configure: async () => undefined,
		setModel: async () => undefined,
		messages: async () => [...entries],
		entries: async () => ({ items: [...entries] }),
		watch: async () => ({
			start(callback) {
				listener = callback;
			},
			stop: async () => ({ kind: "stopped" })
		}),
		async submit() {
			// A real watch hands the whole transcript as its first value.
			await deliver();
			const generation = {
				role: "assistant",
				timestamp: 30,
				usage: { input: 1, output: 1, totalTokens: 2 },
				content: [{ type: "toolCall", id: THIS_CALL, name: "echo", arguments: { text: "now" } }]
			};
			entries.push({ id: 30, conversationId: 1, kind: "assistant", model: [generation] });
			await listener(
				{
					kind: "value",
					value: view({ "pi.live": { generation: { message: generation }, tools: [{ callId: THIS_CALL, name: "echo", status: "running" }] } }),
					ops: [],
					retired: false
				},
				undefined
			);
			entries.push(resultEntry(31, THIS_CALL, "now result"));
			await listener(
				{ kind: "value", value: view({ "pi.live": { tools: [{ callId: THIS_CALL, name: "echo", status: "done" }] } }), ops: [], retired: false },
				undefined
			);
			const answer = { role: "assistant", timestamp: 32, usage: { input: 2, output: 1, totalTokens: 3 }, content: [{ type: "text", text: "all done" }] };
			entries.push({ id: 32, conversationId: 1, kind: "assistant", model: [answer] });
			await listener(
				{ kind: "value", value: view({ "pi.live": { generation: { message: answer } } }), ops: [], retired: false },
				undefined
			);
			return { operationId: "op" };
		},
		wait: async () => ({ status: "done", text: "all done" })
	};
}

const secondTurn = toolTurnSession([
	entry(21, "user", "first"),
	callEntry(22, PRIOR_CALL),
	resultEntry(23, PRIOR_CALL, "first result")
]);
const replayAgent = new Agent({
	conversations: { create: async () => secondTurn, get: () => secondTurn, list: async () => [] },
	threads: {
		conversation: async (threadId) => (threadId === "thr-t" ? "1" : undefined),
		link: async () => undefined,
		list: async () => ["thr-t"],
		state: async () => ({}),
		saveState: async () => undefined,
		titles: async () => new Map(),
		saveTitle: async () => undefined
	},
	models: [],
	resolveModel: () => undefined,
	defaultModel: { provider: "fake", id: "fake-model" },
	systemPrompt: ""
});
const secondEvents = [];
await replayAgent.runAgent(
	{ threadId: "thr-t", runId: "r2", prompt: "이어서" },
	async (event) => {
		secondEvents.push(event);
	},
	new AbortController().signal
);
const priorEvents = secondEvents.filter((event) => event.toolCallId === PRIOR_CALL);
check(
	"두 번째 턴은 첫 턴의 도구 호출을 다시 내지 않는다",
	priorEvents.length === 0,
	priorEvents.map((event) => event.type).join(",") || "없음"
);
check(
	"두 번째 턴의 도구 호출은 START·ARGS·END 로 나간다",
	secondEvents.some((event) => event.type === "TOOL_CALL_START" && event.toolCallId === THIS_CALL && event.toolCallName === "echo") &&
		secondEvents.some((event) => event.type === "TOOL_CALL_ARGS" && event.toolCallId === THIS_CALL) &&
		secondEvents.some((event) => event.type === "TOOL_CALL_END" && event.toolCallId === THIS_CALL),
	secondEvents.map((event) => event.type).join(",")
);
const thisResults = secondEvents.filter((event) => event.type === "TOOL_CALL_RESULT" && event.toolCallId === THIS_CALL);
check(
	"두 번째 턴의 결과는 한 번만 나간다",
	thisResults.length === 1 && thisResults[0].content === "now result",
	JSON.stringify(thisResults)
);
check(
	"두 번째 턴의 답도 그대로 온다",
	secondEvents.some((event) => event.type === "TEXT_MESSAGE_CONTENT" && event.delta.includes("all done")) &&
		secondEvents.at(-1)?.type === "RUN_FINISHED",
	secondEvents.map((event) => event.type).join(",")
);

// ── 라우트 ──────────────────────────────────────────────────────────────
const historyRequests = [];
const agent = {
	modelList: async () => ({ default: models[0].id, models }),
	listThreads: async () => [{ id: "1", busy: false }],
	threadHistory: async (id, limit) => {
		historyRequests.push({ id, limit });
		if (id !== "2") return undefined;
		return { id, messages: [{ id: "m-1-0", role: "user", content: "hi" }], state: { count: 1 } };
	},
	mcpState: async () => ({ servers: [], tools: [] }),
	addMcp: async () => ({ servers: [], tools: [] }),
	toggleMcp: async () => ({ servers: [], tools: [] }),
	refreshMcp: async () => ({ servers: [], tools: [] }),
	removeMcp: async () => ({ servers: [], tools: [] }),
	runResponse: async () => new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } })
};
const ownership = { export: async () => ({ format: "ownagent.state", version: 1 }), import: async () => ({}) };
const env = { AUTH_TOKEN: "t" };
const auth = { Authorization: "Bearer t" };

const health = await handle(new Request("https://a/health"), env, agent, ownership);
check("/health 는 열려 있다", health.ok && (await health.json()).ok === true);

const models401 = await handle(new Request("https://a/models"), env, agent, ownership);
check("/models 는 토큰 없이 401", models401.status === 401, String(models401.status));

const models200 = await handle(new Request("https://a/models", { headers: auth }), env, agent, ownership);
const modelBody = await models200.json();
check(
	"/models 는 기본 모델과 목록을 준다",
	models200.ok && modelBody.default === models[0].id && modelBody.models.length === models.length,
	JSON.stringify(modelBody).slice(0, 120)
);
check(
	"/models 의 모델은 provider 를 함께 준다",
	modelBody.models.every((model) => typeof model.provider === "string" && model.provider !== "") &&
		modelBody.models.every((model) => model.provider === "google"),
	JSON.stringify(modelBody.models[0])
);

const threads = await handle(new Request("https://a/threads", { headers: auth }), env, agent, ownership);
check("/threads 는 대화 목록을 `threads` 로 준다", threads.ok && (await threads.json()).threads.length === 1);

// One conversation's transcript: the token gate, the body, `?limit=`, and 404.
const history401 = await handle(new Request("https://a/threads/2"), env, agent, ownership);
check("history: 401 without the token", history401.status === 401, String(history401.status));

const history200 = await handle(new Request("https://a/threads/2", { headers: auth }), env, agent, ownership);
const historyBody = await history200.json();
check(
	"history: 200 with messages and state",
	history200.ok && historyBody.id === "2" && historyBody.messages.length === 1 && historyBody.state.count === 1,
	JSON.stringify(historyBody)
);
check("history: no ?limit means the agent's default", historyRequests.at(-1).limit === undefined, JSON.stringify(historyRequests.at(-1)));

const historyLimit = await handle(
	new Request("https://a/threads/2?limit=5", { headers: auth }),
	env,
	agent,
	ownership
);
check("history: ?limit reaches the agent", historyLimit.ok && historyRequests.at(-1).limit === 5, JSON.stringify(historyRequests.at(-1)));

for (const bad of ["0", "-3", "abc", "1.5"]) {
	const refused = await handle(
		new Request(`https://a/threads/2?limit=${bad}`, { headers: auth }),
		env,
		agent,
		ownership
	);
	check(`history: ?limit=${bad} is 400`, refused.status === 400, String(refused.status));
}

const history404 = await handle(new Request("https://a/threads/99", { headers: auth }), env, agent, ownership);
check("history: an unknown thread is 404", history404.status === 404, String(history404.status));

const removedAsk = await handle(
	new Request("https://a/ask", { method: "POST", headers: auth, body: JSON.stringify({ prompt: "안녕" }) }),
	env,
	agent,
	ownership
);
check("없어진 /ask 는 404", removedAsk.status === 404, String(removedAsk.status));

const runBad = await handle(
	new Request("https://a/run", { method: "POST", headers: auth, body: JSON.stringify({ messages: [] }) }),
	env,
	agent,
	ownership
);
check("AG-UI 입력이 틀리면 400", runBad.status === 400, String(runBad.status));

const runOk = await handle(
	new Request("https://a/run", {
		method: "POST",
		headers: auth,
		body: JSON.stringify({ threadId: "t1", runId: "r1", messages: [{ role: "user", content: "안녕" }] })
	}),
	env,
	agent,
	ownership
);
check("AG-UI 실행은 SSE 로 답한다", runOk.ok && (runOk.headers.get("Content-Type") ?? "").startsWith("text/event-stream"));

const unknown = await handle(new Request("https://a/nope", { headers: auth }), env, agent, ownership);
check("모르는 경로는 404", unknown.status === 404, String(unknown.status));

const preflight = await handle(new Request("https://a/run", { method: "OPTIONS" }), env, agent, ownership);
check("프리플라이트는 204", preflight.status === 204, String(preflight.status));

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}