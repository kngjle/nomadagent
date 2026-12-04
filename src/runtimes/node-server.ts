/**
 * The Node.js runtime, and the entry both `npm run dev` and a plain server run:
 * the same agent as the Worker, in one process, with no `cloudflare:workers`
 * and no `agents` package. pi-durable runs on Node's own SQLite
 * (`node:sqlite`) or, for `npm run dev`, in memory, and `node:http` serves the routes
 * `./routes.ts` defines.
 *
 * The split. What the platform gives (a disk, a database, an object store) is
 * a `Runtime`: pi's `Storage`, the MCP table and the AG-UI thread table. Three
 * of them live here — memory (nothing on disk: `npm run dev`), SQLite (a laptop, a
 * server), and Firestore (Cloud Run, opened by `./gcp-cloudrun.ts`). Everything
 * above storage — the agent, the routes, the HTTP server — knows nothing about
 * the platform.
 *
 * One database per agent wherever it runs. On SQLite that is one file
 * (`data/agent.sqlite`) and one connection, with pi's tables under the `pi_`
 * prefix beside this server's own (`agui_threads`, `agui_state`, `mcp_servers`);
 * on Firestore it is pi's root collections under the same `pi_` prefix in the
 * agent's own database (`agent-<name>`); in the Worker it is the Durable Object's
 * SQLite, where pi's store already prefixes its tables with `pi_`.
 *
 * `STORAGE` picks one: `memory` | `sqlite` (default) | `firestore`.
 */
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { contentText } from "@earendil-works/pi-ai/utils/text";
import {
	createRegistry,
	Harness,
	LiveDoc,
	MemoryStorage,
	type AgentChange,
	type Conversation,
	type ConversationId,
	type ConversationWatch,
	type Cursor,
	type EntryRecord,
	type Extension,
	type Storage
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	Agent,
	type AgentSession,
	type AgentSessions,
	type AgentThreads,
	type SessionSettled,
	type SessionSettings,
	type SessionSummary,
	type SubmitOptions
} from "../agent/core.ts";
import {
	MemoryExtensionStore,
	SqlExtensionStore,
	bundledExtensions,
	extensionsState,
	type ExtensionStore
} from "../agent/extensions.ts";
import { nodeBuiltins } from "../agent/builtins.node.ts";
import { Mcp, SqlMcpStore, type McpRow, type McpSql, type McpSqlValue, type McpStore } from "../agent/mcp.ts";
import { GEMINI_MODELS, defaultModelFor, type ModelInfo } from "../agent/models.ts";
import { exportSnapshot, importSnapshot, type OwnedState } from "../agent/ownership.ts";
import { CORS, handle, type AgentApi, type ExtensionHttp, type OwnershipApi } from "../agent/routes.ts";
import { openFirestoreRuntime } from "./gcp-cloudrun.ts";

/**
 * What a platform gives the agent: pi's own storage, plus the two small tables
 * the agent keeps beside it (the MCP switchboard and the AG-UI threads).
 */
export interface Runtime extends OwnedState {
	/** Which bundled package extensions are switched on. */
	readonly extensions: ExtensionStore;
	/** What the process closes on shutdown — a file close is I/O, so it may be awaited. */
	close(): void | Promise<void>;
}

/**
 * The memory runtime: nothing is written anywhere. `npm run dev` uses it, so a
 * development run leaves no file, no directory and no row behind when it
 * stops.
 */
export function openMemoryRuntime(): Runtime {
	return {
		storage: new MemoryStorage(),
		mcp: new MemoryMcpStore(),
		threads: new MemoryThreads(),
		extensions: new MemoryExtensionStore(),
		close: () => undefined
	};
}

/**
 * The disk runtime: one SQLite file and one connection under `dataDir`
 * (`agent.sqlite`). pi's conversations, tasks and documents are the tables pi's
 * own schema creates under the `pi_` prefix, so they sit beside this server's
 * tables (`agui_threads`, `agui_state`, `mcp_servers`) in the same file and the
 * same connection: a backup, a move or a delete is one file, and nothing of one
 * layer can be left behind on its own.
 */
export async function openSqliteRuntime(dataDir: string): Promise<Runtime> {
	mkdirSync(dataDir, { recursive: true });
	const file = join(dataDir, "agent.sqlite");
	// The connection settings `openNodeSqliteDatabase` gives a file of its own:
	// a competing writer waits, and a commit is durable without an fsync each.
	const db = new DatabaseSync(file, { timeout: 5_000 });
	try {
		db.exec("PRAGMA journal_mode = WAL");
		db.exec("PRAGMA synchronous = NORMAL");
		db.exec("PRAGMA wal_autocheckpoint = 1000");
	} catch (error) {
		db.close();
		throw error;
	}
	// pi opens over this connection's facade, so its tables are created in the
	// same file; the facade owns the close of the connection.
	const storage = await SqliteStorage.open(new NodeSqliteDatabase(db), { prefix: PI_TABLE_PREFIX });
	return {
		storage,
		mcp: new SqlMcpStore(new NodeSql(db)),
		threads: new NodeThreads(db),
		extensions: new SqlExtensionStore(new NodeSql(db)),
		close: () => storage.close(BACKGROUND_CONTEXT)
	};
}

/**
 * The prefix of pi's tables wherever they share a database with the agent's own
 * tables — this file's `pi_*`, the Worker's Durable Object store, and the
 * Firestore collections `./firestore.ts` writes.
 */
const PI_TABLE_PREFIX = "pi_";

/** Everything `startAgentServer` reads, resolved by the entry that starts it. */
export interface AgentServerOptions {
	/** Where the agent keeps its conversations. */
	runtime: Runtime;
	/** The provider the models run on (Gemini, Workers AI via a local shim, …). */
	provider: Provider;
	/** The models this deployment offers, in picker order. */
	models: readonly ModelInfo[];
	/** `DEFAULT_MODEL`: the model a new session starts on. Unknown keeps `models[0]`. */
	defaultModel?: string;
	/** The agent's own instructions; `""` keeps pi's prompt. */
	systemPrompt: string;
	/** The bearer token the routes require; `""` leaves them open. */
	authToken: string;
	/** The name the page shows; `""` shows `OwnAgent`. */
	agentName?: string;
	port: number;
	/** The interface to listen on; `0.0.0.0` in a container, `127.0.0.1` on a laptop. */
	host: string;
	/** Where the conversations are, for the start-up log (`Firestore p · db`, a path, `memory`). */
	storageLabel: string;
	/** The package extensions this build bundles (`--ext`); none leaves the registry bare. */
	extensions?: readonly Extension[];
}

/** A server that is listening: its address, and the one call that stops it. */
export interface AgentServer {
	url: string;
	close(): Promise<void>;
}

/**
 * Open pi over `runtime`, put the routes on `port`, and start answering. The
 * caller owns `runtime` and the signal handlers; this returns once the socket
 * is open, or throws if it cannot listen.
 */
export async function startAgentServer(options: AgentServerOptions): Promise<AgentServer> {
	const models = createModels();
	models.setProvider(options.provider);

	const model = (id: string): Model<Api> => {
		const found = models.getModel(options.provider.id, id);
		if (found === undefined) throw new Error(`${options.provider.id} has no model ${id}.`);
		return found;
	};
	const defaultModel = model(defaultModelFor(options.defaultModel, options.models).id);
	const switchable = new Map(options.models.map((entry) => [entry.id, model(entry.id)] as const));

	const registry = createRegistry();
	const harness = await Harness.open(
		options.runtime.storage,
		{
			models,
			registry,
			// The conversation's files and shell, for `coding-tools` (a built-in) and
			// any `--ext` tool that asks: one environment per working directory, since
			// every local environment sees the same files anyway.
			env: (target) => executionEnv(target.cwd)
		},
		BACKGROUND_CONTEXT
	);
	// Work the last process left — a run cut off by a restart — continues now.
	harness.resume();

	const mcp = new Mcp(options.runtime.mcp, registry);
	await mcp.restore();
	void mcp.refreshAll().catch(() => undefined);

	const agent = new Agent({
		sessions: new NodeSessions(harness, options.runtime.storage, {
			model: { provider: defaultModel.provider, modelId: defaultModel.id }
		}),
		threads: options.runtime.threads,
		models: options.models,
		switchable,
		defaultModel,
		systemPrompt: options.systemPrompt,
		extensions: {
			bundled: options.extensions ?? [],
			builtins: nodeBuiltins(),
			store: options.runtime.extensions,
			registry
		}
	});
	// The bundled extensions are installed, with the switch each one was left on,
	// before the first request: a restart must not bring their tools back on.
	await agent.restoreExtensions();

	// `ctx.waitUntil` on this runtime: background work an extension left behind,
	// or a `POST /run` answered as JSON, is kept until it settles, its failure
	// logged instead of lost, and a shutdown gives it a moment before the process
	// goes. On Cloud Run this is the one promise the platform throttles CPU for
	// once the response is sent (request-based billing): a long turn can stall
	// between events unless the service runs with CPU always allocated
	// (`--no-cpu-throttling` or instance-based billing).
	const background = new Set<Promise<unknown>>();
	const waitUntil = (promise: Promise<unknown>): void => {
		const tracked: Promise<unknown> = Promise.resolve(promise)
			.catch((error: unknown) => {
				console.error("background work failed:", error);
			})
			.finally(() => {
				background.delete(tracked);
			});
		background.add(tracked);
	};
	const api = nodeApi(agent, mcp, options.models, defaultModel.id, waitUntil);
	const ownership: OwnershipApi = {
		export: () =>
			exportSnapshot(options.runtime, {
				...(options.agentName === undefined || options.agentName === "" ? {} : { name: options.agentName }),
				model: defaultModel.id,
				source: options.storageLabel
			}),
		// A moved agent brings its extension switches: apply them before the next request.
		import: async (snapshot) => {
			const result = await importSnapshot(options.runtime, snapshot);
			await agent.restoreExtensions();
			return result;
		}
	};
	const env = {
		AUTH_TOKEN: options.authToken,
		...(options.agentName === undefined ? {} : { AGENT_NAME: options.agentName })
	};
	const server = createServer((request, response) => {
		void respond(request, response, api, ownership, env, {
			serve: (name, request, subpath) => agent.extensionRequest(name, request, subpath, { waitUntil })
		});
	});
	await listen(server, options.port, options.host);

	console.log(`OwnAgent (Node ${process.versions.node})`);
	console.log(`  url:     http://${options.host}:${options.port}`);
	console.log(`  model:   ${defaultModel.id} (${options.models.map((entry) => entry.id).join(", ")})`);
	console.log(`  storage: ${options.storageLabel}`);
	console.log(
		options.authToken === ""
			? "  auth:    none — AUTH_TOKEN is not set, so anyone with the URL can use it"
			: "  auth:    AUTH_TOKEN (Authorization: Bearer <token>)"
	);
	console.log(
		options.systemPrompt === ""
			? "  prompt:  none (pi's default)"
			: `  prompt:  ${options.systemPrompt.split("\n").length} lines · ${options.systemPrompt.length} chars`
	);

	return {
		url: `http://${options.host}:${options.port}`,
		close: async () => {
			server.close();
			// A little time for what an extension left running; then let it go.
			if (background.size > 0) {
				await Promise.race([
					Promise.allSettled([...background]),
					new Promise((settle) => setTimeout(settle, 5_000))
				]);
			}
			await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
			await options.runtime.close();
		}
	};
}

/**
 * The agent's instructions, from `SYSTEM_PROMPT_FILE` when it is set and
 * `SYSTEM_PROMPT` otherwise: a file keeps a multi-line prompt out of the
 * environment-file quoting a deploy CLI would need.
 */
export function systemPromptText(): string {
	const file = process.env.SYSTEM_PROMPT_FILE?.trim() ?? "";
	if (file !== "") return readFileSync(resolve(file), "utf8").trim();
	return process.env.SYSTEM_PROMPT?.trim() ?? "";
}

/**
 * The files and shell a conversation's tools reach, for `coding-tools` and any
 * `--ext` tool that takes an environment. One per working directory: every
 * local environment sees the same files, so a chat stays in the process's one.
 */
const environments = new Map<string, ExecutionEnv>();
function executionEnv(cwd?: string): ExecutionEnv {
	const root = cwd ?? process.cwd();
	const known = environments.get(root);
	if (known !== undefined) return known;
	const env = new NodeExecutionEnv({ cwd: root });
	environments.set(root, env);
	return env;
}

/** `PORT`, checked. */export function portFrom(value: string | undefined, fallback: number): number {
	const port = Number(value ?? String(fallback));
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`PORT is not a valid port: ${value ?? ""}`);
	}
	return port;
}

/** Listen on `host:port`, resolving once the socket is open. */
function listen(server: Server, port: number, host: string): Promise<void> {
	return new Promise((settle, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			settle();
		});
	});
}

/** The routes' view of the agent, over one `Agent` in this process. */
function nodeApi(
	agent: Agent,
	mcp: Mcp,
	models: readonly ModelInfo[],
	defaultModel: string,
	waitUntil: (work: Promise<unknown>) => void
): AgentApi {
	const extensions = async () => extensionsState(await agent.extensionState(), await mcp.state());
	return {
		modelList: () => ({ default: defaultModel, models }),
		listThreads: () => agent.listThreads(),
		extensionsState: extensions,
		toggleExtension: async (name, enabled) => {
			await agent.toggleExtension(name, enabled);
			return extensions();
		},
		setExtensionConfig: async (name, config) => {
			await agent.setExtensionConfig(name, config);
			return extensions();
		},
		threadHistory: (id, limit) => agent.threadHistory(id, limit),
		subscribeThread: (id, signal) => agent.subscribe(id, signal),
		mcpState: () => mcp.state(),
		addMcp: (input) => mcp.add(input),
		toggleMcp: (id, enabled) => mcp.toggle(id, enabled),
		refreshMcp: (id) => mcp.refresh(id),
		removeMcp: (id) => mcp.remove(id),
		runResponse: async (run, signal) => agent.response(run, signal),
		// The run outlives the request: it is tracked above so a shutdown gives it
		// a moment, and its answer has been sent long before the model is done.
		startRun: async (run) => agent.acceptedRun(run, waitUntil)
	};
}

/** Hand one Node request to the routes, then write their answer to the socket. */
async function respond(
	request: IncomingMessage,
	response: ServerResponse,
	api: AgentApi,
	ownership: OwnershipApi,
	env: { AUTH_TOKEN: string; AGENT_NAME?: string },
	extensions: ExtensionHttp
): Promise<void> {
	// A client that hangs up aborts the request, which ends an AG-UI stream's watch.
	const abort = new AbortController();
	request.once("aborted", () => abort.abort());
	response.once("close", () => abort.abort());
	try {
		const answer = await handle(await toRequest(request, abort.signal), env, api, ownership, extensions);
		response.statusCode = answer.status;
		answer.headers.forEach((value, name) => response.setHeader(name, value));
		// Every answer is readable from a browser origin, as the Worker's are.
		for (const [name, value] of Object.entries(CORS)) response.setHeader(name, value);
		if (answer.body === null) {
			response.end();
			return;
		}
		const reader = answer.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!response.write(value)) await drained(response);
		}
		response.end();
	} catch (error) {
		if (abort.signal.aborted) return;
		console.error(error);
		if (!response.headersSent) response.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
		response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
	}
}

/** Wait for the socket to take what was written, so a slow client is not buffered whole. */
function drained(response: ServerResponse): Promise<void> {
	return new Promise((settle) => {
		response.once("drain", settle);
		response.once("close", settle);
	});
}

/** A Node request as the web `Request` the routes read. */
async function toRequest(request: IncomingMessage, signal: AbortSignal): Promise<Request> {
	const host = request.headers.host ?? "localhost";
	const url = new URL(request.url ?? "/", `http://${host}`);
	const headers = new Headers();
	for (const [name, value] of Object.entries(request.headers)) {
		if (value === undefined) continue;
		if (Array.isArray(value)) {
			for (const item of value) headers.append(name, item);
		} else {
			headers.set(name, value);
		}
	}
	const method = request.method ?? "GET";
	const init: RequestInit = { method, headers, signal };
	if (method !== "GET" && method !== "HEAD") {
		init.body = Readable.toWeb(request) as unknown as ReadableStream;
		// Node streams a request body only when told it is half-duplex, a field
		// the Workers `RequestInit` does not declare.
		(init as RequestInit & { duplex: "half" }).duplex = "half";
	}
	return new Request(url, init);
}

/** This server's conversations: pi's own, over the one `Harness`. */
class NodeSessions implements AgentSessions {
	private readonly harness: Harness;
	private readonly storage: Storage;
	private readonly defaults: AgentChange;

	constructor(harness: Harness, storage: Storage, defaults: AgentChange) {
		this.harness = harness;
		this.storage = storage;
		this.defaults = defaults;
	}

	get(id: string): AgentSession {
		return new NodeSession(this.harness, this.storage, id);
	}

	async create(): Promise<AgentSession> {
		const conversation = await this.harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: this.defaults },
			BACKGROUND_CONTEXT
		);
		return new NodeSession(this.harness, this.storage, String(conversation.id));
	}

	async list(): Promise<SessionSummary[]> {
		const sessions: SessionSummary[] = [];
		let cursor: Cursor | undefined;
		for (;;) {
			const page = await this.storage.scanConversations({}, 100, cursor, BACKGROUND_CONTEXT);
			for (const record of page.items) {
				const live = await this.harness.snapshot(LiveDoc, record.id, BACKGROUND_CONTEXT);
				const session: SessionSummary = { id: String(record.id), busy: live?.run !== undefined };
				if (record.parent !== undefined) session.parent = String(record.parent.conversationId);
				sessions.push(session);
			}
			if (page.next === undefined) return sessions;
			cursor = page.next;
		}
	}
}

/** One pi conversation in this process, as `Agent` uses it. */
class NodeSession implements AgentSession {
	readonly id: string;
	private readonly harness: Harness;
	private readonly storage: Storage;

	constructor(harness: Harness, storage: Storage, id: string) {
		this.harness = harness;
		this.storage = storage;
		this.id = id;
	}

	/** The conversation pi keeps for this id. */
	private async conversation(context = BACKGROUND_CONTEXT): Promise<Conversation | undefined> {
		return this.harness.conversation(conversationId(this.id), context);
	}

	async exists(): Promise<boolean> {
		return (await this.conversation()) !== undefined;
	}

	async settings(): Promise<SessionSettings> {
		const conversation = await this.conversation();
		if (conversation === undefined) throw new Error(`Unknown pi session ${this.id}`);
		const agent = await conversation.agent(BACKGROUND_CONTEXT);
		return { model: agent.model, instructions: agent.instructions, thinkingLevel: agent.thinkingLevel };
	}

	async configure(change: AgentChange): Promise<void> {
		await (await this.required()).configure(change, BACKGROUND_CONTEXT);
	}

	async setModel(model: Model<Api>): Promise<void> {
		await this.configure({ model: { provider: model.provider, modelId: model.id } });
	}

	async messages(): Promise<EntryRecord[]> {
		return [...(await (await this.required()).context(BACKGROUND_CONTEXT)).entries];
	}

	async entries(
		query: { order?: "ascending" | "descending" },
		limit: number
	): Promise<{ items: readonly EntryRecord[] }> {
		return (await this.required()).entries(query, limit, undefined, BACKGROUND_CONTEXT);
	}

	async watch(): Promise<ConversationWatch> {
		return (await this.required()).watch(BACKGROUND_CONTEXT);
	}

	async submit(input: string, options?: SubmitOptions): Promise<{ operationId: string }> {
		const operationId = options?.operationId ?? crypto.randomUUID();
		await (await this.required()).submit(
			{ type: "input", content: input, requestId: operationId, ...(options?.whenBusy === undefined ? {} : { whenBusy: options.whenBusy }) },
			BACKGROUND_CONTEXT
		);
		return { operationId };
	}

	/**
	 * Wait for the operation `submit()` admitted, then read the answer's text
	 * from the transcript. `signal` stops only this wait, not the run.
	 */
	async wait(operationId: string, signal?: AbortSignal): Promise<SessionSettled> {
		const context = signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
		const record = await this.storage.submissionByRequest(conversationId(this.id), operationId, context);
		if (record === undefined) return { status: "unanswered", reason: "not_found" };
		const submission = await this.harness.submission(record.id, context);
		if (submission === undefined) return { status: "unanswered", reason: "not_found" };

		const settled = await submission.wait(context);
		if (settled.status === "unanswered") return { status: "unanswered", reason: settled.reason };
		if (settled.type === "write") return { status: "done" };

		const page = await (
			await this.required()
		).entries({ minEntryId: settled.answer, maxEntryId: settled.answer }, 1, undefined, context);
		return { status: "done", text: assistantText(page.items[0]) };
	}

	/** The conversation, or the error pi's own session handle would throw. */
	private async required(): Promise<Conversation> {
		const conversation = await this.conversation();
		if (conversation === undefined) throw new Error(`Unknown pi session ${this.id}`);
		return conversation;
	}
}

/** The text of the assistant entry a run ended on. */
function assistantText(entry: EntryRecord | undefined): string {
	const message = entry?.model?.[0];
	if (message?.role !== "assistant") return "";
	return contentText(message.content, "");
}

/** A pi session's id, as pi's numeric conversation id. */
function conversationId(session: string): ConversationId {
	return Number(session) as ConversationId;
}

/** This server's own tables in `agent.sqlite`: MCP servers, AG-UI threads and state (pi's are `pi_*`). */
class NodeThreads implements AgentThreads {
	private readonly db: DatabaseSync;

	constructor(db: DatabaseSync) {
		this.db = db;
		db.exec(
			"CREATE TABLE IF NOT EXISTS agui_threads (thread_id TEXT PRIMARY KEY, session_id TEXT NOT NULL);" +
				"CREATE TABLE IF NOT EXISTS agui_state (thread_id TEXT PRIMARY KEY, state TEXT NOT NULL);"
		);
	}

	async session(threadId: string): Promise<string | undefined> {
		const row = this.db.prepare("SELECT session_id FROM agui_threads WHERE thread_id = ?").get(threadId);
		return row === undefined ? undefined : String(row.session_id);
	}

	async link(threadId: string, sessionId: string): Promise<void> {
		this.db
			.prepare("INSERT OR IGNORE INTO agui_threads (thread_id, session_id) VALUES (?, ?)")
			.run(threadId, sessionId);
	}

	async list(): Promise<string[]> {
		return this.db
			.prepare("SELECT thread_id FROM agui_threads ORDER BY thread_id")
			.all()
			.map((row) => String(row.thread_id));
	}

	async state(threadId: string): Promise<Record<string, unknown>> {
		const row = this.db.prepare("SELECT state FROM agui_state WHERE thread_id = ?").get(threadId);
		if (row === undefined) return {};
		try {
			const parsed: unknown = JSON.parse(String(row.state));
			return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		} catch {
			return {};
		}
	}

	async saveState(threadId: string, state: Record<string, unknown>): Promise<void> {
		this.db
			.prepare("INSERT OR REPLACE INTO agui_state (thread_id, state) VALUES (?, ?)")
			.run(threadId, JSON.stringify(state));
	}
}

/** The memory runtime's AG-UI threads: a map, gone with the process. */
class MemoryThreads implements AgentThreads {
	private readonly sessions = new Map<string, string>();
	private readonly states = new Map<string, Record<string, unknown>>();

	async session(threadId: string): Promise<string | undefined> {
		return this.sessions.get(threadId);
	}

	async link(threadId: string, sessionId: string): Promise<void> {
		if (!this.sessions.has(threadId)) this.sessions.set(threadId, sessionId);
	}

	async list(): Promise<string[]> {
		return [...this.sessions.keys()];
	}

	async state(threadId: string): Promise<Record<string, unknown>> {
		return this.states.get(threadId) ?? {};
	}

	async saveState(threadId: string, state: Record<string, unknown>): Promise<void> {
		this.states.set(threadId, state);
	}
}

/** The memory runtime's MCP servers: a map, gone with the process. */
class MemoryMcpStore implements McpStore {
	private readonly rows = new Map<string, McpRow>();

	async list(): Promise<McpRow[]> {
		return [...this.rows.values()].sort((left, right) => left.updated_at - right.updated_at);
	}

	async get(id: string): Promise<McpRow | undefined> {
		return this.rows.get(id);
	}

	async put(row: McpRow): Promise<void> {
		this.rows.set(row.id, row);
	}

	async delete(id: string): Promise<void> {
		this.rows.delete(id);
	}
}

/** `McpSql` over one `node:sqlite` database: the Durable Object's `SqlStorage` surface. */
class NodeSql implements McpSql {
	private readonly db: DatabaseSync;

	constructor(db: DatabaseSync) {
		this.db = db;
	}

	/**
	 * Run `query` now, as the Durable Object's `SqlStorage.exec()` does — a
	 * `CREATE TABLE` and an `INSERT` take effect without a read — and keep the
	 * rows for `toArray()`.
	 */
	exec<T extends Record<string, McpSqlValue>>(query: string, ...bindings: McpSqlValue[]): { toArray(): T[] } {
		const statement = this.db.prepare(query);
		const input = inputValues(bindings);
		const rows = input.length === 0 ? statement.all() : statement.all(...input);
		return { toArray: () => rows as unknown as T[] };
	}
}

/** `McpSql` bindings as `node:sqlite` takes them: a buffer goes in as its bytes. */
function inputValues(bindings: McpSqlValue[]): Array<null | number | bigint | string | Uint8Array> {
	const input: Array<null | number | bigint | string | Uint8Array> = [];
	for (const value of bindings) input.push(value instanceof ArrayBuffer ? new Uint8Array(value) : value);
	return input;
}

/** The storage this process was told to use. */
type StorageBackend = "memory" | "sqlite" | "firestore";

/** `STORAGE`, checked against what this build can open. */
function storageBackend(): StorageBackend {
	const requested = (process.env.STORAGE ?? "").trim().toLowerCase();
	if (requested === "") return process.env.FIRESTORE_PROJECT_ID === undefined || process.env.FIRESTORE_PROJECT_ID === ""
		? "sqlite"
		: "firestore";
	if (requested !== "memory" && requested !== "sqlite" && requested !== "firestore") {
		throw new Error(`STORAGE must be memory, sqlite or firestore: ${requested}`);
	}
	return requested;
}

async function main(): Promise<void> {
	const key = (process.env.GEMINI_API_KEY ?? "").trim();
	if (key === "") {
		console.error(
			"\nGEMINI_API_KEY is not set.\n" +
				"  Create a free key at Google AI Studio (https://aistudio.google.com/apikey),\n" +
				"  then start with GEMINI_API_KEY=... or let `ownagent create` set it."
		);
		process.exit(1);
	}

	const backend = storageBackend();
	const dataDir = resolve(process.env.DATA_DIR?.trim() || "./data");
	const runtime =
		backend === "memory"
			? openMemoryRuntime()
			: backend === "sqlite"
				? await openSqliteRuntime(dataDir)
				: await openFirestoreRuntime();
	const storageLabel =
		backend === "memory"
			? "memory (inside this process — gone when it stops)"
			: backend === "sqlite"
				? dataDir
				: `Firestore ${process.env.FIRESTORE_PROJECT_ID ?? ""} · database ${process.env.FIRESTORE_DATABASE ?? "(default)"}`;

	const server = await startAgentServer({
		runtime,
		provider: googleProvider(),
		models: GEMINI_MODELS,
		defaultModel: process.env.DEFAULT_MODEL,
		systemPrompt: systemPromptText(),
		authToken: process.env.AUTH_TOKEN?.trim() ?? "",
		agentName: process.env.AGENT_NAME?.trim() ?? "",
		port: portFrom(process.env.PORT, 8787),
		// A laptop server stays on this machine; `HOST=0.0.0.0` opens it to the LAN.
		host: process.env.HOST?.trim() || "127.0.0.1",
		storageLabel,
		// `ownagent create --ext` bundles a generated entry that sets these before
		// this module starts; a build without it carries no package extensions.
		extensions: bundledExtensions()
	});

	let closing = false;
	const shutdown = async (signal: string): Promise<void> => {
		if (closing) return;
		closing = true;
		console.log(`\n${signal} — shutting down`);
		await server.close().catch(() => undefined);
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

// Only when run as the entry: the tests import this module for its pieces.
// `realpath` because a `bin` and the bundle it links to are the same program.
function isEntry(): boolean {
	const invoked = process.argv[1];
	if (invoked === undefined) return false;
	try {
		return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return import.meta.url === pathToFileURL(invoked).href;
	}
}

if (isEntry()) {
	main().catch((error: unknown) => {
		console.error(`\n${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	});
}
