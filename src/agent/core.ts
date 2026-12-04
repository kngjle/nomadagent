/**
 * The agent's own logic, wherever it runs: conversations, the model a turn
 * uses, the agent's instructions, the session list, and one AG-UI run as a
 * stream of events.
 *
 * What is left to the runtime is storage and transport: the Worker fills
 * `AgentSessions` and `AgentThreads` with a Durable Object, the Node server
 * with SQLite files, and `response()` is the SSE answer either of them sends.
 */
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai/utils/text";
import type {
	AgentChange,
	ConversationWatch,
	EntryRecord,
	ModelRef,
	Registry
} from "@earendil-works/pi-durable";
import {
	AgUiStream,
	agUiMessages,
	SESSION_ID,
	stateDelta,
	usageOf,
	type AgentRun,
	type AgUiEvent
} from "./agui.ts";
import {
	PackageExtensions,
	extensionResponse,
	type BuiltinExtension,
	type ExtensionRunResult,
	type ExtensionStore,
	type OwnExtension,
	type PackageExtensionInfo
} from "./extensions.ts";
import type { ModelInfo } from "./models.ts";
import { LiveThreads } from "./live.ts";
import {
	SSE_HEADERS,
	SUBSCRIBE_HEADERS,
	type AcceptedRun,
	type ThreadHistory,
	type ThreadInfo
} from "./routes.ts";

/** The agent choices a session holds, as pi's `pi.agent` stores them. */
export interface SessionSettings {
	readonly model?: ModelRef;
	readonly instructions?: string | null;
	readonly thinkingLevel?: ModelThinkingLevel;
}

/** How a run on a session ended, as pi reports it. */
export interface SessionSettled {
	readonly status: "done" | "unanswered";
	/** pi's reason for an unanswered run, such as `model_error`. */
	readonly reason?: string;
	/** The answer's text, for a run that answered. */
	readonly text?: string;
}

/** What one prompt may do to a conversation that is already running, in pi's words. */
export type WhenBusy = "steer" | "followUp" | "reject";

/** What `submit()` takes besides the prompt itself. */
export interface SubmitOptions {
	/**
	 * The id pi admits the prompt under. A caller that answers before the run
	 * ends — `POST /run`'s `202` — gives one, so the answer can name the
	 * operation the client will see settle.
	 */
	readonly operationId?: string;
	/** What the prompt does when the conversation is running; pi's own default is `followUp`. */
	readonly whenBusy?: WhenBusy;
}

/** One conversation, with the operations a request needs. */
export interface AgentSession {
	/** pi's numeric conversation id, as a string. */
	readonly id: string;
	/** Whether pi has a conversation by this id. */
	exists(): Promise<boolean>;
	settings(): Promise<SessionSettings>;
	configure(change: AgentChange): Promise<void>;
	setModel(model: Model<Api>): Promise<void>;
	/** The active transcript, since the newest reset. */
	messages(): Promise<EntryRecord[]>;
	/** A page of the transcript, including entries before its resets. */
	entries(query: { order?: "ascending" | "descending" }, limit: number): Promise<{ items: readonly EntryRecord[] }>;
	watch(): Promise<ConversationWatch>;
	/** Durably admit a prompt; resolves before the model runs. */
	submit(input: string, options?: SubmitOptions): Promise<{ operationId: string }>;
	/** The operation's result once pi settles it; `signal` stops only the wait. */
	wait(operationId: string, signal?: AbortSignal): Promise<SessionSettled>;
}

/** A conversation as the session list shows it. */
export interface SessionSummary {
	id: string;
	parent?: string;
	busy: boolean;
}

/** Every conversation of one deployment. */
export interface AgentSessions {
	/** A new conversation, on the deployment's default model. */
	create(): Promise<AgentSession>;
	/** A handle on `id`, which may name no conversation yet. */
	get(id: string): AgentSession;
	list(): Promise<SessionSummary[]>;
}

/** What an AG-UI thread keeps between runs: its session, and its state document. */
export interface AgentThreads {
	/** The session `threadId` was mapped to, if it was. */
	session(threadId: string): Promise<string | undefined>;
	link(threadId: string, sessionId: string): Promise<void>;
	/** Every thread this agent remembers, so a snapshot can carry them. */
	list(): Promise<string[]>;
	state(threadId: string): Promise<Record<string, unknown>>;
	saveState(threadId: string, state: Record<string, unknown>): Promise<void>;
}

export interface AgentOptions {
	sessions: AgentSessions;
	threads: AgentThreads;
	/** The models `GET /models` offers, in picker order. */
	models: readonly ModelInfo[];
	/** The resolved model each offered id names, for `setModel()`. */
	switchable: ReadonlyMap<string, Model<Api>>;
	/** The model a new session starts on. */
	defaultModel: Model<Api>;
	/** The agent's instructions; `""` keeps pi's own prompt. */
	systemPrompt: string;
	/**
	 * The extensions this build switches: the ones it bundles (`ownagent create
	 * --ext`), the built-ins its runtime carries, the registry their tools are
	 * installed into, and the store that keeps each one's switch and settings.
	 * Left out, the agent carries none.
	 */
	extensions?: {
		readonly bundled: readonly OwnExtension[];
		readonly builtins?: readonly BuiltinExtension[];
		readonly store: ExtensionStore;
		readonly registry: Registry;
	};
}

/**
 * The pi thinking level a reasoning model runs on. pi leaves a session at its
 * default `"off"`, which asks the provider for no reasoning at all, so the
 * reasoning models are raised to `"low"`: enough to stream a visible thought
 * process, and a level the models list in their `thinkingLevelMap`. A model
 * with `reasoning: false` stays at `"off"`, so no reasoning option reaches a
 * provider that cannot take one.
 */
const REASONING_LEVEL: ModelThinkingLevel = "low";

const SESSION_LIMIT = 10;
const ANSWER_SCAN = 20;
const ANSWER_PREVIEW = 120;
/** Entries `GET /threads/:id` returns when the request names no limit. */
const HISTORY_LIMIT = 50;
/** The most entries one history read returns, whatever `?limit=` asks for. */
const HISTORY_MAX = 500;
/**
 * How long a `GET /threads/:id` subscription may sit quiet before a comment line
 * goes out. Nothing is waiting on it but the client's connection: a phone on a
 * mobile network or a proxy in between drops a stream that says nothing, and a
 * turn can be quiet for a while (a long tool call) before its next event.
 */
const HEARTBEAT_MS = 15_000;

/** One agent over a runtime's sessions and thread store. */
export class Agent {
	private readonly options: AgentOptions;
	/** The bundled extensions and their switches; `undefined` when this build has none. */
	private readonly packageExtensions: PackageExtensions | undefined;
	/** The turns running in this process, and the streams following them. */
	private readonly live = new LiveThreads();

	constructor(options: AgentOptions) {
		this.options = options;
		this.packageExtensions =
			options.extensions === undefined ? undefined : new PackageExtensions(options.extensions);
	}

	/**
	 * `GET /extensions`, package kind: every bundled extension and whether it is
	 * on. A runtime pairs this with its MCP servers for the unified list.
	 */
	async extensionState(): Promise<PackageExtensionInfo[]> {
		return this.packageExtensions?.state() ?? [];
	}

	/** `POST /extensions/:name/toggle`: install or uninstall a bundled extension. */
	async toggleExtension(name: string, enabled: boolean): Promise<PackageExtensionInfo[]> {
		if (this.packageExtensions === undefined) {
			throw new Error(`Unknown package extension ${JSON.stringify(name)}. This build bundles none.`);
		}
		return this.packageExtensions.toggle(name, enabled);
	}

	/** `POST /extensions/:name/config`: save the settings an extension asked for. */
	async setExtensionConfig(name: string, config: Readonly<Record<string, string>>): Promise<PackageExtensionInfo[]> {
		if (this.packageExtensions === undefined) {
			throw new Error(`Unknown package extension ${JSON.stringify(name)}. This build bundles none.`);
		}
		return this.packageExtensions.setConfig(name, config);
	}

	/**
	 * `/ext/<name>`: hand one request to a bundled extension's own `fetch`, with
	 * its settings and this agent behind `ctx.run`.
	 */
	async extensionRequest(
		name: string,
		request: Request,
		subpath: string,
		hooks: { readonly waitUntil: (promise: Promise<unknown>) => void }
	): Promise<Response> {
		if (this.packageExtensions === undefined) {
			return Response.json({ error: `no package extension ${JSON.stringify(name)}` }, { status: 404 });
		}
		return extensionResponse(this.packageExtensions, name, request, subpath, {
			run: (input) => this.runForExtension(input),
			waitUntil: hooks.waitUntil
		});
	}

	/**
	 * `ctx.run`: put one message on a thread and wait for the answer, exactly as
	 * `POST /run` does for a client — same thread mapping, same model choice.
	 */
	async runForExtension(input: {
		readonly threadId: string;
		readonly message: string;
		readonly model?: string;
	}): Promise<ExtensionRunResult> {
		const threadId = typeof input.threadId === "string" ? input.threadId.trim() : "";
		const message = typeof input.message === "string" ? input.message : "";
		if (threadId === "") throw new Error("run: threadId must be a non-empty string");
		if (message.trim() === "") throw new Error("run: message must be a non-empty string");

		const session = await this.sessionForThread(threadId);
		const model = await this.useModel(session, input.model);
		const receipt = await session.submit(message);
		const settled = await session.wait(receipt.operationId);
		if (settled.status === "done") {
			return { threadId, status: "done", text: settled.text?.trim() ?? "", model };
		}
		const entries = await session.messages();
		return {
			threadId,
			status: "unanswered",
			text: "",
			reason: settled.reason ?? failureDetail(entries) ?? "run_failed",
			model
		};
	}

	/**
	 * Install the bundled extensions before the first request is served. A
	 * runtime calls this once at start-up; it is idempotent.
	 */
	async restoreExtensions(): Promise<void> {
		await this.packageExtensions?.restore();
	}

	/** `GET /models`: the models this deployment offers, and its default. */
	modelList(): { default: string; models: readonly ModelInfo[] } {
		return { default: this.options.defaultModel.id, models: this.options.models };
	}

	/**
	 * `GET /threads`: the newest conversations, oldest first. A thread is one
	 * pi session, so the list is pi's, with the last answer each one carries.
	 *
	 * Each one is named by the thread id a run was made on, not by pi's own
	 * session id: `POST /run` is handed that thread id, and it is the only id a
	 * client can name again. A session no thread names (one restored without
	 * its threads, say) falls back to its session id, which `POST /run` takes as
	 * a thread id too.
	 */
	async listThreads(): Promise<ThreadInfo[]> {
		const [sessions, threadIds] = await Promise.all([
			this.options.sessions.list(),
			this.options.threads.list()
		]);
		const threadBySession = await this.threadIdsBySession(threadIds);
		const recent = sessions
			.sort((a, b) => Number(b.id) - Number(a.id))
			.slice(0, SESSION_LIMIT)
			.reverse();
		return Promise.all(
			recent.map(async (session) => {
				const page = await this.options.sessions
					.get(session.id)
					.entries({ order: "descending" }, ANSWER_SCAN);
				const info: ThreadInfo = {
					id: threadBySession.get(session.id) ?? session.id,
					busy: session.busy
				};
				// A fork is named the same way, so a client can follow either side.
				if (session.parent !== undefined) {
					info.parent = threadBySession.get(session.parent) ?? session.parent;
				}
				const answer = lastAnswer(page.items);
				if (answer !== undefined) info.lastAnswer = answer;
				return info;
			})
		);
	}

	/**
	 * The thread id that names each session — `threadId -> session` read the
	 * other way, so the list can hand a client the id it knows.
	 *
	 * A numeric thread id is a pi session id (`sessionForThread` reads it that
	 * way unless a thread claims it), so it is left out: handed back as a
	 * conversation's name, it would send the client to whichever session has
	 * that number. Two threads on one session keep the first, so the name a
	 * client sees is stable from one listing to the next.
	 */
	private async threadIdsBySession(threadIds: readonly string[]): Promise<Map<string, string>> {
		const named = await Promise.all(
			threadIds
				.filter((threadId) => !SESSION_ID.test(threadId))
				.map(async (threadId) => ({ threadId, sessionId: await this.options.threads.session(threadId) }))
		);
		const bySession = new Map<string, string>();
		for (const { threadId, sessionId } of named) {
			if (sessionId === undefined || bySession.has(sessionId)) continue;
			bySession.set(sessionId, threadId);
		}
		return bySession;
	}

	/**
	 * `GET /threads/:id`: one conversation's transcript and state, read without
	 * touching it. `id` is a session id from `GET /threads` or a thread id a run
	 * was made on; anything else is not found. A missing conversation is never
	 * created here, so a read leaves no trace.
	 */
	async threadHistory(id: string, limit?: number): Promise<ThreadHistory | undefined> {
		const session = await this.existingSession(id);
		if (session === undefined) return undefined;

		const count = limit === undefined ? HISTORY_LIMIT : Math.min(Math.max(1, Math.trunc(limit)), HISTORY_MAX);
		const history = await session.messages();
		return {
			id,
			messages: agUiMessages(history.slice(-count)),
			state: await this.options.threads.state(id)
		};
	}

	/**
	 * The conversation `id` names, when there is one: a pi session id as
	 * `GET /threads` lists it, or a thread id an earlier run was mapped to.
	 */
	private async existingSession(id: string): Promise<AgentSession | undefined> {
		if (SESSION_ID.test(id)) {
			const session = this.options.sessions.get(id);
			if (await session.exists()) return session;
		}
		const mapped = await this.options.threads.session(id);
		if (mapped === undefined) return undefined;
		const session = this.options.sessions.get(mapped);
		return (await session.exists()) ? session : undefined;
	}

	/**
	 * One AG-UI run as an SSE response, the way both runtimes hand it back: the
	 * events are written into a stream as the run produces them. The Worker
	 * returns this from the object's `fetch()` (RPC would answer only at the
	 * end), and the Node server copies it to the socket.
	 */
	response(input: AgentRun, signal: AbortSignal): Response {
		const encoder = new TextEncoder();
		const body = new TransformStream<Uint8Array, Uint8Array>();
		const writer = body.writable.getWriter();

		// One write at a time: the watch listener and the end of the run both write.
		let writes: Promise<void> = Promise.resolve();
		const send = (event: AgUiEvent): Promise<void> => {
			writes = writes.then(async () => {
				await writer.write(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
			});
			return writes.catch(() => undefined);
		};

		void this.runAgent(input, send, signal).finally(async () => {
			await writes.catch(() => undefined);
			await writer.close().catch(() => undefined);
		});

		return new Response(body.readable, { headers: SSE_HEADERS });
	}

	/**
	 * `POST /run` answered as JSON: admit the run, hand back `202`'s body at
	 * once, and let the turn finish on its own.
	 *
	 * `waitUntil` is the runtime's promise keeper — the Durable Object's
	 * `ctx.waitUntil`, the Node server's background set — so the platform keeps
	 * the process alive while the turn runs even though nothing is waiting on a
	 * response. That is what makes the answer outlive the client: the model is
	 * called, the generation is committed to pi and the thread's state is saved
	 * whether or not anyone is still connected. A client that is connected reads
	 * it from the thread's `text/event-stream`; one that left finds it in the
	 * transcript.
	 */
	acceptedRun(input: AgentRun, waitUntil: (work: Promise<unknown>) => void): AcceptedRun {
		const operationId = input.operationId ?? crypto.randomUUID();
		const run: AgentRun = { ...input, operationId };
		// The log opens before the run's first event: a client that subscribes
		// right after this answer replays the turn from its `RUN_STARTED`.
		this.live.begin(run.threadId, run.runId);
		waitUntil(
			this.runAgent(run, async (event) => this.live.publish(run.threadId, run.runId, event), new AbortController().signal)
				.catch((error: unknown) => {
					console.error("background run failed:", error);
				})
				.finally(() => this.live.end(run.threadId, run.runId))
		);
		return { threadId: run.threadId, runId: run.runId, operationId };
	}

	/**
	 * `GET /threads/:id` with `Accept: text/event-stream`: the stored transcript
	 * and state, the turn in flight as far as it has got, then every event of a
	 * run on the thread until `signal` aborts.
	 *
	 * A thread that is not there opens empty instead of failing: a client starts
	 * following a conversation it is about to run, and the run's events arrive on
	 * the stream it already holds. A turn's events, and the replay that carries
	 * a client joining mid-answer, come from `LiveThreads`.
	 */
	async subscribe(threadId: string, signal: AbortSignal): Promise<Response> {
		// Joining the stream and taking what it must replay is one step, so an
		// event published now is either in the replay or queued, never both.
		const subscription = this.live.attach(threadId);
		let history: ThreadHistory | undefined;
		try {
			history = await this.threadHistory(threadId);
		} catch (error) {
			// Nothing is answered, so nothing will close the subscription but this.
			subscription.close();
			throw error;
		}

		const encoder = new TextEncoder();
		const body = new TransformStream<Uint8Array, Uint8Array>();
		const writer = body.writable.getWriter();
		let open = true;
		const write = async (chunk: string): Promise<void> => {
			if (!open) return;
			await writer.write(encoder.encode(chunk));
		};
		const send = async (event: unknown): Promise<void> => {
			await write(`data: ${JSON.stringify(event)}\n\n`);
		};
		const finish = async (): Promise<void> => {
			if (!open) return;
			open = false;
			subscription.close();
			await writer.close().catch(() => undefined);
		};

		void (async () => {
			if (signal.aborted) {
				await finish();
				return;
			}
			signal.addEventListener("abort", () => void finish(), { once: true });
			try {
				await send({ type: "MESSAGES_SNAPSHOT", messages: history?.messages ?? [] });
				await send({ type: "STATE_SNAPSHOT", snapshot: history?.state ?? {} });
				for (const event of subscription.replay) await send(event);
				for (;;) {
					const next = await subscription.next(HEARTBEAT_MS);
					if (next.kind === "closed") break;
					if (next.kind === "timeout") {
						await write(": keep-alive\n\n");
						continue;
					}
					await send(next.event);
				}
			} catch {
				// A client that hung up rejects the write; the subscription ends with it.
			}
			await finish();
		})();

		return new Response(body.readable, { headers: SUBSCRIBE_HEADERS });
	}

	/**
	 * Emit the events of one AG-UI run, in protocol order, through `send`.
	 * `send` fails quietly once the client is gone; `signal` aborted means the
	 * client hung up, which ends the wait but not the run.
	 */
	async runAgent(
		input: AgentRun,
		send: (event: AgUiEvent) => Promise<void>,
		signal: AbortSignal
	): Promise<void> {
		const stream = new AgUiStream(send);
		let watch: ConversationWatch | undefined;
		let session: AgentSession | undefined;
		let model = this.options.defaultModel.id;
		try {
			await stream.start(input);

			session = await this.sessionForThread(input.threadId);
			model = await this.useModel(session, input.model);

			const state = await this.options.threads.state(input.threadId);
			const merged = input.state === undefined ? state : { ...state, ...input.state };
			await stream.snapshot(merged);

			// The transcript already holds every earlier turn's tool results. Mark
			// them before the watch is attached, so neither the watch's first
			// window nor the transcript read at the end reports them again.
			stream.seedResults(await session.messages());

			watch = await session.watch();
			watch.start(async (call) => {
				if (call.kind !== "value") return;
				await stream.sync(call.value);
			});

			await stream.openGeneration();
			const receipt = await session.submit(input.prompt, {
				...(input.operationId === undefined ? {} : { operationId: input.operationId }),
				...(input.whenBusy === undefined ? {} : { whenBusy: input.whenBusy })
			});
			// The client hanging up ends only the wait: pi keeps the run going.
			const settled = await session.wait(receipt.operationId, signal);
			await watch.stop();
			watch = undefined;

			const entries = await session.messages();
			if (settled.status === "done") {
				await stream.settle(entries, settled.text ?? "");
			}
			await stream.close();

			const next = { ...merged, lastRun: input.runId, model };
			await this.options.threads.saveState(input.threadId, next);
			await stream.delta(stateDelta(merged, next));

			if (settled.status === "done") {
				const event: AgUiEvent = {
					type: "RUN_FINISHED",
					threadId: input.threadId,
					runId: input.runId,
					result: settled.text ?? "",
					outcome: { type: "success" }
				};
				const usage = usageOf(entries);
				if (usage !== undefined) event.usage = usage;
				await stream.finish(event);
				return;
			}

			await stream.finish({
				type: "RUN_ERROR",
				message: failureDetail(entries) ?? settled.reason ?? "run_failed",
				code: settled.reason ?? "run_failed"
			});
		} catch (error) {
			// A client that hung up is not a run failure: there is nobody to tell.
			if (signal.aborted) return;
			await stream.close().catch(() => undefined);
			await stream.finish({
				type: "RUN_ERROR",
				message: error instanceof Error ? error.message : String(error),
				code: "runtime_error"
			});
		} finally {
			await watch?.stop().catch(() => undefined);
		}
	}

	/**
	 * The session an AG-UI `threadId` names. A numeric thread id is a pi
	 * session id, and is used as it is when that session exists. Every other
	 * thread id (a UUID, `thr-1`, …) is remembered, so the client's next run
	 * continues the session it started with.
	 */
	private async sessionForThread(threadId: string): Promise<AgentSession> {
		const mapped = await this.options.threads.session(threadId);
		if (mapped !== undefined) return this.options.sessions.get(mapped);

		if (SESSION_ID.test(threadId)) {
			const session = this.options.sessions.get(threadId);
			if (await session.exists()) return session;
		}

		const session = await this.options.sessions.create();
		await this.options.threads.link(threadId, session.id);
		// Two runs on one new thread may create at once; both read back the row that won.
		return this.options.sessions.get((await this.options.threads.session(threadId)) ?? session.id);
	}

	/**
	 * Point `session` at the model `requested` names, and return the id this
	 * turn runs on.
	 *
	 * A request that names no model leaves the session on the model it holds:
	 * the default applies only at creation, and that is what keeps a
	 * conversation on the model it was switched to. The exception is a stored
	 * model this build no longer offers — an older deploy left sessions on a
	 * model a free plan cannot call — which goes back to the default.
	 *
	 * Read the stored settings and write only when they differ: `configure` is
	 * a commit, and doing it on every turn would grow pi's log for nothing.
	 */
	private async useModel(session: AgentSession, requested?: string): Promise<string> {
		const current = (await session.settings()).model;
		const offered =
			current !== undefined && this.options.models.some((model) => model.id === current.modelId);
		const target =
			requested !== undefined
				? this.options.switchable.get(requested)
				: offered
					? undefined
					: this.options.defaultModel;
		let id = current?.modelId ?? this.options.defaultModel.id;
		if (
			target !== undefined &&
			!(current?.provider === target.provider && current.modelId === target.id)
		) {
			await session.setModel(target);
			id = target.id;
		}
		await this.useThinking(session, id);
		await this.useInstructions(session);
		return id;
	}

	/**
	 * Give the conversation this deployment's instructions, when it has one and
	 * the stored text differs. `configure` is a commit, so a deployment without
	 * the text, or a turn that already has it, writes nothing and keeps pi's
	 * own prompt.
	 */
	private async useInstructions(session: AgentSession): Promise<void> {
		const prompt = this.options.systemPrompt.trim();
		if (prompt === "") return;
		const agent = await session.settings();
		if (agent.instructions === prompt) return;
		await session.configure({ instructions: prompt });
	}

	/**
	 * Give the session the thinking level its model takes: `"low"` for a model
	 * whose metadata says `reasoning: true`, `"off"` for one that does not, so a
	 * provider that cannot reason is never sent a reasoning option.
	 */
	private async useThinking(session: AgentSession, modelId: string): Promise<void> {
		const reasoning = (this.options.switchable.get(modelId) ?? this.options.defaultModel).reasoning;
		const wanted: ModelThinkingLevel = reasoning ? REASONING_LEVEL : "off";
		const agent = await session.settings();
		if (agent.thinkingLevel === wanted) return;
		await session.configure({ thinkingLevel: wanted });
	}
}

/** The newest assistant text of a transcript page, shortened for a session list. */
function lastAnswer(entries: readonly EntryRecord[]): string | undefined {
	for (const entry of entries) {
		for (const message of entry.model ?? []) {
			if (message.role !== "assistant") continue;
			const text = contentText(message.content, " ").trim().replace(/\s+/g, " ");
			if (text !== "") return text.slice(0, ANSWER_PREVIEW);
		}
	}
	return undefined;
}

/** The last error pi recorded in the transcript, for an unanswered run. */
function failureDetail(messages: readonly EntryRecord[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]?.model?.[0];
		if (message?.role !== "assistant") continue;
		const detail =
			message.errorMessage ??
			message.diagnostics?.find((diagnostic) => diagnostic.error)?.error?.message;
		// The newest assistant message is either the error, or a real answer with
		// nothing to add.
		return detail;
	}
	return undefined;
}
