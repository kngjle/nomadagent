/**
 * The agent's own logic, wherever it runs: conversations, the model a turn
 * uses, the agent's instructions, the conversation list, and one AG-UI run as a
 * stream of events.
 *
 * What is left to the runtime is storage and transport: the Worker fills
 * `AgentConversations` and `AgentThreads` with a Durable Object, the Node server
 * with SQLite files, and `response()` is the SSE answer either of them sends.
 */
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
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
	CONVERSATION_ID,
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
import {
	NO_MODEL_MESSAGE,
	modelUnavailableMessage,
	type ModelSettings,
	type ProviderChange,
	type SettingsView
} from "./settings.ts";
import { LiveThreads, PublishingTurns } from "./live.ts";
import {
	SSE_HEADERS,
	SUBSCRIBE_HEADERS,
	type AcceptedRun,
	type ThreadHistory,
	type ThreadInfo
} from "./routes.ts";

/** The agent choices a conversation holds, as pi's `pi.agent` stores them. */
export interface ConversationSettings {
	readonly model?: ModelRef;
	readonly instructions?: string | null;
	readonly thinkingLevel?: ModelThinkingLevel;
}

/** How a run on a conversation ended, as pi reports it. */
export interface ConversationSettled {
	readonly status: "done" | "unanswered";
	/**
	 * pi's reason for an unanswered run, such as `model_error`. A run stopped with
	 * `abort()` settles `unanswered` with reason `aborted` — pi has no separate
	 * status for it (pi-durable 1.6.0: the abort handler commits
	 * `{ status: "unanswered", reason: "aborted" }` in `harness/generation.js`, and
	 * `harness/submissions.js` settles a withdrawn input the same way).
	 */
	readonly reason?: string;
	/** The answer's text, for a run that answered. */
	readonly text?: string;
}

/** A run's conversation, the model its turn runs on, and the prompt pi admitted. */
interface AdmittedTurn {
	readonly conversation: AgentConversation;
	readonly model: string;
	readonly operationId: string;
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
export interface AgentConversation {
	/** pi's numeric conversation id, as a string. */
	readonly id: string;
	/** Whether pi has a conversation by this id. */
	exists(): Promise<boolean>;
	settings(): Promise<ConversationSettings>;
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
	wait(operationId: string, signal?: AbortSignal): Promise<ConversationSettled>;
	/**
	 * Stop the turn running now, in pi's own terms (`Conversation.abort()`):
	 * withdraw the inputs still queued, mark the live tasks and end the turn, and
	 * resolve once the conversation is idle again. A conversation that is already
	 * idle has nothing to mark, so this writes nothing and resolves at once.
	 */
	abort(): Promise<void>;
}

/** A conversation as the conversation list shows it. */
export interface ConversationSummary {
	id: string;
	parent?: string;
	busy: boolean;
}

/** Every conversation of one deployment. */
export interface AgentConversations {
	/** A new conversation, on the deployment's default model. */
	create(): Promise<AgentConversation>;
	/** A handle on `id`, which may name no conversation yet. */
	get(id: string): AgentConversation;
	list(): Promise<ConversationSummary[]>;
}

/** What an AG-UI thread keeps between runs: the conversation it continues, and its state document. */
export interface AgentThreads {
	/** The conversation `threadId` was mapped to, if it was. */
	conversation(threadId: string): Promise<string | undefined>;
	link(threadId: string, conversationId: string): Promise<void>;
	/** Every thread this agent remembers, so a snapshot can carry them. */
	list(): Promise<string[]>;
	state(threadId: string): Promise<Record<string, unknown>>;
	saveState(threadId: string, state: Record<string, unknown>): Promise<void>;
	/**
	 * The titles of the conversations whose thread id is in `threadIds`, where one
	 * was saved: a conversation's title is the first prompt it was given. A thread
	 * id is the row's own name, so the title lives on the thread it was saved on.
	 */
	titles(threadIds: readonly string[]): Promise<Map<string, string>>;
	/** Save `title` for the thread `threadId` names, unless it already has one. */
	saveTitle(threadId: string, title: string): Promise<void>;
}

export interface AgentOptions {
	conversations: AgentConversations;
	threads: AgentThreads;
	/**
	 * The models `GET /models` offers, in picker order. A function is read at each
	 * call: what the owner switched on in the web UI changes without a restart.
	 */
	models: readonly ModelInfo[] | (() => readonly ModelInfo[]);
	/**
	 * The model a request or a stored conversation names, custom ids included; a
	 * `{ provider, modelId }` is a conversation's own model, which may be a custom
	 * id the picker never listed. `undefined` means this deployment cannot run it.
	 */
	resolveModel(value: string | { provider: string; modelId: string }): Model<Api> | undefined;
	/**
	 * The model a new conversation starts on. A function is read at each turn: a
	 * deployment with no provider set up has none yet, and one saved in the web
	 * UI becomes the default without a restart.
	 */
	defaultModel: Model<Api> | (() => Model<Api> | undefined);
	/**
	 * The owner's provider setup (switched-on providers, saved keys, chosen
	 * model). The agent serves `/settings` through it; a runtime that leaves it out
	 * offers no settings, and turns run on the models it was given.
	 */
	settings?: ModelSettings;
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
 * The pi thinking level a reasoning model runs on. pi leaves a conversation at its
 * default `"off"`, which asks the provider for no reasoning at all, so the
 * reasoning models are raised to `"low"`: enough to stream a visible thought
 * process, and a level the models list in their `thinkingLevelMap`. A model
 * with `reasoning: false` stays at `"off"`, so no reasoning option reaches a
 * provider that cannot take one.
 */
const REASONING_LEVEL: ModelThinkingLevel = "low";

const CONVERSATION_LIMIT = 10;
/** How much of a conversation's first prompt its saved title keeps. */
const TITLE_LIMIT = 120;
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

/** One agent over a runtime's conversations and thread store. */
export class Agent {
	private readonly options: AgentOptions;
	/** The bundled extensions and their switches; `undefined` when this build has none. */
	private readonly packageExtensions: PackageExtensions | undefined;
	/** The turns running in this process, and the streams following them. */
	private readonly live = new LiveThreads();
	/** Which run of a thread writes its events now: one turn at a time. */
	private readonly turns = new PublishingTurns();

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
	 * `POST /run` does for a client — same thread mapping, same model choice, and
	 * the same first prompt saved as the conversation's title.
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

		const turn = await this.beginTurn({
			threadId,
			title: message,
			prompt: message,
			model: input.model
		});
		const settled = await turn.conversation.wait(turn.operationId);
		if (settled.status === "done") {
			return { threadId, status: "done", text: settled.text?.trim() ?? "", model: turn.model };
		}
		const entries = await turn.conversation.messages();
		return {
			threadId,
			status: "unanswered",
			text: "",
			reason: settled.reason ?? failureDetail(entries) ?? "run_failed",
			model: turn.model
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
		return { default: this.defaultNow()?.id ?? "", models: this.modelsNow() };
	}

	/** `GET /settings`: the providers this deployment offers, what is saved, and the models. */
	async providerSettings(): Promise<SettingsView> {
		return this.requiredSettings().view();
	}

	/** `POST` or `PUT /settings/providers/:id`: switch a provider on or off, or save its key. */
	async setProvider(id: string, change: ProviderChange): Promise<SettingsView> {
		return this.requiredSettings().setProvider(id, change);
	}

	/** `POST /settings/model`: the model a new conversation starts on. */
	async setDefaultModel(model: string): Promise<SettingsView> {
		return this.requiredSettings().setDefaultModel(model);
	}

	/** Read the saved provider settings into the catalog; a runtime calls this at start-up. */
	async restoreSettings(): Promise<void> {
		await this.options.settings?.load();
	}

	/**
	 * The settings the routes serve. A build that carries none says so instead of
	 * answering with a list that could not be changed.
	 */
	private requiredSettings(): ModelSettings {
		if (this.options.settings === undefined) {
			throw new Error("This agent has no provider settings.");
		}
		return this.options.settings;
	}

	/** The models offered now. */
	private modelsNow(): readonly ModelInfo[] {
		return typeof this.options.models === "function" ? this.options.models() : this.options.models;
	}

	/** The model a new conversation starts on now; `undefined` until a provider is set up. */
	private defaultNow(): Model<Api> | undefined {
		return typeof this.options.defaultModel === "function" ? this.options.defaultModel() : this.options.defaultModel;
	}

	/**
	 * `GET /threads`: the newest conversations, oldest first. A thread is one
	 * pi conversation, so the list is pi's, named by the first prompt it was given.
	 *
	 * Each one is named by the thread id a run was made on, not by pi's own
	 * conversation id: `POST /run` is handed that thread id, and it is the only id a
	 * client can name again. A conversation no thread names (one restored without
	 * its threads, say) falls back to its conversation id, which `POST /run` takes as
	 * a thread id too. A fork is named the same way.
	 *
	 * The titles are one read for the whole list, and nothing here reads a
	 * transcript: it is the conversation list and the thread store, and for a
	 * conversation from before titles were saved the title is `""`.
	 */
	async listThreads(): Promise<ThreadInfo[]> {
		const [conversations, threadIds] = await Promise.all([
			this.options.conversations.list(),
			this.options.threads.list()
		]);
		const threadByConversation = await this.threadIdsByConversation(threadIds);
		const recent = conversations
			.sort((a, b) => Number(b.id) - Number(a.id))
			.slice(0, CONVERSATION_LIMIT)
			.reverse();
		// A conversation is titled under the thread id, which is what a client knows
		// it by; a conversation no thread names is titled under its conversation id.
		const nameOf = (conversationId: string): string => threadByConversation.get(conversationId) ?? conversationId;
		const titles = await this.options.threads.titles(recent.map((conversation) => nameOf(conversation.id)));
		return recent.map((conversation) => {
			const info: ThreadInfo = {
				id: nameOf(conversation.id),
				busy: conversation.busy,
				title: titles.get(nameOf(conversation.id)) ?? ""
			};
			// A fork is named the same way, so a client can follow either side.
			if (conversation.parent !== undefined) {
				info.parent = threadByConversation.get(conversation.parent) ?? conversation.parent;
			}
			return info;
		});
	}

	/**
	 * The thread id that names each conversation — `threadId -> conversation` read the
	 * other way, so the list can hand a client the id it knows.
	 *
	 * A numeric thread id is a pi conversation id (`conversationForThread` reads it that
	 * way unless a thread claims it), so it is left out: handed back as a
	 * conversation's name, it would send the client to whichever conversation has
	 * that number. Two threads on one conversation keep the first, so the name a
	 * client sees is stable from one listing to the next.
	 */
	private async threadIdsByConversation(threadIds: readonly string[]): Promise<Map<string, string>> {
		const named = await Promise.all(
			threadIds
				.filter((threadId) => !CONVERSATION_ID.test(threadId))
				.map(async (threadId) => ({ threadId, conversationId: await this.options.threads.conversation(threadId) }))
		);
		const byConversation = new Map<string, string>();
		for (const { threadId, conversationId } of named) {
			if (conversationId === undefined || byConversation.has(conversationId)) continue;
			byConversation.set(conversationId, threadId);
		}
		return byConversation;
	}

	/**
	 * `GET /threads/:id`: one conversation's transcript and state, read without
	 * touching it. `id` is a conversation id from `GET /threads` or a thread id a run
	 * was made on; anything else is not found. A missing conversation is never
	 * created here, so a read leaves no trace.
	 */
	async threadHistory(id: string, limit?: number): Promise<ThreadHistory | undefined> {
		const conversation = await this.existingConversation(id);
		if (conversation === undefined) return undefined;

		const count = limit === undefined ? HISTORY_LIMIT : Math.min(Math.max(1, Math.trunc(limit)), HISTORY_MAX);
		const history = await conversation.messages();
		return {
			id,
			messages: agUiMessages(history.slice(-count)),
			state: await this.options.threads.state(id)
		};
	}

	/**
	 * `POST /threads/:id/abort`: stop the turn the thread is running, so the user
	 * can send something else (messenger style) or simply stop the answer. pi
	 * withdraws queued inputs, aborts the running turn and the call returns once
	 * the conversation is idle again — after that a new `POST /run` on the thread
	 * starts a turn of its own instead of queuing behind the old one.
	 *
	 * `undefined` for a thread this agent has no conversation for, which the
	 * route answers `404`. `aborted` reports that the stop was asked of pi: an
	 * idle conversation has nothing to stop and still answers `{ aborted: true }`,
	 * because stopping a turn that had just ended is not an error for a client.
	 */
	async abortThread(id: string): Promise<{ aborted: boolean } | undefined> {
		const conversation = await this.existingConversation(id);
		if (conversation === undefined) return undefined;
		await conversation.abort();
		return { aborted: true };
	}

	/**
	 * The conversation `id` names, when there is one: a pi conversation id as
	 * `GET /threads` lists it, or a thread id an earlier run was mapped to.
	 */
	private async existingConversation(id: string): Promise<AgentConversation | undefined> {
		if (CONVERSATION_ID.test(id)) {
			const conversation = this.options.conversations.get(id);
			if (await conversation.exists()) return conversation;
		}
		const mapped = await this.options.threads.conversation(id);
		if (mapped === undefined) return undefined;
		const conversation = this.options.conversations.get(mapped);
		return (await conversation.exists()) ? conversation : undefined;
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
	 *
	 * One run of a thread writes the thread's events at a time
	 * (`PublishingTurns`): a prompt sent while another run of the thread is
	 * answering joins that turn (`whenBusy: "steer"`) or waits in pi's queue
	 * behind it (`followUp`), and publishes a turn of its own only once the
	 * thread comes to it. Either way its prompt is admitted before this answer,
	 * so the turn survives a client that goes away.
	 */
	acceptedRun(input: AgentRun, waitUntil: (work: Promise<unknown>) => void): AcceptedRun {
		const operationId = input.operationId ?? crypto.randomUUID();
		const run: AgentRun = { ...input, operationId };
		// The log opens before the run's first event: a client that subscribes
		// right after this answer replays the turn from its `RUN_STARTED`.
		this.live.begin(run.threadId, run.runId);
		waitUntil(
			this.acceptedTurn(run).catch((error: unknown) => {
				console.error("background run failed:", error);
			})
		);
		return { threadId: run.threadId, runId: run.runId, operationId };
	}

	/**
	 * One `202` run, from its admitted prompt to the end of its log.
	 *
	 * A thread has one run writing its events at a time. A run that finds one
	 * writing admits its prompt at once — pi queues it behind that turn — and
	 * then waits for the thread to come to it; the other runs take the thread
	 * before admitting, so the watch listens before pi runs anything the client
	 * is to see.
	 *
	 * A prompt the running turn took (a `steer` that reached it) has nothing of
	 * its own to publish — that turn writes its answer — so this run only waits
	 * for its settlement, and leaves its log empty.
	 */
	private async acceptedTurn(run: AgentRun): Promise<void> {
		const publish = async (event: AgUiEvent): Promise<void> => {
			this.live.publish(run.threadId, run.runId, event);
		};
		let release: (() => void) | undefined;
		try {
			if (!this.turns.writes(run.threadId)) {
				const thread = await this.turns.enter(run.threadId);
				release = thread.release;
				await this.runAgent(run, publish, new AbortController().signal);
				return;
			}

			const turn = await this.beginTurn({
				threadId: run.threadId,
				title: run.userText,
				prompt: run.prompt,
				...(run.model === undefined ? {} : { model: run.model }),
				operationId: run.operationId,
				...(run.whenBusy === undefined ? {} : { whenBusy: run.whenBusy })
			});
			// The wait is set up before the turn is taken: a prompt the running turn
			// took settles with it, and that settlement is what tells this run it has
			// nothing to publish.
			const settled = turn.conversation.wait(turn.operationId);
			const thread = await this.turns.enter(run.threadId);
			release = thread.release;
			if (await settledMeanwhile(settled)) return;
			await this.publishTurn(run, turn, settled, publish);
		} finally {
			// The log closes before the thread's next turn writes into it.
			this.live.end(run.threadId, run.runId);
			release?.();
		}
	}

	/**
	 * Publish a turn whose prompt was already admitted, on the thread's live log:
	 * its `RUN_STARTED`, the state it merges, the conversation's watch, and its
	 * answer, until the turn settles. The caller holds the thread's turn, so this
	 * is the thread's only watch while it runs.
	 *
	 * The watch is attached after the prompt is admitted: its first value is the
	 * conversation as it is then — a generation that already started included —
	 * so nothing the model wrote before the turn was taken is lost, and nothing
	 * it wrote is reported twice.
	 */
	private async publishTurn(
		run: AgentRun,
		turn: AdmittedTurn,
		settled: Promise<ConversationSettled>,
		publish: (event: AgUiEvent) => Promise<void>
	): Promise<void> {
		const stream = new AgUiStream(publish);
		let watch: ConversationWatch | undefined;
		let merged: Record<string, unknown> = {};
		// The turn ends with its own settlement: a frame from the watch that
		// arrives after it is the thread's next turn, which publishes that turn.
		let writing = true;
		try {
			await stream.start(run);
			const state = await this.options.threads.state(run.threadId);
			merged = run.state === undefined ? state : { ...state, ...run.state };
			await stream.snapshot(merged);
			// The transcript already holds every earlier turn's tool results. Mark
			// them before the watch is attached, so neither the watch's first window
			// nor the transcript read at the end reports them again.
			stream.seedResults(await turn.conversation.messages());
			watch = await turn.conversation.watch();
			watch.start(async (call) => {
				if (call.kind !== "value" || !writing) return;
				await stream.sync(call.value);
			});
			await stream.openGeneration();

			const result = await settled;
			writing = false;
			await watch.stop();
			watch = undefined;
			await this.finishTurn(run, turn, stream, merged, result);
		} catch (error) {
			writing = false;
			await stream.close().catch(() => undefined);
			await stream.finish({
				type: "RUN_ERROR",
				message: error instanceof Error ? error.message : String(error),
				code: "runtime_error"
			});
		} finally {
			writing = false;
			await watch?.stop().catch(() => undefined);
		}
	}

	/**
	 * Close a run with the answer the transcript holds, the thread's state and the
	 * run's terminal event, in the order AG-UI expects them.
	 */
	private async finishTurn(
		run: AgentRun,
		turn: AdmittedTurn,
		stream: AgUiStream,
		merged: Record<string, unknown>,
		settled: ConversationSettled
	): Promise<void> {
		const entries = await turn.conversation.messages();
		// A stopped turn keeps the text it wrote: pi commits the partial answer as an
		// aborted assistant entry, and `settle()` streams whatever of it the watch
		// has not sent yet. It answered nothing, so the run's result is empty.
		const stopped = isStopped(settled);
		const result = settled.status === "done" ? (settled.text ?? "") : "";
		if (settled.status === "done" || stopped) {
			await stream.settle(entries, result);
		}
		await stream.close();

		const next = { ...merged, lastRun: run.runId, model: turn.model };
		await this.options.threads.saveState(run.threadId, next);
		await stream.delta(stateDelta(merged, next));

		// A user who stopped the turn got what they asked for, so the run closes as
		// an ordinary end: no red error for a `RUN_ERROR` the client would show as a
		// failure. Only a real model or runtime failure ends a run that way.
		if (settled.status === "done" || stopped) {
			const event: AgUiEvent = {
				type: "RUN_FINISHED",
				threadId: run.threadId,
				runId: run.runId,
				result,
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
		let merged: Record<string, unknown> = {};
		try {
			await stream.start(input);

			// The turn's conversation, model and title are settled before the stream
			// is drawn, and the prompt is admitted after it — the watch has to be
			// listening before pi runs anything the client is to see.
			const turn = await this.beginTurn({
				threadId: input.threadId,
				title: input.userText,
				prompt: input.prompt,
				...(input.model === undefined ? {} : { model: input.model }),
				...(input.operationId === undefined ? {} : { operationId: input.operationId }),
				...(input.whenBusy === undefined ? {} : { whenBusy: input.whenBusy }),
				beforeSubmit: async ({ conversation }) => {
					const state = await this.options.threads.state(input.threadId);
					merged = input.state === undefined ? state : { ...state, ...input.state };
					await stream.snapshot(merged);

					// The transcript already holds every earlier turn's tool results. Mark
					// them before the watch is attached, so neither the watch's first
					// window nor the transcript read at the end reports them again.
					stream.seedResults(await conversation.messages());

					watch = await conversation.watch();
					watch.start(async (call) => {
						if (call.kind !== "value") return;
						await stream.sync(call.value);
					});

					await stream.openGeneration();
				}
			});
			// The client hanging up ends only the wait: pi keeps the run going.
			const settled = await turn.conversation.wait(turn.operationId, signal);
			await watch?.stop();
			watch = undefined;
			await this.finishTurn(input, turn, stream, merged, settled);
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
	 * The front every run shares: the conversation its thread id names, the model
	 * this turn runs on, the turn's prompt saved as the conversation's title, and
	 * the prompt admitted to pi.
	 *
	 * `beforeSubmit` runs once the conversation and its model are settled and
	 * before the prompt is admitted; `POST /run` attaches its watch and opens the
	 * generation there, so nothing the client is to see can happen first. The
	 * title is saved even earlier — the thread list names the conversation while
	 * the answer is still coming — and the store keeps the first title, so a later
	 * turn's prompt cannot rename a conversation. `ctx.run` (`runForExtension`)
	 * goes through the same front, so an extension's conversation is titled too.
	 *
	 * `operationId` and `whenBusy` are what `POST /run`'s `202` needs: the id pi
	 * admits the prompt under is named in the answer before the turn ends, and a
	 * prompt sent while the thread is running says what it does to that turn.
	 */
	private async beginTurn(input: {
		readonly threadId: string;
		/** The user's own words, the first of which becomes the title. */
		readonly title: string | undefined;
		/** What pi is given; AG-UI folds its context into this, not into the title. */
		readonly prompt: string;
		readonly model?: string;
		/** The id pi admits the prompt under; pi makes one when this is left out. */
		readonly operationId?: string;
		/** What the prompt does when the conversation is running; pi's default is `followUp`. */
		readonly whenBusy?: WhenBusy;
		readonly beforeSubmit?: (turn: {
			readonly conversation: AgentConversation;
			readonly model: string;
		}) => Promise<void>;
	}): Promise<AdmittedTurn> {
		const conversation = await this.conversationForThread(input.threadId);
		const model = await this.useModel(conversation, input.model);
		await this.rememberTitle(input.threadId, input.title);
		await input.beforeSubmit?.({ conversation, model });
		const receipt = await conversation.submit(input.prompt, {
			...(input.operationId === undefined ? {} : { operationId: input.operationId }),
			...(input.whenBusy === undefined ? {} : { whenBusy: input.whenBusy })
		});
		return { conversation, model, operationId: receipt.operationId };
	}

	/**
	 * Save `text` as the title of the conversation `threadId` names, keeping a
	 * title it already has. The title is the thread's own, so it is saved on the
	 * row the run writes its state to. A title only names the conversation in the
	 * thread list, so a run whose title cannot be saved still answers, and the
	 * list falls back to reading the transcript.
	 */
	private async rememberTitle(threadId: string, text: string | undefined): Promise<void> {
		const title = titleOf(text);
		if (title === undefined) return;
		await this.options.threads.saveTitle(threadId, title).catch(() => undefined);
	}

	/**
	 * The conversation an AG-UI `threadId` names. A numeric thread id is a pi
	 * conversation id, and is used as it is when that conversation exists. Every other
	 * thread id (a UUID, `thr-1`, …) is remembered, so the client's next run
	 * continues the conversation it started with.
	 */
	private async conversationForThread(threadId: string): Promise<AgentConversation> {
		const mapped = await this.options.threads.conversation(threadId);
		if (mapped !== undefined) return this.options.conversations.get(mapped);

		if (CONVERSATION_ID.test(threadId)) {
			const conversation = this.options.conversations.get(threadId);
			if (await conversation.exists()) return conversation;
		}

		const conversation = await this.options.conversations.create();
		await this.options.threads.link(threadId, conversation.id);
		// Two runs on one new thread may create at once; both read back the row that won.
		return this.options.conversations.get((await this.options.threads.conversation(threadId)) ?? conversation.id);
	}

	/**
	 * Point `conversation` at the model `requested` names, and return the id this
	 * turn runs on.
	 *
	 * A request that names no model leaves the conversation on the model it holds:
	 * the default applies only at creation, and that is what keeps a
	 * conversation on the provider and model it was switched to. The exception
	 * is a stored model this deployment can no longer run — an older deploy left
	 * conversations on a provider whose key is gone — which goes back to the
	 * default. A request that names such a model is refused rather than answered
	 * on the default.
	 *
	 * Read the stored settings and write only when they differ: `setModel` is a
	 * commit, and doing it on every turn would grow pi's log for nothing.
	 */
	private async useModel(conversation: AgentConversation, requested?: string): Promise<string> {
		const current = (await conversation.settings()).model;
		const named = requested?.trim() ?? "";
		const resolved =
			named === ""
				? current === undefined
					? undefined
					: this.options.resolveModel(current)
				: this.options.resolveModel(named);
		// A request that names a model nothing here can run — its provider is off,
		// or the id has no provider of its own — is refused. Answering it on the
		// default model would be a model the caller never asked for.
		if (named !== "" && resolved === undefined) throw new Error(modelUnavailableMessage(named));
		const active = resolved ?? this.defaultNow();
		// A deployment nobody set up has no model at all: the turn says how to fix
		// that instead of failing somewhere inside pi.
		if (active === undefined) throw new Error(NO_MODEL_MESSAGE);
		if (!(current?.provider === active.provider && current.modelId === active.id)) {
			await conversation.setModel(active);
		}
		await this.useThinking(conversation, active);
		await this.useInstructions(conversation);
		return active.id;
	}

	/**
	 * Give the conversation this deployment's instructions, when it has one and
	 * the stored text differs. `configure` is a commit, so a deployment without
	 * the text, or a turn that already has it, writes nothing and keeps pi's
	 * own prompt.
	 */
	private async useInstructions(conversation: AgentConversation): Promise<void> {
		const prompt = this.options.systemPrompt.trim();
		if (prompt === "") return;
		const agent = await conversation.settings();
		if (agent.instructions === prompt) return;
		await conversation.configure({ instructions: prompt });
	}

	/**
	 * Give the conversation the thinking level its model takes: `"low"` for a model
	 * whose metadata says `reasoning: true`, `"off"` for one that does not, so a
	 * provider that cannot reason is never sent a reasoning option.
	 */
	private async useThinking(conversation: AgentConversation, model: Model<Api>): Promise<void> {
		const wanted: ModelThinkingLevel = model.reasoning ? REASONING_LEVEL : "off";
		const agent = await conversation.settings();
		if (agent.thinkingLevel === wanted) return;
		await conversation.configure({ thinkingLevel: wanted });
	}
}

/**
 * Whether the run was stopped rather than failed. pi ends an aborted run
 * `unanswered` with reason `aborted` (see `ConversationSettled.reason`), which
 * is what `POST /threads/:id/abort` — the Stop button, or a new message that
 * interrupts the old turn — produces. A model error, a cutoff or an orphaned
 * task report other reasons and stay failures.
 */
function isStopped(settled: ConversationSettled): boolean {
	return settled.status === "unanswered" && settled.reason === "aborted";
}

/**
 * Whether `settled` has already resolved.
 *
 * The wait of a prompt that joined a running turn resolves with that turn's
 * end, so by the time the thread comes to the run it has. One turn of the loop
 * is enough for its waiter to be told — a settled promise's callback runs
 * before a timer's — and a run of its own cannot answer that fast.
 */
async function settledMeanwhile(settled: Promise<ConversationSettled>): Promise<boolean> {
	let arrived = false;
	await Promise.race([
		settled.then(
			() => {
				arrived = true;
			},
			() => {
				arrived = true;
			}
		),
		new Promise<void>((resolve) => setTimeout(resolve, 0))
	]);
	return arrived;
}

/**
 * `text` as a saved title: whitespace collapsed to single spaces, and cut to
 * `TITLE_LIMIT` characters. `undefined` for text with nothing in it.
 */
function titleOf(text: string | undefined): string | undefined {
	const flat = (text ?? "").replace(/\s+/g, " ").trim();
	if (flat === "") return undefined;
	return flat.length > TITLE_LIMIT ? flat.slice(0, TITLE_LIMIT) : flat;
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
