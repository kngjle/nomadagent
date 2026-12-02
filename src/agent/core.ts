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
	ModelRef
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
import type { ModelInfo } from "./models.ts";
import { SSE_HEADERS, type ThreadHistory, type ThreadInfo } from "./routes.ts";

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
	submit(input: string): Promise<{ operationId: string }>;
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
/** How much of a conversation's first prompt its saved title keeps. */
const TITLE_LIMIT = 120;
/** Entries `GET /threads/:id` returns when the request names no limit. */
const HISTORY_LIMIT = 50;
/** The most entries one history read returns, whatever `?limit=` asks for. */
const HISTORY_MAX = 500;

/** One agent over a runtime's sessions and thread store. */
export class Agent {
	private readonly options: AgentOptions;

	constructor(options: AgentOptions) {
		this.options = options;
	}

	/** `GET /models`: the models this deployment offers, and its default. */
	modelList(): { default: string; models: readonly ModelInfo[] } {
		return { default: this.options.defaultModel.id, models: this.options.models };
	}

	/**
	 * `GET /threads`: the newest conversations, oldest first. A thread is one
	 * pi session, so the list is pi's, named by the first prompt it was given.
	 *
	 * Each one is named by the thread id a run was made on, not by pi's own
	 * session id: `POST /run` is handed that thread id, and it is the only id a
	 * client can name again. A session no thread names (one restored without
	 * its threads, say) falls back to its session id, which `POST /run` takes as
	 * a thread id too. A fork is named the same way.
	 *
	 * The titles are one read for the whole list. A conversation from before
	 * titles were saved has none, and is named by its last answer instead:
	 * that is the only case that reads a transcript here.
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
		// A conversation is titled under the thread id, which is what a client knows
		// it by; a session no thread names is titled under its session id.
		const nameOf = (sessionId: string): string => threadBySession.get(sessionId) ?? sessionId;
		const titles = await this.options.threads.titles(recent.map((session) => nameOf(session.id)));
		return Promise.all(
			recent.map(async (session) => {
				const info: ThreadInfo = {
					id: nameOf(session.id),
					busy: session.busy
				};
				// A fork is named the same way, so a client can follow either side.
				if (session.parent !== undefined) {
					info.parent = threadBySession.get(session.parent) ?? session.parent;
				}
				const title = titles.get(nameOf(session.id));
				if (title !== undefined) {
					info.title = title;
					return info;
				}
				const page = await this.options.sessions
					.get(session.id)
					.entries({ order: "descending" }, ANSWER_SCAN);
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

			// The conversation's first prompt is its title, saved before the model
			// runs so the thread list names it while the answer is still coming.
			// The store keeps the first title, so a later run's prompt cannot
			// rename the conversation.
			await this.rememberTitle(input.threadId, input.userText);

			const state = await this.options.threads.state(input.threadId);
			const merged = input.state === undefined ? state : { ...state, ...input.state };
			await stream.snapshot(merged);

			watch = await session.watch();
			watch.start(async (call) => {
				if (call.kind !== "value") return;
				await stream.sync(call.value);
			});

			await stream.openGeneration();
			const receipt = await session.submit(input.prompt);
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

/**
 * `text` as a saved title: whitespace collapsed to single spaces, and cut to
 * `TITLE_LIMIT` characters. `undefined` for text with nothing in it.
 */
function titleOf(text: string | undefined): string | undefined {
	const flat = (text ?? "").replace(/\s+/g, " ").trim();
	if (flat === "") return undefined;
	return flat.length > TITLE_LIMIT ? flat.slice(0, TITLE_LIMIT) : flat;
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
