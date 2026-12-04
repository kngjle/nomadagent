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
import { SSE_HEADERS, type ThreadHistory, type ThreadInfo } from "./routes.ts";

/** The agent choices a conversation holds, as pi's `pi.agent` stores them. */
export interface ConversationSettings {
	readonly model?: ModelRef;
	readonly instructions?: string | null;
	readonly thinkingLevel?: ModelThinkingLevel;
}

/** How a run on a conversation ended, as pi reports it. */
export interface ConversationSettled {
	readonly status: "done" | "unanswered";
	/** pi's reason for an unanswered run, such as `model_error`. */
	readonly reason?: string;
	/** The answer's text, for a run that answered. */
	readonly text?: string;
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
	submit(input: string): Promise<{ operationId: string }>;
	/** The operation's result once pi settles it; `signal` stops only the wait. */
	wait(operationId: string, signal?: AbortSignal): Promise<ConversationSettled>;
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
	/** The models `GET /models` offers, in picker order. */
	models: readonly ModelInfo[];
	/** The resolved model each offered id names, for `setModel()`. */
	switchable: ReadonlyMap<string, Model<Api>>;
	/** The model a new conversation starts on. */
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

/** One agent over a runtime's conversations and thread store. */
export class Agent {
	private readonly options: AgentOptions;
	/** The bundled extensions and their switches; `undefined` when this build has none. */
	private readonly packageExtensions: PackageExtensions | undefined;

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
		return { default: this.options.defaultModel.id, models: this.options.models };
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
		let model = this.options.defaultModel.id;
		try {
			await stream.start(input);

			// The turn's conversation, model and title are settled before the stream
			// is drawn, and the prompt is admitted after it — the watch has to be
			// listening before pi runs anything the client is to see.
			const turn = await this.beginTurn({
				threadId: input.threadId,
				title: input.userText,
				prompt: input.prompt,
				model: input.model,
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
			model = turn.model;
			// The client hanging up ends only the wait: pi keeps the run going.
			const settled = await turn.conversation.wait(turn.operationId, signal);
			await watch?.stop();
			watch = undefined;

			const entries = await turn.conversation.messages();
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
	 */
	private async beginTurn(input: {
		readonly threadId: string;
		/** The user's own words, the first of which becomes the title. */
		readonly title: string | undefined;
		/** What pi is given; AG-UI folds its context into this, not into the title. */
		readonly prompt: string;
		readonly model?: string;
		readonly beforeSubmit?: (turn: {
			readonly conversation: AgentConversation;
			readonly model: string;
		}) => Promise<void>;
	}): Promise<{ conversation: AgentConversation; model: string; operationId: string }> {
		const conversation = await this.conversationForThread(input.threadId);
		const model = await this.useModel(conversation, input.model);
		await this.rememberTitle(input.threadId, input.title);
		await input.beforeSubmit?.({ conversation, model });
		const receipt = await conversation.submit(input.prompt);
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
	 * conversation on the model it was switched to. The exception is a stored
	 * model this build no longer offers — an older deploy left conversations on a
	 * model a free plan cannot call — which goes back to the default.
	 *
	 * Read the stored settings and write only when they differ: `configure` is
	 * a commit, and doing it on every turn would grow pi's log for nothing.
	 */
	private async useModel(conversation: AgentConversation, requested?: string): Promise<string> {
		const current = (await conversation.settings()).model;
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
			await conversation.setModel(target);
			id = target.id;
		}
		await this.useThinking(conversation, id);
		await this.useInstructions(conversation);
		return id;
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
	private async useThinking(conversation: AgentConversation, modelId: string): Promise<void> {
		const reasoning = (this.options.switchable.get(modelId) ?? this.options.defaultModel).reasoning;
		const wanted: ModelThinkingLevel = reasoning ? REASONING_LEVEL : "off";
		const agent = await conversation.settings();
		if (agent.thinkingLevel === wanted) return;
		await conversation.configure({ thinkingLevel: wanted });
	}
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
