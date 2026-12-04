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
//  - 모델 선택은 헤더의 버튼(`#model-btn`) 하나와 시트(`#model-sheet`)다. 버튼은
//    고른 모델의 라벨(커스텀 id 는 프로바이더 접두사를 뺀 순수 id)을 쓰고, 누르면
//    시트가 열린다. 시트에는 지금 켜진 프로바이더만, 그 프로바이더의 큐레이션
//    모델(최대 5개, `custom: true` 제외)이 클릭 가능한 줄로, 그리고 커스텀 입력칸과
//    `Use` 버튼이 있다. 고르면 곧바로 적용하고 `POST /settings/model` 로 저장하고
//    시트를 닫는다. 보내는 id 와 저장하는 기본 모델은 `provider/id` 이며, 이미
//    붙은 접두사는 중복하지 않는다. 시트는 배경·닫기 버튼·Escape 로 닫힌다.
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
	focus() {
		this.focused = true;
		this.focusCount = (this.focusCount ?? 0) + 1;
	}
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

const documentListeners = {};
const document = {
	body: new El("body"),
	getElementById: (id) => element(id),
	createElement: (tag) => {
		const el = new El(tag);
		created.push(el);
		return el;
	},
	addEventListener(type, fn) {
		(documentListeners[type] ??= []).push(fn);
	},
	/** A document-level key the page listens for (Escape closing a sheet). */
	dispatch(type, event) {
		for (const fn of documentListeners[type] ?? []) fn(event ?? {});
	},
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
const settingsSaves = [];
const modelsSaved = [];
/** When true, `GET /models` answers an agent with no provider switched on. */
let noModels = false;
/** What `GET /models` answers: models of four providers, so `#provider` has four entries. */
let modelsReply = {
	default: "m1",
	models: [
		{ id: "m1", label: "Model 1", provider: "google" },
		{ id: "m2", label: "Model 2", provider: "google" },
		{ id: "w1", label: "Llama", provider: "cloudflare-workers-ai" },
		{ id: "o1", label: "GPT", provider: "openai" },
		{ id: "o4-mini", label: "o4-mini", provider: "openai" },
		{ id: "or1", label: "Claude", provider: "openrouter" }
	]
};
/** The transcript the fake server holds: a run's user message is admitted into it, as pi does. */
const transcript = [...HISTORY];

function fetch(path, options = {}) {
	const url = String(path);
	requests.push(url);
	const accept = String(options.headers?.accept ?? "");
	if (url === "/models") {
		if (noModels) return Promise.resolve(json({ default: "", models: [] }));
		return Promise.resolve(json(modelsReply));
	}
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
	if (url === "/settings") {
		return Promise.resolve(json({
			providers: [
				{ id: "google", label: "Google", env: "GEMINI_API_KEY", keyUrl: "https://example.test/key", enabled: false, hasKey: false, builtIn: false },
				{ id: "cloudflare-workers-ai", label: "Workers AI", env: "", keyUrl: "", enabled: true, hasKey: false, builtIn: true }
			],
			defaultModel: "m1",
			models: [{ id: "m1", label: "Model 1", provider: "google" }]
		}));
	}
	if (url.startsWith("/settings/providers/") && options.method === "POST") {
		const id = decodeURIComponent(url.slice("/settings/providers/".length));
		settingsSaves.push({ id, body: JSON.parse(options.body) });
		return Promise.resolve(json({
			providers: [
				{ id: "google", label: "Google", env: "GEMINI_API_KEY", keyUrl: "https://example.test/key", enabled: true, hasKey: true, builtIn: false },
				{ id: "cloudflare-workers-ai", label: "Workers AI", env: "", keyUrl: "", enabled: true, hasKey: false, builtIn: true }
			],
			defaultModel: "m1",
			models: [{ id: "m1", label: "Model 1", provider: "google" }]
		}));
	}
	if (url === "/settings/model" && options.method === "POST") {
		modelsSaved.push(JSON.parse(options.body).model);
		return Promise.resolve(json({ providers: [], defaultModel: "m1", models: [] }));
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
const headerAt = html.indexOf("<header id=\"topbar\"");
const headerHtml = html.slice(headerAt, html.indexOf("</header>", headerAt));
check(
	"헤더에는 모델 버튼 하나만 있다",
	/<button id="model-btn" type="button" aria-label="Select model"[^>]*aria-controls="model-sheet"/.test(headerHtml),
	headerHtml
);
check(
	"헤더에서 프로바이더·모델 셀렉트와 커스텀 칸을 없애고 시트로 옮긴다",
	!/<select id="provider"/.test(headerHtml) &&
		!/<select id="model"/.test(headerHtml) &&
		!/<div id="custom-box"/.test(headerHtml) &&
		/<span id="model-label">/.test(headerHtml),
	headerHtml
);
check(
	"모델 버튼은 이름과 여는 시트를 알린다",
	/aria-haspopup="dialog"/.test(headerHtml) && html.includes('<div id="model-sheet" class="sheet"'),
	headerHtml
);
check(
	"모델 시트에 프로바이더 선택·모델 목록·커스텀 입력이 있다",
	/<select id="provider"[^>]*aria-label="Select provider"><\/select>/.test(html) &&
		/<div id="model-list"[^>]*role="listbox"/.test(html) &&
		/<input id="custom-model"[\s\S]{0,200}?<button id="custom-apply" type="button"[^>]*>Use<\/button>/.test(html),
	html.slice(html.indexOf('<div id="model-sheet"'), html.indexOf('<div id="model-sheet"') + 1200)
);
check(
	"모델 버튼은 좁은 화면에서도 이름과 함께 한 줄에 있고 라벨을 말줄임한다",
	/#model-btn\{[^}]*min-width:0[^}]*overflow:hidden;text-overflow:ellipsis;\s*white-space:nowrap\}/.test(html) &&
		/@media \(max-width:600px\)\{[\s\S]*?#topbar h1\{display:block/.test(html) &&
		!/@media \(max-width:600px\)\{[\s\S]{0,900}#topbar h1\{display:none\}/.test(html),
	"#model-btn 규칙 또는 좁은 화면의 #topbar h1 규칙이 다르다"
);
check(
	"좁은 화면의 헤더는 줄바꿈 없이 한 줄이다",
	/@media \(max-width:600px\)\{[\s\S]*?#topbar\{flex-wrap:nowrap/.test(html),
	html.slice(html.indexOf("@media (max-width:600px)"), html.indexOf("@media (max-width:600px)") + 400)
);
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

/** Every text the conversation column shows, one part per fragment. */
function drawn() {
	const parts = [];
	const walk = (node) => {
		if (node.text) parts.push(node.text);
		if (node.html) parts.push(node.html);
		for (const child of node.children) walk(child);
	};
	walk(column);
	return parts;
}
const seen = () => drawn().join("\u0000");
const times = (text) => seen().split(text).length - 1;
/** Where in the column the user's turn with `text` sits. */
const atBubble = (text) =>
	column.children.findIndex((node) => node.className === "turn user" && node.children.some((bubble) => bubble.text === text));
/** Whether a turn is a live panel: an AI turn with a status line (busy or not). */
const isPanel = (node) =>
	node.className === "turn ai" &&
	node.children.some((content) => content.children.some((child) => child.classList.contains("status")));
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

// ── Model & providers 시트: 프로바이더 켜기 · 키 저장 · 모델 기억 ─────────
const providerList = element("provider-list");
element("settings-open").dispatch("click");
await flush();
check("Settings 를 열면 GET /settings 를 읽는다", requests.includes("/settings"), requests.join(","));
const rows = providerList.children;
check("프로바이더마다 한 줄이 그려진다", rows.length === 2, String(rows.length));
const googleRow = rows.find((row) => row.dataset.id === "google");
check("키가 필요한 프로바이더에는 키 입력이 있다", googleRow !== undefined && googleRow.children.length === 3, String(googleRow?.children.length));
if (googleRow !== undefined) {
	const keyRow = googleRow.children[1];
	const keyInput = keyRow.children[0];
	const saveButton = keyRow.children[1];
	check("저장 전에는 Save 가 잠겨 있다", saveButton.disabled === true);
	keyInput.value = "sk-test-key";
	keyInput.dispatch("input");
	check("키를 쓰면 Save 가 열린다", saveButton.disabled === false);
	saveButton.dispatch("click");
	await flush();
	check(
		"Save 가 키를 POST /settings/providers/google 로 보낸다",
		settingsSaves[0]?.id === "google" && settingsSaves[0]?.body.apiKey === "sk-test-key",
		JSON.stringify(settingsSaves[0])
	);
	check("저장한 키는 화면에 다시 쓰이지 않는다", keyInput.value === "", JSON.stringify(keyInput.value));
	const head = googleRow.children[0];
	const toggle = head.children.find((child) => child.className === "switch");
	const box = toggle.children[0];
	box.checked = false;
	box.dispatch("change");
	await flush();
	check(
		"스위치를 끄면 enabled:false 로 저장한다",
		settingsSaves.some((save) => save.id === "google" && save.body.enabled === false),
		JSON.stringify(settingsSaves.at(-1))
	);
}
const workersRow = rows.find((row) => row.dataset.id === "cloudflare-workers-ai");
check("키가 필요 없는 프로바이더에는 키 입력이 없다", workersRow !== undefined && workersRow.children.length === 2, String(workersRow?.children.length));

const modelBtn = element("model-btn");
const modelLabel = element("model-label");
const modelSheet = element("model-sheet");
const providerPicker = element("provider");
const modelList = element("model-list");
const customField = element("custom-model");
const customApply = element("custom-apply");
const sheetOpen = () => modelSheet.classList.contains("on");
const optionValues = (select) => select.children.map((child) => child.value);
const optionLabels = (select) => select.children.map((child) => child.textContent);
/** The model rows the sheet lists, by id, in order. */
const modelRows = () => modelList.children.map((row) => row.dataset.id);
const rowOf = (id) => modelList.children.find((row) => row.dataset.id === id);
await context.loadModels();
await flush();

// ── 헤더의 모델 버튼과 모델 시트 ────────────────────────────────────────
// `#model-btn` 은 고른 모델의 라벨(커스텀 id 는 프로바이더 접두사를 뺀 순수
// id)을 쓰고, 누르면 `#model-sheet` 를 연다. 시트에는 지금 켜져 있는
// 프로바이더(= `/models` 가 모델을 실어 보낸 프로바이더)만 서고, 고른
// 프로바이더의 큐레이션 모델이 클릭 가능한 줄로, 그 아래 커스텀 입력칸과
// `Use` 버튼이 있다. 고르면 곧바로 적용·저장하고 시트를 닫는다.
check(
	"프로바이더 드롭다운은 켜진 프로바이더만 그린다",
	providerPicker.children.every((child) => child.tagName === "OPTION") &&
		optionValues(providerPicker).join(",") === "google,cloudflare-workers-ai,openai,openrouter",
	optionValues(providerPicker).join(",")
);
check(
	"프로바이더 라벨은 사람이 읽는 이름이다",
	optionLabels(providerPicker).join(",") === "Google,Workers AI,OpenAI,OpenRouter",
	optionLabels(providerPicker).join(",")
);
check(
	"처음에는 기본 모델의 프로바이더를 고르고 그 모델을 버튼에 쓴다",
	providerPicker.value === "google" && context.selectedModel() === "m1" && modelLabel.textContent === "Model 1",
	JSON.stringify({ provider: providerPicker.value, model: context.selectedModel(), label: modelLabel.textContent })
);
check("모델 버튼은 모델이 있으면 열려 있다", modelBtn.disabled === false);
check(
	"시트는 그 프로바이더의 큐레이션 모델을 클릭 가능한 줄로 그린다",
	modelRows().join(",") === "m1,m2" && modelList.children.every((row) => row.tagName === "BUTTON"),
	modelRows().join(",")
);
check(
	"지금 고른 모델을 시트에서 표시한다",
	rowOf("m1")?.classList.contains("on") === true && rowOf("m1")?.getAttribute("aria-selected") === "true" &&
		rowOf("m2")?.classList.contains("on") === false,
	JSON.stringify(modelList.children.map((row) => row.className))
);
check(
	"시트에는 다른 프로바이더의 모델이 섞이지 않는다",
	!modelRows().includes("w1") && !modelRows().includes("o1"),
	modelRows().join(",")
);

// ── 열기 · 닫기: 버튼, 배경, 닫기 버튼, Escape ───────────────────────────
check("열기 전에는 시트가 닫혀 있다", !sheetOpen());
modelBtn.dispatch("click");
await flush();
check("모델 버튼을 누르면 시트가 열린다", sheetOpen(), modelSheet.className);
element("model-close").dispatch("click");
await flush();
check("닫기 버튼으로 시트를 닫는다", !sheetOpen(), modelSheet.className);
modelBtn.dispatch("click");
await flush();
modelSheet.dispatch("click", { target: modelSheet });
await flush();
check("시트 배경을 누르면 닫힌다", !sheetOpen(), modelSheet.className);
modelBtn.dispatch("click");
await flush();
modelSheet.dispatch("click", { target: modelList });
await flush();
check("시트 안을 눌러서는 닫히지 않는다", sheetOpen(), modelSheet.className);
document.dispatch("keydown", { key: "a", preventDefault() {} });
check("다른 키는 시트를 닫지 않는다", sheetOpen());
customField.value = "쓰다-만-id";
const escaped = [];
document.dispatch("keydown", { key: "Escape", preventDefault: () => escaped.push("prevented") });
await flush();
check("Escape 로 시트를 닫는다", !sheetOpen(), modelSheet.className);
check("적용하지 않은 커스텀 입력은 시트를 닫으면 버린다", customField.value === "", JSON.stringify(customField.value));

// ── 목록에서 고르면 곧바로 적용·저장하고 닫는다 ──────────────────────────
modelBtn.dispatch("click");
await flush();
const savedBefore = modelsSaved.length;
rowOf("m2").dispatch("click");
await flush();
check("목록의 모델을 누르면 그 모델을 쓴다", context.selectedModel() === "m2", context.selectedModel());
check("목록의 모델을 누르면 버튼 라벨이 그 모델의 라벨이 된다", modelLabel.textContent === "Model 2", modelLabel.textContent);
check(
	"목록의 모델을 누르면 기본 모델로 저장한다",
	modelsSaved.length === savedBefore + 1 && modelsSaved.at(-1) === "m2",
	JSON.stringify(modelsSaved)
);
check("목록에서 고르면 시트가 닫힌다", !sheetOpen(), modelSheet.className);
check("목록에서 고른 모델은 커스텀 칸에 남지 않는다", customField.value === "", JSON.stringify(customField.value));

// ── 프로바이더를 바꾸면 그 모델들로 다시 채우고 대표 모델을 고른다 ───────
modelBtn.dispatch("click");
await flush();
providerPicker.value = "openai";
providerPicker.dispatch("change");
await flush();
check(
	"프로바이더를 바꾸면 그 프로바이더의 모델로 목록을 다시 채운다",
	modelRows().join(",") === "o1,o4-mini",
	modelRows().join(",")
);
check(
	"프로바이더를 바꾸면 그 대표 모델을 고르고 버튼에 쓴다",
	context.selectedModel() === "o1" && modelLabel.textContent === "GPT",
	JSON.stringify({ model: context.selectedModel(), label: modelLabel.textContent })
);
check(
	"프로바이더를 바꾸면 그 대표 모델을 기본 모델로 기억한다",
	modelsSaved.at(-1) === "o1",
	JSON.stringify(modelsSaved)
);
check("프로바이더를 바꾸면 커스텀 입력은 비고 placeholder 가 바뀐다", customField.value === "" && customField.placeholder === "model-id", JSON.stringify({ value: customField.value, placeholder: customField.placeholder }));
check(
	"바꾼 프로바이더에서 고른 모델이 표시된다",
	rowOf("o1")?.classList.contains("on") === true && rowOf("o4-mini")?.classList.contains("on") === false
);

// ── 커스텀 모델: provider/ 접두사를 붙여 적용하고 닫는다 ────────────────
customField.value = "gpt-6-luna";
customApply.dispatch("click");
await flush();
check(
	"커스텀 id 에는 그 프로바이더를 붙여 쓴다",
	context.selectedModel() === "openai/gpt-6-luna",
	context.selectedModel()
);
check("커스텀 모델의 버튼 라벨은 접두사를 뺀 순수 id 다", modelLabel.textContent === "gpt-6-luna", modelLabel.textContent);
check(
	"커스텀 모델도 기본 모델로 저장한다",
	modelsSaved.at(-1) === "openai/gpt-6-luna",
	JSON.stringify(modelsSaved)
);
check("커스텀 모델을 적용하면 시트가 닫힌다", !sheetOpen(), modelSheet.className);
check("커스텀 id 는 칸에 접두사 없이 남는다", customField.value === "gpt-6-luna", JSON.stringify(customField.value));
check("커스텀 모델을 쓰면 목록의 어떤 줄도 선택으로 남지 않는다", modelList.children.every((row) => !row.classList.contains("on")));
modelBtn.dispatch("click");
await flush();
customField.value = "openai/gpt-6-luna";
customApply.dispatch("click");
await flush();
check(
	"이미 붙은 접두사는 중복되지 않는다",
	context.selectedModel() === "openai/gpt-6-luna" && !modelsSaved.includes("openai/openai/gpt-6-luna"),
	JSON.stringify(modelsSaved.slice(-3))
);
modelBtn.dispatch("click");
await flush();
customField.value = "gpt-6-luna-v2";
const enterPrevented = [];
customField.dispatch("keydown", { key: "Enter", preventDefault: () => enterPrevented.push("prevented") });
await flush();
check(
	"커스텀 칸에서 Enter 로도 적용한다",
	context.selectedModel() === "openai/gpt-6-luna-v2" && modelsSaved.at(-1) === "openai/gpt-6-luna-v2",
	JSON.stringify({ model: context.selectedModel(), saved: modelsSaved.at(-1) })
);
check("Enter 로 적용할 때 기본 동작을 막는다", enterPrevented.length === 1, JSON.stringify(enterPrevented));
check("Enter 로 적용하면 시트가 닫힌다", !sheetOpen(), modelSheet.className);
modelBtn.dispatch("click");
await flush();
customField.value = "";
customApply.dispatch("click");
await flush();
check(
	"빈 커스텀 칸으로는 아무것도 바꾸지 않는다",
	context.selectedModel() === "openai/gpt-6-luna-v2" && sheetOpen(),
	JSON.stringify({ model: context.selectedModel(), open: sheetOpen() })
);
element("model-close").dispatch("click");
await flush();

// ── 프로바이더마다 다른 placeholder ─────────────────────────────────────
modelBtn.dispatch("click");
await flush();
providerPicker.value = "cloudflare-workers-ai";
providerPicker.dispatch("change");
await flush();
check("Workers AI 의 placeholder 는 @cf/...", customField.placeholder === "@cf/...", customField.placeholder);
check("Workers AI 의 목록은 자기 모델만", modelRows().join(",") === "w1", modelRows().join(","));
providerPicker.value = "openrouter";
providerPicker.dispatch("change");
await flush();
check("OpenRouter 의 placeholder 는 vendor/model-id", customField.placeholder === "vendor/model-id", customField.placeholder);
customField.value = "anthropic/claude-sonnet-5.5";
customApply.dispatch("click");
await flush();
check(
	"OpenRouter 의 vendor/model id 에도 openrouter/ 를 붙인다",
	modelsSaved.at(-1) === "openrouter/anthropic/claude-sonnet-5.5" && modelLabel.textContent === "anthropic/claude-sonnet-5.5",
	JSON.stringify({ saved: modelsSaved.at(-1), label: modelLabel.textContent })
);
modelBtn.dispatch("click");
await flush();
providerPicker.value = "cloudflare-workers-ai";
providerPicker.dispatch("change");
await flush();
customField.value = "@cf/meta/llama-9";
customApply.dispatch("click");
await flush();
check(
	"@cf/ id 는 접두사를 중복하지 않고 그대로 쓴다",
	context.selectedModel() === "cloudflare-workers-ai/@cf/meta/llama-9" && modelLabel.textContent === "@cf/meta/llama-9",
	JSON.stringify({ model: context.selectedModel(), label: modelLabel.textContent })
);
await send("커스텀 모델로");
check(
	"보낼 때 그 프로바이더를 붙인 커스텀 id 를 forwardedProps 로 싣는다",
	runs.at(-1)?.forwardedProps?.model === "cloudflare-workers-ai/@cf/meta/llama-9",
	JSON.stringify(runs.at(-1)?.forwardedProps)
);

// ── 목록은 최대 5개, custom: true 는 목록이 아니라 커스텀 칸으로 ─────────
modelsReply = {
	default: "g1",
	models: [
		{ id: "g1", label: "G1", provider: "google" },
		{ id: "g2", label: "G2", provider: "google" },
		{ id: "g3", label: "G3", provider: "google" },
		{ id: "g4", label: "G4", provider: "google" },
		{ id: "g5", label: "G5", provider: "google" },
		{ id: "g6", label: "G6", provider: "google" },
		{ id: "g7", label: "G7", provider: "google" },
		{ id: "x1", label: "X1", provider: "openai", custom: true }
	]
};
context.currentModel = "";
await context.loadModels();
await flush();
check(
	"모델 목록은 최대 5개만 그린다",
	modelRows().join(",") === "g1,g2,g3,g4,g5",
	modelRows().join(",")
);
check(
	"custom: true 항목은 목록에 넣지 않는다",
	!modelRows().includes("x1"),
	modelRows().join(",")
);
check("custom: true 만 있는 프로바이더는 목록에 나오지 않는다", optionValues(providerPicker).join(",") === "google", optionValues(providerPicker).join(","));

// ── 복원: 목록에 없는 커스텀 기본 모델은 그 프로바이더와 커스텀 칸으로 ───
// 새로 연 페이지처럼 직전 선택을 비우고 `/models` 의 기본 모델만 준다.
modelsReply = {
	default: "openai/gpt-6-luna",
	models: [
		{ id: "m1", label: "Model 1", provider: "google" },
		{ id: "o1", label: "GPT", provider: "openai" }
	]
};
context.currentModel = "";
await context.loadModels();
await flush();
check(
	"목록에 없는 기본 모델은 그 프로바이더의 커스텀으로 복원한다",
	providerPicker.value === "openai" && context.selectedModel() === "openai/gpt-6-luna",
	JSON.stringify({ provider: providerPicker.value, model: context.selectedModel() })
);
check("복원한 커스텀 id 는 접두사를 뺀 순수 id 로 칸에 있다", customField.value === "gpt-6-luna", JSON.stringify(customField.value));
check("복원한 커스텀 모델도 버튼 라벨에 순수 id 로 쓰인다", modelLabel.textContent === "gpt-6-luna", modelLabel.textContent);
check("복원한 프로바이더의 큐레이션 모델만 목록에 있다", modelRows().join(",") === "o1", modelRows().join(","));
check("복원은 저장을 일으키지 않는다", modelsSaved.at(-1) === "cloudflare-workers-ai/@cf/meta/llama-9", JSON.stringify(modelsSaved.slice(-2)));

// 서버는 저장한 커스텀 기본 모델을 custom: true 항목으로 `/models` 에 넣는다.
modelsReply = {
	default: "gpt-6-luna",
	models: [
		{ id: "m1", label: "Model 1", provider: "google" },
		{ id: "o1", label: "GPT", provider: "openai" },
		{ id: "gpt-6-luna", label: "gpt-6-luna", provider: "openai", custom: true }
	]
};
context.currentModel = "";
await context.loadModels();
await flush();
check(
	"저장한 커스텀 기본 모델(custom: true)도 커스텀 칸으로 복원한다",
	providerPicker.value === "openai" && customField.value === "gpt-6-luna" && modelLabel.textContent === "gpt-6-luna",
	JSON.stringify({ provider: providerPicker.value, custom: customField.value, label: modelLabel.textContent })
);
check("커스텀 기본 모델은 목록에 별도 항목으로 또 그리지 않는다", modelRows().join(",") === "o1", modelRows().join(","));

// 큐레이션 목록에 있는 기본 모델은 그 모델로 복원한다.
modelsReply = {
	default: "w1",
	models: [
		{ id: "m1", label: "Model 1", provider: "google" },
		{ id: "w1", label: "Llama", provider: "cloudflare-workers-ai" }
	]
};
context.currentModel = "";
await context.loadModels();
await flush();
check(
	"목록에 있는 기본 모델은 그 프로바이더의 모델로 복원한다",
	providerPicker.value === "cloudflare-workers-ai" && context.selectedModel() === "w1" && modelLabel.textContent === "Llama",
	JSON.stringify({ provider: providerPicker.value, model: context.selectedModel(), label: modelLabel.textContent })
);
check("목록의 모델을 복원하면 커스텀 칸은 빈다", customField.value === "", JSON.stringify(customField.value));

// ── setModel(id): 대화 모델·기본 모델·직전 선택이 모두 이 한 곳으로 ──────
// `vendor/model` 모양은 OpenRouter 의 커스텀 id 로, `@cf/` 는 Workers AI 의
// 커스텀 id 로 되살아나고, 칸에는 접두사를 떼어 넣는다.
modelsReply = {
	default: "m1",
	models: [
		{ id: "m1", label: "Model 1", provider: "google" },
		{ id: "w1", label: "Llama", provider: "cloudflare-workers-ai" },
		{ id: "or1", label: "Claude", provider: "openrouter" }
	]
};
context.currentModel = "";
await context.loadModels();
await flush();
context.setModel("@cf/meta/llama-9");
await flush();
check(
	"setModel(@cf/…) 은 Workers AI 의 커스텀으로 복원한다",
	providerPicker.value === "cloudflare-workers-ai" && customField.value === "@cf/meta/llama-9" && modelLabel.textContent === "@cf/meta/llama-9",
	JSON.stringify({ provider: providerPicker.value, custom: customField.value, label: modelLabel.textContent })
);
context.setModel("x-ai/grok-4.7");
await flush();
check(
	"provider 접두사가 없는 vendor/model id 는 OpenRouter 의 커스텀으로 복원한다",
	providerPicker.value === "openrouter" && customField.value === "x-ai/grok-4.7" && modelLabel.textContent === "x-ai/grok-4.7",
	JSON.stringify({ provider: providerPicker.value, custom: customField.value })
);
context.setModel("openrouter/x-ai/grok-4.7");
await flush();
check(
	"openrouter/ 접두사가 붙은 id 는 접두사를 떼어 칸에 넣는다",
	providerPicker.value === "openrouter" && customField.value === "x-ai/grok-4.7",
	JSON.stringify(customField.value)
);
await send("벤더 모델로");
check(
	"복원한 커스텀 id 도 실행에 그대로 실린다",
	runs.at(-1)?.forwardedProps?.model === "openrouter/x-ai/grok-4.7",
	JSON.stringify(runs.at(-1)?.forwardedProps)
);

// 프로바이더가 꺼져 있으면 그 커스텀 id 는 칸에 남지 않는다 (다른 프로바이더의
// 모델로 읽히게 두지 않는다).
context.setModel("openai/gpt-6-luna");
modelsReply = {
	default: "m1",
	models: [{ id: "m1", label: "Model 1", provider: "google" }]
};
await context.loadModels();
await flush();
check(
	"꺼진 프로바이더의 커스텀 id 는 커스텀 칸에 남지 않는다",
	customField.value === "",
	JSON.stringify(customField.value)
);
check(
	"그때는 켜져 있는 첫 프로바이더의 기본 모델로 정리한다",
	providerPicker.value === "google" && context.selectedModel() === "m1" && modelLabel.textContent === "Model 1",
	JSON.stringify({ provider: providerPicker.value, model: context.selectedModel() })
);

// ── 프로바이더가 모두 꺼진 뒤 ─────────────────────────────────────────────
// `/models` 가 빈 목록이면 고를 프로바이더도 모델도 없다. 방금까지 고른 모델
// id 가 커스텀 입력칸으로 되살아나면, 꺼 둔 프로바이더의 모델을 쓰는 것처럼
// 보인다.
noModels = true;
await context.loadModels();
await flush();
check("모델이 하나도 없으면 버튼이 No model 이라고 한다", modelLabel.textContent === "No model", modelLabel.textContent);
check("모델이 하나도 없으면 버튼을 잠근다", modelBtn.disabled === true);
check("모델이 하나도 없으면 프로바이더 선택을 비운다", providerPicker.value === "" && providerPicker.children.length === 0, JSON.stringify(providerPicker.value));
check("모델이 하나도 없으면 프로바이더 선택을 잠근다", providerPicker.disabled === true);
check("모델이 하나도 없으면 모델 목록을 비운다", modelList.children.length === 0 && modelList.hidden === true, `${modelList.children.length}개`);
check("모델이 하나도 없으면 커스텀 칸도 비운다", customField.value === "", JSON.stringify(customField.value));
check("모델이 하나도 없으면 시트에 그 사실을 적는다", element("model-empty").hidden === false);
check("모델이 하나도 없으면 설정 안내만 보여 준다", element("setup-hint").hidden === false);
check("모델이 하나도 없으면 보낼 모델이 없다", context.selectedModel() === "", JSON.stringify(context.selectedModel()));
await send("모델 없이");
check(
	"모델이 하나도 없으면 실행에 forwardedProps 를 싣지 않는다",
	runs.at(-1) && runs.at(-1).forwardedProps === undefined,
	JSON.stringify(runs.at(-1) && runs.at(-1).forwardedProps)
);
modelBtn.dispatch("click");
await flush();
check("모델이 하나도 없으면 버튼을 눌러도 시트가 열리지 않는다", !sheetOpen(), modelSheet.className);

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
