/**
 * The Cloudflare Workers runtime: one Durable Object hosts the agent, and its
 * SQLite under `ctx.storage` is the only storage. The agent and its routes come
 * from `src/agent/`, so the same agent also runs on a plain Node server or on
 * Cloud Run; what lives here is the Durable Object glue, the Worker routing,
 * and the object's own export/import of its whole state.
 */
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createRegistry,
	Harness,
	type AgentChange,
	type Conversation,
	type ConversationId,
	type ConversationWatch,
	type EntryRecord,
	type Storage
} from "@earendil-works/pi-durable";
import type { Api, Model } from "@earendil-works/pi-ai";
import { PiHarness, type PiSession } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import {
	Agent as CoreAgent,
	type AgentSession,
	type AgentSessions,
	type AgentThreads,
	type SessionSettled,
	type SessionSettings,
	type SessionSummary
} from "../agent/core.ts";
import type { AgentRun } from "../agent/agui.ts";
import { Mcp, SqlMcpStore, type McpState } from "../agent/mcp.ts";
import type { ModelInfo } from "../agent/models.ts";
import { configuredProviders } from "../agent/models.ts";
import { keyedProvider } from "../agent/providers.ts";
import { ModelCatalog, type AuthContext } from "../agent/registry.ts";
import { exportSnapshot, importSnapshot, type ImportResult, type Snapshot } from "../agent/ownership.ts";
import { CORS, handle, type AgentApi, type ThreadInfo } from "../agent/routes.ts";

export interface Env {
	/** Workers AI binding: the models run on it, so no API key is needed. */
	AI: Ai;
	/** The one Durable Object that hosts the agent: every conversation lives in it. */
	AGENT: DurableObjectNamespace<Agent>;
	/**
	 * The bearer token the agent's routes require, set as a Worker secret so the
	 * deployment is the owner's alone. Left unset (local dev, a preview) the
	 * routes stay open.
	 */
	AUTH_TOKEN?: string;
	/** The name the chat page shows, set per deployment. */
	AGENT_NAME?: string;
	/** The model a new session starts on, one of `GET /models`' ids (a custom id works too). */
	DEFAULT_MODEL?: string;
	/** The agent's own instructions, written as pi's `agent.instructions`. */
	SYSTEM_PROMPT?: string;
	/**
	 * Provider keys, put on the Worker as secrets by `ownagent create` and
	 * `ownagent upgrade`. Workers AI needs none; each key there adds that
	 * provider's models to `GET /models`, and any of them can answer a turn.
	 */
	GEMINI_API_KEY?: string;
	OPENAI_API_KEY?: string;
	ANTHROPIC_API_KEY?: string;
	OPENROUTER_API_KEY?: string;
}

/**
 * The name of the one Durable Object that hosts the agent. Every request goes
 * to it, whatever its `sessionId`: the object keeps all of the agent's
 * conversations in its own SQLite.
 */
const INSTANCE = "agent";

/**
 * What this Worker calls on the object, as RPC. Spelled out rather than taken
 * from `Agent` itself: a stub expands every member of the class, and a
 * snapshot's records nest deeply enough to exhaust the compiler there.
 */
interface AgentRpc {
	modelList(): Promise<{ default: string; models: readonly ModelInfo[] }>;
	listThreads(): Promise<ThreadInfo[]>;
	mcpState(): Promise<McpState>;
	addMcp(input: { name?: string; url: string; headers?: Record<string, string> }): Promise<McpState>;
	toggleMcp(id: string, enabled: boolean): Promise<McpState>;
	refreshMcp(id?: string): Promise<McpState>;
	removeMcp(id: string): Promise<McpState>;
	exportState(): Promise<Snapshot>;
	importState(snapshot: Snapshot): Promise<ImportResult>;
	fetch(request: Request): Promise<Response>;
}

/** The one Durable Object that hosts the agent, for a route that needs its RPC. */
function agentFor(env: Env): AgentRpc {
	return env.AGENT.get(env.AGENT.idFromName(INSTANCE)) as unknown as AgentRpc;
}

export default {
	async fetch(request, env): Promise<Response> {
		const response = await handle(request, env, workerApi(env), {
			export: async (): Promise<Snapshot> => agentFor(env).exportState(),
			import: async (snapshot: Snapshot): Promise<ImportResult> => agentFor(env).importState(snapshot)
		});
		// Every answer, the SSE stream included, is readable from a browser origin.
		const headers = new Headers(response.headers);
		for (const [name, value] of Object.entries(CORS)) headers.set(name, value);
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers
		});
	}
} satisfies ExportedHandler<Env>;

/**
 * The routes' view of the agent: every call is RPC to the one Durable Object,
 * except `POST /run`, which goes through the object's `fetch()` so the
 * answer streams as the model writes it (an RPC returns once, at the end).
 */
function workerApi(env: Env): AgentApi {
	return {
		// Read from the object, not recomputed here: a custom `DEFAULT_MODEL` is part
		// of the list, and only the object knows which providers it registered.
		modelList: () => agentFor(env).modelList(),
		listThreads: () => agentFor(env).listThreads(),
		mcpState: () => agentFor(env).mcpState(),
		addMcp: (input) => agentFor(env).addMcp(input),
		toggleMcp: (id, enabled) => agentFor(env).toggleMcp(id, enabled),
		refreshMcp: (id) => agentFor(env).refreshMcp(id),
		removeMcp: (id) => agentFor(env).removeMcp(id),
		runResponse: (run, signal) =>
			agentFor(env).fetch(
				new Request("https://agent/run", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(run),
					signal
				})
			)
	};
}

/**
 * Hosts pi-durable in a Durable Object: pi keeps every conversation's
 * transcript, inbox, tasks and documents in this object's SQLite, and the
 * Lifecycle wakes it when work is due after an eviction.
 *
 * `PiHarness` opens pi's store with its `pi_` table prefix, so pi's tables sit
 * beside this object's own (`mcp_servers`, the AG-UI thread tables) in the one
 * database — the same naming the Node (`agent.sqlite`) and Firestore
 * (`agent-<name>`) runtimes use.
 */
export class Agent extends DurableObject<Env> {
	ai = createAI({ binding: this.env.AI });
	// One registry per object: pi keeps every Harness subscribed to it until close.
	registry = createRegistry();
	/**
	 * Workers AI (through the `AI` binding) plus every provider a key was set
	 * for: one registry, so a session's model — provider and id — resolves on
	 * every turn and a conversation may move between providers.
	 */
	catalog = new ModelCatalog(
		configuredProviders(this.bindings(), ["cloudflare-workers-ai"]).map((id) => ({
			id,
			provider: id === "cloudflare-workers-ai" ? this.ai.provider : keyedProvider(id)
		})),
		{
			authContext: this.authContext(),
			...(this.env.DEFAULT_MODEL === undefined ? {} : { defaultModel: this.env.DEFAULT_MODEL })
		}
	);

	/** The model a new session starts on: this deployment's `DEFAULT_MODEL`, else the first offered. */
	defaultModel = this.catalog.defaultModel;

	/** pi's storage over this object's SQLite, kept so a snapshot can read it. */
	storage: Storage | undefined;

	harness = new PiHarness({
		harness: ({ storage, context, onWake }) => {
			this.storage = storage as unknown as Storage;
			return Harness.open(storage, { models: this.catalog.registry, registry: this.registry, onWake }, context);
		},
		defaults: { model: this.defaultModel }
	});

	lifecycle = Lifecycle.install(this).use(this.harness);

	/** The object's AG-UI threads, in its SQLite. */
	threads = new DurableThreads(this.ctx.storage.sql);

	/** The remote MCP servers this object has, restored on every wake. */
	mcp = new Mcp(new SqlMcpStore(this.ctx.storage.sql), this.registry);

	/** The runtime-independent agent: sessions, model choice, AG-UI runs. */
	agent = new CoreAgent({
		sessions: new HarnessSessions(this.harness),
		threads: this.threads,
		models: this.catalog.models,
		resolveModel: (value) => this.catalog.resolve(value),
		defaultModel: this.defaultModel,
		systemPrompt: this.env.SYSTEM_PROMPT ?? ""
	});

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// The tools stored for each enabled server are installed before the first
		// request; the network refresh follows without holding a request up.
		// Nothing is registered by default: a fresh object has no tools at all.
		void this.mcp
			.restore()
			.then(() => this.mcp.refreshAll())
			.catch(() => undefined);
	}

	/** pi's storage, opening the harness first when nothing has needed it yet. */
	private async piStorage(): Promise<Storage> {
		if (this.storage === undefined) await this.harness.pi();
		if (this.storage === undefined) throw new Error("Could not open pi storage.");
		return this.storage;
	}

	/** `GET /_export`: the whole of this object's state as one snapshot. */
	async exportState(): Promise<Snapshot> {
		return exportSnapshot(
			{ storage: await this.piStorage(), threads: this.threads, mcp: new SqlMcpStore(this.ctx.storage.sql) },
			{
				...(this.env.AGENT_NAME === undefined ? {} : { name: this.env.AGENT_NAME }),
				model: this.defaultModel.id,
				source: "cloudflare workers (Durable Object SQLite)"
			}
		);
	}

	/** `POST /_import`: write a snapshot back into this object's storage. */
	async importState(snapshot: Snapshot): Promise<ImportResult> {
		const result = await importSnapshot(
			{ storage: await this.piStorage(), threads: this.threads, mcp: new SqlMcpStore(this.ctx.storage.sql) },
			snapshot
		);
		// The snapshot may have brought MCP servers: install what they list.
		await this.mcp.restore();
		void this.mcp.refreshAll().catch(() => undefined);
		return result;
	}

	/** `GET /mcp`: MCP servers and the live tool list. */
	async mcpState(): Promise<McpState> {
		return this.mcp.state();
	}

	/** `POST /mcp/:id/toggle`: switch one MCP server's tools on or off. */
	async toggleMcp(id: string, enabled: boolean): Promise<McpState> {
		return this.mcp.toggle(id, enabled);
	}

	/** `POST /mcp`: register a remote MCP server and list its tools. */
	async addMcp(input: { name?: string; url: string; headers?: Record<string, string> }): Promise<McpState> {
		return this.mcp.add(input);
	}

	/** `DELETE /mcp/:id`: forget a server and its tools. */
	async removeMcp(id: string): Promise<McpState> {
		return this.mcp.remove(id);
	}

	/** `POST /mcp/:id/refresh`: reconnect one server, or every enabled server. */
	async refreshMcp(id?: string): Promise<McpState> {
		return this.mcp.refresh(id);
	}

	/** `GET /models`: the models this deployment offers, and the one it starts on. */
	modelList(): { default: string; models: readonly ModelInfo[] } {
		return this.agent.modelList();
	}

	/** `GET /threads`: the newest conversations. */
	async listThreads(): Promise<ThreadInfo[]> {
		return this.agent.listThreads();
	}

	/**
	 * This object's bindings as the env vars the providers read a key from: a
	 * Worker's `vars` and secrets both arrive as string bindings here, while
	 * pi-ai's default context reads `process.env`, which workerd does not fill.
	 */
	private bindings(): Record<string, string | undefined> {
		const values: Record<string, string | undefined> = {};
		for (const [name, value] of Object.entries(this.env as unknown as Record<string, unknown>)) {
			if (typeof value === "string") values[name] = value;
		}
		return values;
	}

	/** The bindings above as the auth context pi-ai resolves a provider key through. */
	private authContext(): AuthContext {
		const bindings = this.bindings();
		return {
			env: async (name) => bindings[name],
			fileExists: async () => false
		};
	}

	/**
	 * AG-UI's `POST /run`, over the object's own `fetch()` so the answer
	 * streams: RPC returns once, with the whole run. The worker validates the
	 * input before it gets here, so this reads the normalized `AgentRun`.
	 */
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/run" && request.method === "POST") {
			// One AG-UI run as an SSE stream, as both runtimes hand it back.
			return this.agent.response((await request.json()) as AgentRun, request.signal);
		}
		return new Response("Not found", { status: 404 });
	}
}

/** The object's sessions: `PiHarness`'s, one per pi conversation. */
class HarnessSessions implements AgentSessions {
	private readonly harness: PiHarness;

	constructor(harness: PiHarness) {
		this.harness = harness;
	}

	get(id: string): AgentSession {
		return new HarnessSession(this.harness, id);
	}

	async create(): Promise<AgentSession> {
		const session = await this.harness.sessions.create();
		return new HarnessSession(this.harness, session.id);
	}

	async list(): Promise<SessionSummary[]> {
		return this.harness.sessions.list();
	}
}

/** One pi conversation in the object, as the core `Agent` uses it. */
class HarnessSession implements AgentSession {
	readonly id: string;
	private readonly harness: PiHarness;

	constructor(harness: PiHarness, id: string) {
		this.harness = harness;
		this.id = id;
	}

	/** The pi session handle `PiHarness` addresses this conversation by. */
	private session(): PiSession {
		return this.harness.sessions.get(this.id);
	}

	/** The conversation pi keeps for this id, once it exists. */
	private async conversation(): Promise<Conversation> {
		const pi = await this.harness.pi();
		const conversation = await pi.conversation(conversationId(this.id), BACKGROUND_CONTEXT);
		if (conversation === undefined) throw new Error(`Unknown pi session ${this.id}`);
		return conversation;
	}

	async exists(): Promise<boolean> {
		const pi = await this.harness.pi();
		return (await pi.conversation(conversationId(this.id), BACKGROUND_CONTEXT)) !== undefined;
	}

	async settings(): Promise<SessionSettings> {
		const agent = await (await this.conversation()).agent(BACKGROUND_CONTEXT);
		return { model: agent.model, instructions: agent.instructions, thinkingLevel: agent.thinkingLevel };
	}

	async configure(change: AgentChange): Promise<void> {
		await (await this.conversation()).configure(change, BACKGROUND_CONTEXT);
	}

	async setModel(model: Model<Api>): Promise<void> {
		await this.session().setModel(model);
	}

	messages(): Promise<EntryRecord[]> {
		return this.session().messages();
	}

	async entries(
		query: { order?: "ascending" | "descending" },
		limit: number
	): Promise<{ items: readonly EntryRecord[] }> {
		return this.session().entries(query, limit);
	}

	watch(): Promise<ConversationWatch> {
		return this.session().watch();
	}

	async submit(input: string): Promise<{ operationId: string }> {
		const receipt = await this.session().submit(input);
		return { operationId: receipt.operationId };
	}

	async wait(operationId: string, signal?: AbortSignal): Promise<SessionSettled> {
		const settled = await this.session().wait(operationId, signal);
		return { status: settled.status, reason: settled.reason, text: settled.text };
	}
}

/** The object's AG-UI thread table: `agui_threads` and `agui_state` in its SQLite. */
class DurableThreads implements AgentThreads {
	private readonly sql: SqlStorage;

	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	async session(threadId: string): Promise<string | undefined> {
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS agui_threads (thread_id TEXT PRIMARY KEY, session_id TEXT NOT NULL)"
		);
		const rows = this.sql
			.exec<{ session_id: string }>(
				"SELECT session_id FROM agui_threads WHERE thread_id = ?",
				threadId
			)
			.toArray();
		return rows[0]?.session_id;
	}

	async link(threadId: string, sessionId: string): Promise<void> {
		this.sql.exec(
			"INSERT OR IGNORE INTO agui_threads (thread_id, session_id) VALUES (?, ?)",
			threadId,
			sessionId
		);
	}

	async list(): Promise<string[]> {
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS agui_threads (thread_id TEXT PRIMARY KEY, session_id TEXT NOT NULL)"
		);
		return this.sql
			.exec<{ thread_id: string }>("SELECT thread_id FROM agui_threads ORDER BY thread_id")
			.toArray()
			.map((row) => row.thread_id);
	}

	async state(threadId: string): Promise<Record<string, unknown>> {
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS agui_state (thread_id TEXT PRIMARY KEY, state TEXT NOT NULL)"
		);
		const rows = this.sql
			.exec<{ state: string }>("SELECT state FROM agui_state WHERE thread_id = ?", threadId)
			.toArray();
		if (rows[0] === undefined) return {};
		try {
			const parsed: unknown = JSON.parse(rows[0].state);
			return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		} catch {
			return {};
		}
	}

	async saveState(threadId: string, state: Record<string, unknown>): Promise<void> {
		this.sql.exec(
			"INSERT OR REPLACE INTO agui_state (thread_id, state) VALUES (?, ?)",
			threadId,
			JSON.stringify(state)
		);
	}
}

/** A pi session's id, as pi's numeric conversation id. */
function conversationId(session: string): ConversationId {
	return Number(session) as ConversationId;
}
