#!/usr/bin/env node
// 통합 Extensions(패키지 + MCP) 시험:
//   node test/extensions-test.mjs
//  - PackageExtensions: 처음 실린 확장은 켜진 채 설치되고, 토글은 저장되어 재시작 뒤에도 남는다.
//  - GET /extensions: 패키지 확장과 MCP 서버가 `kind` 로 구분된 한 목록으로 온다.
//  - /_export → /_import: 확장 스위치가 스냅샷을 따라 옮겨진다(이미 있으면 건너뛴다).
//  - CLI --ext: 두 번 주면 배열이고, 생성한 엔트리가 확장을 런타임에 넘긴다(그리고 specifier 도 남긴다).
//  - 기록: extensionsValue/specsOfValue 가 PACKAGE_EXTENSIONS 를 오가고, carriedSpecs 가
//    --ext(바꿈)·--no-ext(비움)·아무것도 없음(기록 유지)을 가른다.
//  - 실제 번들: 임시 확장을 묶은 node-server 를 띄워 /extensions·토글·재시작·/_import 를 확인한다.
//  - cf-worker 번들: 확장이 들어가고 `Agent`·기본 내보내기가 그대로 남는다.
//  - 웹 UI: 스크립트가 문법에 맞고, 그린 줄이 Package/MCP 배지를 구분하며 토글 주소가 맞다.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createRegistry, defineExtension, defineTool, MemoryStorage } from "@earendil-works/pi-durable";
import {
	MemoryExtensionStore,
	PackageExtensions,
	bundledExtensionSpecs,
	bundledExtensions,
	extensionsState,
	setBundledExtensions,
	SqlExtensionStore
} from "../src/agent/extensions.ts";
import { exportSnapshot, importSnapshot } from "../src/agent/ownership.ts";
import { handle } from "../src/agent/routes.ts";
import { page } from "../src/agent/ui.ts";
import { parse, usage } from "../src/cli/index.ts";
import { cleanStages, extensionSpecs } from "../src/cli/kit.ts";
import {
	EXTENSIONS_VAR,
	bundleExtensions,
	carriedSpecs,
	extensionsValue,
	specsOfValue
} from "../src/cli/lib/extensions.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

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

const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));

/** One extension with a single tool, as a bundle carries it. */
function helloExtension(name = "hello") {
	return defineExtension({
		name,
		tools: [
			defineTool({
				name: `${name}_tool`,
				description: `says ${name}`,
				parameters: { type: "object", properties: {} },
				execute: async () => ({ output: [{ type: "text", text: name }] })
			})
		]
	});
}

/** A registry's tool names, sorted, for comparing what is installed. */
function installed(registry) {
	return registry
		.snapshot()
		.tools()
		.map((entry) => entry.tool.name)
		.sort();
}

// ── 스위치와 설치 ────────────────────────────────────────────────────────
{
	const store = new MemoryExtensionStore();
	const registry = createRegistry();
	setBundledExtensions([], []);
	const extensions = new PackageExtensions({ bundled: [helloExtension("hello")], store, registry });

	await extensions.restore();
	check("처음 실린 확장은 켜진 채 설치된다", installed(registry).join(",") === "hello_tool", installed(registry).join(","));
	const first = await extensions.state();
	check("상태가 이름·도구를 알려 준다", first.length === 1 && first[0].name === "hello" && first[0].tools[0] === "hello_tool", JSON.stringify(first));
	check("엔트리가 기록한 specifier 가 없으면 상태에도 없다", first[0].specifier === undefined, JSON.stringify(first[0]));
	check("처음 켜진 스위치도 저장한다", (await store.get("hello"))?.enabled === 1, JSON.stringify(await store.get("hello")));

	const off = await extensions.toggle("hello", false);
	check("끄면 도구가 빠진다", installed(registry).length === 0, installed(registry).join(","));
	check("끈 상태를 돌려준다", off[0].enabled === false, JSON.stringify(off));
	check("끈 스위치를 저장한다", (await store.get("hello"))?.enabled === 0, JSON.stringify(await store.get("hello")));

	// A restart: the same store, a fresh registry and manager.
	const again = createRegistry();
	const restarted = new PackageExtensions({ bundled: [helloExtension("hello")], store, registry: again });
	await restarted.restore();
	check("재시작해도 꺼진 확장은 꺼진 채다", installed(again).length === 0, installed(again).join(","));
	check("재시작한 상태도 꺼짐이다", (await restarted.state())[0].enabled === false);

	await restarted.toggle("hello", true);
	check("다시 켜면 도구가 돌아온다", installed(again).join(",") === "hello_tool", installed(again).join(","));

	let refused = "";
	try {
		await restarted.toggle("nope", true);
	} catch (error) {
		refused = error instanceof Error ? error.message : String(error);
	}
	check("모르는 이름의 토글은 거부한다", refused.includes("Unknown package extension"), refused);

	// A build that recorded its `--ext` specifiers reports them with each extension.
	setBundledExtensions([], ["pkg-hello"]);
	const recorded = new PackageExtensions({ bundled: [helloExtension("hello")], store: new MemoryExtensionStore(), registry: createRegistry() });
	const withSpecifier = await recorded.state();
	check("기록된 specifier 를 확장 이름과 함께 알려 준다", withSpecifier[0]?.specifier === "pkg-hello", JSON.stringify(withSpecifier));
	setBundledExtensions([], []);
}

// ── 내장 확장: 처음에는 꺼져 있다 ──────────────────────────────────────
{
	const store = new MemoryExtensionStore();
	const registry = createRegistry();
	setBundledExtensions([], []);
	const extensions = new PackageExtensions({
		bundled: [helloExtension("hello")],
		builtins: [{ extension: helloExtension("builtin-hello"), description: "says builtin-hello" }],
		store,
		registry
	});

	await extensions.restore();
	check("내장 확장은 처음에 꺼진 채 시작한다", installed(registry).join(",") === "hello_tool", installed(registry).join(","));
	const state = await extensions.state();
	const builtin = state.find((one) => one.name === "builtin-hello");
	check(
		"내장 확장도 같은 목록에 builtin 표시로 온다",
		state.length === 2 && builtin?.builtin === true && builtin.enabled === false,
		JSON.stringify(state)
	);
	check("내장 확장의 설명을 함께 알려 준다", builtin?.description === "says builtin-hello", JSON.stringify(builtin));
	check("꺼진 내장 확장은 스위치를 저장하지 않는다", (await store.get("builtin-hello")) === undefined, JSON.stringify(await store.get("builtin-hello")));

	const on = await extensions.toggle("builtin-hello", true);
	check("내장 확장을 켜면 도구가 설치된다", installed(registry).join(",") === "builtin-hello_tool,hello_tool", installed(registry).join(","));
	check("켠 내장 확장은 켜짐으로 온다", on.find((one) => one.name === "builtin-hello")?.enabled === true, JSON.stringify(on));
	check("켠 내장 확장의 스위치를 저장한다", (await store.get("builtin-hello"))?.enabled === 1, JSON.stringify(await store.get("builtin-hello")));

	// A restart: the same store, a fresh registry and manager.
	const again = createRegistry();
	const restarted = new PackageExtensions({
		bundled: [helloExtension("hello")],
		builtins: [{ extension: helloExtension("builtin-hello") }],
		store,
		registry: again
	});
	await restarted.restore();
	check(
		"재시작해도 켠 내장 확장은 켜진 채다",
		installed(again).join(",") === "builtin-hello_tool,hello_tool",
		installed(again).join(",")
	);

	await restarted.toggle("builtin-hello", false);
	check(
		"내장 확장을 끄면 도구가 빠지고 꺼짐으로 남는다",
		!installed(again).includes("builtin-hello_tool") && (await store.get("builtin-hello"))?.enabled === 0,
		JSON.stringify({ tools: installed(again), row: await store.get("builtin-hello") })
	);

	// A `--ext` extension with the same name wins; the built-in is not listed twice.
	const same = new PackageExtensions({
		bundled: [helloExtension("builtin-hello")],
		builtins: [{ extension: helloExtension("builtin-hello"), description: "shadowed" }],
		store: new MemoryExtensionStore(),
		registry: createRegistry()
	});
	const sameState = await same.state();
	check(
		"--ext 가 같은 이름을 가지면 내장 쪽은 빠진다",
		sameState.length === 1 && sameState[0].builtin === undefined && sameState[0].description === undefined,
		JSON.stringify(sameState)
	);
}

// ── SQLite 표 ───────────────────────────────────────────────────────────
{
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(":memory:");
	const sql = {
		exec(query, ...bindings) {
			// Run now, as the Durable Object's `SqlStorage` does; only the rows wait.
			let rows = [];
			try {
				rows = db.prepare(query).all(...bindings);
			} catch {
				// A statement that returns no rows (DDL) cannot be stepped.
				db.exec(query);
			}
			return { toArray: () => rows };
		}
	};
	const store = new SqlExtensionStore(sql);
	await store.put({ name: "hello", enabled: 0, updated_at: 3 });
	await store.put({ name: "hello", enabled: 1, updated_at: 4 });
	await store.put({ name: "other", enabled: 1, updated_at: 5 });
	check("SQLite 표가 한 이름을 덮어쓴다", (await store.list()).length === 2, JSON.stringify(await store.list()));
	check("SQLite 표가 스위치를 읽는다", (await store.get("hello"))?.enabled === 1, JSON.stringify(await store.get("hello")));
	await store.delete("other");
	check("SQLite 표가 지운다", (await store.get("other")) === undefined);
	db.close();
}

// ── --ext 가 넘기는 목록 ────────────────────────────────────────────────
{
	setBundledExtensions([]);
	check("아무것도 없으면 빈 목록", bundledExtensions().length === 0);
	check("기록이 없는 번들은 specifier 도 비어 있다", bundledExtensionSpecs().length === 0);

	// The generated entry writes module namespaces; a module may export `default` or `extension`.
	setBundledExtensions([{ default: helloExtension("a") }, { extension: helloExtension("b") }], ["pkg-a", "./b.mjs"]);
	check("이름공간의 default·extension 을 읽는다", bundledExtensions().map((one) => one.name).join(",") === "a,b", bundledExtensions().map((one) => one.name).join(","));
	check("엔트리가 남긴 specifier 를 같은 순서로 읽는다", bundledExtensionSpecs().join(",") === "pkg-a,./b.mjs", bundledExtensionSpecs().join(","));

	setBundledExtensions([{ default: helloExtension("c") }]);
	check("default 만 있는 모듈도 읽는다", bundledExtensions()[0].name === "c");

	let broken = "";
	try {
		setBundledExtensions([{ nope: true }]);
		bundledExtensions();
	} catch (error) {
		broken = error instanceof Error ? error.message : String(error);
	}
	check("이름 없는 모듈은 --ext 의 잘못이라고 알려 준다", broken.includes("--ext"), broken);
	setBundledExtensions([]);
}

// ── 기록: 배포가 남기는 --ext 목록 ───────────────────────────────────────
{
	check("목록이 없으면 기록도 빈 값", extensionsValue([]) === "", extensionsValue([]));
	check("목록은 JSON 문자로 기록된다", extensionsValue(["./a.ts", "@s/b"]) === '["./a.ts","@s/b"]', extensionsValue(["./a.ts", "@s/b"]));
	check("JSON 기록을 그대로 읽는다", specsOfValue('[\"./a.ts\",\"@s/b\"]').join(",") === "./a.ts,@s/b", JSON.stringify(specsOfValue('[\"./a.ts\",\"@s/b\"]')));
	check("줄·중복으로 쓴 값도 읽고 하나로 준다", specsOfValue("a\nb\na\n").join(",") === "a,b", JSON.stringify(specsOfValue("a\nb\na\n")));
	check("빈 기록은 빈 목록", specsOfValue("  ").length === 0);
	check("깨진 JSON 은 목록으로 읽는다", specsOfValue('[oops').join(",") === "[oops", JSON.stringify(specsOfValue("[oops")));

	check("--ext 를 주면 그 목록으로 바꿈", carriedSpecs({ ext: "pkg" }, ["old"]).join(",") === "pkg");
	check("--ext 가 없으면 기록을 지킨다", carriedSpecs({}, ["old", "./x.ts"]).join(",") === "old,./x.ts", JSON.stringify(carriedSpecs({}, ["old", "./x.ts"])));
	check("--no-ext 는 기록을 버린다", carriedSpecs({ "no-ext": true }, ["old"]).length === 0);
}

// ── 한 목록 ─────────────────────────────────────────────────────────────
{
	const state = extensionsState(
		[{ name: "hello", enabled: true, tools: ["hello_tool"], specifier: "./hello.ts" }],
		{ servers: [{ id: "srv_1", name: "wiki", url: "https://mcp.example/mcp", enabled: false, status: "off", headers: {}, tools: [] }], tools: ["hello_tool"] }
	);
	check("패키지는 kind=package 로 온다", state.extensions[0].kind === "package" && state.extensions[0].name === "hello");
	check("패키지 줄이 specifier 를 함께 싣는다", state.extensions[0].specifier === "./hello.ts", JSON.stringify(state.extensions[0]));
	check("MCP 는 kind=mcp 로 온다", state.extensions[1].kind === "mcp" && state.extensions[1].url === "https://mcp.example/mcp");
	check("목록의 도구는 레지스트리 전체다", state.tools.join(",") === "hello_tool", JSON.stringify(state.tools));
}

// ── 라우트 ──────────────────────────────────────────────────────────────
{
	const unified = { extensions: [{ kind: "package", name: "hello", enabled: true, tools: ["hello_tool"] }], tools: ["hello_tool"] };
	const toggles = [];
	const agent = {
		modelList: () => ({ default: "m", models: [] }),
		listThreads: async () => [],
		extensionsState: async () => unified,
		toggleExtension: async (name, enabled) => {
			toggles.push({ name, enabled });
			if (name === "nope") throw new Error(`Unknown package extension ${JSON.stringify(name)}.`);
			return unified;
		},
		mcpState: async () => ({ servers: [], tools: [] }),
		addMcp: async () => ({ servers: [], tools: [] }),
		toggleMcp: async () => ({ servers: [], tools: [] }),
		refreshMcp: async () => ({ servers: [], tools: [] }),
		removeMcp: async () => ({ servers: [], tools: [] }),
		runResponse: async () => new Response("")
	};
	const ownership = { export: async () => ({}), import: async () => ({}) };
	const env = { AUTH_TOKEN: "t" };
	const auth = { Authorization: "Bearer t" };

	const closed = await handle(new Request("https://a/extensions"), env, agent, ownership);
	check("토큰 없이는 GET /extensions 가 401", closed.status === 401, String(closed.status));

	const listed = await handle(new Request("https://a/extensions", { headers: auth }), env, agent, ownership);
	const body = await listed.json();
	check("GET /extensions 가 한 목록을 준다", listed.ok && body.extensions[0].kind === "package", JSON.stringify(body));

	const toggled = await handle(
		new Request("https://a/extensions/hello/toggle", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ enabled: false }) }),
		env,
		agent,
		ownership
	);
	check("POST /extensions/:name/toggle 이 토글한다", toggled.ok && toggles.at(-1)?.name === "hello" && toggles.at(-1)?.enabled === false, JSON.stringify(toggles));

	const bad = await handle(
		new Request("https://a/extensions/hello/toggle", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ enabled: "yes" }) }),
		env,
		agent,
		ownership
	);
	check("enabled 가 불리언이 아니면 400", bad.status === 400, String(bad.status));

	const unknown = await handle(
		new Request("https://a/extensions/nope/toggle", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true }) }),
		env,
		agent,
		ownership
	);
	check("모르는 확장의 토글은 400", unknown.status === 400, String(unknown.status));
	const unknownBody = await unknown.json();
	check("400 이 이유를 말한다", typeof unknownBody.error === "string" && unknownBody.error.length > 0, JSON.stringify(unknownBody));
}

// ── 옮기기: 스위치가 스냅샷을 따라간다 ──────────────────────────────────
{
	/** The agent's own tables in memory: threads, MCP servers, extension switches. */
	const memoryState = () => {
		const conversations = new Map();
		const states = new Map();
		const mcp = new Map();
		return {
			storage: new MemoryStorage(),
			threads: {
				conversation: async (threadId) => conversations.get(threadId),
				link: async (threadId, conversationId) => {
					if (!conversations.has(threadId)) conversations.set(threadId, conversationId);
				},
				list: async () => [...conversations.keys()],
				titles: async () => new Map(),
				saveTitle: async () => undefined,
				state: async (threadId) => states.get(threadId) ?? {},
				saveState: async (threadId, state) => {
					states.set(threadId, state);
				}
			},
			mcp: {
				list: async () => [...mcp.values()],
				get: async (id) => mcp.get(id),
				put: async (row) => {
					mcp.set(row.id, row);
				},
				delete: async (id) => {
					mcp.delete(id);
				}
			},
			extensions: new MemoryExtensionStore()
		};
	};

	const source = memoryState();
	await source.extensions.put({ name: "hello", enabled: 0, updated_at: 1 });
	const snapshot = await exportSnapshot(source, { name: "mybot" });
	check("스냅샷이 꺼진 스위치를 담는다", snapshot.extensions?.length === 1 && snapshot.extensions[0].enabled === 0, JSON.stringify(snapshot.extensions));

	const target = memoryState();
	const result = await importSnapshot(target, JSON.parse(JSON.stringify(snapshot)));
	check("가져오기가 스위치를 옮긴다", result.extensions === 1 && (await target.extensions.get("hello"))?.enabled === 0, JSON.stringify(result));

	const twice = await importSnapshot(target, snapshot);
	check("다시 가져와도 스위치를 다시 맞춘다", twice.extensions === 1, JSON.stringify(twice));

	// A runtime older than the feature has no store: its snapshot simply leaves the field out.
	const bare = memoryState();
	delete bare.extensions;
	const bareSnapshot = await exportSnapshot(bare, {});
	check("스위치를 모르는 런타임은 스냅샷에 넣지 않는다", bareSnapshot.extensions === undefined, JSON.stringify(bareSnapshot.extensions));
}

// ── CLI: --ext 인자와 사용법 ────────────────────────────────────────────
{
	const parsed = parse(["create", "mybot", "--target", "cf", "--ext", "./a.ts", "--ext", "@scope/b"]);
	check("--ext 를 두 번 주면 배열이다", Array.isArray(parsed.values.ext) && parsed.values.ext.length === 2, JSON.stringify(parsed.values.ext));
	check("--ext 값을 그대로 둔다", extensionSpecs(parsed.values).join(",") === "./a.ts,@scope/b", JSON.stringify(extensionSpecs(parsed.values)));
	check("--ext 가 없으면 빈 목록", extensionSpecs({}).length === 0);
	check("도움말이 --ext 를 설명한다", usage().includes("--ext"), "");
}

// ── 실제 번들 (임시 확장) ────────────────────────────────────────────────
const TOKEN = "ext-token";
const base = mkdtempSync(join(tmpdir(), "ownagent-ext-test-"));
const fixture = join(base, "fixture");
mkdirSync(fixture, { recursive: true });
writeFileSync(
	join(fixture, "hello-ext.mjs"),
	`import { defineExtension, defineTool } from "@earendil-works/pi-durable";
export default defineExtension({
	name: "hello",
	tools: [
		defineTool({
			name: "hello_tool",
			description: "says hello",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ output: [{ type: "text", text: "hello from --ext" }] })
		})
	]
});
`
);

/** Start a bundle as the server, and wait for /health. */
let nextPort = 24000 + Math.floor(Math.random() * 4000);
function start(bundle, dir, storage) {
	mkdirSync(dir, { recursive: true });
	const port = nextPort++;
	const child = spawn(process.execPath, [bundle], {
		cwd: dir,
		env: { ...process.env, STORAGE: storage, PORT: String(port), HOST: "127.0.0.1", GEMINI_API_KEY: "test-key", AUTH_TOKEN: TOKEN, AGENT_NAME: "mybot" },
		stdio: ["ignore", "pipe", "pipe"]
	});
	let output = "";
	child.stdout.on("data", (chunk) => (output += chunk.toString()));
	child.stderr.on("data", (chunk) => (output += chunk.toString()));
	const url = `http://127.0.0.1:${port}`;
	return {
		url,
		output: () => output,
		async ready() {
			for (let attempt = 0; attempt < 120; attempt++) {
				try {
					if ((await fetch(`${url}/health`)).ok) return true;
				} catch {
					// Not listening yet.
				}
				await sleep(200);
			}
			return false;
		},
		async stop() {
			child.kill("SIGTERM");
			await new Promise((settle) => {
				child.once("exit", () => settle());
				setTimeout(settle, 5000);
			});
		}
	};
}

/**
 * The QuickJS wasm `scripts/build.mjs` puts in front of the server bundle, base64:
 * a deployed server is one file with no `node_modules`, so `codemode` compiles
 * the wasm the bundle carries. This is the build's half of the promise.
 */
function embeddedQuickjs(text) {
	const found = /globalThis\.__ownagentQuickJSWasm = "([A-Za-z0-9+/=]+)";/.exec(text);
	if (found === null) return undefined;
	return Buffer.from(found[1], "base64");
}

try {
	const headers = { Authorization: `Bearer ${TOKEN}` };
	const json = { ...headers, "Content-Type": "application/json" };

	const nodeBundle = await bundleExtensions({ packageRoot: ROOT, specs: ["./hello-ext.mjs"], target: "node-server", cwd: fixture });
	check("node-server 번들이 만들어지고 확장이 들어간다", existsSync(nodeBundle) && readFileSync(nodeBundle, "utf8").includes("hello from --ext"), nodeBundle);

	// codemode 의 QuickJS sandbox 는 배포본에서 쓸 wasm 을 번들이 안고 있어야 한다.
	const wasm = embeddedQuickjs(readFileSync(nodeBundle, "utf8"));
	let wasmCompiles = false;
	try {
		wasmCompiles = (await WebAssembly.compile(wasm ?? new Uint8Array())).constructor.name === "Module";
	} catch {
		wasmCompiles = false;
	}
	check("node-server 번들이 codemode 의 QuickJS wasm 을 안고 있다", wasmCompiles && (wasm?.length ?? 0) > 100_000, String(wasm?.length));

	// The built-in list a Node runtime offers, as `GET /extensions` shows it.
	const { nodeBuiltins } = await import("../src/agent/builtins.node.ts");
	const builtinNames = nodeBuiltins().map((item) => item.extension.name);
	check("node 런타임의 내장 확장은 coding-tools·tool-search·codemode 다", builtinNames.join(",") === "coding-tools,tool-search,codemode", builtinNames.join(","));
	check("내장 확장마다 한 줄 설명이 있다", nodeBuiltins().every((item) => typeof item.description === "string" && item.description !== ""));

	const dataA = join(base, "a");
	let a = start(nodeBundle, dataA, "sqlite");
	check("번들 서버가 뜬다", await a.ready(), a.output().slice(0, 400));

	const listed = await (await fetch(`${a.url}/extensions`, { headers })).json();
	const hello = listed.extensions.find((extension) => extension.name === "hello");
	check("번들의 /extensions 가 패키지 확장을 보여 준다", hello?.kind === "package", JSON.stringify(listed));
	check("설치된 도구가 보인다", listed.tools.includes("hello_tool"), JSON.stringify(listed.tools));
	check(
		"/extensions 가 원래 --ext specifier 도 알려 준다",
		hello?.specifier === "./hello-ext.mjs",
		JSON.stringify(hello)
	);
	check(
		"node 서버는 내장 확장 3종을 함께 보여 준다",
		["coding-tools", "tool-search", "codemode"].every((name) =>
			listed.extensions.some((extension) => extension.name === name && extension.builtin === true)
		),
		JSON.stringify(listed.extensions)
	);
	check(
		"내장 확장은 처음에 꺼져 있고 그 도구도 없다",
		listed.extensions.filter((extension) => extension.builtin === true).every((extension) => extension.enabled === false) &&
			!listed.tools.includes("bash") &&
			!listed.tools.includes("codemode"),
		JSON.stringify({ extensions: listed.extensions, tools: listed.tools })
	);
	check(
		"codemode 줄은 pi 내부 도구를 나열하지 않는다",
		JSON.stringify(listed.extensions.find((extension) => extension.name === "codemode")?.tools) === JSON.stringify(["codemode"]),
		JSON.stringify(listed.extensions.find((extension) => extension.name === "codemode")?.tools)
	);

	const off = await (await fetch(`${a.url}/extensions/hello/toggle`, { method: "POST", headers: json, body: JSON.stringify({ enabled: false }) })).json();
	check("토글이 도구를 레지스트리에서 뺀다", !off.tools.includes("hello_tool"), JSON.stringify(off.tools));
	check("토글한 확장은 꺼짐으로 남는다", off.extensions.find((extension) => extension.name === "hello")?.enabled === false);

	const exported = await (await fetch(`${a.url}/_export`, { headers })).json();
	check(
		"/_export 가 확장 스위치를 담는다",
		Array.isArray(exported.extensions) && exported.extensions.find((row) => row.name === "hello")?.enabled === 0,
		JSON.stringify(exported.extensions)
	);
	await a.stop();

	a = start(nodeBundle, dataA, "sqlite");
	check("꺼진 확장은 재시작해도 꺼져 있다", await a.ready(), a.output().slice(0, 400));
	const kept = await (await fetch(`${a.url}/extensions`, { headers })).json();
	check("재시작 뒤 스위치가 꺼짐이다", kept.extensions.find((extension) => extension.name === "hello")?.enabled === false, JSON.stringify(kept.extensions));
	check("재시작 뒤 도구도 빠져 있다", !kept.tools.includes("hello_tool"), JSON.stringify(kept.tools));
	await a.stop();

	// A moved agent: the target started fresh (extension on), the snapshot says off.
	const b = start(nodeBundle, join(base, "b"), "sqlite");
	check("옮겨 받을 서버가 뜬다", await b.ready(), b.output().slice(0, 400));
	const before = await (await fetch(`${b.url}/extensions`, { headers })).json();
	check("새 서버에서는 확장이 켜져 있다", before.extensions.find((extension) => extension.name === "hello")?.enabled === true, JSON.stringify(before.extensions));
	const imported = await (await fetch(`${b.url}/_import`, { method: "POST", headers: json, body: JSON.stringify(exported) })).json();
	check("/_import 가 확장 스위치를 옮긴다", imported.extensions === 1, JSON.stringify(imported));
	const after = await (await fetch(`${b.url}/extensions`, { headers })).json();
	check(
		"옮긴 뒤 바로 꺼짐으로 맞춘다",
		after.extensions.find((extension) => extension.name === "hello")?.enabled === false && !after.tools.includes("hello_tool"),
		JSON.stringify(after)
	);
	const skipped = await (await fetch(`${b.url}/_import`, { method: "POST", headers: json, body: JSON.stringify(exported) })).json();
	const again = await (await fetch(`${b.url}/extensions`, { headers })).json();
	check(
		"같은 스냅샷을 다시 넣어도 스위치는 하나다",
		skipped.extensions === 1 && again.extensions.filter((extension) => extension.name === "hello").length === 1 &&
			again.extensions.find((extension) => extension.name === "hello")?.enabled === false,
		JSON.stringify({ skipped, again })
	);
	await b.stop();

	// Built-ins: off when the server starts, installed when their switch is turned on,
	// and the choice survives a restart.
	const dataC = join(base, "c");
	let c = start(nodeBundle, dataC, "sqlite");
	check("내장 확장을 볼 서버가 뜬다", await c.ready(), c.output().slice(0, 400));
	const coding = await (
		await fetch(`${c.url}/extensions/coding-tools/toggle`, { method: "POST", headers: json, body: JSON.stringify({ enabled: true }) })
	).json();
	check(
		"내장 확장을 켜면 레지스트리에 그 도구가 붙는다",
		["read", "write", "edit", "bash"].every((name) => coding.tools.includes(name)),
		JSON.stringify(coding.tools)
	);
	check("켠 내장 확장은 켜짐으로 온다", coding.extensions.find((extension) => extension.name === "coding-tools")?.enabled === true, JSON.stringify(coding.extensions));
	await fetch(`${c.url}/extensions/tool-search/toggle`, { method: "POST", headers: json, body: JSON.stringify({ enabled: true }) });
	await c.stop();

	c = start(nodeBundle, dataC, "sqlite");
	check("내장 확장을 켠 서버가 다시 뜬다", await c.ready(), c.output().slice(0, 400));
	const restartedBuiltins = await (await fetch(`${c.url}/extensions`, { headers })).json();
	check(
		"켠 내장 확장은 재시작해도 켜져 있다",
		restartedBuiltins.extensions.find((extension) => extension.name === "coding-tools")?.enabled === true &&
			restartedBuiltins.extensions.find((extension) => extension.name === "tool-search")?.enabled === true &&
			restartedBuiltins.extensions.find((extension) => extension.name === "codemode")?.enabled === false,
		JSON.stringify(restartedBuiltins.extensions)
	);
	check("재시작 뒤에도 켠 내장 확장의 도구가 있다", restartedBuiltins.tools.includes("bash") && restartedBuiltins.tools.includes("tool_search"), JSON.stringify(restartedBuiltins.tools));
	const codingOff = await (
		await fetch(`${c.url}/extensions/coding-tools/toggle`, { method: "POST", headers: json, body: JSON.stringify({ enabled: false }) })
	).json();
	check("내장 확장을 끄면 도구가 빠진다", !codingOff.tools.includes("bash"), JSON.stringify(codingOff.tools));
	await c.stop();

	// cf-worker: the extension travels, and wrangler still finds the class and the handler.
	const cfBundle = await bundleExtensions({ packageRoot: ROOT, specs: ["./hello-ext.mjs"], target: "cf-worker", cwd: fixture });
	const cfText = readFileSync(cfBundle, "utf8");
	check("cf-worker 번들에 확장이 들어간다", cfText.includes("hello from --ext"), cfBundle);
	check(
		"cf-worker 번들이 엔트리의 specifier 기록을 남긴다",
		cfText.includes("__ownagentExtensionSpecs") && cfText.includes(JSON.stringify("./hello-ext.mjs")),
		cfBundle
	);
	check("cf-worker 번들이 Agent 를 내보낸다", /export\s*\{[^}]*\bAgent\b/.test(cfText), cfText.slice(-200));
	check("cf-worker 번들이 기본 내보내기를 남긴다", /export\s*\{[^}]*\bdefault\b/.test(cfText), cfText.slice(-200));
	// Worker 런타임이 들고 갈 수 없는 내장 확장은 번들에도 없다.
	check(
		"cf-worker 번들에는 내장 tool-search 만 들어간다",
		cfText.includes("tool_search") && !cfText.includes("coding-tools") && !cfText.includes("__ownagentQuickJSWasm"),
		cfBundle
	);

	// The installed CLI bundle must not lose its dynamic `require` fix: the wrapper
	// re-bundles the runtime, and the runtime's own banner has to survive it.
	check("re-bundle 이 createRequire 배너를 한 번만 둔다", (cfText.match(/__createRequire/g) ?? []).length <= 2, String((cfText.match(/__createRequire/g) ?? []).length));
} catch (error) {
	console.error("예외:", error);
	failures.push(`예외: ${error instanceof Error ? error.message : String(error)}`);
} finally {
	rmSync(base, { recursive: true, force: true });
	cleanStages();
}

// ── 웹 UI ───────────────────────────────────────────────────────────────
{
	const html = page("mybot");
	check("상단 버튼이 Extensions 다", html.includes('id="ext-open"') && html.includes(">Extensions<"), "");
	check("서랍이 한 목록과 MCP 추가 폼을 갖는다", ["ext-sheet", "ext-list", "ext-form", "ext-name", "ext-url", "ext-msg"].every((id) => html.includes(`id="${id}"`)), "");
	check("도구 요약 줄은 모달 아래에 없다", !html.includes('id="ext-tools"') && !html.includes("Tools: "), "");
	check("옛 MCP 서랍의 id 가 남지 않는다", !html.includes('id="mcp-open"') && !html.includes('id="mcp-list"') && !html.includes('id="mcp-form"'), "");
	check("MCP 추가 버튼 문구가 그대로 있다", html.includes("Add MCP server") && html.includes("Package extensions are bundled"), "");

	const script = html.slice(html.indexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
	const scriptFile = join(tmpdir(), `ownagent-ui-${process.pid}.js`);
	writeFileSync(scriptFile, script);
	const parsed = spawnSync(process.execPath, ["--check", scriptFile], { encoding: "utf8" });
	rmSync(scriptFile, { force: true });
	check("내장 스크립트가 문법에 맞는다", parsed.status === 0, parsed.stderr.slice(0, 300));

	/** One element of a minimal DOM: enough for the page's own script to run. */
	class FakeNode {
		constructor(tag = "div") {
			this.tagName = tag;
			this.children = [];
			this.childNodes = this.children;
			this.style = {};
			this.dataset = {};
			this.attributes = {};
			this.listeners = {};
			this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
			this.value = "";
			this.checked = false;
			this.disabled = false;
			this.type = "";
			this.scrollHeight = 0;
			this.scrollTop = 0;
			this.clientHeight = 0;
			this._text = "";
		}
		get textContent() {
			return this._text;
		}
		set textContent(value) {
			this._text = String(value ?? "");
			this.children.length = 0;
		}
		appendChild(child) {
			this.children.push(child);
			return child;
		}
		insertBefore(child) {
			this.children.unshift(child);
			return child;
		}
		removeChild(child) {
			this.children = this.children.filter((one) => one !== child);
		}
		remove() {}
		replaceChildren(...nodes) {
			this.children = nodes;
		}
		setAttribute(name, value) {
			this.attributes[name] = String(value);
		}
		getAttribute(name) {
			return this.attributes[name] ?? null;
		}
		addEventListener(type, handler) {
			(this.listeners[type] ??= []).push(handler);
		}
		querySelector() {
			return null;
		}
		querySelectorAll() {
			return [];
		}
		focus() {}
		select() {}
		blur() {}
		scrollIntoView() {}
		closest() {
			return null;
		}
	}

	const byId = new Map();
	const document = {
		body: new FakeNode("body"),
		documentElement: new FakeNode("html"),
		getElementById(id) {
			if (!byId.has(id)) byId.set(id, new FakeNode(id));
			return byId.get(id);
		},
		createElement: (tag) => new FakeNode(tag),
		createTextNode: (text) => {
			const node = new FakeNode("#text");
			node._text = String(text);
			return node;
		},
		execCommand: () => false
	};
	const asked = [];
	const context = {
		document,
		window: { matchMedia: () => ({ matches: false, addEventListener() {} }) },
		localStorage: { getItem: () => "", setItem() {}, removeItem() {} },
		crypto: { randomUUID: () => "thr-test" },
		navigator: { clipboard: { writeText: async () => undefined } },
		fetch: () => Promise.reject(new Error("offline")),
		setTimeout,
		clearTimeout,
		requestAnimationFrame: () => 0,
		console,
		AbortController,
		Response,
		URL,
		TextDecoder,
		TextEncoder
	};
	vm.createContext(context);
	try {
		vm.runInContext(script, context, { filename: "ownagent-ui.js" });
	} catch (error) {
		check("내장 스크립트가 DOM 스텁에서 돈다", false, error instanceof Error ? error.message : String(error));
	}
	check("renderExtensions 가 전역으로 선언된다", typeof context.renderExtensions === "function");

	if (typeof context.renderExtensions === "function") {
		context.renderExtensions({
			extensions: [
				{ kind: "package", name: "hello", enabled: true, tools: ["hello_tool"] },
				{ kind: "mcp", id: "srv_1", name: "wiki", url: "https://mcp.example/mcp", enabled: true, status: "connected", tools: ["search"] }
			],
			tools: ["hello_tool", "mcp__srv_1__search"]
		});
		const rows = byId.get("ext-list").children;
		check("두 확장을 두 줄로 그린다", rows.length === 2, String(rows.length));
		const [packaged, server] = rows;
		const top = (row) => row.children[0];
		const badge = (row) => top(row).children[1];
		const switchOf = (row) => top(row).children.find((one) => one.className === "switch");
		const footOf = (row) => row.children[row.children.length - 1];
		check("패키지 줄에 Package 배지가 붙는다", badge(packaged).textContent === "Package", badge(packaged).textContent);
		check("MCP 줄에 MCP 배지가 붙는다", badge(server).textContent === "MCP", badge(server).textContent);
		check("패키지 줄은 이름·배지·스위치만 있다", top(packaged).children.length === 3 && top(packaged).children[0].textContent === "hello", String(top(packaged).children.length));
		check("패키지 줄에는 주소·상태·재연결이 없다", packaged.children.length === 2 && footOf(packaged).children.length === 1, String(packaged.children.length));
		check("MCP 줄에는 상태·주소와 재연결·삭제가 있다", top(server).children.length === 4 && footOf(server).children.length === 2 && footOf(server).children[1].children.length === 2, String(footOf(server).children.length));
		check("도구는 각 줄의 접히는 칩에만 있다", footOf(packaged).children[0].className === "mcp-tools" && footOf(server).children[0].className === "mcp-tools", String(footOf(server).children[0].className));
		check("MCP 줄이 주소를 보여 준다", server.children[1].textContent.includes("https://mcp.example/mcp"), "");

		// The switch under a package row posts to its own route.
		const selected = [];
		context.fetch = (path, init) => {
			selected.push({ path, body: init?.body === undefined ? null : JSON.parse(init.body) });
			return Promise.resolve({ status: 200, ok: true, json: async () => ({ extensions: [], tools: [] }) });
		};
		const toggle = switchOf(packaged);
		check("패키지 스위치는 role=switch 이고 이름을 aria-label 로 갖는다", toggle.getAttribute("role") === "switch" && toggle.getAttribute("aria-label") === "hello enabled" && toggle.getAttribute("aria-checked") === "true", JSON.stringify(toggle.attributes));
		toggle.listeners.click[0]?.();
		await sleep(10);
		const packageCall = selected.find((one) => one.path === "/extensions/hello/toggle");
		check("패키지 스위치가 /extensions/:name/toggle 로 간다", packageCall !== undefined, JSON.stringify(selected));
		check("스위치가 꺼짐을 보낸다", packageCall?.body?.enabled === false, JSON.stringify(packageCall));
		check("토글 뒤 목록을 다시 읽는다", selected.some((one) => one.path === "/extensions" && one.body === null), JSON.stringify(selected));

		// And the switch under an MCP row keeps the MCP route.
		const mcpToggle = switchOf(server);
		mcpToggle.listeners.click[0]?.();
		await sleep(10);
		const mcpCall = selected.find((one) => one.path === "/mcp/srv_1/toggle");
		check("MCP 스위치는 /mcp/:id/toggle 로 간다", mcpCall !== undefined && mcpCall.body.enabled === false, JSON.stringify(mcpCall));
	}
}

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
