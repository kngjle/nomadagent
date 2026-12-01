/**
 * The models one runtime can actually run: the providers it holds a key for,
 * registered in pi-ai's `Models` registry so a session's stored model resolves
 * on every turn and a conversation may switch provider between turns.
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

/** Where a provider's API key comes from. The default reads `process.env`. */
export interface AuthContext {
	env(name: string): Promise<string | undefined>;
	fileExists(path: string): Promise<boolean>;
}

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
	/** How a provider's key is read; the default is `process.env`. */
	authContext?: AuthContext;
	/** This deployment's `DEFAULT_MODEL`, when it has one. */
	defaultModel?: string;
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
	/** `GET /models`' list, in picker order, with this deployment's default in it. */
	readonly models: ModelInfo[];
	/** The model a new session starts on. */
	readonly defaultModel: Model<Api>;

	private readonly sources: Source[];

	constructor(sources: readonly ProviderSource[], options: ModelCatalogOptions = {}) {
		if (sources.length === 0) throw new Error("A model catalog needs at least one provider.");
		this.registry =
			options.authContext === undefined ? createModels() : createModels({ authContext: options.authContext });
		this.sources = sources.map((source) => sourceOf(source));
		for (const source of this.sources) this.registry.setProvider(source.provider);

		// The picker list follows the catalog's own provider order, so a deployment
		// reads the same whatever order its keys were given in.
		const offered = PROVIDERS.filter((provider) => this.sources.some((source) => source.id === provider.id)).flatMap(
			(provider) => [...provider.models]
		);
		const models = [...offered];
		// Assigned before the default is resolved: `resolve()` reads this list.
		this.models = models;
		const first = this.sources[0] as Source;
		const wanted = options.defaultModel?.trim() ?? "";
		// A `DEFAULT_MODEL` that names a provider this deployment has no key for is
		// not runnable: it falls back to the first offered model rather than asking
		// another provider for an id it never listed.
		const named = wanted === "" ? undefined : providerOf(wanted);
		const usable = wanted !== "" && (named === undefined || this.sources.some((source) => source.id === named.provider));
		this.defaultModel =
			(usable ? this.resolveWith(wanted, first) : undefined) ?? this.modelIn(first, firstModelId(offered, first));

		// A custom default (a `DEFAULT_MODEL` this build does not list) is still on
		// offer: it is what a new session runs on, so the picker has to show it.
		if (!models.some((model) => model.id === this.defaultModel.id)) {
			models.push({ id: this.defaultModel.id, label: this.defaultModel.id, provider: this.publicIdOf(this.defaultModel) });
		}
	}

	/** `GET /models`: every model this deployment offers, and the one it starts on. */
	modelList(): { default: string; models: readonly ModelInfo[] } {
		return { default: this.defaultModel.id, models: this.models };
	}

	/**
	 * The model `value` names, or `undefined` when nothing can run it. A value
	 * may be a listed id (`gemini-3.5-flash-lite`), a provider-prefixed id
	 * (`openai/gpt-5.4-mini`, `openrouter/x-ai/grok-4.7`), a stored session's
	 * `{ provider, modelId }`, or a custom id — which runs on the provider it
	 * names, on OpenRouter for a `vendor/model` id, and otherwise on the
	 * deployment's default provider.
	 */
	resolve(value: string | { provider: string; modelId: string }): Model<Api> | undefined {
		if (typeof value !== "string") {
			const source = this.sources.find((entry) => entry.provider.id === value.provider || entry.id === value.provider);
			return source === undefined ? undefined : this.modelIn(source, value.modelId);
		}
		return this.resolveWith(value, this.fallbackSource());
	}

	/** The model `id` names, falling back to `fallback` for an id nothing claims. */
	private resolveWith(value: string, fallback: Source): Model<Api> | undefined {
		const id = value.trim();
		if (id === "") return undefined;

		const listed = this.models.find((model) => model.id === id);
		if (listed !== undefined) {
			const source = this.sources.find((entry) => entry.id === listed.provider);
			if (source !== undefined) return this.modelIn(source, listed.id);
		}
		for (const source of this.sources) {
			if (source.base.getModels().some((model) => model.id === id)) return this.modelIn(source, id);
		}

		const named = providerOf(id);
		if (named !== undefined) {
			const source = this.sources.find((entry) => entry.id === named.provider);
			if (source !== undefined) return this.modelIn(source, named.id);
		}
		if (id.startsWith("@cf/")) {
			const source = this.sources.find((entry) => entry.id === "cloudflare-workers-ai");
			if (source !== undefined) return this.modelIn(source, id);
		}
		// OpenRouter ids are `<vendor>/<model>`: with no provider prefix of ours,
		// that shape is OpenRouter's, not a Workers AI or Google model id.
		if (id.includes("/")) {
			const source = this.sources.find((entry) => entry.id === "openrouter");
			if (source !== undefined) return this.modelIn(source, id);
		}
		return this.modelIn(fallback, id);
	}

	/** The provider a custom id with no shape of its own goes to: the default model's. */
	private fallbackSource(): Source {
		const onDefault = this.sources.find((source) => source.provider.id === this.defaultModel?.provider);
		return onDefault ?? (this.sources[0] as Source);
	}

	/** The provider id `/models` shows for a model: its public name, not the runtime's. */
	private publicIdOf(model: Model<Api>): string {
		return this.sources.find((source) => source.provider.id === model.provider)?.id ?? model.provider;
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

/** The id a provider's own first model has, so a custom default still names something real. */
function firstModelId(offered: readonly ModelInfo[], first: Source): string {
	return offered.find((model) => model.provider === first.id)?.id ?? first.base.getModels()[0]?.id ?? "";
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
