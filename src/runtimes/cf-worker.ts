/**
 * The Cloudflare Workers runtime: one Durable Object hosts the agent, and its
 * SQLite under `ctx.storage` is the only storage. The agent and its routes come
 * from `src/agent/`, so the same agent also runs on a plain Node server or on
 * Cloud Run; what lives here is the Durable Object glue, the Worker routing,
 * and the object's own export/import of its whole state.
 */
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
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
	type AgentConversation,
	type AgentConversations,
	type ConversationSettled,
	type ConversationSettings,
	type ConversationSummary,
	type SubmitOptions
} from "../agent/core.ts";
import type { AgentRun } from "../agent/agui.ts";
import {
	SqlExtensionStore,
	bundledExtensions,
	extensionPath,
	extensionsState,
	type ExtensionsState
} from "../agent/extensions.ts";
import { workerBuiltins } from "../agent/builtins.worker.ts";
import { Mcp, SqlMcpStore, type McpState } from "../agent/mcp.ts";
import { DurableThreads } from "./durable-threads.ts";
import { WORKERS_AI_MODELS, defaultModelFor, type ModelInfo } from "../agent/models.ts";
import { exportSnapshot, importSnapshot, type ImportResult, type Snapshot } from "../agent/ownership.ts";
import { CORS, handle, type AcceptedRun, type AgentApi, type OwnershipApi, type ThreadHistory, type ThreadInfo } from "../agent/routes.ts";

export interface Env {
	/** Workers AI binding: the models run on it, so no API key is needed. */
	AI: Ai;
	/** The one Durable Object that hosts the agent: every conversation lives in it. */
	AGENT: DurableObjectNamespace<Agent>;
	/**
	 * The bearer token the agent's routes require. It is written as a Worker var
	 * (`wrangler.jsonc` `vars`), so this CLI can read it back and keep it on an
	 * upgrade or a move. Left unset (local dev, a preview) the routes stay open.
	 */
	AUTH_TOKEN?: string;
	/** The name the chat page shows, set per deployment. */
	AGENT_NAME?: string;
	/** The model a new conversation starts on, one of `WORKERS_AI_MODELS`' ids. */
	DEFAULT_MODEL?: string;
	/** The agent's own instructions, written as pi's `agent.instructions`. */
	SYSTEM_PROMPT?: string;
}

/** The models a conversation can switch to; every id is on the `cloudflare` provider's list. */
const MODELS: readonly ModelInfo[] = WORKERS_AI_MODELS;

/**
 * The name of the one Durable Object that hosts the agent. Every request goes
 * to it, whatever its `conversationId`: the object keeps all of the agent's
 * conversations in its own SQLite.
 */
const INSTANCE = "agent";

/**
 * What this Worker calls on the object, as RPC. Spelled out rather than taken
 * from `Agent` itself: a stub expands every member of the class, and a
 * snapshot's records nest deeply enough to exhaust the compiler there.
 */
interface AgentRpc {
	listThreads(): Promise<ThreadInfo[]>;
	extensionsState(): Promise<ExtensionsState>;
	toggleExtension(name: string, enabled: boolean): Promise<ExtensionsState>;
	setExtensionConfig(name: string, config: Record<string, string>): Promise<ExtensionsState>;
	threadHistory(id: string, limit?: number): Promise<ThreadHistory | undefined>;
	abortThread(id: string): Promise<{ aborted: boolean } | undefined>;
	mcpState(): Promise<McpState>;
	addMcp(input: { name?: string; url: string; headers?: Record<string, string> }): Promise<McpState>;
	toggleMcp(id: string, enabled: boolean): Promise<McpState>;
	refreshMcp(id?: string): Promise<McpState>;
	removeMcp(id: string): Promise<McpState>;
	exportState(): Promise<Snapshot>;
	importState(snapshot: Snapshot): Promise<ImportResult>;
	startRun(run: AgentRun): Promise<AcceptedRun>;
	fetch(request: Request): Promise<Response>;
}

/** The one Durable Object that hosts the agent, for a route that needs its RPC. */
function agentFor(env: Env): AgentRpc {
	return env.AGENT.get(env.AGENT.idFromName(INSTANCE)) as unknown as AgentRpc;
}

/** `/_export` and `/_import`, which read and write the object's whole state. */
function ownershipOf(env: Env): OwnershipApi {
	return {
		export: async (): Promise<Snapshot> => agentFor(env).exportState(),
		import: async (snapshot: Snapshot): Promise<ImportResult> => agentFor(env).importState(snapshot)
	};
}

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		// `/ext/<name>` is the extension's own route, in the object: the request
		// goes to the object as it came (URL, headers, body), so a webhook's
		// signature is still over the bytes that were sent. Not through
		// `handle()`: that would answer from the Worker, away from the extension.
		const extension = extensionPath(url.pathname);
		const response =
			extension === undefined
				? await handle(request, env, workerApi(env), ownershipOf(env))
				: await agentFor(env).fetch(request);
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
		modelList: () => {
			const model = defaultModelFor(env.DEFAULT_MODEL, MODELS);
			return { default: model.id, models: MODELS };
		},
		listThreads: () => agentFor(env).listThreads(),
		extensionsState: () => agentFor(env).extensionsState(),
		toggleExtension: (name, enabled) => agentFor(env).toggleExtension(name, enabled),
		setExtensionConfig: (name, config) => agentFor(env).setExtensionConfig(name, config),
		threadHistory: (id, limit) => agentFor(env).threadHistory(id, limit),
		abortThread: (id) => agentFor(env).abortThread(id),
		mcpState: () => agentFor(env).mcpState(),
		addMcp: (input) => agentFor(env).addMcp(input),
		toggleMcp: (id, enabled) => agentFor(env).toggleMcp(id, enabled),
		refreshMcp: (id) => agentFor(env).refreshMcp(id),
		removeMcp: (id) => agentFor(env).removeMcp(id),
		// The run itself stays in the object: its `ctx.waitUntil` is what keeps it
		// going once the Worker has answered, so this is RPC that returns at once.
		startRun: (run) => agentFor(env).startRun(run),
		// A subscription is a stream, so it goes through the object's `fetch()`
		// like a run's answer does; the request's abort signal follows the client.
		subscribeThread: (id, signal) =>
			agentFor(env).fetch(
				new Request(`https://agent/subscribe?threadId=${encodeURIComponent(id)}`, {
					headers: { accept: "text/event-stream" },
					signal
				})
			),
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
 * beside this object's own (`mcp_servers`, `agui_threads`) in the one
 * database — the same naming the Node (`agent.sqlite`) and Firestore
 * (`agent-<name>`) runtimes use.
 */
export class Agent extends DurableObject<Env> {
	ai = createAI({ binding: this.env.AI });
	// One registry per object: pi keeps every Harness subscribed to it until close.
	registry = createRegistry();
	/** The model a new conversation starts on: this deployment's `DEFAULT_MODEL`, else the built-in one. */
	defaultModel = this.ai(defaultModelFor(this.env.DEFAULT_MODEL, MODELS).id);

	/**
	 * The models a conversation can switch to, built once per object: `PiHarness`
	 * stores a conversation's model as provider and id and resolves it against the
	 * `Models` registry the factory opens pi with, so every id here is one that
	 * registry lists.
	 */
	switchable = new Map(MODELS.map((model) => [model.id, this.ai(model.id)] as const));

	/** pi's storage over this object's SQLite, kept so a snapshot can read it. */
	storage: Storage | undefined;

	harness = new PiHarness({
		harness: ({ storage, context, onWake }) => {
			this.storage = storage as unknown as Storage;
			const models = createModels();
			models.setProvider(this.ai.provider);
			return Harness.open(storage, { models, registry: this.registry, onWake }, context);
		},
		defaults: { model: this.defaultModel }
	});

	lifecycle = Lifecycle.install(this).use(this.harness);

	/** The object's AG-UI threads, in its SQLite. */
	threads = new DurableThreads(this.ctx.storage.sql);

	/** The remote MCP servers this object has, restored on every wake. */
	mcp = new Mcp(new SqlMcpStore(this.ctx.storage.sql), this.registry);

	/** The bundled package extensions' switches, in this object's SQLite. */
	extensions = new SqlExtensionStore(this.ctx.storage.sql);

	/** The runtime-independent agent: conversations, model choice, AG-UI runs. */
	agent = new CoreAgent({
		conversations: new HarnessConversations(this.harness),
		threads: this.threads,
		models: MODELS,
		switchable: this.switchable,
		defaultModel: this.defaultModel,
		systemPrompt: this.env.SYSTEM_PROMPT ?? "",
		// What `ownagent create --ext` bundled into this Worker (none otherwise),
		// and the one built-in a Worker can host (`tool-search`).
		extensions: {
			bundled: bundledExtensions(),
			builtins: workerBuiltins(),
			store: this.extensions,
			registry: this.registry
		}
	});

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// The tools stored for each enabled server are installed before the first
		// request; the network refresh follows without holding a request up.
		// Nothing is registered by default: a fresh object has no tools at all.
		// The bundled package extensions come first, with the switch each was left on.
		void this.agent
			.restoreExtensions()
			.then(() => this.mcp.restore())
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
			{
				storage: await this.piStorage(),
				threads: this.threads,
				mcp: new SqlMcpStore(this.ctx.storage.sql),
				extensions: this.extensions
			},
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
			{
				storage: await this.piStorage(),
				threads: this.threads,
				mcp: new SqlMcpStore(this.ctx.storage.sql),
				extensions: this.extensions
			},
			snapshot
		);
		// The snapshot may have brought MCP servers: install what they list.
		await this.mcp.restore();
		void this.mcp.refreshAll().catch(() => undefined);
		// ...and bundled extension switches: install or uninstall to match.
		await this.agent.restoreExtensions();
		return result;
	}

	/** `GET /extensions`: the package extensions and the MCP servers, as one list. */
	async extensionsState(): Promise<ExtensionsState> {
		return extensionsState(await this.agent.extensionState(), await this.mcp.state());
	}

	/** `POST /extensions/:name/toggle`: switch one bundled package extension. */
	async toggleExtension(name: string, enabled: boolean): Promise<ExtensionsState> {
		await this.agent.toggleExtension(name, enabled);
		return this.extensionsState();
	}

	/** `POST /extensions/:name/config`: save one bundled package extension's settings. */
	async setExtensionConfig(name: string, config: Record<string, string>): Promise<ExtensionsState> {
		await this.agent.setExtensionConfig(name, config);
		return this.extensionsState();
	}

	/**
	 * `ctx.waitUntil` for an extension's `fetch`: the object stays alive until
	 * the work settles, and a failure is logged rather than thrown into nothing.
	 */
	private background(promise: Promise<unknown>): void {
		this.ctx.waitUntil(
			Promise.resolve(promise).catch((error: unknown) => {
				console.error("extension background work failed:", error);
			})
		);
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

	/** `GET /threads`: the newest conversations. */
	async listThreads(): Promise<ThreadInfo[]> {
		return this.agent.listThreads();
	}

	/** `GET /threads/:id`: one conversation's transcript and state. */
	async threadHistory(id: string, limit?: number): Promise<ThreadHistory | undefined> {
		return this.agent.threadHistory(id, limit);
	}

	/**
	 * `POST /threads/:id/abort`: stop the turn the thread is running. pi ends it
	 * in this object and the call answers once the conversation is idle, so the
	 * client's next `POST /run` starts a turn of its own.
	 */
	async abortThread(id: string): Promise<{ aborted: boolean } | undefined> {
		return this.agent.abortThread(id);
	}

	/**
	 * `POST /run` answered as JSON: the turn runs inside this object, kept alive
	 * by `ctx.waitUntil`, so the worker's answer has been sent long before the
	 * model is done and the transcript is still written.
	 */
	async startRun(run: AgentRun): Promise<AcceptedRun> {
		return this.agent.acceptedRun(run, (work) => {
			this.ctx.waitUntil(
				Promise.resolve(work).catch((error: unknown) => {
					console.error("background run failed:", error);
				})
			);
		});
	}

	/**
	 * AG-UI's `POST /run`, over the object's own `fetch()` so the answer
	 * streams: RPC returns once, with the whole run. The worker validates the
	 * input before it gets here, so this reads the normalized `AgentRun`.
	 * `/subscribe` arrives the same way, and `GET /threads/:id`'s
	 * `text/event-stream` answer is its stream. `/ext/<name>` arrives the same
	 * way, for the same reason: a request and its answer stay streams, and reach
	 * the extension untouched.
	 */
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/run" && request.method === "POST") {
			// One AG-UI run as an SSE stream, as both runtimes hand it back.
			return this.agent.response((await request.json()) as AgentRun, request.signal);
		}
		if (url.pathname === "/subscribe" && request.method === "GET") {
			const threadId = url.searchParams.get("threadId") ?? "";
			if (threadId === "") return Response.json({ error: "threadId is required" }, { status: 400 });
			return this.agent.subscribe(threadId, request.signal);
		}
		const extension = extensionPath(url.pathname);
		if (extension !== undefined) {
			return this.agent.extensionRequest(extension.name, request, extension.subpath, {
				waitUntil: (promise) => this.background(promise)
			});
		}
		return new Response("Not found", { status: 404 });
	}
}

/** The object's conversations: `PiHarness`'s, one per pi conversation. */
class HarnessConversations implements AgentConversations {
	private readonly harness: PiHarness;

	constructor(harness: PiHarness) {
		this.harness = harness;
	}

	get(id: string): AgentConversation {
		return new HarnessConversation(this.harness, id);
	}

	async create(): Promise<AgentConversation> {
		const conversation = await this.harness.sessions.create();
		return new HarnessConversation(this.harness, conversation.id);
	}

	async list(): Promise<ConversationSummary[]> {
		return this.harness.sessions.list();
	}
}

/** One pi conversation in the object, as the core `Agent` uses it. */
class HarnessConversation implements AgentConversation {
	readonly id: string;
	private readonly harness: PiHarness;

	constructor(harness: PiHarness, id: string) {
		this.harness = harness;
		this.id = id;
	}

	/** The pi session handle `PiHarness` addresses this conversation by. */
	private piSession(): PiSession {
		return this.harness.sessions.get(this.id);
	}

	/** The conversation pi keeps for this id, once it exists. */
	private async conversation(): Promise<Conversation> {
		const pi = await this.harness.pi();
		const conversation = await pi.conversation(conversationId(this.id), BACKGROUND_CONTEXT);
		if (conversation === undefined) throw new Error(`Unknown pi conversation ${this.id}`);
		return conversation;
	}

	async exists(): Promise<boolean> {
		const pi = await this.harness.pi();
		return (await pi.conversation(conversationId(this.id), BACKGROUND_CONTEXT)) !== undefined;
	}

	async settings(): Promise<ConversationSettings> {
		const agent = await (await this.conversation()).agent(BACKGROUND_CONTEXT);
		return { model: agent.model, instructions: agent.instructions, thinkingLevel: agent.thinkingLevel };
	}

	async configure(change: AgentChange): Promise<void> {
		await (await this.conversation()).configure(change, BACKGROUND_CONTEXT);
	}

	async setModel(model: Model<Api>): Promise<void> {
		await this.piSession().setModel(model);
	}

	messages(): Promise<EntryRecord[]> {
		return this.piSession().messages();
	}

	async entries(
		query: { order?: "ascending" | "descending" },
		limit: number
	): Promise<{ items: readonly EntryRecord[] }> {
		return this.piSession().entries(query, limit);
	}

	watch(): Promise<ConversationWatch> {
		return this.piSession().watch();
	}

	async submit(input: string, options?: SubmitOptions): Promise<{ operationId: string }> {
		const receipt = await this.piSession().submit(input, {
			...(options?.operationId === undefined ? {} : { operationId: options.operationId }),
			...(options?.whenBusy === undefined ? {} : { whenBusy: options.whenBusy })
		});
		return { operationId: receipt.operationId };
	}

	async wait(operationId: string, signal?: AbortSignal): Promise<ConversationSettled> {
		const settled = await this.piSession().wait(operationId, signal);
		return { status: settled.status, reason: settled.reason, text: settled.text };
	}

	/**
	 * Stop the turn running now: `PiSession.abort()` withdraws the inputs still
	 * queued, ends the turn and resolves once the conversation is idle (an idle
	 * one resolves at once).
	 */
	async abort(): Promise<void> {
		await this.piSession().abort();
	}
}

/** A pi conversation's id, as pi's numeric conversation id. */
function conversationId(conversation: string): ConversationId {
	return Number(conversation) as ConversationId;
}
