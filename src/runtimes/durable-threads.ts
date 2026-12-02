/**
 * The Cloudflare runtime's AG-UI thread table: which pi session each AG-UI
 * thread continues, and the state document that thread keeps between runs.
 *
 * Both tables sit in the Durable Object's SQLite beside pi's `pi_*` tables and
 * `mcp_servers`, which is why this is its own module rather than part of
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

/** The object's AG-UI thread table: `agui_threads` and `agui_state`. */
export class DurableThreads implements AgentThreads {
	private readonly sql: ThreadSql;

	/**
	 * Both tables are defined here, when the Durable Object is built, like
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
}
