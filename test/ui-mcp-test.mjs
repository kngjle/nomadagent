/**
 * The Extensions drawer of the built page, run for real: the inline script is
 * pulled out of `page()`, `node --check`-parsed, then executed in a small DOM
 * and fetch stand-in. It renders the list empty and populated, toggles a server
 * and a package extension, folds and unfolds tools, opens and submits
 * `+ Add server`, and deletes a server — the same calls the drawer makes in a
 * browser.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import vm from "node:vm";

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
	passed += ok ? 1 : 0;
	failed += ok ? 0 : 1;
	console.log(`${ok ? "  ok " : "  FAIL"} ${name}${ok || detail === undefined ? "" : ` — ${detail}`}`);
}

/* ── The page and its inline script, through the real module ─────────── */
const bundled = await build({
	entryPoints: ["src/agent/ui.ts"],
	bundle: true,
	write: false,
	format: "esm",
	platform: "neutral",
	logLevel: "silent"
});
const moduleUrl = `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`;
const { page } = await import(moduleUrl);
const html = page("TestAgent");

const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
check("페이지에 인라인 스크립트가 하나 있다", scriptMatch !== null);
const script = scriptMatch ? scriptMatch[1] : "";

const tmp = mkdtempSync(join(tmpdir(), "ownagent-ui-"));
try {
	writeFileSync(join(tmp, "script.js"), script);
	execFileSync(process.execPath, ["--check", join(tmp, "script.js")]);
	check("추출한 스크립트가 node --check 를 통과한다", true);
} catch (error) {
	check("추출한 스크립트가 node --check 를 통과한다", false, error.message);
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

/* ── A DOM small enough for this page ────────────────────────────────── */
let activeElement = null;
class Element {
	constructor(tag) {
		this.tagName = String(tag).toUpperCase();
		this.children = [];
		this.attributes = {};
		this.listeners = {};
		this.style = {};
		this.hidden = false;
		this.disabled = false;
		this.value = "";
		this.open = false;
		this.title = "";
		this.type = "";
		this.scrollTop = 0;
		this.scrollHeight = 0;
		this.parentNode = null;
		this._text = null;
		this._html = "";
		this._classes = new Set();
		const el = this;
		this.classList = {
			add() {
				for (const name of arguments) el._classes.add(name);
			},
			remove() {
				for (const name of arguments) el._classes.delete(name);
			},
			contains(name) {
				return el._classes.has(name);
			},
			toggle(name, force) {
				const want = force === undefined ? !el._classes.has(name) : Boolean(force);
				if (want) el._classes.add(name);
				else el._classes.delete(name);
				return want;
			}
		};
	}
	get className() {
		return [...this._classes].join(" ");
	}
	set className(value) {
		this._classes = new Set(String(value ?? "").split(/\s+/).filter(Boolean));
	}
	get textContent() {
		return (this._text ?? "") + this.children.map((child) => child.textContent).join("");
	}
	set textContent(value) {
		this._text = value === null || value === undefined ? "" : String(value);
		this.children = [];
	}
	get innerHTML() {
		return this._html;
	}
	set innerHTML(value) {
		this._html = String(value);
		this.children = [];
		this._text = null;
	}
	appendChild(child) {
		child.parentNode = this;
		this.children.push(child);
		return child;
	}
	removeChild(child) {
		const index = this.children.indexOf(child);
		if (index >= 0) this.children.splice(index, 1);
		child.parentNode = null;
		return child;
	}
	setAttribute(name, value) {
		this.attributes[name] = String(value);
	}
	getAttribute(name) {
		return name in this.attributes ? this.attributes[name] : null;
	}
	addEventListener(type, handler) {
		(this.listeners[type] ??= []).push(handler);
	}
	dispatchEvent(type, extra) {
		const event = { type, target: this, preventDefault() {}, stopPropagation() {}, ...extra };
		for (const handler of this.listeners[type] ?? []) handler.call(this, event);
		return event;
	}
	focus() {
		activeElement = this;
	}
	closest() {
		return null;
	}
	querySelector() {
		return null;
	}
	select() {}
}

const byId = new Map();
for (const match of html.matchAll(/id="([^"]+)"/g)) byId.set(match[1], new Element("div"));
const body = new Element("body");
const document = {
	body,
	activeElement: null,
	getElementById: (id) => byId.get(id) ?? null,
	createElement: (tag) => new Element(tag),
	addEventListener() {},
	execCommand() {}
};

const store = new Map();
const localStorage = {
	getItem: (key) => (store.has(key) ? store.get(key) : null),
	setItem: (key, value) => store.set(key, String(value)),
	removeItem: (key) => store.delete(key)
};

/* ── The switchboard the page talks to ───────────────────────────────── */
function response(data, status = 200) {
	return {
		ok: status >= 200 && status < 400,
		status,
		json: async () => data
	};
}

let servers = [];
/** Package extensions bundled into the agent; `GET /extensions` puts them first. */
let packages = [];
const tools = [];
const mcpRows = () => servers.map((server) => ({ kind: "mcp", ...server }));
const extensions = () => [...packages, ...mcpRows()];
const calls = [];
let override = null;
let failToggle = null;
const confirmations = [];
let saves = 0;
let nextServerId = 3;
let fail401 = null;

const fetchStub = async (path, options = {}) => {
	const method = options.method ?? "GET";
	const body = options.body ? JSON.parse(options.body) : undefined;
	calls.push({ method, path, body, headers: options.headers ?? {} });
	if (override) {
		const handled = await override(method, path, body).catch(() => null);
		if (handled) return handled;
	}
	if (fail401 === path) {
		fail401 = null;
		return response({ error: "unauthorized" }, 401);
	}
	if (path === "/models" && method === "GET") {
		return response({ models: [{ id: "test-model", label: "Test" }], default: "test-model" });
	}
	if (path === "/threads" && method === "GET") return response({ threads: [] });
	if (path === "/extensions" && method === "GET") return response({ extensions: extensions(), tools });
	const packageToggle = /^\/extensions\/([^/]+)\/toggle$/.exec(path);
	if (packageToggle && method === "POST") {
		packages = packages.map((one) =>
			one.name === decodeURIComponent(packageToggle[1]) ? { ...one, enabled: body.enabled } : one
		);
		return response({ extensions: extensions(), tools });
	}
	if (path === "/mcp" && method === "POST") {
		servers = [
			...servers,
			{
				id: `srv_${nextServerId++}`,
				name: body.name ?? "new-server",
				url: body.url,
				enabled: true,
				status: "connected",
				headers: body.headers ?? {},
				tools: ["ping"]
			}
		];
		return response({ servers, tools: [...tools, "mcp__srv_new__ping"] });
	}
	const toggle = /^\/mcp\/([^/]+)\/toggle$/.exec(path);
	if (toggle && method === "POST") {
		if (failToggle) {
			const failure = failToggle;
			failToggle = null;
			return response({ error: failure }, 400);
		}
		servers = servers.map((server) =>
			server.id === toggle[1] ? { ...server, enabled: body.enabled } : server
		);
		return response({ servers, tools });
	}
	const refresh = /^\/mcp\/([^/]+)\/refresh$/.exec(path);
	if (refresh && method === "POST") return response({ servers, tools });
	const removal = /^\/mcp\/([^/]+)$/.exec(path);
	if (removal && method === "DELETE") {
		servers = servers.filter((server) => server.id !== removal[1]);
		return response({ servers, tools });
	}
	return response({ error: `unexpected ${method} ${path}` }, 500);
};

const context = vm.createContext({
	document,
	window: { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {} },
	localStorage,
	fetch: fetchStub,
	confirm: (message) => {
		confirmations.push(message);
		return true;
	},
	crypto: { randomUUID: () => `id-${saves++}` },
	setTimeout,
	clearTimeout,
	requestAnimationFrame: (callback) => setTimeout(callback, 0),
	cancelAnimationFrame: (id) => clearTimeout(id),
	AbortController,
	TextDecoder,
	console
});

const flush = async () => {
	await new Promise((resolve) => setTimeout(resolve, 0));
	await new Promise((resolve) => setTimeout(resolve, 0));
};

try {
	new vm.Script(script, { filename: "ui-inline.js" });
	check("추출한 스크립트가 문법 검사를 통과한다", true);
} catch (error) {
	check("추출한 스크립트가 문법 검사를 통과한다", false, error.message);
}

vm.runInContext(script, context);
await flush();

/* ── Markup ──────────────────────────────────────────────────────────── */
check("모달에 + Add server 버튼이 있다", html.includes(">+ Add server</button>"));
const formEl = byId.get("ext-form");
check("추가 폼은 처음에 접혀 있다", !formEl.classList.contains("on"));
check("추가 폼 버튼은 aria-expanded=false 로 시작한다", /id="ext-add-open"[^>]*aria-expanded="false"/.test(html));
check("도구 요약 줄은 모달 아래에 없다", !html.includes('id="mcp-tools"') && !html.includes('id="ext-tools"'));
check("인증 방식 선택지가 None / Bearer token / Custom headers 다", html.includes('<option value="none">None</option>') && html.includes('<option value="bearer">Bearer token</option>') && html.includes('<option value="custom">Custom headers</option>'));
check("Headers JSON 입력은 더 이상 없다", !html.includes('id="ext-headers"') && !html.includes("Headers JSON"));
check("인증 안내는 헤더로 설명한다", html.includes("sent as request headers when the agent connects"));

const openButton = byId.get("ext-open");
const list = byId.get("ext-list");
const message = byId.get("ext-msg");
const click = (element) => element.dispatchEvent("click");

function items() {
	return list.children.filter((child) => child.classList.contains("mcp-item"));
}
function item(index) {
	return items()[index];
}
function part(parent, className) {
	return all(parent, className)[0];
}
function all(parent, className, found = []) {
	for (const child of parent.children) {
		if (child.classList.contains(className)) found.push(child);
		all(child, className, found);
	}
	return found;
}

/* ── Empty list ──────────────────────────────────────────────────────── */
click(openButton);
await flush();
check("Extensions 드로어가 열린다", byId.get("ext-sheet").classList.contains("on"));
check("GET /extensions 를 부른다", calls.some((call) => call.method === "GET" && call.path === "/extensions"));
check("확장이 없으면 빈 상태를 보여 준다", list.textContent.includes("No extensions yet"));
check("빈 상태에서도 추가 폼은 접혀 있다", !formEl.classList.contains("on"));

/* ── Populated list ──────────────────────────────────────────────────── */
servers = [
	{
		id: "srv_1",
		name: "deepwiki",
		url: "https://mcp.deepwiki.com/mcp",
		enabled: true,
		status: "connected",
		headers: {},
		tools: ["read_wiki_structure", "ask_question"]
	},
	{
		id: "srv_2",
		name: "broken",
		url: "https://example.com/mcp",
		enabled: false,
		status: "error",
		error: "connect ECONNREFUSED",
		headers: {},
		tools: []
	}
];
context.renderExtensions({ extensions: extensions(), tools: [] });
check("서버마다 카드가 하나씩 생긴다", items().length === 2, String(items().length));

const first = item(0);
check("서버 이름을 보여 준다", part(first, "mcp-name").textContent === "deepwiki");
const statusPill = part(first, "pill");
check("연결 상태를 배지로 보여 준다", statusPill.textContent === "Connected" && statusPill.classList.contains("ok"));
check("URL 은 한 줄 텍스트로 보여 준다", part(first, "mcp-url").textContent === "https://mcp.deepwiki.com/mcp");
check("URL 은 title 에도 담긴다", part(first, "mcp-url").title === "https://mcp.deepwiki.com/mcp");

const switchEl = part(first, "switch");
check("토글은 role=switch 다", switchEl.getAttribute("role") === "switch");
check("켜진 서버는 aria-checked=true", switchEl.getAttribute("aria-checked") === "true");
const extensionsSheet = html.slice(html.indexOf('id="ext-sheet"'), html.indexOf('id="model-sheet"'));
check(
	"옛 체크박스는 더 이상 없다 (확장 목록의 스위치는 체크박스가 아니다)",
	all(list, "checkbox").length === 0 && !extensionsSheet.includes('type="checkbox"')
);

const toolsDetails = part(first, "mcp-tools");
check("도구 목록은 details 로 접혀 있다", toolsDetails !== undefined && toolsDetails.open === false);
const toolsSummary = toolsDetails.children.find((child) => child.tagName === "SUMMARY");
check("도구 개수를 요약 배지로 보여 준다", toolsSummary.textContent === "2 tools");
toolsDetails.open = true;
const chips = all(toolsDetails, "chip").map((chip) => chip.textContent);
check("펼치면 도구 이름이 칩으로 나온다", chips.join(",") === "read_wiki_structure,ask_question", chips.join(","));

const second = item(1);
check("오류 서버는 Error 배지를 단다", part(second, "pill").textContent === "Error" && part(second, "pill").classList.contains("bad"));
check("오류 메시지는 오류 박스에만 보인다", part(second, "mcp-err").textContent === "connect ECONNREFUSED");
check("정상 서버에는 오류 박스가 없다", part(first, "mcp-err") === undefined);
check("도구가 없으면 No tools 라고 쓴다", part(second, "tools").textContent === "No tools");
check("끈 서버는 aria-checked=false", part(second, "switch").getAttribute("aria-checked") === "false");

/* ── Toggle: call, guard, failure ────────────────────────────────────── */
let release;
const gate = new Promise((resolve) => {
	release = resolve;
});
override = (method, path) => {
	if (path === "/mcp/srv_1/toggle") return gate.then(() => null);
	return null;
};
click(part(first, "switch"));
const toggleCall = calls.find((call) => call.path === "/mcp/srv_1/toggle");
check("스위치가 POST /mcp/srv_1/toggle 을 {enabled:false} 로 부른다", toggleCall?.method === "POST" && toggleCall.body.enabled === false);
check("요청 중에는 스위치가 잠긴다", part(first, "switch").disabled === true);
check("요청 중에는 aria-checked 가 먼저 바뀐다", part(first, "switch").getAttribute("aria-checked") === "false");
release();
await flush();
override = null;
check("성공하면 목록이 서버 상태로 다시 그려진다", part(item(0), "switch").getAttribute("aria-checked") === "false");
check("성공하면 스위치 잠금이 풀린다", part(item(0), "switch").disabled === false);

failToggle = "toggle rejected";
const before = calls.filter((call) => call.path === "/mcp/srv_2/toggle").length;
click(part(item(1), "switch"));
await flush();
check("토글 실패는 오류 줄로 알린다", message.textContent === "toggle rejected" && message.classList.contains("err"));
check("토글 실패 뒤 스위치는 원래대로 돌아간다", part(item(1), "switch").getAttribute("aria-checked") === "false");
check("실패해도 서버 id 로 같은 엔드포인트를 쓴다", calls.filter((call) => call.path === "/mcp/srv_2/toggle").length === before + 1);

/* ── Refresh and delete ──────────────────────────────────────────────── */
const findItem = (name) => items().find((el) => part(el, "mcp-name")?.textContent === name);
const wiki = findItem("deepwiki");
const refreshButton = all(wiki, "mcp-icon")[0];
check("Reconnect 버튼이 aria-label 을 갖는다", refreshButton.getAttribute("aria-label") === "Reconnect deepwiki");
click(refreshButton);
await flush();
check("Reconnect 는 POST /mcp/srv_1/refresh 를 부른다", calls.some((call) => call.method === "POST" && call.path === "/mcp/srv_1/refresh"));

const deleteButton = all(wiki, "mcp-icon").find((button) => button.getAttribute("aria-label").startsWith("Delete"));
check("Delete 버튼이 서버 이름을 aria-label 로 갖는다", deleteButton?.getAttribute("aria-label") === "Delete deepwiki");
click(deleteButton);
await flush();
check("삭제 전에 확인을 묻는다", confirmations.length === 1 && confirmations[0] === "Delete the MCP server deepwiki?");
check("삭제는 DELETE /mcp/srv_1 을 부른다", calls.some((call) => call.method === "DELETE" && call.path === "/mcp/srv_1"));
check("삭제한 서버가 목록에서 빠진다", items().length === 1 && !list.textContent.includes("deepwiki"));

/* ── Add server: folded form and the auth selector ───────────────────── */
const authSelect = byId.get("ext-auth");
const tokenRow = byId.get("ext-token-row");
const tokenInput = byId.get("ext-token");
const headersBox = byId.get("ext-headers-box");
const headerRows = byId.get("ext-header-rows");
const nameInput = byId.get("ext-name");
const urlInput = byId.get("ext-url");
const addCalls = () => calls.filter((call) => call.method === "POST" && call.path === "/mcp");
const openAdd = () => {
	if (!formEl.classList.contains("on")) click(byId.get("ext-add-open"));
};
const chooseAuth = (mode) => {
	authSelect.value = mode;
	authSelect.dispatchEvent("change");
};

click(byId.get("ext-add-open"));
check("+ Add server 를 누르면 폼이 열린다", formEl.classList.contains("on"));
check("열린 폼은 aria-expanded=true", byId.get("ext-add-open").getAttribute("aria-expanded") === "true");
check("열면 URL 입력에 포커스가 간다", activeElement === urlInput);
check("입력 폼은 color:inherit 을 쓴다", html.includes(".mcp-add input{") && html.includes("color:inherit"));
check("기본 인증 방식은 None 이다", authSelect.value === "none");
check("None 에서는 토큰 입력이 숨겨진다", tokenRow.hidden === true);
check("None 에서는 커스텀 헤더가 숨겨진다", headersBox.hidden === true);

nameInput.value = "notes";
urlInput.value = "https://mcp.example.com/mcp";
formEl.dispatchEvent("submit");
await flush();
let lastAdd = addCalls().at(-1);
check("None 이면 name·url 만 보내고 headers 는 뺀다", lastAdd?.body.url === "https://mcp.example.com/mcp" && lastAdd.body.name === "notes" && !("headers" in lastAdd.body));
check("추가에 성공하면 폼이 접힌다", !formEl.classList.contains("on"));
check("추가에 성공하면 입력이 비워진다", nameInput.value === "" && urlInput.value === "" && tokenInput.value === "");
check("새 서버가 목록에 들어온다", items().length === 2 && item(1).textContent.includes("notes"));

/* Bearer token: one field, prefixed once. */
openAdd();
chooseAuth("bearer");
check("Bearer 를 고르면 토큰 입력이 나온다", tokenRow.hidden === false && headersBox.hidden === true);
tokenInput.value = "abc123";
urlInput.value = "https://mcp.example.com/bearer";
formEl.dispatchEvent("submit");
await flush();
lastAdd = addCalls().at(-1);
check("Bearer 토큰을 Authorization: Bearer 로 만든다", lastAdd?.body.headers?.Authorization === "Bearer abc123");

openAdd();
chooseAuth("bearer");
tokenInput.value = "Bearer xyz789";
urlInput.value = "https://mcp.example.com/bearer2";
formEl.dispatchEvent("submit");
await flush();
lastAdd = addCalls().at(-1);
check("Bearer 가 이미 붙은 토큰을 두 번 붙이지 않는다", lastAdd?.body.headers?.Authorization === "Bearer xyz789", JSON.stringify(lastAdd?.body));

openAdd();
chooseAuth("bearer");
tokenInput.value = "   ";
urlInput.value = "https://mcp.example.com/empty-token";
const beforeEmptyToken = addCalls().length;
formEl.dispatchEvent("submit");
await flush();
check("토큰이 비면 보내지 않고 알린다", message.textContent === "Enter a token for Bearer authentication." && addCalls().length === beforeEmptyToken);

/* Custom headers: key/value rows, empty rows ignored. */
openAdd();
chooseAuth("custom");
check("Custom 을 고르면 헤더 행이 나온다", headersBox.hidden === false && tokenRow.hidden === true);
check("Custom 은 빈 헤더 행 하나로 시작한다", headerRows.children.length === 1);
let row = headerRows.children[0];
row.children[0].value = "X-Api-Key";
row.children[1].value = "k1";
click(byId.get("ext-add-header"));
check("+ Add header 가 행을 하나 더한다", headerRows.children.length === 2);
row = headerRows.children[1];
row.children[0].value = "X-Team";
row.children[1].value = "core";
click(byId.get("ext-add-header"));
check("빈 행을 더해도 그대로 둔다", headerRows.children.length === 3);
nameInput.value = "custom";
urlInput.value = "https://mcp.example.com/custom";
formEl.dispatchEvent("submit");
await flush();
lastAdd = addCalls().at(-1);
check("Custom 헤더를 객체로 만들고 빈 행은 버린다", JSON.stringify(lastAdd?.body.headers) === JSON.stringify({ "X-Api-Key": "k1", "X-Team": "core" }), JSON.stringify(lastAdd?.body.headers));
check("헤더 추가 뒤 폼이 초기화된다", headerRows.children.length === 0 && authSelect.value === "none");

openAdd();
chooseAuth("custom");
row = headerRows.children[0];
row.children[0].value = "";
row.children[1].value = "orphan";
urlInput.value = "https://mcp.example.com/bad-header";
const beforeBadHeader = addCalls().length;
formEl.dispatchEvent("submit");
await flush();
check("값만 있고 이름이 없는 헤더는 보내지 않고 알린다", message.textContent === "Every header value needs a header name." && addCalls().length === beforeBadHeader);
const rowsBeforeRemove = headerRows.children.length;
click(headerRows.children[0].children[2]);
check("헤더 행의 × 가 행을 지운다", headerRows.children.length === rowsBeforeRemove - 1);

click(byId.get("ext-cancel"));
check("Cancel 은 폼을 닫고 입력을 비운다", !formEl.classList.contains("on") && urlInput.value === "" && tokenInput.value === "");
check("Cancel 은 헤더 행과 인증 방식도 되돌린다", headerRows.children.length === 0 && authSelect.value === "none" && headersBox.hidden === true);
check("Cancel 뒤 aria-expanded=false", byId.get("ext-add-open").getAttribute("aria-expanded") === "false");

/* ── A package extension shares the same list ────────────────────────── */
packages = [{ kind: "package", name: "hello", enabled: true, tools: ["hello_tool"] }];
context.renderExtensions({ extensions: extensions(), tools: ["hello_tool"] });
check("패키지 확장도 같은 목록의 카드다", items().length > 1 && part(item(0), "badge").textContent === "Package");
const packageRow = item(0);
check("패키지 줄에는 MCP 주소·상태·재연결이 없다", part(packageRow, "mcp-url") === undefined && part(packageRow, "mcp-icon") === undefined && all(packageRow, "pill").length === 1);
check("패키지 줄의 도구도 접혀 있다", part(packageRow, "mcp-tools") !== undefined);
check("MCP 줄에는 MCP 배지가 붙는다", part(item(1), "badge").textContent === "MCP");
check("전체 도구 목록은 따로 적지 않는다", !html.includes("Tools: ") && [list, message].every((node) => !node.textContent.includes("Tools: ")), list.textContent);
const packageSwitch = part(packageRow, "switch");
check("패키지 스위치도 role=switch 이고 켜져 있다", packageSwitch.getAttribute("role") === "switch" && packageSwitch.getAttribute("aria-checked") === "true");
click(packageSwitch);
await flush();
const packageCall = calls.find((call) => call.path === "/extensions/hello/toggle");
check("패키지 스위치는 POST /extensions/hello/toggle 을 {enabled:false} 로 부른다", packageCall?.method === "POST" && packageCall.body.enabled === false, JSON.stringify(packageCall));
check("토글 뒤 목록을 다시 읽어 꺼진 상태를 그린다", part(item(0), "switch").getAttribute("aria-checked") === "false");
packages = [];

/* ── A built-in extension ───────────────────────────────────────────── */
packages = [{ kind: "package", name: "coding-tools", enabled: false, builtin: true, description: "read, write, edit and bash", tools: ["read", "write", "edit", "bash"] }];
context.renderExtensions({ extensions: packages, tools: [] });
const builtinRow = item(0);
check("내장 확장은 Built-in 배지를 단다", part(builtinRow, "badge").textContent === "Built-in", part(builtinRow, "badge").textContent);
check(
	"내장 확장은 설명을 한 줄로 보여 준다",
	builtinRow.children[1]?.className === "mcp-hint" && builtinRow.children[1].textContent === "read, write, edit and bash",
	JSON.stringify({ className: builtinRow.children[1]?.className, text: builtinRow.children[1]?.textContent })
);
check("내장 확장도 스위치로 켜고 끈다", part(builtinRow, "switch").getAttribute("aria-checked") === "false");
packages = [];

/* ── 401 retry ───────────────────────────────────────────────────────── */
fail401 = "/extensions";
click(openButton);
await flush();
check("401 이면 토큰 창을 연다", byId.get("auth").classList.contains("on"));
byId.get("token").value = "secret-token";
byId.get("auth-form").dispatchEvent("submit");
await flush();
await flush();
const retried = calls.filter((call) => call.method === "GET" && call.path === "/extensions");
check("토큰을 넣으면 같은 요청을 다시 보낸다", retried.length >= 2);
check("다시 보낸 요청에 Bearer 토큰이 실린다", retried.at(-1).headers.Authorization === "Bearer secret-token");
check("재시도 뒤에도 목록이 그려진다", items().length > 0);

console.log(`\n${passed} 통과, ${failed} 실패`);
if (failed > 0) process.exitCode = 1;
