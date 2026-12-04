/**
 * The models one runtime can actually run: the providers the owner switched on
 * in the web UI and saved a key for, registered in pi-ai's `Models` registry so
 * a session's stored model resolves on every turn and a conversation may switch
 * provider between turns.
 *
 * Nothing here reads a process environment: the keys are the ones stored in the
 * agent's own database, handed to `apply()` with the providers they belong to.
 * A fresh deployment starts with no providers at all, and the catalog says so
 * (`models` empty, no default) until the owner saves a key.
 *
 * The catalog (`./models.ts`) says what each provider offers; this turns that
 * into the objects pi needs. A listed model is the provider's own catalog
 * entry, metadata and all. Any other id — a model newer than this build, an
 * OpenRouter model outside the curated list, a Workers AI id on the paid plan —
 * becomes a custom model on that provider's own transport, with neutral limits,
 * so it runs without a release and without claiming a price it never read.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { createModels, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import { PROVIDERS, providerOf, type ModelInfo, type ProviderId } from "./models.ts";

/** One provider a runtime has: the id `/models` names it by, and pi's provider for it. */
export interface ProviderSource {
	id: ProviderId;
	/**
	 * The provider the runtime built. Its models carry the id pi registered it
	 * under — a Worker's Workers AI models say `cloudflare`, though `/models`
	 * groups them as `cloudflare-workers-ai`.
	 */
	provider: Provider;
}

/** What a {@link ModelCatalog} is built with. */
export interface ModelCatalogOptions {
	/** This deployment's chosen model, when it has one. */
	defaultModel?: string;
	/** Provider keys by the env var name each provider reads (`GEMINI_API_KEY`, …). */
	keys?: Record<string, string>;
}

/**
 * A model id the provider's catalog does not list: same API, same base URL, but
 * limits and cost this build cannot know. 128k context and 8k output are the
 * neutral middle (too little is early compaction, too much is a provider 400),
 * the cost is zero so nothing claims a price it did not read, and `reasoning`
 * is off so no reasoning option reaches a model that may not take one.
 */
const CUSTOM_CONTEXT_WINDOW = 128_000;
const CUSTOM_MAX_TOKENS = 8_192;
const CUSTOM_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** One registered provider, with the models this run has added to it. */
interface Source {
	/** The public id (`/models`, and the `<provider>/…` prefix). */
	id: ProviderId;
	/** The pi provider as handed in, whose model list is the base. */
	base: Provider;
	/** The provider registered in the registry: `base` plus the custom models. */
	provider: Provider;
	/** The model a custom id is shaped after. */
	template: Model<Api>;
	/** Custom models by id, so the same id is always the same object. */
	custom: Map<string, Model<Api>>;
}

/** The models a deployment offers, and the registry that runs them. */
export class ModelCatalog {
	/** The `Models` registry pi-durable reads a session's model from. */
	readonly registry: MutableModels;
	/** The model a new session starts on; `undefined` when no provider is set up. */
	private defaultSource: Model<Api> | undefined;
	/** `GET /models`' list, in picker order, with this deployment's default in it. */
	private offered: ModelInfo[] = [];
	/** The keys a provider's auth resolves through, by env var name. Never a process env. */
	private keys: Record<string, string>;
	/** Every provider this catalog has wrapped, kept across `apply()` calls. */
	private readonly sources = new Map<ProviderId, Source>();

	constructor(sources: readonly ProviderSource[] = [], options: ModelCatalogOptions = {}) {
		this.keys = { ...(options.keys ?? {}) };
		// One auth context for the registry's life: it answers from the keys this
		// catalog is holding now, so a saved key takes effect without a new registry.
		this.registry = createModels({
			authContext: {
				env: async (name) => this.keys[name],
				fileExists: async () => false
			}
		});
		this.apply(sources, options.defaultModel);
	}

	/**
	 * Make the catalog one of exactly `sources`: the providers listed are the ones
	 * this deployment runs with now, and a provider left out is unregistered. A
	 * source already wrapped keeps its object — and the custom models built on
	 * it — so a rebuild does not hand pi a different model for the same id.
	 */
	apply(sources: readonly ProviderSource[], defaultModel?: string): void {
		this.registry.clearProviders();
		const next = new Map<ProviderId, Source>();
		for (const source of sources) {
			const existing = this.sources.get(source.id);
			const wrapped = existing === undefined ? sourceOf(source) : rewrap(existing, source.provider);
			next.set(source.id, wrapped);
			this.registry.setProvider(wrapped.provider);
		}
		this.sources.clear();
		for (const [id, source] of next) this.sources.set(id, source);
		// The base list first: the default is resolved against what these providers
		// offer, and only then may a custom default add itself to the picker.
		this.offered = PROVIDERS.filter((provider) => this.sources.has(provider.id)).flatMap((provider) => [
			...provider.models
		]);
		this.defaultSource = this.defaultFor(defaultModel);
		this.offered = this.offeredModels();
	}

	/** Replace the stored provider keys; the registry reads them on its next request. */
	setKeys(keys: Record<string, string>): void {
		this.keys = { ...keys };
	}

	/** The providers registered now, in picker order. */
	get providerIds(): ProviderId[] {
		return PROVIDERS.filter((provider) => this.sources.has(provider.id)).map((provider) => provider.id);
	}

	/** `GET /models`' list, in picker order, with this deployment's default in it. */
	get models(): readonly ModelInfo[] {
		return this.offered;
	}

	/** The model a new session starts on; `undefined` until a provider is set up. */
	get defaultModel(): Model<Api> | undefined {
		return this.defaultSource;
	}

	/** `GET /models`: every model this deployment offers, and the one it starts on. */
	modelList(): { default: string; models: readonly ModelInfo[] } {
		return { default: this.defaultSource?.id ?? "", models: this.offered };
	}

	/**
	 * The model `value` names, or `undefined` when nothing can run it. A value
	 * may be a listed id (`gemini-3.5-flash-lite`), a provider-prefixed id
	 * (`openai/gpt-5.4-mini`, `openrouter/x-ai/grok-4.7`), a stored session's
	 * `{ provider, modelId }`, or a custom id — which runs on the provider it
	 * names, on OpenRouter for a `vendor/model` id, and otherwise on the
	 * deployment's default provider. A provider the id names but the owner has
	 * switched off is refused, never replaced by another provider.
	 */
	resolve(value: string | { provider: string; modelId: string }): Model<Api> | undefined {
		if (typeof value !== "string") {
			const source = this.sources.get(value.provider as ProviderId);
			return source === undefined ? undefined : this.modelIn(source, value.modelId);
		}
		const fallback = this.fallbackSource();
		if (fallback === undefined) return undefined;
		return this.resolveWith(value, fallback);
	}

	/** The models the registered providers offer, in the catalog's own provider order. */
	private offeredModels(): ModelInfo[] {
		const models = PROVIDERS.filter((provider) => this.sources.has(provider.id)).flatMap((provider) => [
			...provider.models
		]);
		const chosen = this.defaultSource;
		// A custom default (an id this build does not list) is still on offer: it is
		// what a new session runs on, so the picker has to show it.
		if (chosen !== undefined && !models.some((model) => model.id === chosen.id)) {
			models.push({ id: chosen.id, label: chosen.id, provider: this.publicIdOf(chosen), custom: true });
		}
		return models;
	}

	/**
	 * The model a new session starts on: `defaultModel` when this deployment can
	 * run it, else the first offered model. A value naming a provider that is not
	 * set up is not runnable — it falls back rather than asking another provider
	 * for an id it never listed.
	 */
	private defaultFor(wanted: string | undefined): Model<Api> | undefined {
		const first = this.sources.values().next().value as Source | undefined;
		if (first === undefined) return undefined;
		const id = wanted?.trim() ?? "";
		if (id !== "") {
			const named = providerOf(id);
			const usable = named === undefined || this.sources.has(named.provider);
			const resolved = usable ? this.resolveWith(id, first) : undefined;
			if (resolved !== undefined) return resolved;
		}
		const firstId = this.firstModelId(first);
		return firstId === "" ? undefined : this.modelIn(first, firstId);
	}

	/** The model `id` names, falling back to `fallback` for an id nothing claims. */
	private resolveWith(value: string, fallback: Source): Model<Api> | undefined {
		const id = value.trim();
		if (id === "") return undefined;

		const listed = this.offered.find((model) => model.id === id);
		if (listed !== undefined) {
			const source = this.sources.get(listed.provider as ProviderId);
			if (source !== undefined) return this.modelIn(source, listed.id);
		}

		// A `<provider>/<id>` names that provider and only that provider. When
		// the owner has switched it off, the id is refused — never handed to
		// OpenRouter, Workers AI or the default provider for an id that provider
		// never listed. That fallback is what once turned `openai/gpt-6-luna`
		// into a Workers AI request and an unclear gateway billing error.
		const named = providerOf(id);
		if (named !== undefined) {
			const source = this.sources.get(named.provider);
			return source === undefined ? undefined : this.modelIn(source, named.id);
		}
		// `@cf/…` is Workers AI's id and a bare `vendor/model` is OpenRouter's:
		// the same rule holds for both when that provider is off.
		if (id.startsWith("@cf/")) {
			const source = this.sources.get("cloudflare-workers-ai");
			return source === undefined ? undefined : this.modelIn(source, id);
		}
		if (id.includes("/")) {
			const source = this.sources.get("openrouter");
			return source === undefined ? undefined : this.modelIn(source, id);
		}
		// An id with no shape of its own: a provider's own catalog id if one
		// lists it, otherwise a custom id on the fallback provider.
		for (const source of this.sources.values()) {
			if (source.base.getModels().some((model) => model.id === id)) return this.modelIn(source, id);
		}
		return this.modelIn(fallback, id);
	}

	/** The provider a custom id with no shape of its own goes to: the default model's. */
	private fallbackSource(): Source | undefined {
		const onDefault =
			this.defaultSource === undefined
				? undefined
				: [...this.sources.values()].find((source) => source.provider.id === this.defaultSource?.provider);
		return onDefault ?? this.sources.values().next().value;
	}

	/** The provider id `/models` shows for a model: its public name, not the runtime's. */
	private publicIdOf(model: Model<Api>): string {
		for (const source of this.sources.values()) {
			if (source.provider.id === model.provider) return source.id;
		}
		return model.provider;
	}

	/** The first offered model id, for a default that names nothing runnable. */
	private firstModelId(first: Source): string {
		return this.offered.find((model) => model.provider === first.id)?.id ?? first.base.getModels()[0]?.id ?? "";
	}

	/** `id` on `source`: the provider's own model when it lists one, a custom model otherwise. */
	private modelIn(source: Source, id: string): Model<Api> {
		const known = source.base.getModels().find((model) => model.id === id);
		if (known !== undefined) return known;
		const made = source.custom.get(id);
		if (made !== undefined) return made;
		const model: Model<Api> = {
			...source.template,
			id,
			name: id,
			contextWindow: CUSTOM_CONTEXT_WINDOW,
			maxTokens: CUSTOM_MAX_TOKENS,
			cost: CUSTOM_COST,
			reasoning: false,
			thinkingLevelMap: undefined
		};
		source.custom.set(id, model);
		return model;
	}
}

/** One supplied provider, wrapped so custom ids can join its model list. */
function sourceOf(source: ProviderSource): Source {
	const base = source.provider;
	const custom = new Map<string, Model<Api>>();
	const provider: Provider = {
		...base,
		getModels: () => [...base.getModels(), ...custom.values()],
		getAllModels: () => [...(base.getAllModels?.() ?? base.getModels()), ...custom.values()]
	};
	return { id: source.id, base, provider, template: templateOf(base), custom };
}

/** A provider already wrapped, now handed in again: keep the custom models it carries. */
function rewrap(source: Source, provider: Provider): Source {
	const base = provider;
	const custom = source.custom;
	const wrapped: Provider = {
		...base,
		getModels: () => [...base.getModels(), ...custom.values()],
		getAllModels: () => [...(base.getAllModels?.() ?? base.getModels()), ...custom.values()]
	};
	return { id: source.id, base, provider: wrapped, template: templateOf(base), custom };
}

/**
 * The model a custom id is shaped after: the provider's own, preferring one on
 * the OpenAI-compatible chat completions API that a gateway accepts for any
 * model id (OpenRouter serves every model there).
 */
function templateOf(provider: Provider): Model<Api> {
	const models = provider.getModels();
	return models.find((model) => model.api === "openai-completions") ?? models[0] ?? fallbackTemplate(provider);
}

/** A provider with no static catalog of its own still gives a custom id a transport. */
function fallbackTemplate(provider: Provider): Model<Api> {
	return {
		id: "",
		name: "",
		api: "openai-completions",
		provider: provider.id,
		baseUrl: provider.baseUrl ?? "",
		input: ["text"],
		cost: CUSTOM_COST,
		reasoning: false,
		contextWindow: CUSTOM_CONTEXT_WINDOW,
		maxTokens: CUSTOM_MAX_TOKENS
	} as Model<Api>;
}
