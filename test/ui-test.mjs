#!/usr/bin/env node
// 웹 UI 시험:
//   node test/ui-test.mjs
//  - 페이지의 인라인 스크립트를 작은 DOM shim 위에서 실제로 돌린다.
//  - `POST /run` 의 `messages` 가 방금 보낸 사용자 메시지 1개뿐인지, 대화를
//    불러온 뒤에도(앞선 기록이 여러 개 있어도) 그런지 본다.
//  - 실행이 그 대화(threadId)와 그 대화의 state 로 가는지도 함께 본다.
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
const HISTORY = [
	{ id: "h-1", role: "user", content: "예전 질문 하나" },
	{ id: "h-2", role: "assistant", content: "예전 답 하나" },
	{ id: "h-3", role: "user", content: "예전 질문 둘" },
	{ id: "h-4", role: "assistant", content: "예전 답 둘" },
];
const json = (body, status = 200) => ({ status, ok: status < 400, json: async () => body });
const requests = [];

function fetch(path, options = {}) {
	const url = String(path);
	requests.push(url);
	if (url === "/models") return Promise.resolve(json({ default: "m1", models: [{ id: "m1", label: "Model 1" }] }));
	if (url === "/threads") return Promise.resolve(json({ threads: [{ id: "7", busy: false, lastAnswer: "예전 답 둘" }] }));
	if (url === "/threads/7") return Promise.resolve(json({ id: "7", messages: HISTORY, state: { count: 2 } }));
	if (url === "/run") {
		runs.push(JSON.parse(options.body));
		const reader = {
			read: async () => ({ done: true, value: undefined }),
		};
		return Promise.resolve({ status: 200, ok: true, body: { getReader: () => reader } });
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

async function send(text) {
	input.value = text;
	form.dispatch("submit");
	await flush();
}

// ── 새 대화에서 두 번 ───────────────────────────────────────────────────
await send("첫 번째");
await send("두 번째");
check("두 번 보내면 /run 이 두 번 온다", runs.length === 2, `${runs.length}회: ${requests.join(",")}`);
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

// ── 기록이 있는 대화를 열고 한 번 더 ─────────────────────────────────────
const item = created.filter((el) => el.className.includes("thread-item")).at(-1);
check("사이드바에 대화가 그려진다", Boolean(item), `${created.length}개 요소`);
item?.dispatch("click");
await flush();
check("대화를 열면 기록을 불러온다", requests.includes("/threads/7"), requests.join(","));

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

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
