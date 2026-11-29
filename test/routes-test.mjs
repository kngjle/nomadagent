#!/usr/bin/env node
// AG-UI 와 라우트 시험:
//   node --experimental-strip-types test/routes-test.mjs
//  - `runAgentInput` 이 받아들이는 것과 거부하는 것 (threadId·runId·messages·model).
//  - `AgUiStream` 이 내는 이벤트의 순서 (RUN_STARTED → 추론 → 답 → RUN_FINISHED).
//  - `/ask`·`/agent`·`/health` 의 응답 코드.
import {
	AgUiStream,
	agUiMessages,
	runAgentInput,
	stateDelta,
	SESSION_ID
} from "../src/agent/agui.ts";
import { handle } from "../src/agent/routes.ts";
import { GEMINI_MODELS } from "../src/agent/models.ts";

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
const models = GEMINI_MODELS;
check("threadId 가 없으면 거부", "error" in runAgentInput({ runId: "r", messages: [] }, models));
check("runId 가 없으면 거부", "error" in runAgentInput({ threadId: "t", messages: [] }, models));
check("messages 가 없으면 거부", "error" in runAgentInput({ threadId: "t", runId: "r" }, models));
check(
	"사용자 메시지가 비면 거부",
	"error" in runAgentInput({ threadId: "t", runId: "r", messages: [{ role: "user", content: " " }] }, models)
);
check(
	"모르는 모델은 거부",
	"error" in
		runAgentInput(
			{ threadId: "t", runId: "r", messages: [{ role: "user", content: "안녕" }], forwardedProps: { model: "nope" } },
			models
		)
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
	},
	models
);
check("마지막 사용자 메시지가 프롬프트다", !("error" in run) && run.prompt.includes("나중"), JSON.stringify(run));
check("context 는 프롬프트에 접힌다", !("error" in run) && run.prompt.includes("위치: 수원"), run.prompt);
check("모델을 고르면 그 모델이다", !("error" in run) && run.model === "gemini-2.5-flash");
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
check("세션 id 규칙은 숫자만", SESSION_ID.test("12") && !SESSION_ID.test("abc") && !SESSION_ID.test("0"));

// ── 라우트 ──────────────────────────────────────────────────────────────
const agent = {
	modelList: () => ({ default: GEMINI_MODELS[0].id, models: GEMINI_MODELS }),
	ask: async () => ({ status: 400, error: "no session \"9\"" }),
	listSessions: async () => [{ id: "1", busy: false }],
	mcpState: async () => ({ servers: [], tools: [] }),
	addMcp: async () => ({ servers: [], tools: [] }),
	toggleMcp: async () => ({ servers: [], tools: [] }),
	refreshMcp: async () => ({ servers: [], tools: [] }),
	removeMcp: async () => ({ servers: [], tools: [] }),
	agentResponse: async () => new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } })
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
check("/models 는 기본 모델과 목록을 준다", models200.ok && modelBody.default === GEMINI_MODELS[0].id && modelBody.models.length === 3);

const sessions = await handle(new Request("https://a/sessions", { headers: auth }), env, agent, ownership);
check("/sessions 는 대화 목록을 준다", sessions.ok && (await sessions.json()).sessions.length === 1);

const askEmpty = await handle(
	new Request("https://a/ask", { method: "POST", headers: auth, body: JSON.stringify({}) }),
	env,
	agent,
	ownership
);
check("빈 프롬프트는 400", askEmpty.status === 400, String(askEmpty.status));

const askModel = await handle(
	new Request("https://a/ask", { method: "POST", headers: auth, body: JSON.stringify({ prompt: "안녕", model: "nope" }) }),
	env,
	agent,
	ownership
);
check("모르는 모델은 400", askModel.status === 400, String(askModel.status));

const askSession = await handle(
	new Request("https://a/ask", { method: "POST", headers: auth, body: JSON.stringify({ prompt: "안녕", sessionId: "abc" }) }),
	env,
	agent,
	ownership
);
check("세션 id 형식이 아니면 400", askSession.status === 400, String(askSession.status));

const agentBad = await handle(
	new Request("https://a/agent", { method: "POST", headers: auth, body: JSON.stringify({ messages: [] }) }),
	env,
	agent,
	ownership
);
check("AG-UI 입력이 틀리면 400", agentBad.status === 400, String(agentBad.status));

const agentOk = await handle(
	new Request("https://a/agent", {
		method: "POST",
		headers: auth,
		body: JSON.stringify({ threadId: "t1", runId: "r1", messages: [{ role: "user", content: "안녕" }] })
	}),
	env,
	agent,
	ownership
);
check("AG-UI 실행은 SSE 로 답한다", agentOk.ok && (agentOk.headers.get("Content-Type") ?? "").startsWith("text/event-stream"));

const unknown = await handle(new Request("https://a/nope", { headers: auth }), env, agent, ownership);
check("모르는 경로는 404", unknown.status === 404, String(unknown.status));

const preflight = await handle(new Request("https://a/ask", { method: "OPTIONS" }), env, agent, ownership);
check("프리플라이트는 204", preflight.status === 204, String(preflight.status));

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}