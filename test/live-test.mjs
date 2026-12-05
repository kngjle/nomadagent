#!/usr/bin/env node
// 비동기 실행과 구독 시험:
//   node test/live-test.mjs
//  - `LiveThreads`: 구독 전에 낸 이벤트는 replay 로, 구독 뒤의 이벤트는 큐로 —
//    새지도 겹치지도 않는다. 턴이 끝나면 로그를 버린다.
//  - `Agent.acceptedRun`: 202 본문(threadId·runId·operationId)을 바로 주고, 턴은
//    waitUntil 안에서 끝까지 돈다. 진행 중인 답은 로그에 쌓인다.
//  - `Agent.subscribe`: MESSAGES_SNAPSHOT·STATE_SNAPSHOT 뒤에 실행 중인 턴을
//    재생하고, 그 뒤의 이벤트를 이어서 준다. 중간에 끊었다가 다시 붙어도 텍스트가
//    겹치거나 빠지지 않는다. 없는 스레드는 404 가 아니라 빈 스냅샷으로 열린다.
//  - 한 스레드의 두 번째 실행: 실행 중에 들어온 steer/followUp 은 watch 를 더 열지
//    않고, 앞 턴이 끝난 뒤에 한 번씩만 이벤트를 낸다. 그 턴이 take 한 steer 는
//    실행을 새로 시작하지 않고 로그를 비운다.
//  - `PublishingTurns`: 스레드를 한 턴씩 넘기고, release 뒤에 다음 턴이 온다.
//  - 라우트: `POST /run` 은 Accept 에 따라 SSE(기존) / 202(JSON), `GET /threads/:id`
//    도 Accept 에 따라 JSON / text/event-stream 이다.
import { Agent } from "../src/agent/core.ts";
import { handle } from "../src/agent/routes.ts";
import { runAgentInput } from "../src/agent/agui.ts";
import { LiveThreads, PublishingTurns } from "../src/agent/live.ts";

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

/** Let the pending microtasks (a background run's first steps) run. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// ── LiveThreads ────────────────────────────────────────────────────────
{
	const live = new LiveThreads();
	const before = live.attach("thr");
	check("구독은 아직 아무것도 재생하지 않는다", before.replay.length === 0, String(before.replay.length));
	check("빈 구독은 조용하면 timeout", (await before.next(5)).kind === "timeout");

	live.begin("thr", "r1");
	live.publish("thr", "r1", { type: "RUN_STARTED" });
	live.publish("thr", "r1", { type: "TEXT_MESSAGE_CONTENT", delta: "가" });
	const first = await before.next(50);
	check("구독한 뒤의 이벤트는 큐로 온다", first.kind === "event" && first.event.type === "RUN_STARTED", JSON.stringify(first));
	check("그 다음 이벤트도 온다", (await before.next(50)).event.delta === "가");

	const joining = live.attach("thr");
	check("중간에 붙은 구독은 그때까지를 재생한다", joining.replay.length === 2, String(joining.replay.length));
	live.publish("thr", "r1", { type: "TEXT_MESSAGE_CONTENT", delta: "나" });
	check("재생과 큐가 겹치지 않는다", joining.replay.length === 2 && (await joining.next(50)).event.delta === "나");
	check("먼저 붙은 구독도 같은 이벤트를 받는다", (await before.next(50)).event.delta === "나");

	live.end("thr", "r1");
	const late = live.attach("thr");
	check("끝난 턴은 재생하지 않는다", late.replay.length === 0, String(late.replay.length));

	live.begin("thr", "r2");
	live.publish("thr", "r2", { type: "RUN_STARTED" });
	check("다음 턴은 살아 있던 구독자에게도 간다", (await before.next(50)).event.type === "RUN_STARTED");
	check("다음 턴도 중간에 붙은 구독에 재생된다", (await late.next(50)).event.type === "RUN_STARTED");

	joining.close();
	const afterClose = await joining.next(10);
	check("닫은 구독은 closed 로 끝난다", afterClose.kind === "closed", JSON.stringify(afterClose));
	live.end("thr", "r2");
	late.close();
	before.close();
}

// ── PublishingTurns: 한 스레드에 한 번에 한 턴 ─────────────────────────
{
	const turns = new PublishingTurns();
	check("빈 스레드에는 쓰는 턴이 없다", turns.writes("thr") === false);

	const first = await turns.enter("thr");
	check("첫 턴은 기다리지 않는다", first.waited === false && turns.writes("thr"));

	let second;
	const waiting = turns.enter("thr").then((turn) => {
		second = turn;
		return turn;
	});
	await tick();
	check("앞 턴이 끝나기 전에는 다음 턴이 오지 않는다", second === undefined);

	first.release();
	const secondTurn = await waiting;
	check("앞 턴이 끝나면 다음 턴이 온다", secondTurn.waited === true && turns.writes("thr"));

	secondTurn.release();
	check("마지막 턴이 끝나면 스레드가 빈다", turns.writes("thr") === false);
	secondTurn.release();
	check("release 를 두 번 불러도 한 번만 센다", turns.writes("thr") === false);
}

// ── Unanswered model, one turn at a time ───────────────────────────────
function entry(id, role, text) {
	const message = { role, content: [{ type: "text", text }], timestamp: id };
	// An answer carries its token usage, as pi records it (`RUN_FINISHED.usage`).
	if (role === "assistant") message.usage = { input: 1, output: 1, totalTokens: 2 };
	return { id, conversationId: 2, kind: role, model: [message] };
}

/**
 * A deployment whose one conversation answers slowly: `submit()` puts the
 * prompt in the transcript and publishes a partial generation, and the test's
 * `finish()` completes it. Everything a real watch would hand over, the fake
 * hands over in the same shape.
 */
function slowDeployment() {
	const entries = [];
	const submitted = [];
	/** Every title the run saved, in order: `rememberTitle` writes one per turn. */
	const titles = [];
	let listener;
	let finished;
	const done = new Promise((resolve) => {
		finished = resolve;
	});
	const partialSent = [];
	const view = (docs = {}) => ({ conversation: { id: 2 }, entries: [...entries], docs });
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
			stop: async () => undefined
		}),
		async submit(input, options) {
			submitted.push({ input, options });
			entries.push(entry(entries.length + 1, "user", input));
			const generation = {
				role: "assistant",
				timestamp: 90,
				usage: { input: 1, output: 1, totalTokens: 2 },
				content: [{ type: "text", text: "부분" }]
			};
			await listener(
				{ kind: "value", value: view({ "pi.live": { generation: { message: generation } } }), ops: [], retired: false },
				undefined
			);
			partialSent.push(true);
			return { operationId: options?.operationId ?? "op" };
		},
		async wait() {
			const text = await done;
			return { status: "done", text };
		}
	};

	const agent = new Agent({
		conversations: { create: async () => conversation, get: () => conversation, list: async () => [{ id: "2", busy: false }] },
		threads: {
			conversation: async (threadId) => (threadId === "thr-live" ? "2" : undefined),
			link: async () => undefined,
			list: async () => ["thr-live"],
			state: async () => ({ count: 1 }),
			saveState: async () => undefined,
			titles: async () => new Map(),
			saveTitle: async (threadId, title) => {
				titles.push({ threadId, title });
			}
		},
		models: GEMINI_MODELS,
		switchable: new Map(),
		defaultModel: { provider: "fake", id: GEMINI_MODELS[0].id },
		systemPrompt: ""
	});

	return {
		agent,
		submitted,
		titles,
		partials: () => partialSent.length,
		/** End the turn: the final answer is in the transcript and the wait resolves. */
		async finish(text) {
			entries.push(entry(entries.length + 1, "assistant", text));
			finished(text);
			await tick();
		}
	};
}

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
		read,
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

// ── acceptedRun + subscribe ────────────────────────────────────────────
{
	const deployment = slowDeployment();
	const background = [];
	const input = runAgentInput(
		{
			threadId: "thr-live",
			runId: "run-1",
			messages: [{ role: "user", content: "시작" }],
			forwardedProps: { whenBusy: "steer" }
		},
		GEMINI_MODELS
	);
	check("whenBusy 를 forwardedProps 에서 읽는다", !("error" in input) && input.whenBusy === "steer", JSON.stringify(input));

	const accepted = deployment.agent.acceptedRun(input, (work) => background.push(work));
	check(
		"202 본문은 threadId·runId·operationId 다",
		accepted.threadId === "thr-live" && accepted.runId === "run-1" && accepted.operationId.length > 0,
		JSON.stringify(accepted)
	);
	check("acceptedRun 은 기다리지 않고 바로 답한다", background.length === 1);

	const opening = frames(await deployment.agent.subscribe("unknown-thread", new AbortController().signal));
	await opening.until((events) => events.length >= 2);
	check(
		"없는 스레드도 404 가 아니라 빈 스냅샷으로 열린다",
		opening.events[0].type === "MESSAGES_SNAPSHOT" && opening.events[0].messages.length === 0 && opening.events[1].type === "STATE_SNAPSHOT",
		JSON.stringify(opening.events.slice(0, 2))
	);
	await opening.cancel();

	await deployment.agent.subscribe("thr-live", new AbortController().signal).then((response) => response.body.cancel());
	await tick();
	await tick();
	check("턴이 실행 중이다 (진행 중인 답이 나왔다)", deployment.partials() === 1, String(deployment.partials()));
	check("submit 은 받은 operationId 와 whenBusy 를 쓴다", deployment.submitted[0]?.options?.operationId === accepted.operationId && deployment.submitted[0]?.options?.whenBusy === "steer", JSON.stringify(deployment.submitted[0]?.options));
	check(
		"202 로 접수한 턴도 첫 질문을 제목으로 저장한다",
		deployment.titles.some((saved) => saved.threadId === "thr-live" && saved.title === "시작"),
		JSON.stringify(deployment.titles)
	);

	// A client joining mid-answer: the transcript, then the turn as far as it got.
	const live = frames(await deployment.agent.subscribe("thr-live", new AbortController().signal));
	await live.until((events) => events.some((event) => event.type === "TEXT_MESSAGE_CONTENT"));
	const snapshot = live.events[0];
	check("먼저 저장된 기록을 준다", snapshot.type === "MESSAGES_SNAPSHOT" && snapshot.messages.some((message) => message.content === "시작"), JSON.stringify(snapshot));
	check("그 다음 스레드의 state", live.events[1].type === "STATE_SNAPSHOT" && live.events[1].snapshot.count === 1, JSON.stringify(live.events[1]));
	check("그 다음 실행 중인 턴을 재생한다", live.types().includes("RUN_STARTED"), live.types().join(","));
	check(
		"진행 중이던 텍스트가 재생된다",
		live.events.some((event) => event.type === "TEXT_MESSAGE_CONTENT" && event.delta.includes("부분")),
		live.types().join(",")
	);

	// The turn ends while the client is watching.
	await deployment.finish("끝까지 온 답");
	await live.until((events) => events.some((event) => event.type === "RUN_FINISHED"));
	check("턴이 끝나면 RUN_FINISHED 가 온다", live.types().at(-1) === "RUN_FINISHED", live.types().join(","));
	check(
		"답의 마지막 부분도 이어서 온다",
		live.events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta).join("").includes("끝까지 온 답"),
		live.events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta).join("")
	);
	await live.cancel();
	await Promise.allSettled(background);

	// A client that joins after the turn ended reads it from the transcript, and
	// the ended turn is not replayed on top of it.
	const after = frames(await deployment.agent.subscribe("thr-live", new AbortController().signal));
	await after.until((events) => events.length >= 2);
	check(
		"끝난 턴은 스냅샷으로만 온다 (재생 없음)",
		after.events[0].messages.some((message) => message.content === "끝까지 온 답") && !after.types().includes("RUN_STARTED"),
		after.types().join(",")
	);
	await after.cancel();
}

// ── A dropped subscription and a reconnect ─────────────────────────────
{
	const deployment = slowDeployment();
	const background = [];
	const run = { threadId: "thr-live", runId: "run-2", prompt: "시작" };
	deployment.agent.acceptedRun(run, (work) => background.push(work));
	await tick();
	await tick();

	const first = frames(await deployment.agent.subscribe("thr-live", new AbortController().signal));
	await first.until((events) => events.some((event) => event.type === "TEXT_MESSAGE_CONTENT"));
	await first.cancel();

	const second = frames(await deployment.agent.subscribe("thr-live", new AbortController().signal));
	await second.until((events) => events.some((event) => event.type === "TEXT_MESSAGE_CONTENT"));
	const text = second.events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta).join("");
	check("다시 붙어도 진행 중이던 텍스트가 겹치지 않는다", text === "부분", JSON.stringify(text));
	await second.cancel();
	// 끝내야 배경 턴이 정리된다 (테스트에서만 있는 손잡이).
	await deployment.finish("끝");
	await Promise.allSettled(background);
}

// ── 한 스레드의 두 번째 acceptedRun ──────────────────────────────────
/**
 * A deployment whose conversation streams like pi does: every value a run
 * produces goes to every watch attached to the conversation, `submit()` adds
 * the prompt and publishes the turn's first partial, and `answer()` ends the
 * running turn and places what queued behind it.
 *
 * The two runs a test starts here share one conversation, so a second watch —
 * a second `acceptedRun()` opening one of its own — would hand the same events
 * to a second stream, and the client would draw one answer twice.
 */
function streamingDeployment() {
	const entries = [];
	const submitted = [];
	const background = [];
	const listeners = new Set();
	const settled = new Map();
	const waiters = new Map();
	/** Prompts a busy conversation queued: placed at the end of the running turn. */
	const queued = [];
	/** The turn running now: what it answers and the generation it streams. */
	let turn;
	let stamp = 90;
	const watches = { opened: 0, now: 0, most: 0 };

	const line = (id, role, text, timestamp) => {
		const message = { role, content: [{ type: "text", text }], timestamp: timestamp ?? id };
		if (role === "assistant") message.usage = { input: 1, output: 1, totalTokens: 2 };
		return { id, conversationId: 2, kind: role, model: [message] };
	};
	const view = () => ({
		conversation: { id: 2 },
		entries: [...entries],
		docs: turn?.generation === undefined ? {} : { "pi.live": { generation: { message: turn.generation } } }
	});
	/** One value, handed to every watch: this is what a second watch makes duplicate. */
	const publish = () => {
		const value = { kind: "value", value: view(), ops: [], retired: false };
		for (const listener of [...listeners]) void listener(value, undefined);
	};
	const startPartial = (text) => {
		turn.generation = {
			role: "assistant",
			timestamp: (stamp += 1),
			usage: { input: 1, output: 1, totalTokens: 2 },
			content: [{ type: "text", text }]
		};
		publish();
	};
	const startTurn = (operationId, input, partial) => {
		turn = { inputs: [operationId], generation: undefined };
		entries.push(line(entries.length + 1, "user", input));
		publish();
		startPartial(partial);
	};

	const conversation = {
		id: "2",
		exists: async () => true,
		settings: async () => ({}),
		configure: async () => undefined,
		setModel: async () => undefined,
		messages: async () => [...entries],
		entries: async () => ({ items: [...entries] }),
		watch: async () => {
			watches.opened += 1;
			watches.now += 1;
			watches.most = Math.max(watches.most, watches.now);
			let listener;
			let open = true;
			return {
				start(fn) {
					listener = fn;
					listeners.add(fn);
				},
				stop: async () => {
					if (!open) return { kind: "stopped" };
					open = false;
					watches.now -= 1;
					listeners.delete(listener);
					return { kind: "stopped" };
				}
			};
		},
		async submit(input, options) {
			const operationId = options?.operationId ?? `op-${submitted.length + 1}`;
			submitted.push({ input, options });
			if (turn === undefined) {
				startTurn(operationId, input, submitted.length === 1 ? "하나" : "둘");
				return { operationId };
			}
			// Busy: a steer and a follow-up both wait in pi's queue for the
			// boundary that places them.
			queued.push({ operationId, input });
			return { operationId };
		},
		async wait(operationId) {
			const done = settled.get(operationId);
			if (done !== undefined) return done;
			return new Promise((resolve) => waiters.set(operationId, resolve));
		}
	};

	const agent = new Agent({
		conversations: { create: async () => conversation, get: () => conversation, list: async () => [{ id: "2", busy: false }] },
		threads: {
			conversation: async (threadId) => (threadId === "thr-live" ? "2" : undefined),
			link: async () => undefined,
			list: async () => ["thr-live"],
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

	const settle = (operationId, text) => {
		const done = { status: "done", text };
		settled.set(operationId, done);
		const resolve = waiters.get(operationId);
		waiters.delete(operationId);
		resolve?.(done);
	};

	return {
		agent,
		submitted,
		watches,
		queued: () => queued.length,
		/** `POST /run` answered `202`, as the runtime hands it over. */
		run(runId, text, whenBusy) {
			return agent.acceptedRun(
				{
					threadId: "thr-live",
					runId,
					prompt: text,
					userText: text,
					...(whenBusy === undefined ? {} : { whenBusy })
				},
				(work) => background.push(work)
			);
		},
		/** The turn reaches a boundary with a queued steer: pi places it into the turn. */
		placeSteer() {
			const item = queued.shift();
			if (item === undefined) throw new Error("no queued prompt");
			turn.inputs.push(item.operationId);
			entries.push(line(entries.length + 1, "user", item.input));
			startPartial("합친");
		},
		/**
		 * The turn answers: its inputs settle, and the prompt queued behind it — if
		 * any — is placed into the next turn, whose generation starts a moment later
		 * (the same commits pi makes).
		 */
		async answer(text, nextPartial = "다음") {
			const answering = turn;
			if (answering === undefined) throw new Error("no turn to answer");
			entries.push(line(entries.length + 1, "assistant", text, answering.generation?.timestamp));
			turn = undefined;
			for (const id of answering.inputs) settle(id, text);
			await tick();
			const next = queued.shift();
			if (next === undefined) return;
			turn = { inputs: [next.operationId], generation: undefined };
			entries.push(line(entries.length + 1, "user", next.input));
			await tick();
			startPartial(nextPartial);
		},
		background
	};
}

/** Every text delta of one subscription's events, in order. */
const streamed = (events) =>
	events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta).join("");

/**
 * Two runs of one thread, the second admitted while the first answers. Whether
 * the second is a `steer` placed into the next turn or a `followUp`, it
 * publishes after the first run ends — once, and never alongside it.
 */
async function sequentialRuns(whenBusy) {
	const deployment = streamingDeployment();
	deployment.run("run-1", "첫 질문");
	await tick();

	const watching = frames(await deployment.agent.subscribe("thr-live", new AbortController().signal));
	await watching.until((events) => events.some((event) => event.type === "TEXT_MESSAGE_CONTENT"));

	const second = deployment.run("run-2", "도중에 한마디", whenBusy);
	await tick();
	await tick();
	check(`${whenBusy}: 실행 중 두 번째 실행은 watch 를 새로 열지 않는다`, deployment.watches.most === 1, `watch ${deployment.watches.opened}회, 동시 ${deployment.watches.most}개`);
	check(`${whenBusy}: 그 실행은 ${whenBusy} 로 접수된다`, deployment.submitted[1]?.options?.whenBusy === whenBusy, JSON.stringify(deployment.submitted[1]?.options));
	check(`${whenBusy}: 앞 턴이 끝나기 전에는 이벤트를 내지 않는다`, deployment.submitted[1]?.options?.operationId !== undefined && watching.events.filter((event) => event.runId === "run-2").length === 0, watching.types().join(","));

	await deployment.answer("하나 끝", "둘");
	await watching.until((events) => events.some((event) => event.runId === "run-2" && event.type === "RUN_STARTED"));
	await deployment.answer("둘 끝");
	await watching.until((events) => events.filter((event) => event.type === "RUN_FINISHED").length >= 2);
	await Promise.allSettled(deployment.background);
	await watching.cancel();

	const started = watching.events.map((event, at) => ({ ...event, at })).filter((event) => event.type === "RUN_STARTED");
	const finished = watching.events.filter((event) => event.type === "RUN_FINISHED");
	check(`${whenBusy}: 두 턴이 각각 한 번씩 시작한다`, started.length === 2 && started[0].runId === "run-1" && started[1].runId === "run-2", JSON.stringify(started.map((event) => event.runId)));
	check(
		`${whenBusy}: 앞 턴이 끝난 뒤에 다음 턴이 시작한다`,
		watching.events.findIndex((event) => event.type === "RUN_FINISHED" && event.runId === "run-1") < watching.events.findIndex((event) => event.type === "RUN_STARTED" && event.runId === "run-2"),
		watching.types().join(",")
	);
	check(`${whenBusy}: 두 턴이 각각 한 번씩 끝난다`, finished.length === 2 && finished[0].runId === "run-1" && finished[1].runId === "run-2", JSON.stringify(finished.map((event) => event.runId)));
	check(
		`${whenBusy}: 답이 겹치지 않고 한 번씩만 온다`,
		streamed(watching.events) === "하나 끝둘 끝",
		JSON.stringify(streamed(watching.events))
	);
	check(`${whenBusy}: 턴마다 watch 를 하나씩만 열고 동시에 둘은 없다`, deployment.watches.opened === 2 && deployment.watches.most === 1, `${deployment.watches.opened}회, 동시 ${deployment.watches.most}개`);
	const after = await deployment.agent.subscribe("thr-live", new AbortController().signal);
	const replay = frames(after);
	await replay.until((events) => events.length >= 2);
	check(`${whenBusy}: 끝난 두 턴은 로그에 남지 않는다`, replay.events.slice(2).length === 0, JSON.stringify(replay.types()));
	await replay.cancel();
	check(
		`${whenBusy}: 두 번째 실행도 자기 operationId 로 202 를 받는다`,
		second.threadId === "thr-live" && second.runId === "run-2" && second.operationId === deployment.submitted[1]?.options?.operationId,
		JSON.stringify(second)
	);
}

{
	await sequentialRuns("steer");
	await sequentialRuns("followUp");
}

// ── 실행 중 턴이 take 한 steer ─────────────────────────────────────
{
	const deployment = streamingDeployment();
	deployment.run("run-1", "첫 질문");
	await tick();
	const watching = frames(await deployment.agent.subscribe("thr-live", new AbortController().signal));
	await watching.until((events) => events.some((event) => event.type === "TEXT_MESSAGE_CONTENT"));

	deployment.run("run-2", "아 잠깐만", "steer");
	await tick();
	// The turn reaches a boundary and takes the steer: it answers both prompts.
	deployment.placeSteer();
	await tick();
	await deployment.answer("합친 답");
	await watching.until((events) => events.some((event) => event.type === "RUN_FINISHED"));
	await Promise.allSettled(deployment.background);
	await watching.cancel();

	check("턴이 take 한 steer 는 따로 실행을 시작하지 않는다", watching.events.filter((event) => event.type === "RUN_STARTED").length === 1, watching.types().join(","));
	check("합쳐진 턴은 한 번만 끝난다", watching.events.filter((event) => event.type === "RUN_FINISHED").length === 1, watching.types().join(","));
	check("합쳐진 턴의 답도 한 번씩만 온다", streamed(watching.events) === "하나합친 답", JSON.stringify(streamed(watching.events)));
	check("합쳐진 steer 를 위해 watch 를 더 열지 않는다", deployment.watches.opened === 1 && deployment.watches.most === 1, `${deployment.watches.opened}회, 동시 ${deployment.watches.most}개`);
	check("합쳐진 실행은 202 를 받고 기다린다", deployment.submitted[1]?.options?.whenBusy === "steer" && deployment.queued() === 0, JSON.stringify(deployment.submitted[1]?.options));
}

// ── 라우트 ─────────────────────────────────────────────────────────────
{
	const deployment = slowDeployment();
	const background = [];
	const api = {
		modelList: () => ({ default: GEMINI_MODELS[0].id, models: GEMINI_MODELS }),
		listThreads: async () => deployment.agent.listThreads(),
		threadHistory: (id, limit) => deployment.agent.threadHistory(id, limit),
		subscribeThread: (id, signal) => deployment.agent.subscribe(id, signal),
		startRun: async (run) => deployment.agent.acceptedRun(run, (work) => background.push(work)),
		runResponse: (run, signal) => deployment.agent.response(run, signal),
		mcpState: async () => ({ servers: [], tools: [] }),
		addMcp: async () => ({ servers: [], tools: [] }),
		toggleMcp: async () => ({ servers: [], tools: [] }),
		refreshMcp: async () => ({ servers: [], tools: [] }),
		removeMcp: async () => ({ servers: [], tools: [] }),
		extensionsState: async () => ({ extensions: [], tools: [] }),
		toggleExtension: async () => ({ extensions: [], tools: [] }),
		setExtensionConfig: async () => ({ extensions: [], tools: [] })
	};
	const ownership = { export: async () => ({}), import: async () => ({}) };
	const env = { AUTH_TOKEN: "t" };
	const body = JSON.stringify({ threadId: "thr-live", runId: "run-3", messages: [{ role: "user", content: "안녕" }] });

	const sync = await handle(
		new Request("https://a/run", { method: "POST", headers: { Authorization: "Bearer t" }, body }),
		env,
		api,
		ownership
	);
	check("Accept 가 없으면 예전처럼 SSE 로 답한다", sync.status === 200 && (sync.headers.get("Content-Type") ?? "").startsWith("text/event-stream"), `${sync.status} ${sync.headers.get("Content-Type")}`);
	await sync.body?.cancel();

	const accepted = await handle(
		new Request("https://a/run", {
			method: "POST",
			headers: { Authorization: "Bearer t", Accept: "application/json" },
			body: JSON.stringify({ threadId: "thr-live", runId: "run-4", messages: [{ role: "user", content: "안녕" }] })
		}),
		env,
		api,
		ownership
	);
	const acceptedBody = await accepted.json();
	check("Accept: application/json 이면 202 와 실행 정보", accepted.status === 202 && acceptedBody.threadId === "thr-live" && acceptedBody.runId === "run-4" && typeof acceptedBody.operationId === "string", `${accepted.status} ${JSON.stringify(acceptedBody)}`);
	check("202 는 따라갈 곳을 Location 으로 알린다", accepted.headers.get("Location") === "/threads/thr-live", String(accepted.headers.get("Location")));
	check("202 는 Accept 에 따라 달라진다고 알린다", accepted.headers.get("Vary") === "Accept", String(accepted.headers.get("Vary")));

	const json = await handle(new Request("https://a/threads/thr-live", { headers: { Authorization: "Bearer t" } }), env, api, ownership);
	check("GET /threads/:id 는 기본이 JSON 스냅샷", json.ok && (await json.json()).id === "thr-live", String(json.status));

	const stream = await handle(
		new Request("https://a/threads/thr-live", { headers: { Authorization: "Bearer t", Accept: "text/event-stream" } }),
		env,
		api,
		ownership
	);
	check("Accept: text/event-stream 이면 구독 스트림", (stream.headers.get("Content-Type") ?? "").startsWith("text/event-stream"), String(stream.headers.get("Content-Type")));
	check("구독 스트림은 캐시하지 않고 Accept 로 달라진다", stream.headers.get("Cache-Control") === "no-store" && stream.headers.get("Vary") === "Accept", `${stream.headers.get("Cache-Control")} / ${stream.headers.get("Vary")}`);
	const opening = frames(stream);
	await opening.until((events) => events.length >= 2);
	check("구독은 스냅샷 두 개로 시작한다", opening.types()[0] === "MESSAGES_SNAPSHOT" && opening.types()[1] === "STATE_SNAPSHOT", opening.types().join(","));
	await opening.cancel();

	const unknown = await handle(
		new Request("https://a/threads/6f2b1c4e-9a10-4c2b-9f00-7b3a1e2d4c55", { headers: { Authorization: "Bearer t", Accept: "text/event-stream" } }),
		env,
		api,
		ownership
	);
	check("없는 스레드의 구독도 404 가 아니다", unknown.status === 200, String(unknown.status));
	const unknownOpening = frames(unknown);
	await unknownOpening.until((events) => events.length >= 2);
	check("없는 스레드는 빈 스냅샷으로 열린다", unknownOpening.events[0].messages.length === 0 && unknownOpening.events[1].snapshot !== undefined, JSON.stringify(unknownOpening.events.slice(0, 2)));
	await unknownOpening.cancel();
	await deployment.finish("끝");
	await tick();
	await Promise.allSettled(background);
}

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
