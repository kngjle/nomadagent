#!/usr/bin/env node
// 중단(Stop) 시험:
//   node test/abort-test.mjs
//  - `Agent.abortThread`: 그 스레드의 대화에 pi 의 abort 를 부르고 `{aborted:true}` 를
//    준다. 그런 대화가 없는 스레드는 `undefined`(라우트는 404)이고 아무것도 부르지 않는다.
//  - `POST /threads/:id/abort`: 토큰을 지나, 그 스레드의 abort 를 부르고, 없으면 404.
//  - abort 로 끝난 턴: pi 가 `unanswered`/`aborted` 로 settle 하면 `RUN_ERROR` 가 아니라
//    `RUN_FINISHED`(success)로 닫히고, 사용자가 멈추기까지 쓴 부분 답은 남는다.
//    진짜 모델 오류(`model_error`)는 그대로 `RUN_ERROR` 다.
import { Agent } from "../src/agent/core.ts";
import { handle } from "../src/agent/routes.ts";

/** The models a deployment's picker would offer; the fake provider answers any id. */
const GEMINI_MODELS = [
	{ id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite", provider: "google" },
	{ id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite", provider: "google" },
	{ id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", provider: "google" }
];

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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// ── Agent.abortThread ──────────────────────────────────────────────────
function abortAgent(conversations) {
	return new Agent({
		conversations,
		threads: {
			conversation: async (threadId) => (threadId === "thr-stop" ? "2" : undefined),
			link: async () => undefined,
			list: async () => ["thr-stop"],
			state: async () => ({}),
			saveState: async () => undefined,
			titles: async () => new Map(),
			saveTitle: async () => undefined
		},
		models: GEMINI_MODELS,
		switchable: new Map(),
		defaultModel: { provider: "fake", id: GEMINI_MODELS[0].id },
		systemPrompt: ""
	});
}
{
	const calls = [];
	const conversation = {
		id: "2",
		exists: async () => true,
		abort: async () => {
			calls.push("abort");
		}
	};
	const agent = abortAgent({
		create: async () => conversation,
		get: (id) => {
			calls.push(`get ${id}`);
			return conversation;
		},
		list: async () => [{ id: "2", busy: true }]
	});

	const stopped = await agent.abortThread("thr-stop");
	check("그 스레드의 대화에 abort 를 부른다", calls.includes("abort") && stopped?.aborted === true, JSON.stringify(stopped));

	const missing = await agent.abortThread("6f2b1c4e-9a10-4c2b-9f00-7b3a1e2d4c55");
	check("모르는 스레드는 undefined (라우트는 404)", missing === undefined, JSON.stringify(missing));
	check("그때는 abort 를 부르지 않는다", calls.filter((call) => call === "abort").length === 1, calls.join(","));
}

// ── 한 턴이 abort 로 끝나는 배포 ───────────────────────────────────────
function entry(id, role, text, extra = {}) {
	const message = { role, content: [{ type: "text", text }], timestamp: id, ...extra };
	if (role === "assistant") message.usage = { input: 1, output: 1, totalTokens: 2 };
	return { id, conversationId: 2, kind: role, model: [message] };
}

/**
 * A conversation whose turn streams a partial answer and then either gets
 * stopped (`abort()`, as `Conversation.abort()` does: the partial is committed
 * as an aborted assistant entry and the submission settles `aborted`) or fails
 * as a model error.
 */
function stopDeployment() {
	const entries = [];
	const waiters = new Map();
	let listener;
	let aborts = 0;
	let stamp = 70;
	let partial;
	/** The record the running turn settles with, if it already has. */
	let terminal;
	const view = () => ({ conversation: { id: 2 }, entries: [...entries], docs: {} });
	const publish = () => listener?.({ kind: "value", value: view(), ops: [], retired: false }, undefined);

	const conversation = {
		id: "2",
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
			stop: async () => {
				listener = undefined;
			}
		}),
		async submit(input, options) {
			const operationId = options?.operationId ?? `op-${waiters.size + 1}`;
			terminal = undefined;
			entries.push(entry(entries.length + 1, "user", input));
			stamp += 1;
			partial = {
				role: "assistant",
				timestamp: stamp,
				usage: { input: 1, output: 1, totalTokens: 2 },
				content: [{ type: "text", text: "쓰던 답" }]
			};
			await listener(
				{ kind: "value", value: { ...view(), docs: { "pi.live": { generation: { message: partial } } } }, ops: [], retired: false },
				undefined
			);
			return { operationId };
		},
		wait(operationId) {
			if (terminal !== undefined) return Promise.resolve(terminal);
			return new Promise((resolve) => waiters.set(operationId, resolve));
		},
		async abort() {
			aborts += 1;
			// pi's abort handler: the partial left behind is committed as an
			// aborted assistant entry, and the submission settles unanswered/aborted.
			if (partial !== undefined) {
				entries.push(entry(entries.length + 1, "assistant", "쓰던 답", { timestamp: partial.timestamp, stopReason: "aborted" }));
				partial = undefined;
			}
			publish();
			settle({ status: "unanswered", reason: "aborted" });
		}
	};
	function settle(record) {
		terminal = record;
		for (const [id, resolve] of waiters) {
			waiters.delete(id);
			resolve(record);
		}
	}

	const agent = new Agent({
		conversations: { create: async () => conversation, get: () => conversation, list: async () => [{ id: "2", busy: true }] },
		threads: {
			conversation: async (threadId) => (threadId === "thr-stop" ? "2" : undefined),
			link: async () => undefined,
			list: async () => ["thr-stop"],
			state: async () => ({}),
			saveState: async () => undefined,
			titles: async () => new Map(),
			saveTitle: async () => undefined
		},
		models: GEMINI_MODELS,
		switchable: new Map(),
		defaultModel: { provider: "fake", id: GEMINI_MODELS[0].id },
		systemPrompt: ""
	});

	return {
		agent,
		aborts: () => aborts,
		/** The turn fails as a model error would. */
		fail() {
			entries.push(entry(entries.length + 1, "assistant", "", { errorMessage: "model exploded" }));
			settle({ status: "unanswered", reason: "model_error" });
		},
		/** A run as `POST /run` answered `202` hands it over. */
		run(runId, text) {
			return agent.acceptedRun(
				{ threadId: "thr-stop", runId, prompt: text, userText: text },
				(work) => background.push(work)
			);
		}
	};
}
const background = [];

/** Read `data:` frames off one SSE response as they arrive. */
function frames(response) {
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const events = [];
	let buffer = "";
	let ended = false;
	async function read() {
		if (ended) return false;
		const { done, value } = await reader.read();
		if (done) {
			ended = true;
			return false;
		}
		buffer += decoder.decode(value, { stream: true });
		let cut;
		while ((cut = buffer.indexOf("\n\n")) >= 0) {
			const frame = buffer.slice(0, cut);
			buffer = buffer.slice(cut + 2);
			for (const row of frame.split("\n")) {
				if (!row.startsWith("data:")) continue;
				events.push(JSON.parse(row.slice(5)));
			}
		}
		return true;
	}
	return {
		events,
		types: () => events.map((event) => event.type),
		text: () => events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta).join(""),
		async until(predicate) {
			const deadline = Date.now() + 3000;
			while (!predicate(events)) {
				if (Date.now() > deadline) throw new Error(`timed out: ${events.map((event) => event.type).join(",")}`);
				const got = await Promise.race([read(), new Promise((resolve) => setTimeout(() => resolve("quiet"), 250))]);
				if (got === false && !predicate(events)) throw new Error(`stream ended: ${events.map((event) => event.type).join(",")}`);
			}
		},
		cancel: () => reader.cancel().catch(() => undefined)
	};
}

// ── abort 로 끝난 턴은 깔끔히 닫힌다 ───────────────────────────────────
{
	const deployment = stopDeployment();
	const watching = frames(await deployment.agent.subscribe("thr-stop", new AbortController().signal));
	deployment.run("run-1", "멈출 질문");
	await watching.until((events) => events.some((event) => event.type === "TEXT_MESSAGE_CONTENT"));

	const stopped = await deployment.agent.abortThread("thr-stop");
	check("실행 중인 턴에 abort 가 닿는다", deployment.aborts() === 1 && stopped?.aborted === true, `${deployment.aborts()}회 ${JSON.stringify(stopped)}`);
	await watching.until((events) => events.some((event) => event.type === "RUN_FINISHED" || event.type === "RUN_ERROR"));

	const finished = watching.events.find((event) => event.type === "RUN_FINISHED");
	check("abort 로 끝난 턴은 RUN_FINISHED 로 닫힌다", finished !== undefined, watching.types().join(","));
	check("그것은 실패가 아니라 정상 종료다", finished?.outcome?.type === "success" && finished?.result === "", JSON.stringify(finished));
	check("빨간 RUN_ERROR 는 나가지 않는다", !watching.types().includes("RUN_ERROR"), watching.types().join(","));
	check("멈추기까지 쓴 답은 그대로 남는다", watching.text() === "쓰던 답", JSON.stringify(watching.text()));
	check(
		"END 뒤에 종료 이벤트가 온다 (열린 블록 없이)",
		watching.types().at(-1) === "RUN_FINISHED" && watching.types().includes("TEXT_MESSAGE_END"),
		watching.types().join(",")
	);
	await Promise.allSettled(background);
	await watching.cancel();
}

// ── 진짜 모델 오류는 그대로 RUN_ERROR ──────────────────────────────────
{
	const deployment = stopDeployment();
	const watching = frames(await deployment.agent.subscribe("thr-stop", new AbortController().signal));
	deployment.run("run-2", "실패할 질문");
	await watching.until((events) => events.some((event) => event.type === "TEXT_MESSAGE_CONTENT"));
	deployment.fail();
	await watching.until((events) => events.some((event) => event.type === "RUN_FINISHED" || event.type === "RUN_ERROR"));
	check("모델 오류는 RUN_ERROR 다", watching.types().at(-1) === "RUN_ERROR", watching.types().join(","));
	check("그 오류의 code 는 pi 의 이유다", watching.events.at(-1)?.code === "model_error", JSON.stringify(watching.events.at(-1)));
	await Promise.allSettled(background);
	await watching.cancel();
}

// ── 라우트 ─────────────────────────────────────────────────────────────
{
	const aborts = [];
	const api = {
		modelList: () => ({ default: GEMINI_MODELS[0].id, models: GEMINI_MODELS }),
		listThreads: async () => [{ id: "thr-a", busy: true, title: "" }],
		threadHistory: async () => undefined,
		abortThread: async (id) => {
			aborts.push(id);
			return id === "thr-a" ? { aborted: true } : undefined;
		},
		mcpState: async () => ({ servers: [], tools: [] }),
		addMcp: async () => ({ servers: [], tools: [] }),
		toggleMcp: async () => ({ servers: [], tools: [] }),
		refreshMcp: async () => ({ servers: [], tools: [] }),
		removeMcp: async () => ({ servers: [], tools: [] }),
		extensionsState: async () => ({ extensions: [], tools: [] }),
		toggleExtension: async () => ({ extensions: [], tools: [] }),
		setExtensionConfig: async () => ({ extensions: [], tools: [] }),
		runResponse: async () => new Response("", { headers: { "Content-Type": "text/event-stream" } })
	};
	const ownership = { export: async () => ({}), import: async () => ({}) };
	const env = { AUTH_TOKEN: "t" };
	const auth = { Authorization: "Bearer t" };

	const guarded = await handle(new Request("https://a/threads/thr-a/abort", { method: "POST" }), env, api, ownership);
	check("abort 도 토큰 없이는 401", guarded.status === 401, String(guarded.status));
	check("401 이면 abort 를 부르지 않는다", aborts.length === 0, aborts.join(","));

	const ok = await handle(new Request("https://a/threads/thr-a/abort", { method: "POST", headers: auth }), env, api, ownership);
	const body = await ok.json();
	check("abort 는 그 스레드의 abort 를 부르고 200", ok.status === 200 && aborts.at(-1) === "thr-a", `${ok.status} ${aborts.join(",")}`);
	check("본문은 { aborted: true }", body.aborted === true, JSON.stringify(body));

	const unknown = await handle(
		new Request("https://a/threads/6f2b1c4e-9a10-4c2b-9f00-7b3a1e2d4c55/abort", { method: "POST", headers: auth }),
		env,
		api,
		ownership
	);
	check("없는 스레드는 404", unknown.status === 404, String(unknown.status));

	const wrongMethod = await handle(new Request("https://a/threads/thr-a/abort", { headers: auth }), env, api, ownership);
	check("GET 은 abort 가 아니다", wrongMethod.status === 404 && aborts.length === 2, `${wrongMethod.status} ${aborts.join(",")}`);
}

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
