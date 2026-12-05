/**
 * AG-UI 1.0 for pi-durable: the run input this agent accepts, the events it
 * emits, and `AgUiStream`, which turns pi's live view of a conversation into them.
 *
 * Both runtimes share this file: the Cloudflare Worker (`src/index.ts`) and
 * the Node server (`src/server.ts`) stream the same events for the same run.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai/utils/text";
import type { ConversationView, EntryRecord, LiveState, ToolSlot } from "@earendil-works/pi-durable";

/** AG-UI's protocol version, as `RUN_STARTED.protocolVersion` reports it. */
const PROTOCOL_VERSION = "1.0";

/**
 * A `conversationId` is the id pi gave a conversation: the number it numbers its
 * conversations with, as a string. Anything else names no conversation.
 */
export const CONVERSATION_ID = /^[1-9][0-9]*$/;

/** One `context` pair of an AG-UI `RunAgentInput`, as the agent reads it. */
interface AgUiContext {
	description: string;
	value: string;
}

/** One frontend tool definition of a `RunAgentInput`. */
interface AgUiTool {
	name: string;
	description?: string;
	parameters?: unknown;
}

/** One answer to an interrupt, as `RunAgentInput.resume` carries it. */
interface AgUiResume {
	interruptId: string;
	status: "resolved" | "cancelled";
	payload?: unknown;
}

/** An AG-UI message, as `GET /threads/:id` returns a conversation's transcript. */
export interface AgUiMessage {
	id: string;
	role: "developer" | "system" | "user" | "assistant" | "tool";
	content?: string;
	toolCallId?: string;
	toolCalls?: AgUiToolCall[];
}

/** A tool call inside an AG-UI assistant message. */
interface AgUiToolCall {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}

/** One RFC 6902 JSON Patch operation, as `STATE_DELTA` and `ACTIVITY_DELTA` carry it. */
export interface JsonPatch {
	op: "add" | "replace" | "remove";
	path: string;
	value?: unknown;
}

/** Token counts a run reports on `RUN_FINISHED`, from pi's usage accounting. */
interface AgUiUsage {
	input?: number;
	output?: number;
	total?: number;
	reasoning?: number;
}

/** What a prompt sent to a running thread may do, as pi-durable's `submit()` takes it. */
export type AgentWhenBusy = "steer" | "followUp";

/**
 * What `/run` keeps from an AG-UI `RunAgentInput`: the thread the client
 * names, the run it starts, the text of its last user message, and the fields
 * of AG-UI 1.0 this agent acts on.
 */
export interface AgentRun {
	threadId: string;
	runId: string;
	/** The run this one branches from, echoed on `RUN_STARTED`. */
	parentRunId?: string;
	/**
	 * The id pi admits the prompt under, so an answer given before the run
	 * started — `POST /run`'s `202` — can name it. Left out, pi's own id is used.
	 */
	operationId?: string;
	/**
	 * What the prompt does when the thread is already running: `steer` joins the
	 * running turn, `followUp` (the default) waits for it to answer.
	 */
	whenBusy?: AgentWhenBusy;
	/** The prompt the run submits: the last user text, plus `context` and `resume` when given. */
	prompt: string;
	/**
	 * The last user message's own text, before `context` and `resume` are folded
	 * into `prompt`; `""` for a run that only answers an interrupt. This is what
	 * a conversation's title is taken from.
	 */
	userText: string;
	/** The model this turn runs on, when the client picked one in `forwardedProps.model`. */
	model?: string;
	/** The client's state document, kept per thread and echoed as `STATE_SNAPSHOT`. */
	state?: Record<string, unknown>;
	/** Frontend tool definitions: accepted and recorded, not offered to a Workers AI model. */
	tools?: AgUiTool[];
	/** `context` pairs, folded into the prompt. */
	context?: AgUiContext[];
	/** Answers to interrupts of an earlier run, folded into the prompt. */
	resume?: AgUiResume[];
}

/**
 * The AG-UI 1.0 events this endpoint emits, plus the ones it only defines:
 * `ACTIVITY_*`, `SUBAGENT_*`, `RAW`, `CUSTOM` and the `*_CHUNK` conveniences are
 * part of the protocol's event set, but pi-durable produces no subagents or
 * activities here, and the server sends the explicit start/content/end triads
 * rather than chunks. A run sends no `MESSAGES_SNAPSHOT` either: a client reads
 * a conversation's whole transcript from `GET /threads/:id` instead, as that
 * route's JSON answer or as the first event of its `text/event-stream` one.
 */
export type AgUiEvent =
	| { type: "RUN_STARTED"; threadId: string; runId: string; protocolVersion: string; parentRunId?: string }
	| {
			type: "RUN_FINISHED";
			threadId: string;
			runId: string;
			result?: string;
			outcome?: { type: "success" };
			usage?: AgUiUsage;
	  }
	| { type: "RUN_ERROR"; message: string; code?: string }
	| { type: "STEP_STARTED"; stepName: string }
	| { type: "STEP_FINISHED"; stepName: string }
	| { type: "TEXT_MESSAGE_START"; messageId: string; role: "assistant" }
	| { type: "TEXT_MESSAGE_CONTENT"; messageId: string; delta: string }
	| { type: "TEXT_MESSAGE_END"; messageId: string }
	| { type: "TEXT_MESSAGE_CHUNK"; messageId?: string; role?: "assistant"; delta?: string }
	| { type: "REASONING_START"; messageId: string }
	| { type: "REASONING_MESSAGE_START"; messageId: string; role: "reasoning" }
	| { type: "REASONING_MESSAGE_CONTENT"; messageId: string; delta: string }
	| { type: "REASONING_MESSAGE_END"; messageId: string }
	| { type: "REASONING_MESSAGE_CHUNK"; messageId?: string; delta?: string }
	| { type: "REASONING_END"; messageId: string }
	| { type: "REASONING_ENCRYPTED_VALUE"; subtype: "message" | "tool-call"; entityId: string; encryptedValue: string }
	| { type: "TOOL_CALL_START"; toolCallId: string; toolCallName: string; parentMessageId?: string }
	| { type: "TOOL_CALL_ARGS"; toolCallId: string; delta: string }
	| { type: "TOOL_CALL_END"; toolCallId: string }
	| { type: "TOOL_CALL_CHUNK"; toolCallId?: string; toolCallName?: string; parentMessageId?: string; delta?: string }
	| { type: "TOOL_CALL_RESULT"; messageId: string; toolCallId: string; content: string; role?: "tool" }
	| { type: "MESSAGES_SNAPSHOT"; messages: AgUiMessage[] }
	| { type: "STATE_SNAPSHOT"; snapshot: unknown }
	| { type: "STATE_DELTA"; delta: JsonPatch[] }
	| { type: "ACTIVITY_SNAPSHOT"; messageId: string; activityType: string; content: unknown; replace?: boolean }
	| { type: "ACTIVITY_DELTA"; messageId: string; activityType: string; patch: JsonPatch[] }
	| {
			type: "SUBAGENT_STARTED";
			subagentRunId: string;
			name: string;
			description?: string;
			parentSubagentRunId?: string;
			parentToolCallId?: string;
			parentMessageId?: string;
	  }
	| {
			type: "SUBAGENT_FINISHED";
			subagentRunId: string;
			result?: unknown;
			outcome?: { type: "success" } | { type: "suspended"; interruptIds?: string[] };
	  }
	| { type: "SUBAGENT_ERROR"; subagentRunId: string; message: string; code?: string }
	| { type: "RAW"; event: unknown; source?: string }
	| { type: "CUSTOM"; name: string; value: unknown };

/** Whether `value` is a plain JSON object, the shape `state` merges as. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The `AgentRun` an AG-UI `RunAgentInput` asks for, or why it is refused.
 * Checks what this endpoint needs: both identity strings and a `messages`
 * array. A last user message that holds text is the prompt; a run that only
 * carries `resume` continues from the interrupt answers instead. A refusal
 * never opens a stream.
 */
export function runAgentInput(body: unknown): AgentRun | { error: string } {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return { error: "body must be a JSON object" };
	}
	const input = body as Record<string, unknown>;
	if (typeof input.threadId !== "string" || input.threadId === "") {
		return { error: "threadId must be a non-empty string" };
	}
	if (typeof input.runId !== "string" || input.runId === "") {
		return { error: "runId must be a non-empty string" };
	}
	if (!Array.isArray(input.messages)) {
		return { error: "messages must be an array" };
	}
	if (input.state !== undefined && !isRecord(input.state)) {
		return { error: "state must be an object" };
	}

	const context = contextList(input.context);
	const resume = resumeList(input.resume);
	const text = lastUserText(input.messages)?.trim() ?? "";
	if (text === "" && resume.length === 0) {
		return { error: "messages must hold a non-empty user message" };
	}

	const run: AgentRun = {
		threadId: input.threadId,
		runId: input.runId,
		prompt: promptFor(text, context, resume),
		userText: text,
		context,
		resume
	};
	if (typeof input.parentRunId === "string" && input.parentRunId !== "") {
		run.parentRunId = input.parentRunId;
	}
	if (isRecord(input.state)) run.state = input.state;
	const tools = toolList(input.tools);
	if (tools.length > 0) run.tools = tools;

	// AG-UI has no `model` or `whenBusy` field: a client's own options ride in
	// `forwardedProps`. Any model id the deployment can resolve is kept — a listed
	// one, a provider-prefixed one, or a custom model id — so a model newer than
	// this build still runs.
	const forwarded =
		typeof input.forwardedProps === "object" && input.forwardedProps !== null && !Array.isArray(input.forwardedProps)
			? (input.forwardedProps as Record<string, unknown>)
			: undefined;
	const model = forwarded?.model;
	if (model !== undefined) {
		if (typeof model !== "string" || model.trim() === "") {
			return { error: "forwardedProps.model must be a non-empty string" };
		}
		run.model = model.trim();
	}
	const whenBusy = forwarded?.whenBusy;
	if (whenBusy !== undefined) {
		if (whenBusy !== "steer" && whenBusy !== "followUp") {
			return { error: "whenBusy must be steer or followUp" };
		}
		run.whenBusy = whenBusy;
	}
	return run;
}

/** The `context` pairs of a `RunAgentInput`, ignoring entries that are not pairs of strings. */
function contextList(value: unknown): AgUiContext[] {
	if (!Array.isArray(value)) return [];
	const context: AgUiContext[] = [];
	for (const item of value) {
		if (!isRecord(item)) continue;
		if (typeof item.description !== "string" || typeof item.value !== "string") continue;
		context.push({ description: item.description, value: item.value });
	}
	return context;
}

/** The `resume` answers of a `RunAgentInput`, ignoring entries without a valid status. */
function resumeList(value: unknown): AgUiResume[] {
	if (!Array.isArray(value)) return [];
	const resume: AgUiResume[] = [];
	for (const item of value) {
		if (!isRecord(item)) continue;
		if (typeof item.interruptId !== "string" || item.interruptId === "") continue;
		if (item.status !== "resolved" && item.status !== "cancelled") continue;
		const answer: AgUiResume = { interruptId: item.interruptId, status: item.status };
		if (item.payload !== undefined) answer.payload = item.payload;
		resume.push(answer);
	}
	return resume;
}

/** The frontend tool definitions of a `RunAgentInput`, ignoring entries without a name. */
function toolList(value: unknown): AgUiTool[] {
	if (!Array.isArray(value)) return [];
	const tools: AgUiTool[] = [];
	for (const item of value) {
		if (!isRecord(item) || typeof item.name !== "string" || item.name === "") continue;
		const tool: AgUiTool = { name: item.name };
		if (typeof item.description === "string") tool.description = item.description;
		if (item.parameters !== undefined) tool.parameters = item.parameters;
		tools.push(tool);
	}
	return tools;
}

/**
 * The text a run submits to pi: the client's context pairs, then the answers
 * to an earlier run's interrupts, then the user's message. pi keeps one
 * transcript per conversation, so this is how AG-UI's per-run fields reach the
 * model; an empty prompt with `resume` is a continuation of the earlier run.
 */
function promptFor(text: string, context: readonly AgUiContext[], resume: readonly AgUiResume[]): string {
	const parts: string[] = [];
	if (context.length > 0) {
		parts.push(`참고 정보:\n${context.map((pair) => `- ${pair.description}: ${pair.value}`).join("\n")}`);
	}
	if (resume.length > 0) {
		const answers = resume.map((answer) => {
			const payload = answer.payload === undefined ? "" : ` ${JSON.stringify(answer.payload)}`;
			return `- ${answer.interruptId}: ${answer.status}${payload}`;
		});
		parts.push(`재개(resume):\n${answers.join("\n")}`);
	}
	if (text !== "") parts.push(text);
	return parts.join("\n\n");
}

/** The text of the last `user` message in an AG-UI message list. */
function lastUserText(messages: readonly unknown[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (typeof message !== "object" || message === null) continue;
		const record = message as Record<string, unknown>;
		if (record.role !== "user") continue;
		return messageText(record.content);
	}
	return undefined;
}

/**
 * A message's text: AG-UI sends `content` as a string or as parts such as
 * `[{ type: "text", text }]`, and a message without text has neither.
 */
function messageText(content: unknown): string | undefined {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const texts: string[] = [];
	for (const part of content) {
		if (typeof part !== "object" || part === null) continue;
		const record = part as Record<string, unknown>;
		if (record.type === "text" && typeof record.text === "string") texts.push(record.text);
	}
	return texts.length === 0 ? undefined : texts.join("");
}

/** The key one generation is tracked by: the timestamp pi gives its message. */
function generationKey(message: { timestamp: number }): string {
	return `${message.timestamp}`;
}

/** The newest assistant message of a transcript, which is the run's answer. */
function lastAssistant(entries: readonly EntryRecord[]): AssistantMessage | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const messages = entries[i]?.model ?? [];
		for (let j = messages.length - 1; j >= 0; j--) {
			const message = messages[j];
			if (message?.role === "assistant") return message;
		}
	}
	return undefined;
}

/**
 * The tool calls a transcript holds, by call id: the name the model asked for
 * and its arguments, as the assistant message that made the call recorded them.
 */
function toolCallsOf(entries: readonly EntryRecord[]): Map<string, { name: string; args: string }> {
	const calls = new Map<string, { name: string; args: string }>();
	for (const entry of entries) {
		for (const message of entry.model ?? []) {
			if (message.role !== "assistant") continue;
			for (const part of message.content) {
				if (part.type !== "toolCall") continue;
				calls.set(part.id, { name: part.name, args: JSON.stringify(part.arguments ?? {}) });
			}
		}
	}
	return calls;
}

/** The token usage of the newest assistant message, for `RUN_FINISHED.usage`. */
export function usageOf(entries: readonly EntryRecord[]): AgUiUsage | undefined {
	const answer = lastAssistant(entries);
	if (answer === undefined) return undefined;
	return {
		input: answer.usage.input,
		output: answer.usage.output,
		total: answer.usage.totalTokens,
		...(answer.usage.reasoning === undefined ? {} : { reasoning: answer.usage.reasoning })
	};
}

/**
 * A transcript as AG-UI messages: one per model message, newest window of the
 * conversation. IDs are stable per entry, so a client can reconcile a snapshot with
 * what it already shows.
 */
export function agUiMessages(entries: readonly EntryRecord[]): AgUiMessage[] {
	const messages: AgUiMessage[] = [];
	for (const entry of entries) {
		const model = entry.model ?? [];
		for (const [index, message] of model.entries()) {
			const id = `m-${entry.id}-${index}`;
			if (message.role === "toolResult") {
				messages.push({
					id,
					role: "tool",
					content: contentText(message.content, "\n"),
					toolCallId: message.toolCallId
				});
				continue;
			}
			if (message.role === "assistant") {
				const content = contentText(message.content, "");
				const toolCalls: AgUiToolCall[] = [];
				for (const part of message.content) {
					if (part.type !== "toolCall") continue;
					toolCalls.push({
						id: part.id,
						type: "function",
						function: { name: part.name, arguments: JSON.stringify(part.arguments) }
					});
				}
				if (content === "" && toolCalls.length === 0) continue;
				const assistant: AgUiMessage = { id, role: "assistant", content };
				if (toolCalls.length > 0) assistant.toolCalls = toolCalls;
				messages.push(assistant);
				continue;
			}
			messages.push({ id, role: message.role, content: contentText(message.content, "\n") });
		}
	}
	return messages;
}

/** The RFC 6902 operations that turn `before` into `after`, one per changed key. */
export function stateDelta(before: Record<string, unknown> | undefined, after: Record<string, unknown>): JsonPatch[] {
	const old = before ?? {};
	const delta: JsonPatch[] = [];
	for (const [key, value] of Object.entries(after)) {
		if (JSON.stringify(old[key]) === JSON.stringify(value)) continue;
		delta.push({ op: key in old ? "replace" : "add", path: `/${key}`, value });
	}
	return delta;
}

/**
 * The events of one AG-UI run, in protocol order.
 *
 * Everything here is queued through `order()`, so the watch's values, the end
 * of the run and the stream's cleanup write their events one after another
 * instead of interleaving. Each message, reasoning span, tool call and step is
 * opened once and closed before the run's terminal event; the `*_CHUNK`
 * conveniences are never sent, and neither is an event for something the model
 * did not produce (a run without reasoning has no `REASONING_*` event at all).
 */
export class AgUiStream {
	private queue: Promise<void> = Promise.resolve();
	/** Steps open right now, by name. */
	private steps = new Set<string>();
	/** How many open things use each step name, so one closing does not end it early. */
	private stepUse = new Map<string, number>();
	/** Characters of each generation's reasoning already sent. */
	private reasoningSent = new Map<string, number>();
	/** Characters of each generation's answer already sent. */
	private textSent = new Map<string, number>();
	private reasoning: { id: string; key: string } | undefined;
	private text: { id: string; key: string } | undefined;
	private reasoningCount = 0;
	private textCount = 0;
	/** Tool calls this run opened, by call id: the name and the arguments sent so far. */
	private calls = new Map<string, { name: string; sent: string }>();
	/** Calls whose `TOOL_CALL_START` is open, until `TOOL_CALL_END` closes it. */
	private open = new Set<string>();
	/** Tool steps open, by call id. */
	private toolSteps = new Map<string, string>();
	/** Tool results already sent, by `<call id>@<entry id>`. */
	private reported = new Set<string>();
	/** The generation whose spans are open now. */
	private generation: string | undefined;

	private readonly send: (event: AgUiEvent) => Promise<void>;

	constructor(send: (event: AgUiEvent) => Promise<void>) {
		this.send = send;
	}

	/** Queue `work` after every event queued before it. */
	private order(work: () => Promise<void>): Promise<void> {
		const next = this.queue.then(work).catch(() => undefined);
		this.queue = next;
		return next;
	}

	start(input: AgentRun): Promise<void> {
		return this.order(async () => {
			const event: AgUiEvent = {
				type: "RUN_STARTED",
				threadId: input.threadId,
				runId: input.runId,
				protocolVersion: PROTOCOL_VERSION
			};
			if (input.parentRunId !== undefined) event.parentRunId = input.parentRunId;
			await this.send(event);
		});
	}

	snapshot(state: Record<string, unknown>): Promise<void> {
		return this.order(async () => {
			await this.send({ type: "STATE_SNAPSHOT", snapshot: state });
		});
	}

	delta(delta: readonly JsonPatch[]): Promise<void> {
		if (delta.length === 0) return this.queue;
		return this.order(async () => {
			await this.send({ type: "STATE_DELTA", delta: [...delta] });
		});
	}

	/** Open the generation step before the prompt is submitted. */
	openGeneration(): Promise<void> {
		return this.order(async () => {
			await this.acquire("generation");
		});
	}

	/** Follow one `pi.live` revision: the reasoning, answer and tool calls it shows. */
	sync(view: ConversationView): Promise<void> {
		return this.order(async () => {
			const live = view.docs["pi.live"] as unknown as LiveState | undefined;
			// A tool round means the generation that asked for it is over: close its
			// message, reasoning and tool calls before the round's results are read.
			if (live?.tools !== undefined && live.tools.length > 0 && this.generation !== undefined) {
				await this.release("generation");
				await this.closeReasoning();
				await this.closeText();
				await this.closeTools();
			}
			// The document is a JSON copy of the message, the same shape pi typed it as.
			const message = live?.generation?.message as AssistantMessage | undefined;
			if (message !== undefined) await this.stream(message);
			await this.toolSlots(live?.tools);
			await this.results(view.entries);
		});
	}

	/**
	 * Take the tool results `entries` already hold as reported, and send nothing.
	 *
	 * They belong to earlier turns: a watch's first value is a window over the
	 * whole transcript, and `settle()` reads `messages()`, which is the
	 * transcript too, so both carry every earlier turn's tool results. Called
	 * once before the watch is attached, this leaves only the results this run
	 * adds to be reported.
	 */
	seedResults(entries: readonly EntryRecord[]): void {
		for (const entry of entries) {
			for (const message of entry.model ?? []) {
				if (message.role !== "toolResult") continue;
				this.reported.add(`${message.toolCallId}@${entry.id}`);
			}
		}
	}

	/**
	 * The run has settled: read the answer the transcript holds (the watch may
	 * have missed a thinking or text tail), report tool results, and close every
	 * span it left open. `text` is pi's final answer for a run that answered.
	 */
	settle(entries: readonly EntryRecord[], text: string): Promise<void> {
		return this.order(async () => {
			const answer = lastAssistant(entries);
			if (answer !== undefined) await this.stream(answer);
			if (answer !== undefined && text !== "") await this.textPart(generationKey(answer), text);
			await this.results(entries);
		});
	}

	/** Close everything still open: messages, reasoning, tool calls and steps. */
	close(): Promise<void> {
		return this.order(async () => {
			await this.closeReasoning();
			await this.closeText();
			await this.closeTools();
			await this.toolSlots(undefined);
			await this.release("generation");
			await this.closeSteps();
		});
	}

	/** Queue the run's terminal event; called after `close()`. */
	finish(event: Extract<AgUiEvent, { type: "RUN_FINISHED" | "RUN_ERROR" }>): Promise<void> {
		return this.order(async () => {
			await this.send(event);
		});
	}

	private async acquire(name: string): Promise<void> {
		const used = this.stepUse.get(name) ?? 0;
		this.stepUse.set(name, used + 1);
		if (used > 0) return;
		this.steps.add(name);
		await this.send({ type: "STEP_STARTED", stepName: name });
	}

	private async release(name: string): Promise<void> {
		const used = (this.stepUse.get(name) ?? 1) - 1;
		if (used > 0) {
			this.stepUse.set(name, used);
			return;
		}
		this.stepUse.delete(name);
		if (!this.steps.delete(name)) return;
		await this.send({ type: "STEP_FINISHED", stepName: name });
	}

	/** End every step still open, whatever its use count: the run's last step of cleanup. */
	private async closeSteps(): Promise<void> {
		this.stepUse.clear();
		for (const name of [...this.steps]) {
			this.steps.delete(name);
			await this.send({ type: "STEP_FINISHED", stepName: name });
		}
	}

	/** Follow one assistant message: its thinking, its tool calls, its text. */
	private async stream(message: AssistantMessage): Promise<void> {
		const key = generationKey(message);
		if (this.generation !== undefined && this.generation !== key) {
			// A new round: everything the previous one left open ends first.
			await this.release("generation");
			await this.closeReasoning();
			await this.closeText();
			await this.closeTools();
		}
		this.generation = key;
		if (!this.steps.has("generation")) await this.acquire("generation");

		let thinking = "";
		let text = "";
		for (const part of message.content) {
			if (part.type === "thinking") {
				if (part.redacted === true) {
					if (part.thinkingSignature !== undefined) await this.encrypted(part.thinkingSignature);
					continue;
				}
				thinking += part.thinking;
			} else if (part.type === "text") {
				text += part.text;
			} else if (part.type === "toolCall") {
				await this.toolCall(part.id, part.name, JSON.stringify(part.arguments ?? {}));
			}
		}
		if (thinking !== "") await this.reasoningPart(key, thinking);
		if (text !== "") await this.textPart(key, text);
	}

	/** Send the part of a generation's reasoning not sent yet, opening a span when needed. */
	private async reasoningPart(key: string, thinking: string): Promise<void> {
		const sent = this.reasoningSent.get(key) ?? 0;
		if (thinking.length <= sent) return;
		if (this.reasoning !== undefined && this.reasoning.key !== key) await this.closeReasoning();
		if (this.reasoning === undefined) {
			this.reasoningCount += 1;
			this.reasoning = { id: `reason-${this.reasoningCount}-${crypto.randomUUID().slice(0, 8)}`, key };
			await this.send({ type: "REASONING_START", messageId: this.reasoning.id });
			await this.send({ type: "REASONING_MESSAGE_START", messageId: this.reasoning.id, role: "reasoning" });
		}
		const delta = thinking.slice(sent);
		this.reasoningSent.set(key, thinking.length);
		await this.send({ type: "REASONING_MESSAGE_CONTENT", messageId: this.reasoning.id, delta });
	}

	private async closeReasoning(): Promise<void> {
		const span = this.reasoning;
		if (span === undefined) return;
		this.reasoning = undefined;
		await this.send({ type: "REASONING_MESSAGE_END", messageId: span.id });
		await this.send({ type: "REASONING_END", messageId: span.id });
	}

	/** Report redacted reasoning, which travels as an opaque signature. */
	private async encrypted(value: string): Promise<void> {
		if (this.reasoning === undefined) {
			this.reasoningCount += 1;
			this.reasoning = {
				id: `reason-${this.reasoningCount}-${crypto.randomUUID().slice(0, 8)}`,
				key: this.generation ?? ""
			};
			await this.send({ type: "REASONING_START", messageId: this.reasoning.id });
			await this.send({ type: "REASONING_MESSAGE_START", messageId: this.reasoning.id, role: "reasoning" });
		}
		await this.send({
			type: "REASONING_ENCRYPTED_VALUE",
			subtype: "message",
			entityId: this.reasoning.id,
			encryptedValue: value
		});
	}

	/** Send the part of a generation's answer not sent yet, closing the reasoning first. */
	private async textPart(key: string, text: string): Promise<void> {
		const sent = this.textSent.get(key) ?? 0;
		if (text.length <= sent) return;
		await this.closeReasoning();
		if (this.text !== undefined && this.text.key !== key) await this.closeText();
		if (this.text === undefined) {
			this.textCount += 1;
			this.text = { id: `msg-${this.textCount}-${crypto.randomUUID().slice(0, 8)}`, key };
			await this.send({ type: "TEXT_MESSAGE_START", messageId: this.text.id, role: "assistant" });
		}
		const delta = text.slice(sent);
		this.textSent.set(key, text.length);
		await this.send({ type: "TEXT_MESSAGE_CONTENT", messageId: this.text.id, delta });
	}

	private async closeText(): Promise<void> {
		const span = this.text;
		if (span === undefined) return;
		this.text = undefined;
		await this.send({ type: "TEXT_MESSAGE_END", messageId: span.id });
	}

	/** Open a tool call on its first argument, and stream the arguments as they grow. */
	private async toolCall(id: string, name: string, args: string): Promise<void> {
		let call = this.calls.get(id);
		if (call === undefined) {
			call = { name, sent: "" };
			this.calls.set(id, call);
			this.open.add(id);
			await this.send({ type: "TOOL_CALL_START", toolCallId: id, toolCallName: name });
		}
		// An ended call takes no more arguments: a later read of the same message
		// would repeat them, and the client already drew the call.
		if (!this.open.has(id)) return;
		if (args.length > call.sent.length && args.startsWith(call.sent)) {
			const delta = args.slice(call.sent.length);
			call.sent = args;
			await this.send({ type: "TOOL_CALL_ARGS", toolCallId: id, delta });
		}
	}

	/** Close every call still open. The call stays known, so its name is not sent again. */
	private async closeTools(): Promise<void> {
		for (const id of [...this.open]) await this.endTool(id);
	}

	private async endTool(id: string): Promise<void> {
		if (!this.open.delete(id)) return;
		await this.send({ type: "TOOL_CALL_END", toolCallId: id });
	}

	/** Track the tool round `pi.live` shows: a step per running call, ended with the call. */
	private async toolSlots(slots: readonly ToolSlot[] | undefined): Promise<void> {
		const live = new Set<string>();
		for (const slot of slots ?? []) {
			if (slot.status === "done") continue;
			live.add(slot.callId);
			if (this.toolSteps.has(slot.callId)) continue;
			this.toolSteps.set(slot.callId, `tool:${slot.name}`);
			await this.acquire(`tool:${slot.name}`);
		}
		for (const [callId, name] of [...this.toolSteps]) {
			if (live.has(callId)) continue;
			this.toolSteps.delete(callId);
			await this.release(name);
		}
	}

	/**
	 * Report each tool result the transcript holds once, as `TOOL_CALL_RESULT`.
	 *
	 * A result can be the first the client hears of its call: a follow-up run
	 * reads the transcript again, and the watch's first value after a fast tool
	 * round may hold the result alone. The call is opened from the transcript
	 * then, so the call reaches the client by its name (the protocol's
	 * `TOOL_CALL_RESULT` carries no name) instead of under its bare id.
	 */
	private async results(entries: readonly EntryRecord[]): Promise<void> {
		let known: Map<string, { name: string; args: string }> | undefined;
		for (const entry of entries) {
			const model = entry.model ?? [];
			for (const [index, message] of model.entries()) {
				if (message.role !== "toolResult") continue;
				const key = `${message.toolCallId}@${entry.id}`;
				if (this.reported.has(key)) continue;
				this.reported.add(key);
				if (!this.calls.has(message.toolCallId)) {
					known ??= toolCallsOf(entries);
					const call = known.get(message.toolCallId);
					const name = call?.name ?? message.toolName;
					if (name !== "") await this.toolCall(message.toolCallId, name, call?.args ?? "");
				}
				await this.endTool(message.toolCallId);
				await this.send({
					type: "TOOL_CALL_RESULT",
					messageId: `tool-${entry.id}-${index}`,
					toolCallId: message.toolCallId,
					content: contentText(message.content, "\n"),
					role: "tool"
				});
			}
		}
	}
}

/**
 * Hosts pi-durable in a Durable Object: pi keeps every conversation's
 * transcript, inbox, tasks and documents in this object's SQLite, and the
 * Lifecycle wakes it when work is due after an eviction.
 */
