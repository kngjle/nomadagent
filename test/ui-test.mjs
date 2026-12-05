#!/usr/bin/env node
// 웹 UI 시험:
//   node test/ui-test.mjs
//  - 페이지의 인라인 스크립트를 작은 DOM shim 위에서 실제로 돌린다.
//  - 대화를 열면 `GET /threads/:id` 를 `Accept: text/event-stream` 으로 한 번 불러
//    스냅샷(MESSAGES_SNAPSHOT·STATE_SNAPSHOT)과 그 뒤의 실행 이벤트를 함께 받는다.
//  - 보낼 때는 `POST /run` 을 `Accept: application/json` 으로 보내고 202 만 받는다 —
//    답은 이미 열려 있는 구독으로 온다.
//  - `POST /run` 의 `messages` 가 방금 보낸 사용자 메시지 1개뿐인지, 대화를
//    불러온 뒤에도(앞선 기록이 여러 개 있어도) 그런지 본다.
//  - 실행이 그 대화(threadId)와 그 대화의 state 로 가는지도 함께 본다.
//  - 실행 중이고 입력칸이 비면 버튼이 Stop 이고, 누르면 `POST /threads/:id/abort`
//    로 실행 중인 턴을 끝낸다. 입력칸에 글이 있으면 다시 Send 이고, 그때 보내면
//    먼저 abort 하고 그 뒤에 `POST /run` 을 보내 새 턴을 시작한다(그래서 답이
//    방금 보낸 메시지 아래에서 그려진다).
//  - 스트림이 끊기면 조용히 다시 붙고, 다시 받은 스냅샷에 아직 없는 방금 보낸
//    메시지는 화면에 남는다.
//  - 기존(idle) 대화를 열면 MESSAGES_SNAPSHOT 뒤에 오는 STATE_SNAPSHOT 이 턴을
//    열지 않아 빈 패널도, Stop 버튼도 생기지 않는다. 서버에 끝낼 턴이 없어
//    RUN_FINISHED 가 오지 않아도 Stop 이 Stopping 에 갇히지 않는다.
import vm from "node:vm";
import { page } from "../src/agent/ui.ts";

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

// ── DOM shim ────────────────────────────────────────────────────────────
class ClassList {
	constructor() {
		this.set = new Set();
	}
	get value() {
		return [...this.set].join(" ");
	}
	set value(v) {
		this.set = new Set(String(v ?? "").split(/\s+/).filter(Boolean));
	}
	add(...names) {
		for (const name of names) this.set.add(name);
	}
	remove(...names) {
		for (const name of names) this.set.delete(name);
	}
	contains(name) {
		return this.set.has(name);
	}
	toggle(name, force) {
		if (force === undefined) {
			if (this.set.has(name)) {
				this.set.delete(name);
				return false;
			}
			this.set.add(name);
			return true;
		}
		if (force) this.set.add(name);
		else this.set.delete(name);
		return Boolean(force);
	}
}

class El {
	constructor(tag) {
		this.tagName = String(tag ?? "div").toUpperCase();
		this.children = [];
		this.parentNode = null;
		this.style = {};
		this.dataset = {};
		this.attributes = {};
		this.listeners = {};
		this.classList = new ClassList();
		this.hidden = false;
		this.disabled = false;
		this.checked = false;
		this.value = "";
		this.title = "";
		this.scrollTop = 0;
		this.scrollHeight = 0;
		this.clientHeight = 0;
		this.text = "";
		this.html = "";
	}
	get className() {
		return this.classList.value;
	}
	set className(v) {
		this.classList.value = v;
	}
	get textContent() {
		return this.text;
	}
	set textContent(v) {
		this.text = String(v ?? "");
		this.html = "";
		this.children.length = 0;
	}
	get innerHTML() {
		return this.html;
	}
	set innerHTML(v) {
		this.html = String(v ?? "");
		this.text = "";
	}
	appendChild(node) {
		// As in the DOM, appending a node that is already attached moves it.
		if (node.parentNode === this) {
			const at = this.children.indexOf(node);
			if (at >= 0) this.children.splice(at, 1);
		} else if (node.parentNode) {
			node.parentNode.removeChild(node);
		}
		node.parentNode = this;
		this.children.push(node);
		return node;
	}
	removeChild(node) {
		const at = this.children.indexOf(node);
		if (at >= 0) this.children.splice(at, 1);
		node.parentNode = null;
		return node;
	}
	setAttribute(name, value) {
		this.attributes[name] = String(value);
	}
	getAttribute(name) {
		return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
	}
	removeAttribute(name) {
		delete this.attributes[name];
	}
	addEventListener(type, fn) {
		(this.listeners[type] ??= []).push(fn);
	}
	removeEventListener() {}
	dispatch(type, event) {
		for (const fn of this.listeners[type] ?? []) fn(event ?? { target: this, preventDefault() {} });
	}
	querySelector() {
		return null;
	}
	querySelectorAll() {
		return [];
	}
	closest() {
		return null;
	}
	focus() {}
	select() {}
	contains() {
		return false;
	}
	getBoundingClientRect() {
		return { top: 0, left: 0, width: 0, height: 0 };
	}
}

const elements = new Map();
const created = [];
function element(id) {
	if (!elements.has(id)) elements.set(id, new El(id));
	return elements.get(id);
}

const document = {
	body: new El("body"),
	getElementById: (id) => element(id),
	createElement: (tag) => {
		const el = new El(tag);
		created.push(el);
		return el;
	},
	addEventListener() {},
	execCommand() {
		return true;
	},
};

const window = {
	matchMedia: () => ({ matches: false, addEventListener() {} }),
	addEventListener() {},
};

const storage = new Map();
const localStorage = {
	getItem: (key) => (storage.has(key) ? storage.get(key) : null),
	setItem: (key, value) => storage.set(key, String(value)),
	removeItem: (key) => storage.delete(key),
};

// ── 서버 대역 ───────────────────────────────────────────────────────────
const runs = [];
const opened = [];
const HISTORY = [
	{ id: "h-1", role: "user", content: "예전 질문 하나" },
	{ id: "h-2", role: "assistant", content: "예전 답 하나" },
	{ id: "h-3", role: "user", content: "예전 질문 둘" },
	{ id: "h-4", role: "assistant", content: "예전 답 둘" },
];
const json = (body, status = 200) => ({ status, ok: status < 400, json: async () => body });
const requests = [];
/** Every request that changed something, in order: `abort:<id>` and `/run`. */
const calls = [];
const encoder = new TextEncoder();

/** One `GET /threads/:id` subscription: the frames the test pushes, in order. */
function subscription(id) {
	const queue = [];
	let waiter = null;
	let ended = false;
	const reader = {
		read() {
			if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() });
			if (ended) return Promise.resolve({ done: true, value: undefined });
			return new Promise((resolve) => {
				waiter = resolve;
			});
		},
	};
	const deliver = (result) => {
		if (waiter === null) {
			queue.push(result.value);
			return;
		}
		const resolve = waiter;
		waiter = null;
		resolve(result);
	};
	return {
		id,
		/** One AG-UI event, as the server writes it. */
		push(event) {
			deliver({ done: false, value: encoder.encode(`data: ${JSON.stringify(event)}\n\n`) });
		},
		/** The server closed the stream (a dropped connection). */
		end() {
			ended = true;
			deliver({ done: true });
		},
		response: { status: 200, ok: true, body: { getReader: () => reader } },
	};
}

let live = null;
const connections = [];
/** The transcript the fake server holds: a run's user message is admitted into it, as pi does. */
const transcript = [...HISTORY];

function fetch(path, options = {}) {
	const url = String(path);
	requests.push(url);
	const accept = String(options.headers?.accept ?? "");
	if (url === "/models") return Promise.resolve(json({ default: "m1", models: [{ id: "m1", label: "Model 1" }] }));
	if (url === "/threads") return Promise.resolve(json({ threads: [{ id: "7", busy: false, title: "예전 질문 둘" }] }));
	if (url.startsWith("/threads/") && accept.includes("text/event-stream")) {
		const id = decodeURIComponent(url.slice("/threads/".length));
		opened.push(id);
		const stream = subscription(id);
		connections.push(stream);
		live = stream;
		// What the server sends first: the thread as it is stored, then its live events.
		stream.push({ type: "MESSAGES_SNAPSHOT", messages: transcript });
		stream.push({ type: "STATE_SNAPSHOT", snapshot: { count: 2 } });
		return Promise.resolve(stream.response);
	}
	if (url === "/run") {
		const run = JSON.parse(options.body);
		runs.push(run);
		calls.push("/run");
		// An admitted prompt is in the transcript before the model answers.
		transcript.push({ id: `t-${transcript.length}`, role: "user", content: run.messages[0].content });
		return Promise.resolve(json({ threadId: run.threadId, runId: run.runId, operationId: `op-${runs.length}` }, 202));
	}
	// `POST /threads/:id/abort`: the turn ends on the agent, as it does there.
	if (url.startsWith("/threads/") && url.endsWith("/abort") && options.method === "POST") {
		const id = decodeURIComponent(url.slice("/threads/".length, -"/abort".length));
		calls.push(`abort:${id}`);
		return Promise.resolve(json({ aborted: true }));
	}
	return Promise.resolve(json({ error: "unknown " + url }, 404));
}

// ── 페이지 스크립트 실행 ─────────────────────────────────────────────────
const html = page("Test Agent");
const open = html.lastIndexOf("<script>");
const close = html.lastIndexOf("</script>");
check("페이지에 인라인 스크립트가 있다", open >= 0 && close > open);
const script = html.slice(open + "<script>".length, close);

const context = vm.createContext({
	document,
	window,
	localStorage,
	fetch,
	crypto: globalThis.crypto,
	TextDecoder,
	AbortController,
	requestAnimationFrame: (fn) => setTimeout(fn, 0),
	cancelAnimationFrame: (id) => clearTimeout(id),
	setTimeout,
	clearTimeout,
	confirm: () => true,
	console,
});
let threw = null;
try {
	vm.runInContext(script, context, { filename: "agent-ui.js" });
} catch (error) {
	threw = error;
}
check("페이지 스크립트가 오류 없이 뜬다", threw === null, threw && threw.stack);

const flush = async () => {
	for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};
await flush();

const input = document.getElementById("text");
const form = document.getElementById("form");
const column = document.getElementById("column");

async function send(text) {
	input.value = text;
	form.dispatch("submit");
	await flush();
}

/** Every text a node draws, one part per fragment, in the order it draws them. */
function drawnIn(node) {
	const parts = [];
	const walk = (at) => {
		if (at.text) parts.push(at.text);
		if (at.html) parts.push(at.html);
		for (const child of at.children) walk(child);
	};
	walk(node);
	return parts;
}
/** Every text the conversation column shows, one part per fragment. */
const drawn = () => drawnIn(column);
const seen = () => drawn().join("\u0000");
const times = (text) => seen().split(text).length - 1;
/** Where in the column the user's turn with `text` sits. */
const atBubble = (text) =>
	column.children.findIndex((node) => node.className === "turn user" && node.children.some((bubble) => bubble.text === text));
/** Whether a turn is a live panel: an AI turn with a status line (busy or not). */
const isPanel = (node) =>
	node.className === "turn ai" && node.children.some((child) => child.classList.contains("status"));
/** Where the live panel — the last AI turn with a status line — sits. */
const atPanel = () =>
	column.children
		.map((node, at) => (isPanel(node) ? at : -1))
		.filter((at) => at >= 0)
		.at(-1);
/** The panels the live stream draws into. */
const panels = () => column.children.filter(isPanel).length;

// ── 새 대화에서 두 번 ───────────────────────────────────────────────────
await send("첫 번째");
await send("두 번째");
check("두 번 보내면 /run 이 두 번 온다", runs.length === 2, `${runs.length}회: ${requests.join(",")}`);
check(
	"보낼 때는 202 만 받는다 (Accept: application/json)",
	requests.filter((url) => url === "/run").length === 2 && connections.length === 1,
	`구독 ${connections.length}회: ${requests.join(",")}`
);
check("첫 실행의 messages 는 1개", runs[0] && runs[0].messages.length === 1, JSON.stringify(runs[0]));
check(
	"첫 실행의 messages 는 방금 쓴 사용자 메시지 하나",
	runs[0] && runs[0].messages[0].role === "user" && runs[0].messages[0].content === "첫 번째" && Boolean(runs[0].messages[0].id),
	JSON.stringify(runs[0] && runs[0].messages)
);
check(
	"두 번째 실행도 새 메시지 1개만 보낸다 (앞선 대화를 싣지 않는다)",
	runs[1] && runs[1].messages.length === 1 && runs[1].messages[1] === undefined && runs[1].messages[0].content === "두 번째",
	JSON.stringify(runs[1] && runs[1].messages)
);
check(
	"어떤 실행도 assistant 메시자를 싣지 않는다",
	runs.every((run) => run.messages.every((message) => message.role === "user")),
	JSON.stringify(runs.map((run) => run.messages.map((message) => message.role)))
);
check("새 대화의 구독은 그 새 threadId 로 열린다", connections[0] && connections[0].id === runs[0].threadId, connections[0]?.id);
check("첫 실행은 whenBusy 를 싣지 않는다", runs[0] && !runs[0].forwardedProps?.whenBusy, JSON.stringify(runs[0] && runs[0].forwardedProps));

// ── 기록이 있는 대화를 열고 한 번 더 ─────────────────────────────────────
const item = created.filter((el) => el.className.includes("thread-item")).at(-1);
check("사이드바에 대화가 그려진다", Boolean(item), `${created.length}개 요소`);
check(
	"사이드바는 대화를 첫 질문(제목)으로 그린다",
	item?.children[0]?.textContent === "예전 질문 둘",
	JSON.stringify(item?.children.map((child) => child.textContent))
);
item?.dispatch("click");
await flush();
check("대화를 열면 스트림으로 한 번에 받는다", requests.includes("/threads/7") && opened.at(-1) === "7", requests.join(","));
check("받은 스냅샷이 기록을 그린다", seen().includes("예전 답 둘") && seen().includes("예전 질문 하나"), drawn().join(" | "));
// 기존(idle) 대화: MESSAGES_SNAPSHOT 뒤의 STATE_SNAPSHOT 은 턴이 아니다.
check(
	"기존 대화를 열면 버튼이 Send — Stop 이 아니다",
	element("send").getAttribute("aria-label") === "Send",
	element("send").getAttribute("aria-label")
);
check(
	"기존 대화를 열어도 빈 턴 패널을 만들지 않는다",
	panels() === 0,
	`${panels()}개 패널: ${drawn().join(" | ")}`
);
check("STATE_SNAPSHOT 만으로는 턴의 상태 줄도 그리지 않는다", !seen().includes("Working"), drawn().join(" | "));
element("send").dispatch("click");
await flush();
check(
	"idle 대화에서 빈 버튼을 눌러도 abort 를 부르지 않는다",
	calls.filter((call) => call.startsWith("abort:")).length === 0,
	calls.join(",")
);

await send("세 번째");
const third = runs.at(-1);
check(
	"기록 위에 이어 보내도 messages 는 새 메시지 1개",
	third && third.messages.length === 1 && third.messages[0].content === "세 번째",
	JSON.stringify(third && third.messages)
);
check("그 실행은 연 대화(threadId)로 간다", third && third.threadId === "7", JSON.stringify(third && third.threadId));
check(
	"그 대화의 state 를 함께 보낸다",
	third && third.state && third.state.count === 2,
	JSON.stringify(third && third.state)
);
check("이미 열린 구독이 있으면 또 열지 않는다", opened.filter((id) => id === "7").length === 1, opened.join(","));

// ── 스트림으로 오는 실행 ─────────────────────────────────────────────────
live.push({ type: "RUN_STARTED", threadId: "7", runId: "r-1", protocolVersion: "1.0" });
live.push({ type: "TEXT_MESSAGE_START", messageId: "m-1", role: "assistant" });
live.push({ type: "TEXT_MESSAGE_CONTENT", messageId: "m-1", delta: "스트림으로 " });
live.push({ type: "TEXT_MESSAGE_CONTENT", messageId: "m-1", delta: "온 답" });
live.push({ type: "TEXT_MESSAGE_END", messageId: "m-1" });
await flush();
check("스트림의 답이 화면에 그려진다", seen().includes("스트림으로 온 답"), drawn().join(" | "));

live.push({ type: "RUN_FINISHED", threadId: "7", runId: "r-1", outcome: { type: "success" } });
await flush();
check("RUN_FINISHED 뒤에는 실행 중이 아니다 (버튼이 Send)", element("send").getAttribute("aria-label") === "Send", element("send").getAttribute("aria-label"));

// ── 실행 중에 보내면 먼저 멈추고 새 턴 ────────────────────────────────────
live.push({ type: "RUN_STARTED", threadId: "7", runId: "r-2", protocolVersion: "1.0" });
live.push({ type: "TEXT_MESSAGE_START", messageId: "m-old", role: "assistant" });
live.push({ type: "TEXT_MESSAGE_CONTENT", messageId: "m-old", delta: "멈출 답" });
await flush();
const button = element("send");
check("실행 중에 입력칸이 비면 버튼이 Stop", button.getAttribute("aria-label") === "Stop", button.getAttribute("aria-label"));
check("Stop 버튼은 네모 아이콘이다", button.innerHTML.includes("<rect"), button.innerHTML.slice(0, 60));
input.value = "쓰는 중";
input.dispatch("input");
await flush();
check("입력칸에 글이 있으면 다시 Send", button.getAttribute("aria-label") === "Send", button.getAttribute("aria-label"));
check("그때 버튼은 화살표 아이콘이다", button.innerHTML.includes("<path") && !button.innerHTML.includes("<rect"), button.innerHTML.slice(0, 60));
input.value = "";
input.dispatch("input");
await flush();
check("입력칸을 비우면 다시 Stop", button.getAttribute("aria-label") === "Stop", button.getAttribute("aria-label"));

// ── Stop: 실행 중인 턴을 그 자리에서 끝낸다 ──────────────────────────────
const abortsBefore = calls.filter((call) => call === "abort:7").length;
const runsBefore = calls.filter((call) => call === "/run").length;
button.dispatch("click");
await flush();
check(
	"Stop 은 그 대화의 abort 를 부른다",
	calls.filter((call) => call === "abort:7").length === abortsBefore + 1,
	calls.join(",")
);
check("Stop 은 /run 을 보내지 않는다", calls.filter((call) => call === "/run").length === runsBefore, calls.join(","));
live.push({ type: "RUN_FINISHED", threadId: "7", runId: "r-2", outcome: { type: "success" } });
await flush();
check("멈춘 턴은 쓴 답을 남긴다", seen().includes("멈출 답"), drawn().join(" | "));
check("턴이 끝나면 버튼이 Send 로 돌아온다", button.getAttribute("aria-label") === "Send", button.getAttribute("aria-label"));

// ── 실행 중에 보내면: 멈춘 뒤 새 턴이 그 메시지 아래에서 시작한다 ────────
live.push({ type: "RUN_STARTED", threadId: "7", runId: "r-3", protocolVersion: "1.0" });
await flush();
const panelsBefore = panels();
await send("도중에 한마디");
const interrupting = runs.at(-1);
const abortAt = calls.lastIndexOf("abort:7");
check(
	"실행 중에 보낸 메시지는 abort 를 부른 뒤 /run 을 보낸다",
	abortAt >= 0 && abortAt < calls.lastIndexOf("/run") && calls.slice(abortAt).indexOf("/run") >= 0,
	calls.join(",")
);
check(
	"그 실행은 whenBusy 없이 새 턴으로 간다",
	interrupting && !interrupting.forwardedProps?.whenBusy,
	JSON.stringify(interrupting && interrupting.forwardedProps)
);
check(
	"그래도 그 대화(threadId)로, 새 메시지 하나만 보낸다",
	interrupting && interrupting.threadId === "7" && interrupting.messages.length === 1 && interrupting.messages[0].content === "도중에 한마디",
	JSON.stringify(interrupting)
);
// The stopped turn ends first; the new run's panel opens under the message just sent.
live.push({ type: "RUN_FINISHED", threadId: "7", runId: "r-3", outcome: { type: "success" } });
live.push({ type: "RUN_STARTED", threadId: "7", runId: "r-4", protocolVersion: "1.0" });
live.push({ type: "TEXT_MESSAGE_START", messageId: "m-2", role: "assistant" });
live.push({ type: "TEXT_MESSAGE_CONTENT", messageId: "m-2", delta: "새 턴의 답" });
await flush();
check(
	"새 턴의 답은 보낸 메시지 아래에서 그려진다",
	atBubble("도중에 한마디") >= 0 && atBubble("도중에 한마디") < atPanel() && seen().indexOf("도중에 한마디") < seen().indexOf("새 턴의 답"),
	`${atBubble("도중에 한마디")} < ${atPanel()}: ${drawn().join(" | ")}`
);
check("멈춘 턴과 새 턴은 서로 다른 패널이다", panels() === panelsBefore + 1, `${panelsBefore} → ${panels()}`);
check("새 턴이 도는 동안 버튼은 Stop", button.getAttribute("aria-label") === "Stop", button.getAttribute("aria-label"));
live.push({ type: "TEXT_MESSAGE_END", messageId: "m-2" });
live.push({ type: "RUN_FINISHED", threadId: "7", runId: "r-4", outcome: { type: "success" } });
await flush();
check("새 턴이 끝나면 버튼이 Send", button.getAttribute("aria-label") === "Send", button.getAttribute("aria-label"));

// ── 답 없이 멈춘 턴은 Stopped 로 남는다 ────────────────────────────────
live.push({ type: "RUN_STARTED", threadId: "7", runId: "r-5", protocolVersion: "1.0" });
await flush();
button.dispatch("click");
await flush();
live.push({ type: "RUN_FINISHED", threadId: "7", runId: "r-5", outcome: { type: "success" } });
await flush();
check("답 없이 멈춘 턴은 Stopped", seen().includes("Stopped"), drawn().join(" | "));

// ── 끊긴 스트림은 다시 붙는다 ────────────────────────────────────────────
const before = connections.length;
live.end();
await flush();
await new Promise((resolve) => setTimeout(resolve, 1200));
check("끊긴 스트림을 다시 연다", connections.length === before + 1, `${before} → ${connections.length}: ${opened.join(",")}`);
check("다시 연 구독도 같은 대화다", connections.at(-1) && connections.at(-1).id === "7", connections.at(-1)?.id);
check(
	"다시 받은 스냅샷이 기록을 한 번만 그리고, 아직 없던 메시지는 남긴다",
	times("예전 답 둘") === 1 && times("도중에 한마디") === 1 && times("세 번째") === 1,
	drawn().join(" | ")
);

// 다시 붙은 스트림의 재생(replay)이 진행 중이던 답을 이어서 그린다.
live.push({ type: "RUN_STARTED", threadId: "7", runId: "r-3", protocolVersion: "1.0" });
live.push({ type: "TEXT_MESSAGE_START", messageId: "m-3", role: "assistant" });
live.push({ type: "TEXT_MESSAGE_CONTENT", messageId: "m-3", delta: "이어지는 답" });
live.push({ type: "TEXT_MESSAGE_END", messageId: "m-3" });
live.push({ type: "RUN_FINISHED", threadId: "7", runId: "r-3", outcome: { type: "success" } });
await flush();
check("다시 붙은 스트림의 답도 그려진다", seen().includes("이어지는 답"), drawn().join(" | "));

// ── 서버에 끝낼 턴이 없어 RUN_FINISHED 가 오지 않아도 Stopping 에 갇히지 않는다 ──
live.push({ type: "RUN_STARTED", threadId: "7", runId: "r-lost", protocolVersion: "1.0" });
await flush();
check("실행 중에는 버튼이 Stop", button.getAttribute("aria-label") === "Stop", button.getAttribute("aria-label"));
button.dispatch("click");
await flush();
check("Stop 을 누르면 Stopping 이라고 보여 준다", seen().includes("Stopping"), drawn().join(" | "));
await new Promise((resolve) => setTimeout(resolve, 1200));
check(
	"RUN_FINISHED 가 없어도 Stopping 에 갇히지 않는다 (버튼이 Send)",
	button.getAttribute("aria-label") === "Send",
	button.getAttribute("aria-label")
);
check("그 턴은 Stopped 로 남는다", seen().includes("Stopped"), drawn().join(" | "));
check("Stopping 은 지워진다", !seen().includes("Stopping"), drawn().join(" | "));

// ── 실행 중 상태 줄은 생각·도구·답변 아래, 턴의 맨 아래에 있다 ────────────
live.push({ type: "RUN_STARTED", threadId: "7", runId: "r-status", protocolVersion: "1.0" });
live.push({ type: "STEP_STARTED", stepName: "generation" });
live.push({ type: "REASONING_START", messageId: "rs-1" });
live.push({ type: "REASONING_MESSAGE_CONTENT", messageId: "rs-1", delta: "상태 줄 시험 생각" });
live.push({ type: "REASONING_MESSAGE_END", messageId: "rs-1" });
live.push({ type: "TOOL_CALL_START", toolCallId: "tc-1", toolCallName: "echo" });
live.push({ type: "TOOL_CALL_ARGS", toolCallId: "tc-1", delta: "{}" });
live.push({ type: "TOOL_CALL_END", toolCallId: "tc-1" });
live.push({ type: "TOOL_CALL_RESULT", toolCallId: "tc-1", content: "도구 결과" });
live.push({ type: "TEXT_MESSAGE_START", messageId: "m-status", role: "assistant" });
live.push({ type: "TEXT_MESSAGE_CONTENT", messageId: "m-status", delta: "맨 아래 답" });
await flush();
const statusTurn = column.children.at(-1);
const statusLine = statusTurn.children.find((child) => child.classList.contains("status"));
const statusContent = statusTurn.children.find((child) => child.classList.contains("content"));
const statusText = drawnIn(statusTurn).join("\u0000");
check(
	"상태 줄은 Running generation… 을 보여 준다",
	statusLine?.textContent === "Running generation…",
	statusLine?.textContent
);
check(
	"상태 줄은 content 안이 아니라 턴의 자식이다",
	Boolean(statusLine) && statusLine.parentNode === statusTurn && !statusContent.children.includes(statusLine),
	statusTurn?.children.map((child) => child.className).join(",")
);
check(
	"상태 줄은 턴의 마지막 자식이다",
	statusLine !== undefined && statusTurn.children.at(-1) === statusLine,
	statusTurn?.children.map((child) => child.className).join(",")
);
check(
	"상태 줄은 생각·도구·답변 블록 뒤에 그려진다",
	statusText.indexOf("상태 줄 시험 생각") >= 0 &&
		statusText.indexOf("상태 줄 시험 생각") < statusText.indexOf("Tool · echo") &&
		statusText.indexOf("Tool · echo") < statusText.indexOf("맨 아래 답") &&
		statusText.indexOf("맨 아래 답") < statusText.indexOf("Running generation…"),
	statusText
);
check(
	"한 턴에 상태 줄은 하나뿐이다",
	statusTurn.children.filter((child) => child.classList.contains("status")).length === 1,
	statusTurn.children.map((child) => child.className).join(",")
);
live.push({ type: "TEXT_MESSAGE_END", messageId: "m-status" });
live.push({ type: "RUN_FINISHED", threadId: "7", runId: "r-status", outcome: { type: "success" } });
await flush();
check(
	"턴이 끝나면 상태 줄은 비고, 그 자리에 그대로 있다",
	statusLine.textContent === "" && statusTurn.children.at(-1) === statusLine,
	`"${statusLine.textContent}": ${statusTurn.children.map((child) => child.className).join(",")}`
);
check(
	"끝난 턴에는 답이 남고 상태 줄만 빈다",
	drawnIn(statusTurn).join("\u0000").includes("맨 아래 답") &&
		statusLine.textContent === "" &&
		statusTurn.children.at(-1) === statusLine,
	drawnIn(statusTurn).join(" | ")
);

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
