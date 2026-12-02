/**
 * The Cloudflare runtime's AG-UI thread table: which pi session each AG-UI
 * thread continues, the state document that thread keeps between runs, and the
 * title each conversation is listed by.
 *
 * All three tables sit in the Durable Object's SQLite beside pi's `pi_*` tables
 * and `mcp_servers`, which is why this is its own module rather than part of
 * `cf-worker.ts`: the object's glue needs workerd to load, and this table is
 * plain SQL that a Node test can drive over `node:sqlite`.
 */
import type { AgentThreads } from "../agent/core.ts";

/** The SQL this table runs, as a Durable Object's `SqlStorage` offers it. */
export interface ThreadSql {
	exec<T extends Record<string, string | number | null | ArrayBuffer>>(
		query: string,
		...bindings: (string | number | null | ArrayBuffer)[]
	): { toArray(): T[] };
}

/** How many session ids one title query asks for: a Durable Object's SQLite binds a bounded number. */
const TITLE_PAGE = 100;

/** The object's AG-UI thread table: `agui_threads`, `agui_state` and `agui_titles`. */
export class DurableThreads implements AgentThreads {
	private readonly sql: ThreadSql;

	/**
	 * The three tables are defined here, when the Durable Object is built, like
	 * `SqlMcpStore` and its `mcp_servers` table. A fresh object has neither, and
	 * the first things written to them are not reads: `POST /_import` calls
	 * `saveState()` for each thread it brings, and a run links a new thread
	 * before its state is ever read. Creating them only in `session()`,
	 * `list()` and `state()` left those writes to fail with
	 * `no such table: agui_state`.
	 */
	constructor(sql: ThreadSql) {
		this.sql = sql;
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS agui_threads (thread_id TEXT PRIMARY KEY, session_id TEXT NOT NULL)"
		);
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS agui_state (thread_id TEXT PRIMARY KEY, state TEXT NOT NULL)"
		);
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS agui_titles (session_id TEXT PRIMARY KEY, title TEXT NOT NULL)"
		);
	}

	async session(threadId: string): Promise<string | undefined> {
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
		return this.sql
			.exec<{ thread_id: string }>("SELECT thread_id FROM agui_threads ORDER BY thread_id")
			.toArray()
			.map((row) => row.thread_id);
	}

	async state(threadId: string): Promise<Record<string, unknown>> {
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

	async titles(sessionIds: readonly string[]): Promise<Map<string, string>> {
		const titles = new Map<string, string>();
		for (let start = 0; start < sessionIds.length; start += TITLE_PAGE) {
			const chunk = sessionIds.slice(start, start + TITLE_PAGE);
			const marks = chunk.map(() => "?").join(", ");
			const rows = this.sql
				.exec<{ session_id: string; title: string }>(
					`SELECT session_id, title FROM agui_titles WHERE session_id IN (${marks})`,
					...chunk
				)
				.toArray();
			for (const row of rows) titles.set(row.session_id, row.title);
		}
		return titles;
	}

	async saveTitle(sessionId: string, title: string): Promise<void> {
		// The first prompt wins: a later turn never renames the conversation.
		this.sql.exec(
			"INSERT OR IGNORE INTO agui_titles (session_id, title) VALUES (?, ?)",
			sessionId,
			title
		);
	}
}
