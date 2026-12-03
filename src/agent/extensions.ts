/**
 * The extensions a build can switch: each one is a pi-durable `Extension`
 * bundled into the deployment at build or deploy time
 * (`ownagent create --ext <pkg|path>`, repeatable), or one of the built-ins
 * `ownagent` carries itself (`coding-tools`, `tool-search`, `codemode`), and each
 * has a switch the web UI turns on or off while the agent runs.
 *
 * A `--ext` extension starts on the first time a build carries it; a built-in
 * starts off, because its tools reach files, a shell or a sandbox and that is
 * the user's call.
 *
 * Where the switch lives is the runtime's business — a Durable Object's SQLite,
 * the Node server's SQLite file, a Firestore collection, or a Map for a
 * memory-only run — so this module talks to `ExtensionStore`. A row is only
 * `{ name, enabled }`: the extension's code, tools and hooks come from the
 * build, so a snapshot carries the switches and `move` brings them along with
 * everything else (`src/agent/ownership.ts`).
 *
 * Turning a switch installs or uninstalls the extension in the same `Registry`
 * the MCP servers use, so the model's tool list changes without a restart.
 * `GET /extensions` answers both kinds — the bundled packages here and the
 * remote MCP servers in `mcp.ts` — as one list, which is what the UI draws.
 */
import type { Extension, Registry } from "@earendil-works/pi-durable";
import type { McpServerState, McpState } from "./mcp.ts";

/** One bundled extension, as `GET /extensions` reports it. */
export interface PackageExtensionInfo {
	readonly name: string;
	/** Whether its tools are installed right now. */
	readonly enabled: boolean;
	/** The tool names the extension declares, for the UI to list. */
	readonly tools: readonly string[];
	/**
	 * Whether the extension ships with `ownagent` (a pi-durable built-in such as
	 * `coding-tools`) rather than being named by `--ext`. A built-in starts off:
	 * its tools touch files, a shell or a sandbox, so they are the user's call.
	 */
	readonly builtin?: boolean;
	/** One line about what a built-in brings, for the drawer. */
	readonly description?: string;
	/**
	 * The `--ext` specifier this extension was bundled from — a package name or
	 * a path — when the build recorded one. It is what `ownagent ext` names the
	 * extension by on the command line, so the list the CLI keeps (the
	 * deployment's `PACKAGE_EXTENSIONS`) and the list the agent reports agree.
	 */
	readonly specifier?: string;
}

/**
 * An extension `ownagent` carries itself, in the runtime that can host it. Its
 * switch lives in the same table as a `--ext` extension's; only its first state
 * differs (off, not on).
 */
export interface BuiltinExtension {
	readonly extension: Extension;
	/** One line about the tools it brings, shown beside its name in the drawer. */
	readonly description?: string;
}

/** One extension this build can switch: a `--ext` one, or a built-in. */
interface SwitchableExtension {
	readonly extension: Extension;
	/** `--ext` extensions only: the specifier the build recorded. */
	readonly specifier: string;
	readonly builtin: boolean;
	readonly description?: string;
}

/** A bundled extension in the unified list. */
export interface PackageExtensionEntry extends PackageExtensionInfo {
	readonly kind: "package";
}

/** A remote MCP server in the unified list, carrying what its switchboard reports. */
export interface McpExtensionEntry {
	readonly kind: "mcp";
	readonly id: string;
	readonly name: string;
	readonly url: string;
	readonly enabled: boolean;
	readonly status: McpServerState["status"];
	readonly error?: string;
	readonly tools: readonly string[];
}

/** One row of the drawer: a package extension or an MCP server. */
export type ExtensionEntry = PackageExtensionEntry | McpExtensionEntry;

/** The whole drawer, as `GET /extensions` answers it. */
export interface ExtensionsState {
	readonly extensions: readonly ExtensionEntry[];
	/** Every tool name currently in the registry, of either kind. */
	readonly tools: readonly string[];
}

/** A value a `package_extensions` binding may carry. */
export type ExtensionSqlValue = string | number | null | ArrayBuffer;

/**
 * The SQL this switchboard runs, as both runtimes offer it: the Durable
 * Object's `SqlStorage` and the Node server's `node:sqlite` adapter.
 */
export interface ExtensionSql {
	exec<T extends Record<string, ExtensionSqlValue>>(
		query: string,
		...bindings: ExtensionSqlValue[]
	): { toArray(): T[] };
}

/** One `package_extensions` row: an extension's name and its switch. */
export interface ExtensionRow {
	[key: string]: ExtensionSqlValue;
	name: string;
	enabled: number;
	updated_at: number;
}

/**
 * Where the switches are kept. Both SQLite runtimes answer from one table, and
 * a Firestore deployment keeps one document per extension; the rows are read
 * and written asynchronously so all four fit behind this.
 */
export interface ExtensionStore {
	/** Every row, by name. */
	list(): Promise<ExtensionRow[]>;
	get(name: string): Promise<ExtensionRow | undefined>;
	put(row: ExtensionRow): Promise<void>;
	delete(name: string): Promise<void>;
}

/** `ExtensionStore` over the `package_extensions` table both SQLite runtimes have. */
export class SqlExtensionStore implements ExtensionStore {
	private readonly sql: ExtensionSql;

	constructor(sql: ExtensionSql) {
		this.sql = sql;
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS package_extensions (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
		);
	}

	async list(): Promise<ExtensionRow[]> {
		return this.sql.exec<ExtensionRow>("SELECT * FROM package_extensions ORDER BY name").toArray();
	}

	async get(name: string): Promise<ExtensionRow | undefined> {
		return this.sql.exec<ExtensionRow>("SELECT * FROM package_extensions WHERE name = ?", name).toArray()[0];
	}

	async put(row: ExtensionRow): Promise<void> {
		this.sql.exec(
			"INSERT INTO package_extensions (name, enabled, updated_at) VALUES (?, ?, ?)\n" +
				"ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at",
			row.name,
			row.enabled,
			row.updated_at
		);
	}

	async delete(name: string): Promise<void> {
		this.sql.exec("DELETE FROM package_extensions WHERE name = ?", name);
	}
}

/** `ExtensionStore` for a memory-only run (`npm run dev`): the switches die with the process. */
export class MemoryExtensionStore implements ExtensionStore {
	private readonly rows = new Map<string, ExtensionRow>();

	async list(): Promise<ExtensionRow[]> {
		return [...this.rows.values()].sort((left, right) => left.name.localeCompare(right.name));
	}

	async get(name: string): Promise<ExtensionRow | undefined> {
		return this.rows.get(name);
	}

	async put(row: ExtensionRow): Promise<void> {
		this.rows.set(row.name, row);
	}

	async delete(name: string): Promise<void> {
		this.rows.delete(name);
	}
}

/** The tool names an extension declares, for the UI. */
function toolNames(extension: Extension): string[] {
	// `pi.*` tools are pi's own machinery (`codemode` calls its model helpers
	// that way): they are not offered to the model as tools of their own, so the
	// drawer does not list them.
	return (extension.tools ?? []).map((tool) => tool.name).filter((name) => !name.startsWith("pi."));
}

/** The bundled extensions and the switches that decide which are installed. */
export class PackageExtensions {
	/** Every extension this build offers, `--ext` ones first, each name once. */
	private readonly entries: readonly SwitchableExtension[];
	private readonly store: ExtensionStore;
	private readonly registry: Registry;

	constructor(input: {
		readonly bundled: readonly Extension[];
		/** The runtime's own extensions (pi-durable built-ins); a name `--ext` already carries is skipped. */
		readonly builtins?: readonly BuiltinExtension[];
		readonly store: ExtensionStore;
		readonly registry: Registry;
	}) {
		const specifiers = bundledExtensionSpecs();
		const entries: SwitchableExtension[] = input.bundled.map((extension, index) => ({
			extension,
			specifier: specifiers[index] ?? "",
			builtin: false
		}));
		for (const item of input.builtins ?? []) {
			if (entries.some((entry) => entry.extension.name === item.extension.name)) continue;
			const entry: SwitchableExtension = { extension: item.extension, specifier: "", builtin: true };
			entries.push(item.description === undefined ? entry : { ...entry, description: item.description });
		}
		this.entries = entries;
		this.store = input.store;
		this.registry = input.registry;
	}

	/**
	 * Install every extension left on, before the first request is served. A
	 * `--ext` extension with no row yet is new in this build, so it starts on and
	 * gets its row here; a built-in starts off and keeps a row only once someone
	 * switches it on. One switched off stays off across restarts.
	 */
	async restore(): Promise<void> {
		const rows = new Map((await this.store.list()).map((row) => [row.name, row]));
		for (const entry of this.entries) {
			const name = entry.extension.name;
			const row = rows.get(name);
			if (row === undefined) {
				if (entry.builtin) {
					this.registry.uninstall(entry.extension);
					continue;
				}
				await this.store.put({ name, enabled: 1, updated_at: Date.now() });
				this.registry.install(entry.extension);
				continue;
			}
			if (row.enabled === 1) this.registry.install(entry.extension);
			else this.registry.uninstall(entry.extension);
		}
	}

	/** Every extension this build offers and whether it is on. */
	async state(): Promise<PackageExtensionInfo[]> {
		const rows = new Map((await this.store.list()).map((row) => [row.name, row]));
		return this.entries.map((entry) => {
			const row = rows.get(entry.extension.name);
			const info: PackageExtensionInfo = {
				name: entry.extension.name,
				// A `--ext` extension new in this build has no row: it is on until switched off.
				// A built-in has no row until someone switches it on: it is off.
				enabled: row === undefined ? !entry.builtin : row.enabled !== 0,
				tools: toolNames(entry.extension)
			};
			const withBuiltin: PackageExtensionInfo = entry.builtin ? { ...info, builtin: true } : info;
			const withDescription =
				entry.description === undefined ? withBuiltin : { ...withBuiltin, description: entry.description };
			return entry.specifier === "" ? withDescription : { ...withDescription, specifier: entry.specifier };
		});
	}

	/** Switch one extension on or off, keeping the choice for the next start. */
	async toggle(name: string, enabled: boolean): Promise<PackageExtensionInfo[]> {
		const entry = this.entries.find((candidate) => candidate.extension.name === name);
		if (entry === undefined) throw new Error(`Unknown package extension ${JSON.stringify(name)}.`);
		await this.store.put({ name, enabled: enabled ? 1 : 0, updated_at: Date.now() });
		if (enabled) this.registry.install(entry.extension);
		else this.registry.uninstall(entry.extension);
		return this.state();
	}
}

/**
 * The key a generated `--ext` entry uses to hand its extensions to the runtime.
 * The entry and the runtime are two bundles that share no module instance, so
 * the list travels on `globalThis` rather than through an import.
 */
const BUNDLED_KEY = "__ownagentExtensions";

/** The entry's second list: the specifier each bundled module was named by, in the same order. */
const SPECS_KEY = "__ownagentExtensionSpecs";

/** An extension module's namespace, or the extension itself, as a bundle entry writes it. */
function extensionOf(value: unknown): Extension | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const namespace = value as { name?: unknown; default?: unknown; extension?: unknown };
	if (typeof namespace.name === "string" && namespace.name !== "") return namespace as unknown as Extension;
	for (const candidate of [namespace.default, namespace.extension]) {
		if (typeof candidate === "object" && candidate !== null) {
			const named = (candidate as { name?: unknown }).name;
			if (typeof named === "string" && named !== "") return candidate as Extension;
		}
	}
	return undefined;
}

/**
 * The extensions this deployment was built with: what a generated `--ext` entry
 * put on `globalThis` before the runtime started. A bundle without `--ext` finds
 * nothing and carries none.
 */
export function bundledExtensions(): readonly Extension[] {
	const bundled = (globalThis as Record<string, unknown>)[BUNDLED_KEY];
	if (!Array.isArray(bundled)) return [];
	const extensions: Extension[] = [];
	for (const [index, value] of bundled.entries()) {
		const extension = extensionOf(value);
		if (extension === undefined) {
			throw new Error(`--ext: bundled module #${index + 1} exports no Extension (give it a "default" or "extension" export with a name).`);
		}
		extensions.push(extension);
	}
	return extensions;
}

/** Hand extensions to `bundledExtensions()`; the generated entry does this, and so does a test. */
export function setBundledExtensions(extensions: readonly Extension[], specifiers: readonly string[] = []): void {
	(globalThis as Record<string, unknown>)[BUNDLED_KEY] = extensions;
	(globalThis as Record<string, unknown>)[SPECS_KEY] = [...specifiers];
}

/**
 * The `--ext` specifier each bundled extension came from, in the order
 * `bundledExtensions()` returns them. A build without `--ext`, or one that did
 * not record them, answers `[]`.
 */
export function bundledExtensionSpecs(): readonly string[] {
	const specs = (globalThis as Record<string, unknown>)[SPECS_KEY];
	if (!Array.isArray(specs)) return [];
	return specs.map((spec) => (typeof spec === "string" ? spec : ""));
}

/** The two kinds as one list, which is what `GET /extensions` and the drawer show. */
export function extensionsState(packages: readonly PackageExtensionInfo[], mcp: McpState): ExtensionsState {
	return {
		extensions: [
			...packages.map(
				(extension): PackageExtensionEntry => {
					const entry: PackageExtensionEntry = {
						kind: "package",
						name: extension.name,
						enabled: extension.enabled,
						tools: extension.tools
					};
					const withSpecifier =
						extension.specifier === undefined ? entry : { ...entry, specifier: extension.specifier };
					const withBuiltin = extension.builtin === true ? { ...withSpecifier, builtin: true } : withSpecifier;
					return extension.description === undefined
						? withBuiltin
						: { ...withBuiltin, description: extension.description };
				}
			),
			...mcp.servers.map((server): McpExtensionEntry => {
				const entry: McpExtensionEntry = {
					kind: "mcp",
					id: server.id,
					name: server.name,
					url: server.url,
					enabled: server.enabled,
					status: server.status,
					tools: server.tools
				};
				return server.error === undefined ? entry : { ...entry, error: server.error };
			})
		],
		tools: mcp.tools
	};
}
