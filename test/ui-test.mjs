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
//  - 스냅샷에 `role: "tool"` 메시지가 섞여 있어도 다시 그린 대화에는 user 턴과
//    assistant 답만 있고 Tool result 상자는 없다(도구 결과는 그 턴이 돌 때 보는 것이다).
//  - RUN_FINISHED 는 `in · out` 과 함께 그 턴이 걸린 시간(`3.4s`)을 한 줄로 남기고,
//    usage 가 없어도 시간은 남긴다. 도구 상자는 `tool calling <이름>` 이고, 결과 뒤에는
//    `tool <이름> <시간>` 으로 바뀐다.
//  - 실행 중임은 `.status` 줄의 글자 없는 점 세 개가 은은하게 움직이는 것으로만
//    보여 준다(`aria-label` 외에는 낱말이 없다). RUN_STARTED·STEP_STARTED 에 뜨고,
//    답변(TEXT_MESSAGE_*)이 시작되면 사라지며, 그 턴에 다음 STEP_STARTED 가 오면
//    다시 뜨고, RUN_FINISHED·RUN_ERROR 에 사라진다. 줄은 생각·도구·답변 블록
//    다음, 턴의 맨 아래에 그대로 남는다.
//  - 모델 선택은 헤더의 버튼(`#model-btn`) 하나와 시트(`#model-sheet`)다. 버튼은
//    고른 모델의 라벨(커스텀 id 는 프로바이더 접두사를 뺀 순수 id)을 쓰고, 누르면
//    시트가 열린다. 시트는 담백한 2단이다 — 왼쪽은 지금 켜진 프로바이더의 텍스트
//    줄(각 줄의 × 는 확인창에서 확인을 받아야 그 프로바이더를 PUT 으로 끈다),
//    오른쪽은 고른 프로바이더의 큐레이션 모델(최대 5개, `custom: true` 제외)을
//    테두리 없는 메뉴 줄로 그리고 그 아래 커스텀 id 입력칸 하나를 늘 보여 준다.
//    모델 줄을 고르면, 칸에 id 를 넣고 Enter 를 누르면 곧바로 적용하고
//    `POST /settings/model` 로 저장하고 시트를 닫는다. 보내는 id 와 저장하는 기본
//    모델은 `provider/id` 이며, 이미 붙은 접두사는 중복하지 않는다. 왼쪽에서 다른
//    프로바이더를 고르면 칸은 그 프로바이더 몫으로 비우고, 지금 모델의 프로바이더로
//    돌아오면 그 커스텀 id 를 다시 채운다(목록의 모델이면 빈 칸 그대로다). 시트 헤드의
//    `+ Add Provider` 는 `#provider-add-form` 을 펼쳐 프로바이더·키를
//    `PUT /settings/providers/:id` 로 저장하고, 설정 안내의 링크는 시트를 그 폼과
//    함께 연다. 시트는 배경·닫기 버튼·Escape 로 닫힌다.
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

/** What the page's `confirm()` answers, and every question it was asked. */
let confirmAnswer = true;
const confirmCalls = [];
const confirmMock = (text) => {
	confirmCalls.push(String(text));
	return confirmAnswer;
};

const window = {
	matchMedia: () => ({ matches: false, addEventListener() {} }),
	addEventListener() {},
	confirm: confirmMock,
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
	// A tool result pi stores with the turn: re-reading the conversation must
	// not draw it as a turn of its own.
	{ id: "h-2t", role: "tool", content: "예전 도구 결과", toolCallId: "call-1" },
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
const providerSaves = [];
const modelsSaved = [];
/** When true, `GET /models` answers an agent with no provider switched on. */
let noModels = false;
/** Providers the fake server has switched off since its last `/models`. */
const offProviders = new Set();
/** Models a provider added through the sheet brings, on top of `modelsReply`. */
let extraModels = [];
/** What `GET /models` answers: models of four providers, so the sheet's left column has four rows. */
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
		return Promise.resolve(
			json({
				default: modelsReply.default,
				models: [...modelsReply.models, ...extraModels].filter((model) => !offProviders.has(model.provider))
			})
		);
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
	if (url.startsWith("/settings/providers/") && options.method === "PUT") {
		const id = decodeURIComponent(url.slice("/settings/providers/".length));
		const body = JSON.parse(options.body);
		providerSaves.push({ id, body });
		if (body.enabled === false) offProviders.add(id);
		if (body.enabled === true) {
			offProviders.delete(id);
			// A keyed provider only runs once a key is saved; Workers AI needs none.
			const keyed = id !== "cloudflare-workers-ai";
			const hasKey = typeof body.apiKey === "string" && body.apiKey !== "";
			const known = [...modelsReply.models, ...extraModels].some((model) => model.provider === id);
			if (!known && (!keyed || hasKey)) extraModels.push({ id: `${id}-1`, label: `${id} model`, provider: id });
		}
		return Promise.resolve(json({ providers: [], defaultModel: modelsReply.default, models: [] }));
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

// ── 에이전트 이름: 배포 설정의 이름을 UpperCamelCase 로 보여 준다 ──────────
/** The title, the header and the message placeholder a page was built with. */
const named = (agentName) => {
	const markup = page(agentName);
	const between = (start, end) => markup.slice(markup.indexOf(start) + start.length, markup.indexOf(end));
	return {
		title: between("<title>", "</title>"),
		h1: between("<h1>", "</h1>"),
		placeholder: /placeholder="([^"]*)"/.exec(markup)?.[1]
	};
};
check(
	"이름 assist 는 Assist 로 보인다",
	named("assist").title === "Assist" && named("assist").h1 === "Assist" && named("assist").placeholder === "Message Assist",
	JSON.stringify(named("assist"))
);
check(
	"이름 my-agent 는 MyAgent 로 보인다",
	named("my-agent").h1 === "MyAgent" && named("my-agent").title === "MyAgent",
	JSON.stringify(named("my-agent"))
);
check(
	"이름 my_agent 도 MyAgent, 이미 대문자가 있는 ownAgent 는 OwnAgent 그대로다",
	named("my_agent").h1 === "MyAgent" && named("ownAgent").h1 === "OwnAgent",
	JSON.stringify({ snake: named("my_agent"), camel: named("ownAgent") })
);
check("이름이 비면 OwnAgent", named("").title === "OwnAgent" && named("  ").h1 === "OwnAgent", JSON.stringify(named("")));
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
const sheetHtml = html.slice(html.indexOf('<div id="model-sheet"'), html.indexOf('</div>\n<div id="auth"'));
check(
	"헤더와 사이드바에서 Settings 버튼을 없앤다",
	!/id="settings-gear"/.test(html) && !/id="settings-open"/.test(html) && !/id="settings-sheet"/.test(html),
	headerHtml
);
check(
	"모델 시트는 480px 안팎의 담담한 카드다",
	/\.model-card\{max-width:480px\}/.test(html) && /<div class="card mcp-card model-card">/.test(sheetHtml),
	sheetHtml.slice(0, 300)
);
check(
	"모델 시트 헤드에 + Add Provider 와 닫기가 있고, 프로바이더 선택 셀렉트는 없다",
	!/<select id="provider"/.test(html) &&
		/<strong id="model-title">Model<\/strong>[\s\S]{0,300}?<button id="provider-add-open" type="button" class="mcp-addbtn" aria-expanded="false" aria-controls="provider-add-form">\+ Add Provider<\/button>[\s\S]{0,300}?<button id="model-close"/.test(
			sheetHtml
		),
	sheetHtml.slice(0, 700)
);
check(
	"모델 시트는 좌 프로바이더·우 모델의 2단이고, 목록 아래에 Enter model ID 칸 하나가 늘 있다",
	/<div id="model-providers" class="model-providers" role="tablist"/.test(sheetHtml) &&
		/<div id="model-list" class="model-list" role="listbox"/.test(sheetHtml) &&
		/<div id="custom-wrap" class="model-custom-wrap">[\s\S]{0,200}?<input id="custom-model"[\s\S]{0,200}?placeholder="Enter model ID"/.test(sheetHtml) &&
		!/id="custom-toggle"/.test(sheetHtml) &&
		!/id="custom-apply"/.test(sheetHtml) &&
		!/id="custom-box"/.test(sheetHtml),
	sheetHtml
);
check(
	"모델 시트에는 하단 설명 문구가 없다",
	!/A custom id runs on/.test(sheetHtml) && !/<p class="mcp-hint">/.test(sheetHtml),
	sheetHtml.slice(-400)
);
check(
	"커스텀 칸 위에는 구분선이 없다",
	/\.model-custom-wrap\{display:flex;margin-top:auto\}/.test(html) && !/\.model-custom-wrap\{[^}]*border-top/.test(html),
	"커스텀 칸 CSS 가 다르다"
);
check(
	"진행 표시는 CSS 로 점 세 개를 차례로 움직이고, 움직임을 줄이면 멈춘다",
	/\.status \.dot\{[^}]*animation:dots/.test(html) &&
		/\.status \.dot:nth-child\(3\)\{animation-delay:\.32s\}/.test(html) &&
		/@keyframes dots\{/.test(html) &&
		/@media \(prefers-reduced-motion:reduce\)\{\.status \.dot\{animation:none/.test(html) &&
		/\.status:empty\{display:none\}/.test(html),
	"진행 표시 CSS 가 다르다"
);
check(
	"모델 줄은 테두리 없이 선택만 옅게 강조한다",
	/\.model-item\{[^}]*border:0[^}]*background:transparent/.test(html) &&
		/\.model-item\.on\{background:var\(--hover\)/.test(html) &&
		/\.model-item\.on::after\{content:"\\2713"/.test(html),
	"모델 줄 CSS 가 다르다"
);
check(
	"켜진 프로바이더가 없을 때의 안내와 추가 폼이 있다",
	/<div id="model-empty" class="model-empty" hidden>[\s\S]{0,300}?<button id="model-empty-open" type="button" class="mcp-addbtn">\+ Add provider<\/button>/.test(sheetHtml) &&
		/<form id="provider-add-form" class="mcp-add"/.test(sheetHtml),
	sheetHtml
);
check(
	"프로바이더 추가 폼은 5개 프로바이더와 키 칸, Cancel·Save 를 가진다",
	/<select id="add-provider-id" class="mcp-select"><\/select>/.test(sheetHtml) &&
		/<input id="add-provider-key" type="password"/.test(sheetHtml) &&
		/<button id="add-cancel" type="button" class="ghost-btn">Cancel<\/button>[\s\S]{0,200}?<button id="add-save" type="submit" class="primary">Save<\/button>/.test(sheetHtml),
	sheetHtml
);
check(
	"좁은 화면에서는 프로바이더가 위쪽 pill 줄로 접힌다",
	/@media \(max-width:520px\)\{[\s\S]*?\.model-providers\{[^}]*flex-direction:row/.test(html),
	html.slice(html.indexOf("@media (max-width:520px)"), html.indexOf("@media (max-width:520px)") + 400)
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
	confirm: confirmMock,
	console,
});
let threw = null;
// The markup gives the custom field its prompt; the shim does not read
// attributes, so the one the script never writes is seeded here.
element("custom-model").placeholder = "Enter model ID";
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
/** The footer lines (class `meta`) the last live panel drew. */
const metaLines = () => {
	const at = atPanel();
	const parts = [];
	const walk = (node) => {
		if (node.className === "meta" && node.text) parts.push(node.text);
		for (const child of node.children) walk(child);
	};
	if (at >= 0) walk(column.children[at]);
	return parts;
};
/** The summary line of every tool box the last live panel drew. */
const toolSummaries = () => {
	const at = atPanel();
	const parts = [];
	const walk = (node) => {
		if (node.className === "tool" && node.children[0]) parts.push(node.children[0].text);
		for (const child of node.children) walk(child);
	};
	if (at >= 0) walk(column.children[at]);
	return parts;
};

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
/** Every turn the column holds, by its class. */
const turns = () => column.children.filter((node) => node.className.startsWith("turn ")).map((node) => node.className);
check(
	"스냅샷의 tool 메시지는 Tool result 상자로 그리지 않는다",
	!seen().includes("Tool result") && !seen().includes("예전 도구 결과") && !created.some((el) => el.className === "tool"),
	drawn().join(" | ")
);
check(
	"다시 그린 대화에는 user 턴과 assistant 답만 있다",
	turns().length === 6 && turns().every((name) => name === "turn user" || name === "turn ai"),
	JSON.stringify(turns())
);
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

live.push({ type: "RUN_FINISHED", threadId: "7", runId: "r-1", usage: { input: 12, output: 34 }, outcome: { type: "success" } });
await flush();
check("RUN_FINISHED 뒤에는 실행 중이 아니다 (버튼이 Send)", element("send").getAttribute("aria-label") === "Send", element("send").getAttribute("aria-label"));
check(
	"RUN_FINISHED 는 in · out 과 함께 턴 소요 시간을 남긴다",
	metaLines().some((text) => /^in 12 · out 34 · \d+\.\ds$/.test(text)),
	JSON.stringify(metaLines())
);

// ── 도구 호출과 결과: 결과 요약 줄에 도구 소요 시간 ──────────────────────────
live.push({ type: "RUN_STARTED", threadId: "7", runId: "r-tool", protocolVersion: "1.0" });
live.push({ type: "TOOL_CALL_START", toolCallId: "call-9", toolCallName: "search" });
live.push({ type: "TOOL_CALL_ARGS", toolCallId: "call-9", delta: "{\"q\":\"수원 날씨\"}" });
live.push({ type: "TOOL_CALL_END", toolCallId: "call-9" });
await flush();
check("도구 호출은 result 전까지 tool calling 이다", toolSummaries().includes("tool calling search"), JSON.stringify(toolSummaries()));
live.push({ type: "TOOL_CALL_RESULT", toolCallId: "call-9", content: "맑음 3도", role: "tool" });
live.push({ type: "TEXT_MESSAGE_START", messageId: "m-tool", role: "assistant" });
live.push({ type: "TEXT_MESSAGE_CONTENT", messageId: "m-tool", delta: "도구로 확인했습니다" });
live.push({ type: "TEXT_MESSAGE_END", messageId: "m-tool" });
live.push({ type: "RUN_FINISHED", threadId: "7", runId: "r-tool", outcome: { type: "success" } });
await flush();
check(
	"도구 결과 요약 줄은 `tool <이름> <시간>` 이다",
	toolSummaries().some((text) => /^tool search \d+\.\ds$/.test(text)),
	JSON.stringify(toolSummaries())
);
check(
	"usage 가 없어도 턴 소요 시간은 남긴다",
	metaLines().length === 1 && /^\d+\.\ds$/.test(metaLines()[0]),
	JSON.stringify(metaLines())
);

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

// ── 서버에 끝낼 턴이 없어 RUN_FINISHED 가 오지 않아도 표시가 사라진다 ──
live.push({ type: "RUN_STARTED", threadId: "7", runId: "r-lost", protocolVersion: "1.0" });
await flush();
const lostTurn = column.children.at(-1);
const lostLine = lostTurn.children.find((child) => child.classList.contains("status"));
const dotsOf = (line) => (line ? line.children.filter((child) => child.classList.contains("dot")) : []);
check("실행 중에는 버튼이 Stop", button.getAttribute("aria-label") === "Stop", button.getAttribute("aria-label"));
check(
	"실행 중에는 글자 없는 점 세 개가 뜬다",
	dotsOf(lostLine).length === 3 && lostLine.classList.contains("busy") && lostLine.textContent === "",
	`${dotsOf(lostLine).length}개: "${lostLine?.textContent}" (${lostLine?.className})`
);
button.dispatch("click");
await flush();
check(
	"Stop 을 눌러도 끝날 때까지 표시는 그대로다",
	dotsOf(lostLine).length === 3 && lostLine.classList.contains("busy") && !seen().includes("Stopping"),
	`${dotsOf(lostLine).length}개: ${drawn().join(" | ")}`
);
await new Promise((resolve) => setTimeout(resolve, 1200));
check(
	"RUN_FINISHED 가 없어도 Stop 에 갇히지 않는다 (버튼이 Send)",
	button.getAttribute("aria-label") === "Send",
	button.getAttribute("aria-label")
);
check("그 턴은 Stopped 로 남는다", seen().includes("Stopped"), drawn().join(" | "));
check(
	"멈춘 턴의 표시는 사라진다",
	dotsOf(lostLine).length === 0 && !lostLine.classList.contains("busy") && lostLine.textContent === "",
	`${dotsOf(lostLine).length}개: "${lostLine?.textContent}" (${lostLine?.className})`
);

// ── 실행 중 표시는 글자 없는 점 세 개 — 생각·도구·답변 아래, 턴의 맨 아래 ──
live.push({ type: "RUN_STARTED", threadId: "7", runId: "r-status", protocolVersion: "1.0" });
live.push({ type: "STEP_STARTED", stepName: "generation" });
await flush();
const statusTurn = column.children.at(-1);
const statusLine = statusTurn.children.find((child) => child.classList.contains("status"));
const statusContent = statusTurn.children.find((child) => child.classList.contains("content"));
const statusDots = () => dotsOf(statusLine);
const busy = () => statusLine.classList.contains("busy");
check(
	"RUN_STARTED·STEP_STARTED 면 점 세 개가 뜬다",
	statusDots().length === 3 && busy(),
	`${statusDots().length}개: ${statusLine?.className}`
);
check(
	"점은 어떤 글자도 그리지 않고 aria-label 로만 진행 중임을 알린다",
	statusLine.textContent === "" &&
		drawnIn(statusLine).length === 0 &&
		statusLine.getAttribute("role") === "status" &&
		statusLine.getAttribute("aria-label") === "Working",
	`"${statusLine?.textContent}": ${JSON.stringify(statusLine?.attributes)}`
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
live.push({ type: "REASONING_START", messageId: "rs-1" });
live.push({ type: "REASONING_MESSAGE_CONTENT", messageId: "rs-1", delta: "상태 줄 시험 생각" });
live.push({ type: "REASONING_MESSAGE_END", messageId: "rs-1" });
await flush();
check("생각을 그리는 동안에도 점은 그대로다", statusDots().length === 3 && busy(), statusLine?.className);
// generation 단계가 끝나고 도구 단계가 시작되어도 점은 이어진다.
live.push({ type: "STEP_FINISHED", stepName: "generation" });
live.push({ type: "STEP_STARTED", stepName: "tool:bash" });
live.push({ type: "TOOL_CALL_START", toolCallId: "tc-1", toolCallName: "bash" });
live.push({ type: "TOOL_CALL_ARGS", toolCallId: "tc-1", delta: "{}" });
live.push({ type: "TOOL_CALL_END", toolCallId: "tc-1" });
live.push({ type: "TOOL_CALL_RESULT", toolCallId: "tc-1", content: "도구 결과" });
await flush();
check(
	"도구 단계도 이름 없이 점만 보여 준다",
	statusDots().length === 3 && busy() && statusLine.textContent === "",
	`${statusDots().length}개: "${statusLine?.textContent}"`
);
live.push({ type: "TEXT_MESSAGE_START", messageId: "m-status", role: "assistant" });
await flush();
check(
	"답변이 시작되면 점이 사라진다",
	statusDots().length === 0 && !busy() && statusLine.textContent === "",
	`${statusDots().length}개: ${statusLine?.className}`
);
live.push({ type: "TEXT_MESSAGE_CONTENT", messageId: "m-status", delta: "맨 아래 답" });
await flush();
check("답변이 흐르는 동안에도 점은 없다", statusDots().length === 0 && !busy(), statusLine?.className);
// 같은 턴에서 다음 도구 단계가 이어지면 점이 다시 뜬다.
live.push({ type: "STEP_STARTED", stepName: "tool:read" });
await flush();
check(
	"같은 턴의 다음 단계에서 점이 다시 뜬다",
	statusDots().length === 3 && busy() && statusLine.textContent === "",
	`${statusDots().length}개: ${statusLine?.className}`
);
live.push({ type: "TEXT_MESSAGE_CHUNK", messageId: "m-status", delta: " — 이어짐" });
await flush();
check("TEXT_MESSAGE_CHUNK 로 답이 이어져도 점은 없다", statusDots().length === 0 && !busy(), statusLine?.className);
live.push({ type: "STEP_STARTED", stepName: "generation" });
await flush();
check("다음 generation 단계에서도 점이 다시 뜬다", statusDots().length === 3 && busy(), statusLine?.className);
const statusText = drawnIn(statusContent).join("\u0000");
check(
	"생각·도구·답변은 content 안에 그 순서로 쌓이고 상태 줄은 그 밖에 있다",
	statusText.indexOf("상태 줄 시험 생각") >= 0 &&
		statusText.indexOf("상태 줄 시험 생각") < statusText.indexOf("tool bash") &&
		statusText.indexOf("tool bash") < statusText.indexOf("맨 아래 답") &&
		!statusText.includes("Working") &&
		!statusText.includes("Running"),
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
	"턴이 끝나면 점이 사라지고 줄은 그 자리에 남는다",
	statusDots().length === 0 && !busy() && statusLine.textContent === "" && statusTurn.children.at(-1) === statusLine,
	`${statusDots().length}개: ${statusTurn.children.map((child) => child.className).join(",")}`
);
check(
	"끝난 턴에는 답이 남고 상태 줄만 빈다",
	drawnIn(statusTurn).join("\u0000").includes("맨 아래 답") &&
		statusLine.textContent === "" &&
		statusTurn.children.at(-1) === statusLine,
	drawnIn(statusTurn).join(" | ")
);
check("화면 어디에도 Working·Running 같은 진행 낱말이 없다", !seen().includes("Working") && !seen().includes("Running"), drawn().join(" | "));

// ── RUN_ERROR 도 점을 거둔다 ──────────────────────────────
live.push({ type: "RUN_STARTED", threadId: "7", runId: "r-error", protocolVersion: "1.0" });
live.push({ type: "STEP_STARTED", stepName: "generation" });
await flush();
const errorTurn = column.children.at(-1);
const errorLine = errorTurn.children.find((child) => child.classList.contains("status"));
check("오류 전에도 점이 떠 있다", dotsOf(errorLine).length === 3 && errorLine.classList.contains("busy"), errorLine?.className);
live.push({ type: "RUN_ERROR", message: "모델 호출 실패" });
await flush();
check(
	"RUN_ERROR 면 점을 거두고 오류만 남긴다",
	dotsOf(errorLine).length === 0 && !errorLine.classList.contains("busy") && seen().includes("모델 호출 실패"),
	`${dotsOf(errorLine).length}개: ${drawn().join(" | ")}`
);

// ── 모델 시트: 헤더 버튼 하나, 좌 프로바이더 · 우 모델, 접힌 커스텀 ─────────
const modelBtn = element("model-btn");
const modelLabel = element("model-label");
const modelSheet = element("model-sheet");
const modelProviders = element("model-providers");
const modelList = element("model-list");
const customWrap = element("custom-wrap");
const customField = element("custom-model");
const modelEmpty = element("model-empty");
const modelEmptyOpen = element("model-empty-open");
const providerAddOpen = element("provider-add-open");
const providerAddForm = element("provider-add-form");
const addProviderId = element("add-provider-id");
const addKeyRow = element("add-key-row");
const addProviderKey = element("add-provider-key");
const addNoKey = element("add-no-key");
const addCancel = element("add-cancel");
const modelMsg = element("model-msg");
const setupOpen = element("setup-open");
const setupHint = element("setup-hint");
const sheetOpen = () => modelSheet.classList.contains("on");
const addFormOpen = () => providerAddForm.classList.contains("on");
/** The left column's provider ids, in order. */
const providerRows = () => modelProviders.children.map((row) => row.dataset.provider);
const providerRow = (id) => modelProviders.children.find((row) => row.dataset.provider === id);
const providerPick = (id) => providerRow(id)?.children[0];
const providerOffButton = (id) => providerRow(id)?.children[1];
/** The model rows the sheet lists, by id, in order. */
const modelRows = () => modelList.children.map((row) => row.dataset.id);
const rowOf = (id) => modelList.children.find((row) => row.dataset.id === id);
const addOptions = () => addProviderId.children.map((option) => option.value);
const addOptionLabels = () => addProviderId.children.map((option) => option.textContent);

await context.loadModels();
await flush();

// ── 처음 상태: 기본 모델과 그 프로바이더 ──────────────────────────────────
check(
	"왼쪽 열은 켜진 프로바이더를 텍스트 줄로 그린다",
	providerRows().join(",") === "google,cloudflare-workers-ai,openai,openrouter",
	providerRows().join(",")
);
check(
	"프로바이더 줄은 사람이 읽는 이름을 쓴다",
	providerRow("google")?.children[0]?.textContent === "Google" &&
		providerRow("cloudflare-workers-ai")?.children[0]?.textContent === "Workers AI",
	JSON.stringify(providerRows().map((id) => providerRow(id)?.children[0]?.textContent))
);
check(
	"지금 모델의 프로바이더가 선택되어 있다",
	providerRow("google")?.classList.contains("on") === true &&
		providerRow("google")?.children[0]?.getAttribute("aria-selected") === "true" &&
		providerRow("openai")?.classList.contains("on") === false,
	JSON.stringify(modelProviders.children.map((row) => row.className))
);
check(
	"처음에는 기본 모델을 버튼에 쓰고 그 프로바이더의 모델을 오른쪽에 그린다",
	context.selectedModel() === "m1" && modelLabel.textContent === "Model 1" && modelRows().join(",") === "m1,m2",
	JSON.stringify({ model: context.selectedModel(), label: modelLabel.textContent, rows: modelRows() })
);
check(
	"오른쪽 모델 줄은 클릭 가능한 버튼이고 고른 모델만 표시된다",
	modelList.children.every((row) => row.tagName === "BUTTON") &&
		rowOf("m1")?.classList.contains("on") === true && rowOf("m1")?.getAttribute("aria-selected") === "true" &&
		rowOf("m2")?.classList.contains("on") === false,
	JSON.stringify(modelList.children.map((row) => row.className))
);
check("다른 프로바이더의 모델은 오른쪽에 섞이지 않는다", !modelRows().includes("w1") && !modelRows().includes("o1"), modelRows().join(","));

// ── 열기 · 닫기: 버튼, 배경, 닫기 버튼, Escape ───────────────────────────
check("열기 전에는 시트가 닫혀 있다", !sheetOpen());
modelBtn.dispatch("click");
await flush();
check("모델 버튼을 누르면 시트가 열린다", sheetOpen(), modelSheet.className);
check("시트를 열면 추가 폼은 접혀 있다", !addFormOpen());
check(
	"시트를 열면 칸은 목록 아래에 Enter model ID 안내로 보인다",
	customWrap.hidden === false && customField.placeholder === "Enter model ID",
	JSON.stringify({ hidden: customWrap.hidden, placeholder: customField.placeholder })
);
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
document.dispatch("keydown", { key: "Escape", preventDefault() {} });
await flush();
check("Escape 는 시트를 닫는다", !sheetOpen(), modelSheet.className);
check("쓰다 만 커스텀 id 는 시트를 닫으면 버려진다", customField.value === "", JSON.stringify(customField.value));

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

// ── 왼쪽에서 프로바이더를 고르면 오른쪽만 다시 채운다 ────────────────────
modelBtn.dispatch("click");
await flush();
const savedAtSwitch = modelsSaved.length;
providerPick("openai").dispatch("click");
await flush();
check("프로바이더를 고르면 그 프로바이더의 모델로 목록을 다시 채운다", modelRows().join(",") === "o1,o4-mini", modelRows().join(","));
check(
	"프로바이더를 고르면 그 줄만 선택으로 표시한다",
	providerRow("openai")?.classList.contains("on") === true && providerRow("google")?.classList.contains("on") === false,
	JSON.stringify(modelProviders.children.map((row) => row.className))
);
check(
	"프로바이더를 고르는 것만으로는 모델·기본 모델을 바꾸지 않는다",
	context.selectedModel() === "m2" && modelLabel.textContent === "Model 2" && modelsSaved.length === savedAtSwitch,
	JSON.stringify({ model: context.selectedModel(), label: modelLabel.textContent, saves: modelsSaved.length })
);
check("고른 프로바이더의 모델 중 지금 모델은 없으므로 어느 줄도 선택이 아니다", modelList.children.every((row) => !row.classList.contains("on")));
providerPick("google").dispatch("click");
await flush();
check(
	"목록에 있는 모델의 프로바이더로 돌아오면 커스텀 칸은 빈 칸 그대로다",
	customField.value === "" && modelRows().join(",") === "m1,m2",
	JSON.stringify({ provider: context.activeProvider, value: customField.value })
);
providerPick("openai").dispatch("click");
await flush();
rowOf("o1").dispatch("click");
await flush();
check("다른 프로바이더의 모델을 고르면 그 모델로 적용·저장하고 닫는다", context.selectedModel() === "o1" && modelsSaved.at(-1) === "o1" && !sheetOpen(), JSON.stringify({ model: context.selectedModel(), saved: modelsSaved.at(-1) }));

// ── 커스텀 모델: 목록 아래 칸에 id 를 넣고 Enter 로 적용한다 ──────────────
modelBtn.dispatch("click");
await flush();
check("목록의 모델로 열면 커스텀 칸은 비어 있다", customField.value === "", JSON.stringify(customField.value));
const enterPrevented = [];
customField.value = "gpt-6-luna";
customField.dispatch("keydown", { key: "Enter", preventDefault: () => enterPrevented.push("prevented") });
await flush();
check("커스텀 id 에는 그 프로바이더를 붙여 쓴다", context.selectedModel() === "openai/gpt-6-luna", context.selectedModel());
check("Enter 로 적용할 때 기본 동작을 막는다", enterPrevented.length === 1, JSON.stringify(enterPrevented));
check("커스텀 모델의 버튼 라벨은 접두사를 뺀 순수 id 다", modelLabel.textContent === "gpt-6-luna", modelLabel.textContent);
check("커스텀 모델도 기본 모델로 저장한다", modelsSaved.at(-1) === "openai/gpt-6-luna", JSON.stringify(modelsSaved));
check("Enter 로 적용하면 시트가 닫힌다", !sheetOpen(), modelSheet.className);
check("커스텀 id 는 칸에 접두사 없이 남는다", customField.value === "gpt-6-luna", JSON.stringify(customField.value));
check("커스텀 모델을 쓰면 목록의 어떤 줄도 선택으로 남지 않는다", modelList.children.every((row) => !row.classList.contains("on")));
modelBtn.dispatch("click");
await flush();
check(
	"커스텀 모델이 선택된 상태로 열면 칸에 순수 id 가 들어 있다",
	customWrap.hidden === false && customField.value === "gpt-6-luna",
	JSON.stringify({ shown: !customWrap.hidden, value: customField.value })
);
customField.value = "openai/gpt-6-luna";
customField.dispatch("keydown", { key: "Enter", preventDefault() {} });
await flush();
check(
	"이미 붙은 접두사는 중복되지 않는다",
	context.selectedModel() === "openai/gpt-6-luna" && !modelsSaved.includes("openai/openai/gpt-6-luna"),
	JSON.stringify(modelsSaved.slice(-3))
);
modelBtn.dispatch("click");
await flush();
customField.value = "gpt-6-luna-v2";
customField.dispatch("keydown", { key: "Enter", preventDefault() {} });
await flush();
check(
	"칸에서 Enter 를 누르면 곧바로 적용·저장하고 시트를 닫는다",
	context.selectedModel() === "openai/gpt-6-luna-v2" && modelsSaved.at(-1) === "openai/gpt-6-luna-v2" && !sheetOpen(),
	JSON.stringify({ model: context.selectedModel(), saved: modelsSaved.at(-1), open: sheetOpen() })
);
modelBtn.dispatch("click");
await flush();
customField.value = "";
customField.dispatch("keydown", { key: "Enter", preventDefault() {} });
await flush();
check(
	"빈 커스텀 칸에서 Enter 로는 아무것도 바꾸지 않는다",
	context.selectedModel() === "openai/gpt-6-luna-v2" && sheetOpen(),
	JSON.stringify({ model: context.selectedModel(), open: sheetOpen() })
);
element("model-close").dispatch("click");
await flush();

// ── 칸의 안내는 프로바이더와 무관하게 Enter model ID ──────────────────────
modelBtn.dispatch("click");
await flush();
providerPick("cloudflare-workers-ai").dispatch("click");
await flush();
check("프로바이더를 골라도 칸의 안내는 Enter model ID 그대로다", customField.placeholder === "Enter model ID", customField.placeholder);
check("Workers AI 의 목록은 자기 모델만", modelRows().join(",") === "w1", modelRows().join(","));
customField.value = "@cf/meta/llama-9";
customField.dispatch("keydown", { key: "Enter", preventDefault() {} });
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
modelBtn.dispatch("click");
await flush();
providerPick("openrouter").dispatch("click");
await flush();
check("OpenRouter 에서도 칸의 안내는 Enter model ID 그대로다", customField.placeholder === "Enter model ID", customField.placeholder);
customField.value = "anthropic/claude-sonnet-5.5";
customField.dispatch("keydown", { key: "Enter", preventDefault() {} });
await flush();
check(
	"OpenRouter 의 vendor/model id 에도 openrouter/ 를 붙인다",
	modelsSaved.at(-1) === "openrouter/anthropic/claude-sonnet-5.5" && modelLabel.textContent === "anthropic/claude-sonnet-5.5",
	JSON.stringify({ saved: modelsSaved.at(-1), label: modelLabel.textContent })
);

// ── 프로바이더를 바꾸면 커스텀 칸은 그 프로바이더 몫으로 비운다 ──────────
modelBtn.dispatch("click");
await flush();
check(
	"커스텀 모델로 시트를 열면 칸에 그 id 가 있다",
	customField.value === "anthropic/claude-sonnet-5.5",
	JSON.stringify(customField.value)
);
providerPick("google").dispatch("click");
await flush();
check(
	"다른 프로바이더를 고르면 커스텀 칸은 이전 프로바이더의 id 를 남기지 않고 비워진다",
	customField.value === "",
	JSON.stringify({ provider: context.activeProvider, value: customField.value })
);
check(
	"프로바이더를 바꾸는 것만으로는 모델·기본 모델을 바꾸지 않는다",
	context.selectedModel() === "openrouter/anthropic/claude-sonnet-5.5" &&
		modelLabel.textContent === "anthropic/claude-sonnet-5.5",
	JSON.stringify({ model: context.selectedModel(), label: modelLabel.textContent })
);
const savedAtCustomSwitch = modelsSaved.length;
providerPick("openrouter").dispatch("click");
await flush();
check(
	"커스텀 모델의 프로바이더로 돌아오면 커스텀 칸에 그 id 가 다시 채워진다",
	customField.value === "anthropic/claude-sonnet-5.5" &&
		providerRow("openrouter")?.classList.contains("on") === true,
	JSON.stringify({ provider: context.activeProvider, value: customField.value })
);
check(
	"프로바이더를 돌아와도 모델·기본 모델은 그대로다",
	context.selectedModel() === "openrouter/anthropic/claude-sonnet-5.5" &&
		modelLabel.textContent === "anthropic/claude-sonnet-5.5" &&
		modelsSaved.length === savedAtCustomSwitch,
	JSON.stringify({ model: context.selectedModel(), saves: modelsSaved.length })
);
element("model-close").dispatch("click");
await flush();
check(
	"시트를 닫으면 칸은 지금 모델의 id 로 돌아온다",
	customField.value === "anthropic/claude-sonnet-5.5",
	JSON.stringify(customField.value)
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
check("모델 목록은 최대 5개만 그린다", modelRows().join(",") === "g1,g2,g3,g4,g5", modelRows().join(","));
check("custom: true 항목은 목록에 넣지 않는다", !modelRows().includes("x1"), modelRows().join(","));
check("custom: true 만 있는 프로바이더는 왼쪽 열에 나오지 않는다", providerRows().join(",") === "google", providerRows().join(","));

// ── 복원: 목록에 없는 커스텀 기본 모델은 그 프로바이더와 커스텀 칸으로 ───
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
	context.activeProvider === "openai" && context.selectedModel() === "openai/gpt-6-luna",
	JSON.stringify({ provider: context.activeProvider, model: context.selectedModel() })
);
check("복원한 커스텀 id 는 접두사를 뺀 순수 id 로 칸에 있다", customField.value === "gpt-6-luna", JSON.stringify(customField.value));
check("복원한 커스텀 모델도 버튼 라벨에 순수 id 로 쓰인다", modelLabel.textContent === "gpt-6-luna", modelLabel.textContent);
check("복원한 프로바이더의 큐레이션 모델만 목록에 있다", modelRows().join(",") === "o1", modelRows().join(","));
check("복원은 저장을 일으키지 않는다", modelsSaved.at(-1) === "openrouter/anthropic/claude-sonnet-5.5", JSON.stringify(modelsSaved.slice(-2)));
modelBtn.dispatch("click");
await flush();
check("복원한 커스텀 모델로 시트를 열면 칸에 순수 id 가 있다", customWrap.hidden === false && customField.value === "gpt-6-luna", JSON.stringify({ shown: !customWrap.hidden, value: customField.value }));
element("model-close").dispatch("click");
await flush();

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
	context.activeProvider === "openai" && customField.value === "gpt-6-luna" && modelLabel.textContent === "gpt-6-luna",
	JSON.stringify({ provider: context.activeProvider, custom: customField.value, label: modelLabel.textContent })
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
	context.activeProvider === "cloudflare-workers-ai" && context.selectedModel() === "w1" && modelLabel.textContent === "Llama",
	JSON.stringify({ provider: context.activeProvider, model: context.selectedModel(), label: modelLabel.textContent })
);
check("목록의 모델을 복원하면 커스텀 칸은 빈다", customField.value === "", JSON.stringify(customField.value));

// ── setModel(id): 대화 모델·기본 모델·직전 선택이 모두 이 한 곳으로 ──────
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
	context.activeProvider === "cloudflare-workers-ai" && customField.value === "@cf/meta/llama-9" && modelLabel.textContent === "@cf/meta/llama-9",
	JSON.stringify({ provider: context.activeProvider, custom: customField.value, label: modelLabel.textContent })
);
context.setModel("x-ai/grok-4.7");
await flush();
check(
	"provider 접두사가 없는 vendor/model id 는 OpenRouter 의 커스텀으로 복원한다",
	context.activeProvider === "openrouter" && customField.value === "x-ai/grok-4.7" && modelLabel.textContent === "x-ai/grok-4.7",
	JSON.stringify({ provider: context.activeProvider, custom: customField.value })
);
context.setModel("openrouter/x-ai/grok-4.7");
await flush();
check(
	"openrouter/ 접두사가 붙은 id 는 접두사를 떼어 칸에 넣는다",
	context.activeProvider === "openrouter" && customField.value === "x-ai/grok-4.7",
	JSON.stringify(customField.value)
);
await send("벤더 모델로");
check(
	"복원한 커스텀 id 도 실행에 그대로 실린다",
	runs.at(-1)?.forwardedProps?.model === "openrouter/x-ai/grok-4.7",
	JSON.stringify(runs.at(-1)?.forwardedProps)
);

// 프로바이더가 꺼져 있으면 그 커스텀 id 는 칸에 남지 않는다.
context.setModel("openai/gpt-6-luna");
modelsReply = {
	default: "m1",
	models: [{ id: "m1", label: "Model 1", provider: "google" }]
};
await context.loadModels();
await flush();
check("꺼진 프로바이더의 커스텀 id 는 커스텀 칸에 남지 않는다", customField.value === "", JSON.stringify(customField.value));
check(
	"그때는 켜져 있는 첫 프로바이더의 기본 모델로 정리한다",
	context.activeProvider === "google" && context.selectedModel() === "m1" && modelLabel.textContent === "Model 1",
	JSON.stringify({ provider: context.activeProvider, model: context.selectedModel() })
);

// ── 프로바이더가 모두 꺼진 뒤 ─────────────────────────────────────────────
noModels = true;
await context.loadModels();
await flush();
check("모델이 하나도 없으면 버튼이 No model 이라고 한다", modelLabel.textContent === "No model", modelLabel.textContent);
check("모델이 하나도 없으면 왼쪽 열도 비운다", modelProviders.children.length === 0, `${modelProviders.children.length}개`);
check("모델이 하나도 없으면 모델 목록을 비운다", modelList.children.length === 0 && modelList.hidden === true, `${modelList.children.length}개`);
check("모델이 하나도 없으면 커스텀 칸도 비운다", customField.value === "", JSON.stringify(customField.value));
check("모델이 하나도 없으면 시트에 그 사실과 추가 버튼을 보여 준다", modelEmpty.hidden === false);
check("모델이 하나도 없으면 설정 안내만 보여 준다", setupHint.hidden === false);
check("모델이 하나도 없으면 보낼 모델이 없다", context.selectedModel() === "", JSON.stringify(context.selectedModel()));
await send("모델 없이");
check(
	"모델이 하나도 없으면 실행에 forwardedProps 를 싣지 않는다",
	runs.at(-1) && runs.at(-1).forwardedProps === undefined,
	JSON.stringify(runs.at(-1) && runs.at(-1).forwardedProps)
);
modelBtn.dispatch("click");
await flush();
check("모델이 하나도 없어도 버튼은 시트를 열어 길을 보여 준다", sheetOpen() && modelEmpty.hidden === false, modelSheet.className);
modelEmptyOpen.dispatch("click");
await flush();
check("빈 시트의 + Add provider 는 추가 폼을 펼친다", addFormOpen() && !addKeyRow.hidden, JSON.stringify({ open: addFormOpen() }));
element("model-close").dispatch("click");
await flush();

// ── 시트 안의 프로바이더 추가 폼 ─────────────────────────────────────────
noModels = false;
modelsReply = {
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
extraModels = [];
offProviders.clear();
context.currentModel = "";
await context.loadModels();
await flush();
modelBtn.dispatch("click");
await flush();
check("+ Add Provider 를 누르면 시트 본문에 폼이 펼쳐진다", !addFormOpen());
providerAddOpen.dispatch("click");
check("+ Add Provider 는 폼을 펼치고 aria-expanded 를 바꾼다", addFormOpen() && providerAddOpen.getAttribute("aria-expanded") === "true");
check("폼은 다섯 프로바이더를 순서대로 담고, 아직 꺼진 첫 프로바이더를 고른다", addOptions().join(",") === "google,anthropic,openai,cloudflare-workers-ai,openrouter" && addProviderId.value === "anthropic", JSON.stringify({ options: addOptions(), chosen: addProviderId.value }));
check("프로바이더 라벨은 사람이 읽는 이름이다", addOptionLabels().join(",") === "Google,Anthropic,OpenAI,Cloudflare Workers AI,OpenRouter", addOptionLabels().join(","));
check("키가 필요한 프로바이더는 키 칸을 보여 준다", addKeyRow.hidden === false && addNoKey.hidden === true);
addProviderId.value = "cloudflare-workers-ai";
addProviderId.dispatch("change");
check("Workers AI 를 고르면 키 칸을 숨기고 무키 안내를 보여 준다", addKeyRow.hidden === true && addNoKey.hidden === false && addProviderKey.disabled === true);
addProviderId.value = "anthropic";
addProviderId.dispatch("change");
check("다른 프로바이더를 고르면 키 칸이 돌아온다", addKeyRow.hidden === false && addNoKey.hidden === true && addProviderKey.disabled === false);
providerAddForm.dispatch("submit", { preventDefault() {} });
await flush();
check(
	"키 없이 Save 하면 키 없이 켜 보고, 안 되면 키를 요구한다",
	providerSaves.at(-1)?.id === "anthropic" && providerSaves.at(-1)?.body.enabled === true && providerSaves.at(-1)?.body.apiKey === undefined &&
		addFormOpen() && modelMsg.textContent.includes("API key"),
	JSON.stringify({ save: providerSaves.at(-1), open: addFormOpen(), msg: modelMsg.textContent })
);
addProviderKey.value = "sk-ant-test";
providerAddForm.dispatch("submit", { preventDefault() {} });
await flush();
check(
	"Save 는 PUT /settings/providers/:id 로 프로바이더와 키를 켠다",
	providerSaves.at(-1)?.id === "anthropic" &&
		providerSaves.at(-1)?.body.enabled === true &&
		providerSaves.at(-1)?.body.apiKey === "sk-ant-test",
	JSON.stringify(providerSaves.at(-1))
);
check("저장하면 폼을 닫고 키를 비운다", !addFormOpen() && addProviderKey.value === "", JSON.stringify({ open: addFormOpen(), key: addProviderKey.value }));
check(
	"저장한 프로바이더를 왼쪽 열에서 골라 보여 준다",
	providerRows().includes("anthropic") && context.activeProvider === "anthropic" && providerRow("anthropic")?.classList.contains("on") === true,
	JSON.stringify({ rows: providerRows(), active: context.activeProvider })
);
check("그 프로바이더의 모델이 오른쪽에 있다", modelRows().join(",") === "anthropic-1", modelRows().join(","));
check("프로바이더를 더해도 지금 모델은 그대로다", context.selectedModel() === "m1" && modelLabel.textContent === "Model 1", JSON.stringify({ model: context.selectedModel(), label: modelLabel.textContent }));

// ── 왼쪽 줄의 × 는 확인창을 거쳐 프로바이더를 끈다 ──────────────────────
const activeBeforeOff = context.activeProvider;
const offsBefore = providerSaves.length;
const confirmsBefore = confirmCalls.length;
confirmAnswer = false;
providerOffButton("openrouter").dispatch("click", { stopPropagation() {} });
await flush();
check("× 는 그 프로바이더를 끄기 전에 확인창을 띄운다", confirmCalls.length === confirmsBefore + 1 && confirmCalls.at(-1) === "Disable OpenRouter?", JSON.stringify(confirmCalls.at(-1)));
check(
	"확인창에서 취소하면 아무것도 보내지 않고 프로바이더도 남긴다",
	providerSaves.length === offsBefore && providerRows().includes("openrouter"),
	JSON.stringify({ saves: providerSaves.length, rows: providerRows() })
);
confirmAnswer = true;
providerOffButton("openrouter").dispatch("click", { stopPropagation() {} });
await flush();
check(
	"확인창에서 확인하면 PUT 으로 그 프로바이더를 끈다",
	providerSaves.at(-1)?.id === "openrouter" && providerSaves.at(-1)?.body.enabled === false,
	JSON.stringify(providerSaves.at(-1))
);
check("× 는 그 줄 선택을 바꾸지 않는다 (stopPropagation)", context.activeProvider === activeBeforeOff, JSON.stringify({ before: activeBeforeOff, after: context.activeProvider }));
check("끈 프로바이더는 왼쪽 열에서 사라진다", !providerRows().includes("openrouter"), providerRows().join(","));
check("끈 프로바이더의 모델도 오른쪽 목록에서 사라진다", !modelRows().includes("or1"), modelRows().join(","));
addCancel.dispatch("click");
check("Cancel 은 폼을 접는다", !addFormOpen());

// ── 설정 안내의 링크는 시트와 추가 폼을 함께 연다 ────────────────────────
element("model-close").dispatch("click");
await flush();
setupOpen.dispatch("click");
await flush();
check("설정 안내의 링크는 모델 시트를 추가 폼과 함께 연다", sheetOpen() && addFormOpen(), JSON.stringify({ sheet: sheetOpen(), form: addFormOpen() }));

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
