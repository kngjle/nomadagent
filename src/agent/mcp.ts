/**
 * The remote MCP servers this agent can use: each one connects over HTTP
 * (Streamable HTTP, then SSE), and its tools are installed into the registry
 * as `mcp__<serverId>__<tool>`.
 *
 * A server's URL, headers and last known tool list live in this Durable
 * Object's SQLite, so an evicted object comes back with the agent it was: the
 * cached tools are installed on wake and the connection is refreshed right
 * after, which keeps the model's tools while a server is unreachable.
 *
 * The switchboard is reached over HTTP (`GET /mcp`, `POST /mcp`,
 * `POST /mcp/:id/toggle`, `POST /mcp/:id/refresh`, `DELETE /mcp/:id`) and the
 * web drawer. The agent itself gets no tool for it, and no server is
 * registered by default, so a fresh object has an empty registry.
 */
import {
	defineExtension,
	defineTool,
	type Extension,
	type Registry
} from "@earendil-works/pi-durable";
import {
	Client,
	SSEClientTransport,
	StreamableHTTPClientTransport,
	type CallToolResult,
	type ContentBlock,
	type Tool as McpTool,
	type Transport
} from "@modelcontextprotocol/client";

/** One MCP server in a state response. Header values are masked. */
export interface McpServerState {
	readonly id: string;
	readonly name: string;
	readonly url: string;
	readonly enabled: boolean;
	/** `connected`: live now, `cached`: tools from the last connection, `off`, `error`. */
	readonly status: "connected" | "cached" | "off" | "error";
	readonly error?: string;
	readonly headers: Record<string, string>;
	/** Tool names the server offers, without this agent's prefix. */
	readonly tools: readonly string[];
}

/** The whole switchboard, as `GET /mcp` answers it. */
export interface McpState {
	readonly servers: readonly McpServerState[];
	/** Every tool name currently in the registry. */
	readonly tools: readonly string[];
}

/** A tool an MCP server listed, kept so the tools survive a wake without a connection. */
interface McpToolInfo {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema: object;
}

/** A value an `McpSql.exec()` binding may carry. */
export type McpSqlValue = string | number | null | ArrayBuffer;

/**
 * The SQL this switchboard runs, as both runtimes offer it: the Durable
 * Object's `SqlStorage` and the Node server's `node:sqlite` adapter.
 */
export interface McpSql {
	exec<T extends Record<string, McpSqlValue>>(
		query: string,
		...bindings: McpSqlValue[]
	): { toArray(): T[] };
}

/** One `mcp_servers` row. */
export interface McpRow {
	[key: string]: McpSqlValue;
	id: string;
	name: string;
	url: string;
	headers: string;
	enabled: number;
	tools: string;
	error: string | null;
	updated_at: number;
}

/**
 * Where the switchboard keeps its rows. A Durable Object and the Node server's
 * SQLite answer from one table; a Firestore deployment keeps one document per
 * server instead, so the rows are read and written asynchronously.
 */
export interface McpStore {
	/** Every row, oldest `updated_at` first. */
	list(): Promise<McpRow[]>;
	get(id: string): Promise<McpRow | undefined>;
	put(row: McpRow): Promise<void>;
	delete(id: string): Promise<void>;
}

/** `McpStore` over the `mcp_servers` table both SQLite runtimes have. */
export class SqlMcpStore implements McpStore {
	private readonly sql: McpSql;

	constructor(sql: McpSql) {
		this.sql = sql;
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS mcp_servers (id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, headers TEXT NOT NULL, enabled INTEGER NOT NULL, tools TEXT NOT NULL, error TEXT, updated_at INTEGER NOT NULL)"
		);
	}

	async list(): Promise<McpRow[]> {
		return this.sql.exec<McpRow>("SELECT * FROM mcp_servers ORDER BY updated_at").toArray();
	}

	async get(id: string): Promise<McpRow | undefined> {
		return this.sql.exec<McpRow>("SELECT * FROM mcp_servers WHERE id = ?", id).toArray()[0];
	}

	async put(row: McpRow): Promise<void> {
		this.sql.exec(
			"INSERT INTO mcp_servers (id, name, url, headers, enabled, tools, error, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)\n" +
				"ON CONFLICT(id) DO UPDATE SET name = excluded.name, url = excluded.url, headers = excluded.headers,\n" +
				"enabled = excluded.enabled, tools = excluded.tools, error = excluded.error, updated_at = excluded.updated_at",
			row.id,
			row.name,
			row.url,
			row.headers,
			row.enabled,
			row.tools,
			row.error,
			row.updated_at
		);
	}

	async delete(id: string): Promise<void> {
		this.sql.exec("DELETE FROM mcp_servers WHERE id = ?", id);
	}
}

/** A server connected right now. */
interface LiveServer {
	readonly client: Client;
	readonly transport: Transport;
	readonly tools: readonly McpToolInfo[];
}

/** How long one MCP handshake, listing, or call may take. */
const MCP_TIMEOUT_MS = 20_000;

/** Header names whose values a response must not echo back. */
const SECRET_HEADER = /authorization|token|key|secret|cookie|password/i;

/** `headers` with the values of credential-bearing names replaced. */
export function maskHeaders(headers: Record<string, string>): Record<string, string> {
	const masked: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		masked[name] = SECRET_HEADER.test(name) ? "***" : value;
	}
	return masked;
}

/** A tool name safe for the model, unique per server: `mcp__<server>__<tool>`. */
function toolName(serverId: string, tool: string): string {
	const safe = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, "_");
	return `mcp__${safe(serverId)}__${safe(tool)}`;
}

/** A namespace name safe for code mode. */
function namespaceName(serverId: string): string {
	return `mcp_${serverId.replace(/[^A-Za-z0-9_]/g, "_")}`;
}

/** Whether `value` is a plain object, the shape a tool call's arguments take. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Settle with `work`, or fail once `ms` pass; a timeout closes the transport. */
async function withTimeout<T>(work: Promise<T>, ms: number, transport?: Transport): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			void transport?.close().catch(() => undefined);
			reject(new Error(`MCP 응답이 ${Math.round(ms / 1000)}초 안에 오지 않았습니다.`));
		}, ms);
	});
	try {
		return await Promise.race([work, timeout]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/** What a `CallToolResult` says, as text for the model. */
function resultText(result: CallToolResult): string {
	const parts: string[] = [];
	for (const block of result.content) {
		const text = contentText(block);
		if (text !== "") parts.push(text);
	}
	if (parts.length === 0 && result.structuredContent !== undefined) {
		parts.push(JSON.stringify(result.structuredContent));
	}
	return parts.join("\n");
}

/** One content block as text. Images and blobs are described, not inlined. */
function contentText(block: ContentBlock): string {
	if (block.type === "text") return block.text;
	if (block.type === "image") return `[이미지 ${block.mimeType ?? ""}]`.trim();
	if (block.type === "audio") return `[오디오 ${block.mimeType ?? ""}]`.trim();
	if (block.type === "resource_link") return block.uri;
	if (block.type === "resource") {
		const resource = block.resource;
		if ("text" in resource && typeof resource.text === "string") return resource.text;
		return `[리소스 ${resource.uri}]`;
	}
	return JSON.stringify(block);
}

/** One MCP switchboard over an object's SQLite and its pi registry. */
export class Mcp {
	/** Servers connected right now; empty after a wake until the refresh runs. */
	private readonly live = new Map<string, LiveServer>();
	/** One in-flight refresh per server, so a wake and a request do not connect twice. */
	private readonly pending = new Map<string, Promise<void>>();

	private readonly store: McpStore;
	private readonly registry: Registry;

	constructor(store: McpStore, registry: Registry) {
		this.store = store;
		this.registry = registry;
	}

	/**
	 * Install the tools stored for every enabled server, before the first
	 * request is served; the network refresh follows in `refreshAll()`.
	 */
	async restore(): Promise<void> {
		for (const row of await this.rows()) {
			if (row.enabled !== 1) continue;
			this.install(row, this.cachedTools(row));
		}
	}

	/** Reconnect every enabled server and install the tools it lists now. */
	async refreshAll(): Promise<void> {
		await Promise.all((await this.rows()).filter((row) => row.enabled === 1).map((row) => this.refreshOne(row)));
	}

	/** The switchboard as the API lists it. */
	async state(): Promise<McpState> {
		return {
			servers: (await this.rows()).map((row) => this.serverState(row)),
			tools: this.registry.snapshot().tools().map((entry) => entry.tool.name)
		};
	}

	/** Turn one server's tools on or off, keeping its connection details. */
	async toggle(id: string, enabled: boolean): Promise<McpState> {
		const row = await this.store.get(id);
		if (row === undefined) throw new Error(`unknown MCP server ${JSON.stringify(id)}`);
		await this.store.put({ ...row, enabled: enabled ? 1 : 0, updated_at: Date.now() });
		if (enabled) {
			const next = { ...row, enabled: 1 };
			this.install(next, this.cachedTools(row));
			void this.refreshOne(next);
		} else {
			this.registry.uninstall(this.extension(row, this.cachedTools(row)));
			await this.close(id);
		}
		return this.state();
	}

	/**
	 * Register a remote MCP server and list its tools. A server whose handshake
	 * fails is kept anyway, with its error, so the URL is not lost to a typo's
	 * timeout; a later refresh or toggle tries again.
	 */
	async add(input: { name?: string; url: string; headers?: Record<string, string> }): Promise<McpState> {
		const url = input.url.trim();
		if (!/^https?:\/\//.test(url)) throw new Error("url must start with http:// or https://");
		const name = input.name?.trim() || new URL(url).host;
		const id = `srv_${crypto.randomUUID().slice(0, 8)}`;
		const headers = input.headers ?? {};
		await this.store.put({
			id,
			name,
			url,
			headers: JSON.stringify(headers),
			enabled: 1,
			tools: "[]",
			error: null,
			updated_at: Date.now()
		});
		await this.refresh(id);
		return this.state();
	}

	/** Remove a server and its tools, closing the connection if there is one. */
	async remove(id: string): Promise<McpState> {
		const row = await this.store.get(id);
		if (row === undefined) throw new Error(`unknown MCP server ${JSON.stringify(id)}`);
		this.registry.uninstall(this.extension(row, this.cachedTools(row)));
		await this.close(id);
		await this.store.delete(id);
		return this.state();
	}

	/**
	 * Connect `id` (or every enabled server) and reinstall its tools with what
	 * it lists now. A failure keeps the cached tools installed and records why.
	 */
	async refresh(id?: string): Promise<McpState> {
		const stored = await this.rows();
		const rows = id === undefined ? stored.filter((row) => row.enabled === 1) : stored.filter((row) => row.id === id);
		for (const row of rows) {
			if (row.enabled !== 1) continue;
			await this.refreshOne(row);
		}
		return this.state();
	}

	/** One server's switch, as `state()` reports it. */
	private serverState(row: McpRow): McpServerState {
		const live = this.live.get(row.id);
		const status: McpServerState["status"] =
			row.enabled !== 1 ? "off" : live !== undefined ? "connected" : row.error !== null ? "error" : "cached";
		const state: McpServerState = {
			id: row.id,
			name: row.name,
			url: row.url,
			enabled: row.enabled === 1,
			status,
			headers: maskHeaders(this.headers(row)),
			tools: (live?.tools ?? this.cachedTools(row)).map((tool) => tool.name)
		};
		return row.error === null ? state : { ...state, error: row.error };
	}

	private async refreshOne(row: McpRow): Promise<void> {
		const running = this.pending.get(row.id);
		if (running !== undefined) return running;
		const work = (async () => {
			try {
				const server = await this.connect(row);
				// The switch may have been turned off while the handshake was out.
				const current = await this.store.get(row.id);
				if (current === undefined || current.enabled !== 1) {
					await server.transport.close().catch(() => undefined);
					return;
				}
				const previous = this.live.get(row.id);
				this.live.set(row.id, server);
				this.install(row, server.tools);
				await this.saveTools(row.id, server.tools, null);
				if (previous !== undefined) await previous.transport.close().catch(() => undefined);
			} catch (error) {
				const current = await this.store.get(row.id);
				if (current !== undefined && current.enabled !== 1) return;
				await this.saveTools(row.id, this.cachedTools(row), error instanceof Error ? error.message : String(error));
				// The cached tools stay installed, so the model still has them when the server comes back.
				this.install(row, this.cachedTools(row));
			}
		})().finally(() => this.pending.delete(row.id));
		this.pending.set(row.id, work);
		return work;
	}

	/** Open a client on `row`, streamable HTTP first and SSE when that fails. */
	private async connect(row: McpRow): Promise<LiveServer> {
		const url = new URL(row.url);
		const requestInit = { headers: this.headers(row) };
		const attempts: (() => Transport)[] = [
			() => new StreamableHTTPClientTransport(url, { requestInit }),
			() => new SSEClientTransport(url, { requestInit })
		];
		const failures: string[] = [];
		for (const make of attempts) {
			const transport = make();
			const client = new Client({ name: "pi-durable-agent", version: "0.1.0" }, { capabilities: {} });
			try {
				await withTimeout(client.connect(transport), MCP_TIMEOUT_MS, transport);
				const listed = await withTimeout(client.listTools(), MCP_TIMEOUT_MS, transport);
				const tools = listed.tools.map((tool) => toolInfo(tool));
				return { client, transport, tools };
			} catch (error) {
				await transport.close().catch(() => undefined);
				failures.push(error instanceof Error ? error.message : String(error));
			}
		}
		throw new Error(failures[failures.length - 1] ?? "MCP 서버에 연결하지 못했습니다.");
	}

	/** A server's tool extension: one tool per tool it lists, prefixed by the server. */
	private extension(row: McpRow, tools: readonly McpToolInfo[]): Extension {
		const id = row.id;
		return defineExtension({
			name: `mcp:${id}`,
			namespace: { name: namespaceName(id), description: `${row.name} MCP 서버의 도구` },
			tools: tools.map((tool) =>
				defineTool({
					name: toolName(id, tool.name),
					description: tool.description ?? `${row.name}의 MCP 도구 ${tool.name}`,
					parameters: tool.inputSchema,
					execute: async (args) => {
						const result = await this.call(id, tool.name, isRecord(args) ? args : {});
						return { output: [{ type: "text", text: result.text }], isError: result.isError };
					}
				})
			)
		});
	}

	private install(row: McpRow, tools: readonly McpToolInfo[]): void {
		this.registry.install(this.extension(row, tools));
	}

	/** Call one MCP tool, reconnecting once when the kept connection is gone. */
	async call(id: string, tool: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
		const row = await this.store.get(id);
		if (row === undefined) throw new Error(`unknown MCP server ${JSON.stringify(id)}`);
		if (row.enabled !== 1) throw new Error(`MCP 서버 ${JSON.stringify(row.name)}가 꺼져 있습니다.`);
		let server = this.live.get(id);
		if (server === undefined) {
			server = await this.connect(row);
			this.live.set(id, server);
		}
		try {
			return await this.invoke(server, tool, args);
		} catch (error) {
			// A stale session (the server forgot it, or the object moved) is the common case: reconnect once.
			await this.close(id);
			const retry = await this.connect(row);
			this.live.set(id, retry);
			try {
				return await this.invoke(retry, tool, args);
			} catch (again) {
				throw again instanceof Error ? again : new Error(String(error));
			}
		}
	}

	private async invoke(server: LiveServer, tool: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
		const result = await withTimeout(server.client.callTool({ name: tool, arguments: args }), MCP_TIMEOUT_MS);
		return { text: resultText(result), isError: result.isError === true };
	}

	private async close(id: string): Promise<void> {
		const server = this.live.get(id);
		this.live.delete(id);
		if (server !== undefined) await server.transport.close().catch(() => undefined);
	}

	private async saveTools(id: string, tools: readonly McpToolInfo[], error: string | null): Promise<void> {
		const row = await this.store.get(id);
		if (row === undefined) return;
		await this.store.put({ ...row, tools: JSON.stringify(tools), error, updated_at: Date.now() });
	}

	private rows(): Promise<McpRow[]> {
		return this.store.list();
	}

	private headers(row: McpRow): Record<string, string> {
		try {
			const parsed: unknown = JSON.parse(row.headers);
			if (!isRecord(parsed)) return {};
			const headers: Record<string, string> = {};
			for (const [name, value] of Object.entries(parsed)) {
				if (typeof value === "string") headers[name] = value;
			}
			return headers;
		} catch {
			return {};
		}
	}

	private cachedTools(row: McpRow): McpToolInfo[] {
		try {
			const parsed: unknown = JSON.parse(row.tools);
			if (!Array.isArray(parsed)) return [];
			const tools: McpToolInfo[] = [];
			for (const item of parsed) {
				if (!isRecord(item) || typeof item.name !== "string") continue;
				const schema = isRecord(item.inputSchema) ? item.inputSchema : { type: "object", properties: {} };
				const tool: McpToolInfo = { name: item.name, inputSchema: schema };
				if (typeof item.description === "string") tools.push({ ...tool, description: item.description });
				else tools.push(tool);
			}
			return tools;
		} catch {
			return [];
		}
	}
}

/** One listed MCP tool, as this agent keeps it. */
function toolInfo(tool: McpTool): McpToolInfo {
	const info: McpToolInfo = { name: tool.name, inputSchema: tool.inputSchema };
	return tool.description === undefined ? info : { ...info, description: tool.description };
}
