/**
 * What makes the agent the owner's: the whole of its state as one JSON
 * snapshot, and the same snapshot put back into any runtime.
 *
 * `GET /_export` hands out this document and `POST /_import` takes it in, both
 * behind `AUTH_TOKEN`. Moving an agent to another cloud (`ownagent move`) is an
 * export here, a create there, and an import there — the CLI never touches a
 * platform's database, so Cloudflare's Durable Object SQLite, a server's
 * SQLite file and Cloud Run's Firestore all speak the same snapshot.
 *
 * The snapshot is pi's own records — conversations, entries, tasks,
 * submissions, documents — plus the agent's own tables beside them (AG-UI
 * threads and their titles, remote MCP servers, and which bundled extensions
 * are switched on). Restoring writes them back through `Storage.commit()`, the
 * one write path every backend implements, so the target runtime needs no
 * knowledge of where the state came from.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
	ConversationRecord,
	Cursor,
	DocumentContent,
	DocumentCreate,
	DocumentRecord,
	EntryRecord,
	JsonObject,
	Storage,
	SubmissionRecord,
	TaskRecord
} from "@earendil-works/pi-durable";
import type { AgentThreads } from "./core.ts";
import type { ExtensionRow, ExtensionStore } from "./extensions.ts";
import type { McpRow, McpStore } from "./mcp.ts";
import type { AgentSettings, SettingsStore } from "./settings.ts";
import { normalizeSettings } from "./settings.ts";

/** The name this document gives itself, so an import can refuse a stranger's JSON. */
export const SNAPSHOT_FORMAT = "ownagent.state";

/** The snapshot shape this build writes and reads. */
export const SNAPSHOT_VERSION = 1;

/** One document incarnation with its materialized value. */
export interface SnapshotDocument {
	readonly record: DocumentRecord;
	/** The document definition version of `value`. */
	readonly version: number;
	readonly value: JsonObject;
}

/** One AG-UI thread: the conversation it is linked to and its state document. */
export interface SnapshotThread {
	readonly threadId: string;
	readonly conversationId: string;
	readonly state: JsonObject;
}

/** One conversation's saved title: the first prompt it was given. */
export interface SnapshotTitle {
	/** The numeric conversation id pi keeps the conversation under. */
	readonly conversationId: string;
	readonly title: string;
}

/** What `GET /_export` answers: everything that makes this agent itself. */
export interface Snapshot {
	readonly format: typeof SNAPSHOT_FORMAT;
	readonly version: typeof SNAPSHOT_VERSION;
	/** When it was taken, ISO 8601. */
	readonly exportedAt: string;
	/** Who took it, for a person reading the file. */
	readonly agent: { readonly name?: string; readonly model?: string; readonly source?: string };
	readonly conversations: readonly ConversationRecord[];
	readonly entries: readonly EntryRecord[];
	readonly tasks: readonly TaskRecord<JsonValue, JsonValue, JsonValue>[];
	readonly submissions: readonly SubmissionRecord[];
	readonly documents: readonly SnapshotDocument[];
	readonly threads: readonly SnapshotThread[];
	/**
	 * Each conversation's saved title, the first prompt it was given. A build
	 * before titles leaves this out, and an import then simply has none.
	 */
	readonly titles: readonly SnapshotTitle[];
	readonly mcp: readonly McpRow[];
	/** The bundled extensions' switches; left out by a build that carries none. */
	readonly extensions?: readonly ExtensionRow[];
	/**
	 * The owner's provider setup — which providers are on, their saved API keys,
	 * and the chosen model. A build before this leaves it out, and an import then
	 * keeps whatever the target had, which for a new agent is not set up yet.
	 */
	readonly settings?: AgentSettings;
}

/** What a runtime keeps, as this module uses it. */
export interface OwnedState {
	/** pi's conversations, tasks and documents. */
	readonly storage: Storage;
	/** The agent's AG-UI threads and their state documents. */
	readonly threads: AgentThreads;
	/** The remote MCP servers this agent remembers. */
	readonly mcp: McpStore;
	/** Which bundled package extensions are on; a runtime without any leaves it out. */
	readonly extensions?: ExtensionStore;
	/** The owner's provider setup; a runtime with no settings leaves it out. */
	readonly settings?: SettingsStore;
}

/** How many records one commit carries, so a big agent still imports in pieces. */
const RECORDS_PER_COMMIT = 50;
/** Document bases are the heaviest writes, so fewer per commit. */
const DOCUMENTS_PER_COMMIT = 20;
/** One page of a scan. */
const SCAN_PAGE = 200;

/** What `POST /_import` answers. */
export interface ImportResult {
	conversations: number;
	entries: number;
	tasks: number;
	submissions: number;
	documents: number;
	threads: number;
	titles: number;
	mcp: number;
	/** Bundled extension switches carried over. */
	extensions: number;
	/** Whether the snapshot's provider setup (switches, keys, model) was taken. */
	settings: number;
	/** Records the target already held, left as they were. */
	skipped: number;
}

/** One page after another: every item of a scan, oldest first. */
async function scanAll<T>(
	first: (cursor: Cursor | undefined) => Promise<{ items: readonly T[]; next?: Cursor }>
): Promise<T[]> {
	const items: T[] = [];
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await first(cursor);
		items.push(...page.items);
		if (page.next === undefined) return items;
		cursor = page.next;
	}
}

/** Whether `value` is the snapshot this build writes. */
export function isSnapshot(value: unknown): value is Snapshot {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return record.format === SNAPSHOT_FORMAT && record.version === SNAPSHOT_VERSION;
}

/**
 * Read the whole of `state` as one snapshot. Reads only: the agent keeps
 * running, and a run in flight shows up as the entries it has written so far.
 */
export async function exportSnapshot(
	state: OwnedState,
	agent: Snapshot["agent"] = {}
): Promise<Snapshot> {
	const context = BACKGROUND_CONTEXT;
	const conversations = await scanAll((cursor) =>
		state.storage.scanConversations({ order: "ascending" }, SCAN_PAGE, cursor, context)
	);

	const entries: EntryRecord[] = [];
	for (const conversation of conversations) {
		entries.push(
			...(await scanAll((cursor) =>
				state.storage.scanEntries(
					{ conversationId: conversation.id, order: "ascending" },
					SCAN_PAGE,
					cursor,
					context
				)
			))
		);
	}

	const tasks = await scanAll((cursor) =>
		state.storage.scanTasks({ order: "ascending" }, SCAN_PAGE, cursor, context)
	);
	const submissions = await scanAll((cursor) =>
		state.storage.scanSubmissions({ order: "ascending" }, SCAN_PAGE, cursor, context)
	);

	// A document lives in one scope: the agent-wide "session" scope, one
	// conversation, or one task.
	const scopes: DocumentRecord["scope"][] = [{ kind: "session" }];
	for (const conversation of conversations) {
		scopes.push({ kind: "conversation", conversationId: conversation.id });
	}
	for (const task of tasks) scopes.push({ kind: "task", taskId: task.id });

	const documents: SnapshotDocument[] = [];
	for (const scope of scopes) {
		const records = await scanAll((cursor) =>
			state.storage.scanDocuments({ scope, at: "current" }, SCAN_PAGE, cursor, context)
		);
		for (const record of records) {
			const stored = await state.storage.document(record.id, "current", context);
			// A record retired between the scan and the read is not current any more.
			if (stored === undefined || stored.record.retiredAt !== undefined) continue;
			documents.push({ record: stored.record, version: stored.version, value: stored.value });
		}
	}

	// The agent's own tables: which conversation each AG-UI thread continues, and the
	// remote MCP servers it was given. They are not pi records, so they are read
	// through the stores that keep them.
	const threadIds = await state.threads.list();
	const threads: SnapshotThread[] = [];
	for (const threadId of threadIds) {
		const conversationId = await state.threads.conversation(threadId);
		if (conversationId === undefined) continue;
		threads.push({
			threadId,
			conversationId,
			state: (await state.threads.state(threadId)) as JsonObject
		});
	}

	const mcp = await state.mcp.list();

	// A conversation's title is saved on the thread that names it (its thread id),
	// or on its own conversation id when no thread names it.
	const threadByConversation = new Map<string, string>();
	for (const thread of threads) {
		if (!threadByConversation.has(thread.conversationId)) threadByConversation.set(thread.conversationId, thread.threadId);
	}
	const nameOf = (conversationId: string): string => threadByConversation.get(conversationId) ?? conversationId;
	const savedTitles = await state.threads.titles(
		conversations.map((conversation) => nameOf(String(conversation.id)))
	);
	const titles: SnapshotTitle[] = [];
	for (const conversation of conversations) {
		const conversationId = String(conversation.id);
		const title = savedTitles.get(nameOf(conversationId));
		if (title !== undefined) titles.push({ conversationId, title });
	}
	titles.sort((left, right) => Number(left.conversationId) - Number(right.conversationId));

	// The package extensions' switches are the same kind of row: read through
	// the store that keeps them, and left out by a runtime that has none.
	const extensions = state.extensions === undefined ? undefined : await state.extensions.list();

	// The provider setup is a setting too: the switches, the saved keys and the
	// chosen model travel with the agent, so a `move` keeps answering on the
	// provider it was set up on instead of arriving bare.
	const settings = state.settings === undefined ? undefined : await state.settings.read();

	return {
		format: SNAPSHOT_FORMAT,
		version: SNAPSHOT_VERSION,
		exportedAt: new Date().toISOString(),
		agent,
		conversations,
		entries,
		tasks,
		submissions,
		documents,
		threads,
		titles,
		mcp,
		...(extensions === undefined ? {} : { extensions }),
		...(settings === undefined ? {} : { settings })
	};
}

/**
 * `record` without the fields storage stamps, as `document.create` takes it.
 * `DocumentRecord` is a union whose members differ in `scope`, so each member
 * is stripped on its own and the result is the union `DocumentCreate` is.
 */
type Stamped = Omit<DocumentRecord, "createdAt" | "retiredAt">;

function documentCreate(record: DocumentRecord): DocumentCreate {
	const { createdAt: _createdAt, retiredAt: _retiredAt, ...rest } = record;
	return rest as Stamped as DocumentCreate;
}

/** Writes in groups, each group one atomic commit; throws on the first refusal. */
async function commitAll(storage: Storage, writes: readonly StorageWriteOf[], what: string): Promise<void> {
	if (writes.length === 0) return;
	const result = await storage.commit([writes], () => undefined, BACKGROUND_CONTEXT);
	if (result.refused !== undefined) {
		throw new Error(`${what} 복원이 거부되었습니다: ${describe(result.refused)}`);
	}
}

/** One write this module builds, as `Storage.commit()` takes them. */
type StorageWriteOf = Parameters<Storage["commit"]>[0][number][number];

/** A refusal as one line, whatever shape the backend reported. */
function describe(refused: unknown): string {
	if (refused instanceof Error) return refused.message;
	if (typeof refused === "string") return refused;
	try {
		return JSON.stringify(refused).slice(0, 300);
	} catch {
		return String(refused);
	}
}

/** Split `items` into groups of at most `size`. */
function groups<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
	return out;
}

/**
 * Put `snapshot` into `state`, keeping what the target already holds: a record
 * whose id is already there is left alone and counted as skipped, so importing
 * the same snapshot twice does not double a transcript.
 *
 * Writes go in dependency order — conversations, then entries, then tasks and
 * submissions, then documents — because a commit may only reference what an
 * earlier one stored.
 */
export async function importSnapshot(state: OwnedState, snapshot: Snapshot): Promise<ImportResult> {
	const context = BACKGROUND_CONTEXT;
	const result: ImportResult = {
		conversations: 0,
		entries: 0,
		tasks: 0,
		submissions: 0,
		documents: 0,
		threads: 0,
		titles: 0,
		mcp: 0,
		extensions: 0,
		settings: 0,
		skipped: 0
	};

	// Conversations first: every entry, task and document below names one.
	const freshConversations = [];
	for (const conversation of snapshot.conversations) {
		if ((await state.storage.conversation(conversation.id, context)) !== undefined) {
			result.skipped += 1;
			continue;
		}
		freshConversations.push({ type: "conversation" as const, value: conversation });
	}
	for (const group of groups(freshConversations, RECORDS_PER_COMMIT)) {
		await commitAll(state.storage, group, "대화");
		result.conversations += group.length;
	}

	const freshEntries = [];
	for (const entry of snapshot.entries) {
		if ((await state.storage.entry(entry.id, context)) !== undefined) {
			result.skipped += 1;
			continue;
		}
		freshEntries.push({ type: "entry" as const, value: entry });
	}
	for (const group of groups(freshEntries, RECORDS_PER_COMMIT)) {
		await commitAll(state.storage, group, "대화 기록");
		result.entries += group.length;
	}

	const freshTasks = [];
	for (const task of snapshot.tasks) {
		if ((await state.storage.task(task.id, context)) !== undefined) {
			result.skipped += 1;
			continue;
		}
		freshTasks.push({ type: "task" as const, value: task });
	}
	for (const group of groups(freshTasks, RECORDS_PER_COMMIT)) {
		await commitAll(state.storage, group, "태스크");
		result.tasks += group.length;
	}

	const freshSubmissions = [];
	for (const submission of snapshot.submissions) {
		if ((await state.storage.submission(submission.id, context)) !== undefined) {
			result.skipped += 1;
			continue;
		}
		freshSubmissions.push({ type: "submission" as const, value: submission });
	}
	for (const group of groups(freshSubmissions, RECORDS_PER_COMMIT)) {
		await commitAll(state.storage, group, "제출 기록");
		result.submissions += group.length;
	}

	// Documents last: they name conversations and tasks, and their base content
	// is the value the source materialized, so the target keeps the state
	// without replaying the source's whole delta history.
	const freshDocuments = [];
	for (const document of snapshot.documents) {
		if ((await state.storage.document(document.record.id, "current", context)) !== undefined) {
			result.skipped += 1;
			continue;
		}
		const content: DocumentContent = { version: document.version, kind: "base", value: document.value };
		freshDocuments.push({
			type: "document.create" as const,
			record: documentCreate(document.record),
			content: content as Extract<DocumentContent, { kind: "base" }>
		});
	}
	for (const group of groups(freshDocuments, DOCUMENTS_PER_COMMIT)) {
		await commitAll(state.storage, group, "문서");
		result.documents += group.length;
	}

	for (const thread of snapshot.threads) {
		if ((await state.threads.conversation(thread.threadId)) !== undefined) {
			result.skipped += 1;
			continue;
		}
		await state.threads.link(thread.threadId, thread.conversationId);
		await state.threads.saveState(thread.threadId, thread.state);
		result.threads += 1;
	}

	// Titles last: they name conversations the commits above brought in. A title
	// the target already has is left as it is, like every other record. A title
	// is saved on the thread that names its conversation, the way a run saves it; a
	// conversation no thread names is titled under its own id.
	const titles = snapshot.titles ?? [];
	const threadOfConversation = new Map<string, string>();
	for (const thread of snapshot.threads) {
		if (!threadOfConversation.has(thread.conversationId)) threadOfConversation.set(thread.conversationId, thread.threadId);
	}
	const nameOf = (conversationId: string): string => threadOfConversation.get(conversationId) ?? conversationId;
	const heldTitles = await state.threads.titles(titles.map((entry) => nameOf(entry.conversationId)));
	for (const entry of titles) {
		if (heldTitles.has(nameOf(entry.conversationId))) {
			result.skipped += 1;
			continue;
		}
		await state.threads.saveTitle(nameOf(entry.conversationId), entry.title);
		result.titles += 1;
	}

	for (const server of snapshot.mcp) {
		if ((await state.mcp.get(server.id)) !== undefined) {
			result.skipped += 1;
			continue;
		}
		await state.mcp.put(server);
		result.mcp += 1;
	}

	// A switch is a setting, not a record: the snapshot's is authoritative, so a
	// moved agent keeps the switches it was left at. Writing one again is harmless,
	// which also means a target that already ran once still takes the source's.
	if (state.extensions !== undefined) {
		for (const row of snapshot.extensions ?? []) {
			await state.extensions.put(row);
			result.extensions += 1;
		}
	}

	// The provider setup is authoritative the same way: a moved agent answers on
	// the provider it was set up on, keys included, so the snapshot's is written
	// over the target's own.
	if (state.settings !== undefined && snapshot.settings !== undefined) {
		await state.settings.write(normalizeSettings(snapshot.settings));
		result.settings = 1;
	}

	return result;
}

/** What one agent holds, for a person reading `/_export` or a health check. */
export async function stateCounts(state: OwnedState): Promise<{ conversations: number }> {
	const page = await state.storage.scanConversations({}, 1, undefined, BACKGROUND_CONTEXT);
	return { conversations: page.items.length };
}
