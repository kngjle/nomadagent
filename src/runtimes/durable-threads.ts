/**
 * The Cloudflare runtime's AG-UI thread table: one `agui_threads` row per AG-UI
 * thread, holding which pi conversation that thread continues, the state document it
 * keeps between runs, and the title its conversation is listed by.
 *
 * The table sits in the Durable Object's SQLite beside pi's `pi_*` tables and
 * `mcp_servers`, which is why this is its own module rather than part of
 * `cf-worker.ts`: the object's glue needs workerd to load, and this table is
 * plain SQL that a Node test can drive over `node:sqlite`.
 *
 * `state` defaults to `'{}'` and `conversation_id` is nullable: `POST /_import`
 * saves a thread's state before anything links it to a conversation, and a run that
 * names a pi conversation as its thread id saves a title without a link either.
 * Every write touches only the columns it owns (`ON CONFLICT … DO UPDATE SET`
 * one column), so a state save never clears the title and a title save never
 * replaces the state.
 */
import type { AgentThreads } from "../agent/core.ts";

/** The SQL this table runs, as a Durable Object's `SqlStorage` offers it. */
export interface ThreadSql {
	exec<T extends Record<string, string | number | null | ArrayBuffer>>(
		query: string,
		...bindings: (string | number | null | ArrayBuffer)[]
	): { toArray(): T[] };
}

/** How many thread ids one title query asks for: a Durable Object's SQLite binds a bounded number. */
const TITLE_PAGE = 100;

/**
 * How to give an object's older `agui_threads` table the state and title
 * columns (and a nullable conversation): nothing to run when the table already
 * has them. The rows it already holds are thread → conversation links, kept as
 * they are — and an older table's link column, `session_id` before pi-durable
 * named it a conversation, is carried into `conversation_id`.
 */
function upgradeStatements(sql: ThreadSql): string[] {
	const columns = sql
		.exec<{ name: string; notnull: number }>("SELECT name, \"notnull\" FROM pragma_table_info('agui_threads')")
		.toArray();
	const byName = new Map(columns.map((column) => [column.name, Number(column.notnull)]));
	const current = byName.has("state") && byName.has("title") && byName.get("conversation_id") === 0;
	if (current) return [];
	// The link column an older table kept its links in: `conversation_id` when
	// only the rest of the table is behind, `session_id` before that rename.
	const link = byName.has("conversation_id") ? "conversation_id" : "session_id";
	const state = byName.has("state") ? ", state" : "";
	const title = byName.has("title") ? ", title" : "";
	return [
		"DROP TABLE IF EXISTS agui_threads_old",
		"ALTER TABLE agui_threads RENAME TO agui_threads_old",
		"CREATE TABLE agui_threads (thread_id TEXT PRIMARY KEY, conversation_id TEXT, state TEXT NOT NULL DEFAULT '{}', title TEXT)",
		`INSERT INTO agui_threads (thread_id, conversation_id${state}${title}) SELECT thread_id, ${link}${state}${title} FROM agui_threads_old`,
		"DROP TABLE agui_threads_old"
	];
}

/** The object's AG-UI thread table: `agui_threads`. */
export class DurableThreads implements AgentThreads {
	private readonly sql: ThreadSql;

	/**
	 * The table is defined here, when the Durable Object is built, like
	 * `SqlMcpStore` and its `mcp_servers` table. A fresh object has neither, and
	 * the first things written to them are not reads: `POST /_import` calls
	 * `saveState()` for each thread it brings, and a run saves a title before
	 * its state is ever read. Creating the table only in `conversation()`, `list()`
	 * and `state()` left those writes to fail with `no such table: agui_threads`.
	 */
	constructor(sql: ThreadSql) {
		this.sql = sql;
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS agui_threads (thread_id TEXT PRIMARY KEY, conversation_id TEXT, state TEXT NOT NULL DEFAULT '{}', title TEXT)"
		);
		// An object deployed from before this table had three columns still holds
		// `agui_threads (thread_id, session_id NOT NULL)`: a state or a title has
		// nowhere to go, and a row without a conversation cannot be written at all.
		// Rebuild the table around the links it already has; the old state and
		// title tables are not carried over.
		for (const statement of upgradeStatements(this.sql)) this.sql.exec(statement);
	}

	async conversation(threadId: string): Promise<string | undefined> {
		const rows = this.sql
			.exec<{ conversation_id: string | null }>(
				"SELECT conversation_id FROM agui_threads WHERE thread_id = ?",
				threadId
			)
			.toArray();
		// A row that only has a state or a title is not linked to a conversation yet.
		return rows[0]?.conversation_id ?? undefined;
	}

	async link(threadId: string, conversationId: string): Promise<void> {
		// The first link wins, and a row that already has a state or a title keeps
		// them: only an empty `conversation_id` is filled.
		this.sql.exec(
			"INSERT INTO agui_threads (thread_id, conversation_id) VALUES (?, ?) " +
				"ON CONFLICT(thread_id) DO UPDATE SET conversation_id = COALESCE(agui_threads.conversation_id, excluded.conversation_id)",
			threadId,
			conversationId
		);
	}

	async list(): Promise<string[]> {
		// Only linked threads: a row left by a title or a state alone is not a
		// thread a client can open.
		return this.sql
			.exec<{ thread_id: string }>(
				"SELECT thread_id FROM agui_threads WHERE conversation_id IS NOT NULL ORDER BY thread_id"
			)
			.toArray()
			.map((row) => row.thread_id);
	}

	async state(threadId: string): Promise<Record<string, unknown>> {
		const rows = this.sql
			.exec<{ state: string }>("SELECT state FROM agui_threads WHERE thread_id = ?", threadId)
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
		// Only `state`: the conversation and the title of the row stay as they are.
		this.sql.exec(
			"INSERT INTO agui_threads (thread_id, state) VALUES (?, ?) " +
				"ON CONFLICT(thread_id) DO UPDATE SET state = excluded.state",
			threadId,
			JSON.stringify(state)
		);
	}

	async titles(threadIds: readonly string[]): Promise<Map<string, string>> {
		const titles = new Map<string, string>();
		for (let start = 0; start < threadIds.length; start += TITLE_PAGE) {
			const chunk = threadIds.slice(start, start + TITLE_PAGE);
			const marks = chunk.map(() => "?").join(", ");
			const rows = this.sql
				.exec<{ thread_id: string; title: string }>(
					`SELECT thread_id, title FROM agui_threads WHERE thread_id IN (${marks}) AND title IS NOT NULL`,
					...chunk
				)
				.toArray();
			for (const row of rows) titles.set(row.thread_id, row.title);
		}
		return titles;
	}

	async saveTitle(threadId: string, title: string): Promise<void> {
		// The first prompt wins: a later turn never renames the conversation.
		this.sql.exec(
			"INSERT INTO agui_threads (thread_id, title) VALUES (?, ?) " +
				"ON CONFLICT(thread_id) DO UPDATE SET title = COALESCE(agui_threads.title, excluded.title)",
			threadId,
			title
		);
	}
}
