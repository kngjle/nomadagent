/**
 * What the owner set up in the web UI: which providers this agent may run turns
 * on, the API key saved for each, and the model a new conversation starts on.
 *
 * This is the only place a provider key comes from. `create` and `upgrade` no
 * longer ask for one, and nothing reads a process environment: a deployment is
 * created bare, and the owner saves a key here — in the agent's own database —
 * when they first open it. `ctx.run` (an extension, a Slack message) uses the
 * same settings, so an agent set up in the browser answers there too.
 *
 * A key is a secret: a view never carries it back, only whether one is saved.
 * The key itself lives in the store, travels with `/_export` so `move` keeps it,
 * and is read by pi-ai through the catalog's auth context.
 */
import type { Provider } from "@earendil-works/pi-ai/models";
import { PROVIDERS, providerInfo, type ModelInfo, type ProviderId } from "./models.ts";
import { isKeyedProvider, keyedProvider, type KeyedProviderId } from "./providers.ts";
import type { ModelCatalog, ProviderSource } from "./registry.ts";

/** What the owner saved about one provider. */
export interface ProviderRecord {
	/** Whether turns may run on it. Saving a key switches it on. */
	readonly enabled: boolean;
	/** The API key, `""` when none is saved. Never handed back by a view. */
	readonly apiKey: string;
}

/** Everything the owner set up, as the agent's database holds it. */
export interface AgentSettings {
	readonly providers: Partial<Record<ProviderId, ProviderRecord>>;
	/** The model a new conversation starts on; `""` means the first offered one. */
	readonly defaultModel: string;
}

/** A deployment nobody has set up yet. */
export const EMPTY_SETTINGS: AgentSettings = { providers: {}, defaultModel: "" };

/** What a turn says when it has no model to run on. */
export const NO_MODEL_MESSAGE =
	"No provider is set up yet. Add a provider in the web UI's model sheet and save its API key, then pick a model.";

/**
 * What a turn says when it names a model this deployment cannot run: the
 * provider the id names is switched off (or has no key). Answering on another
 * model instead would run something the caller did not ask for.
 */
export function modelUnavailableMessage(model: string): string {
	return `Model ${JSON.stringify(model)} cannot run here: switch on the provider that runs it in the web UI's model sheet and save its key, or pick another model.`;
}

/** How long a saved key may be: an API key, not a document. */
const MAX_KEY_LENGTH = 4096;

/** Where the settings live: one JSON document in the agent's own database. */
export interface SettingsStore {
	read(): Promise<AgentSettings>;
	write(settings: AgentSettings): Promise<void>;
}

/**
 * Whether `id` runs before the owner touches it: a provider the runtime brings
 * itself needs no key (`env === ""`, Workers AI on a Cloudflare deployment), so
 * it starts on; every keyed one starts off until a key is saved.
 */
export function defaultEnabled(id: ProviderId): boolean {
	return providerInfo(id).env === "";
}

/** `value` as settings this build understands, dropping anything else. */
export function normalizeSettings(value: unknown): AgentSettings {
	const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
	const rawProviders =
		typeof record.providers === "object" && record.providers !== null
			? (record.providers as Record<string, unknown>)
			: {};
	const providers: Partial<Record<ProviderId, ProviderRecord>> = {};
	for (const provider of PROVIDERS) {
		const entry = rawProviders[provider.id];
		if (typeof entry !== "object" || entry === null) continue;
		const row = entry as Record<string, unknown>;
		const apiKey = typeof row.apiKey === "string" ? row.apiKey.trim().slice(0, MAX_KEY_LENGTH) : "";
		const enabled = row.enabled === true;
		// A keyed provider with no key is safe to forget: it starts off anyway.
		// One the runtime brings starts ON, so the owner's "off" is a state of
		// its own — dropped here, the missing record would read as untouched and
		// the provider would come back on at the next view, reload or move.
		const turnedOff = row.enabled === false && defaultEnabled(provider.id);
		if (apiKey === "" && !enabled && !turnedOff) continue;
		providers[provider.id] = { enabled, apiKey };
	}
	const defaultModel = typeof record.defaultModel === "string" ? record.defaultModel.trim() : "";
	return { providers, defaultModel };
}

/** The settings a stored JSON document holds; a bad one is an unset deployment. */
function parseSettings(text: string | undefined): AgentSettings {
	if (text === undefined || text.trim() === "") return EMPTY_SETTINGS;
	try {
		return normalizeSettings(JSON.parse(text) as unknown);
	} catch {
		return EMPTY_SETTINGS;
	}
}

/** Settings kept in this process, for `npm run dev` and a test. */
export class MemorySettingsStore implements SettingsStore {
	private value: AgentSettings = EMPTY_SETTINGS;

	async read(): Promise<AgentSettings> {
		return this.value;
	}

	async write(settings: AgentSettings): Promise<void> {
		this.value = normalizeSettings(settings);
	}
}

/** The SQL both SQLite runtimes offer: the Durable Object's, and `node:sqlite`'s adapter. */
export interface SettingsSql {
	exec<T extends Record<string, string | number | null>>(
		query: string,
		...bindings: (string | number | null)[]
	): { toArray(): T[] };
}

/** `SettingsStore` over the `agent_settings` table beside pi's own. */
export class SqlSettingsStore implements SettingsStore {
	private readonly sql: SettingsSql;
	private readonly id = "providers";

	constructor(sql: SettingsSql) {
		this.sql = sql;
		this.sql.exec("CREATE TABLE IF NOT EXISTS agent_settings (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
	}

	async read(): Promise<AgentSettings> {
		const rows = this.sql
			.exec<{ value: string }>("SELECT value FROM agent_settings WHERE id = ?", this.id)
			.toArray();
		return parseSettings(rows[0]?.value);
	}

	async write(settings: AgentSettings): Promise<void> {
		this.sql.exec(
			"INSERT INTO agent_settings (id, value) VALUES (?, ?)\n" +
				"ON CONFLICT(id) DO UPDATE SET value = excluded.value",
			this.id,
			JSON.stringify(normalizeSettings(settings))
		);
	}
}

/** A view of one provider, as `GET /settings` hands it back: never the key itself. */
export interface ProviderView {
	readonly id: ProviderId;
	readonly label: string;
	/** The env var name the key is read as, `""` for one the runtime supplies. */
	readonly env: string;
	/** Where the owner makes a key, `""` for a provider that needs none. */
	readonly keyUrl: string;
	/** Whether turns may run on it. */
	readonly enabled: boolean;
	/** Whether a key is saved. */
	readonly hasKey: boolean;
	/** Whether it runs through a runtime binding (`Workers AI` on Cloudflare) and needs no key. */
	readonly builtIn: boolean;
}

/** What `GET /settings` answers, and what every change answers with. */
export interface SettingsView {
	readonly providers: readonly ProviderView[];
	/** The model a new conversation starts on; `""` until one is chosen. */
	readonly defaultModel: string;
	/** The models the set-up providers offer, for the picker. */
	readonly models: readonly ModelInfo[];
}

/** What `POST` or `PUT /settings/providers/:id` takes. */
export interface ProviderChange {
	/** Switch it on or off; left out, it keeps its state. */
	readonly enabled?: boolean;
	/**
	 * The key to save; `""` removes it. Left out, the saved key stays — which is
	 * how a form that never showed the key leaves it alone.
	 */
	readonly apiKey?: string;
}

/** What one provider is built with, when its runtime supplies it instead of a key. */
export interface RuntimeProviders {
	/** The provider a runtime brings itself (`Workers AI` through the `AI` binding). */
	(id: ProviderId): Provider | undefined;
}

/** What {@link ModelSettings} is built with. */
export interface ModelSettingsOptions {
	/** Where the settings are saved. */
	readonly store: SettingsStore;
	/** The catalog a change is applied to: `/models`, and every turn's model. */
	readonly catalog: ModelCatalog;
	/** The providers this runtime can run; a page offers only these. */
	readonly available: readonly ProviderId[];
	/** The provider a runtime brings itself, for the ones no key is needed for. */
	readonly runtimeProvider?: RuntimeProviders;
}

/**
 * The owner's model setup, kept current: every change is saved and then applied
 * to the catalog, so `/models`, the model picker, `ctx.run` and a conversation's
 * next turn all read the same thing.
 */
export class ModelSettings {
	private readonly options: ModelSettingsOptions;
	private current: AgentSettings = EMPTY_SETTINGS;
	private ready = false;

	constructor(options: ModelSettingsOptions) {
		this.options = options;
	}

	/** Read the saved settings and make them the catalog's: called once at start-up. */
	async load(): Promise<void> {
		await this.reload();
	}

	/** `GET /settings`: what the owner set up, with a key only as saved/not. */
	view(): SettingsView {
		const providers: ProviderView[] = this.options.available.map((id) => {
			const info = providerInfo(id);
			const record = this.current.providers[id];
			return {
				id,
				label: info.label,
				env: info.env,
				keyUrl: info.keyUrl,
				enabled: record?.enabled ?? defaultEnabled(id),
				hasKey: (record?.apiKey ?? "") !== "",
				builtIn: info.env === ""
			};
		});
		return {
			providers,
			defaultModel: this.options.catalog.defaultModel?.id ?? "",
			models: this.options.catalog.models
		};
	}

	/** `POST` or `PUT /settings/providers/:id`: save a switch or a key, then apply it. */
	async setProvider(id: string, change: ProviderChange): Promise<SettingsView> {
		const provider = this.availableProvider(id);
		const info = providerInfo(provider);
		const record = this.current.providers[provider];
		const apiKey = change.apiKey === undefined ? (record?.apiKey ?? "") : change.apiKey.trim();
		if (apiKey.length > MAX_KEY_LENGTH) {
			throw new Error(`apiKey is longer than ${MAX_KEY_LENGTH} characters`);
		}
		// A provider that needs a key needs one to be on: a switch with none saved
		// stays off, and saving a key switches it on unless this change said off.
		const needsKey = info.env !== "";
		const enabled = change.enabled ?? (apiKey !== "" ? true : (record?.enabled ?? defaultEnabled(provider)));
		const next: ProviderRecord = { enabled: needsKey && apiKey === "" ? false : enabled, apiKey };
		await this.save({
			providers: { ...this.current.providers, [provider]: next },
			defaultModel: this.current.defaultModel
		});
		return this.view();
	}

	/** `POST /settings/model`: the model a new conversation starts on. */
	async setDefaultModel(model: string): Promise<SettingsView> {
		const id = model.trim();
		if (id === "") throw new Error("model must be a non-empty string");
		if (this.options.catalog.resolve(id) === undefined) {
			throw new Error(`Unknown model ${JSON.stringify(id)}: switch on a provider it runs on first.`);
		}
		await this.save({ providers: this.current.providers, defaultModel: id });
		return this.view();
	}

	/** The settings as a snapshot carries them, keys included. */
	exported(): AgentSettings {
		return this.current;
	}

	/** Take settings from a snapshot, save them, and apply them. */
	async adopt(settings: AgentSettings): Promise<void> {
		await this.save(settings);
	}

	/** Read the store again and apply it — after an import, or at start-up. */
	async reload(): Promise<void> {
		try {
			this.current = normalizeSettings(await this.options.store.read());
		} catch {
			// A store that cannot be read leaves the catalog as it was: an agent
			// without settings still answers /settings and says nothing is set up.
			this.current = this.ready ? this.current : EMPTY_SETTINGS;
		}
		this.ready = true;
		this.apply();
	}

	/** Save `settings`, then make the catalog and `/models` read it. */
	private async save(settings: AgentSettings): Promise<void> {
		this.current = normalizeSettings(settings);
		this.ready = true;
		await this.options.store.write(this.current);
		this.apply();
	}

	/**
	 * Rebuild the catalog from what is saved: a provider is registered when it is
	 * on and runnable — keyed ones with a key, runtime-supplied ones always — and
	 * the keys go to the catalog's auth context, never to a process environment.
	 */
	private apply(): void {
		const sources: ProviderSource[] = [];
		const keys: Record<string, string> = {};
		for (const id of this.options.available) {
			const info = providerInfo(id);
			const record = this.current.providers[id];
			const enabled = record?.enabled ?? defaultEnabled(id);
			if (!enabled) continue;
			const provider = isKeyedProvider(id) ? this.keyedProvider(id, record?.apiKey ?? "") : this.options.runtimeProvider?.(id);
			if (provider === undefined) continue;
			sources.push({ id, provider });
			if (info.env !== "") keys[info.env] = record?.apiKey ?? "";
		}
		this.options.catalog.setKeys(keys);
		this.options.catalog.apply(sources, this.current.defaultModel);
	}

	/** The pi-ai provider `id` names, when a key is saved for it. */
	private keyedProvider(id: KeyedProviderId, apiKey: string): Provider | undefined {
		return apiKey === "" ? undefined : keyedProvider(id);
	}

	/** `id` as one of the providers this runtime offers, or an error the route answers 400 with. */
	private availableProvider(id: string): ProviderId {
		const provider = this.options.available.find((entry) => entry === id);
		if (provider === undefined) throw new Error(`Unknown provider ${JSON.stringify(id)}`);
		return provider;
	}
}
