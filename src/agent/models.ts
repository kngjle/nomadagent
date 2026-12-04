/**
 * What a deployment can run: the providers it holds a key for, the models each
 * one offers in the picker, and how a requested model id — a listed one, or a
 * custom one — names its provider and model.
 *
 * Each list comes from `@earendil-works/pi-ai`'s own catalog, so a pi-ai
 * upgrade brings new models along instead of letting a hand-written list go
 * stale. Two are shaped by hand on purpose: Workers AI lists the models this
 * agent ships with on Cloudflare's free plan, and OpenRouter lists a short
 * curated set — its catalog is 417 models in 307 KB of JSON, too large for a
 * dropdown and for the bundle — while any other OpenRouter id is typed in
 * instead and still runs.
 *
 * Nothing here imports a provider factory: the CLI carries this list too, and
 * the factories (and their HTTP clients) belong to the runtime.
 */
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";

/** One model a conversation can switch to, as `GET /models` offers it. */
export interface ModelInfo {
	/** The id `forwardedProps.model` carries. */
	id: string;
	/** The short name the model picker shows. */
	label: string;
	/** The provider that runs it; the picker groups models by it. */
	provider: string;
}

/** The providers this build can run models on, by the id `/models` names them by. */
export const PROVIDER_IDS = [
	"cloudflare-workers-ai",
	"google",
	"openai",
	"anthropic",
	"openrouter"
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

/** One provider: what it is called, where its key comes from, and what it offers. */
export interface ProviderInfo {
	readonly id: ProviderId;
	/** The name the model picker groups its models under. */
	readonly label: string;
	/** The environment variable its API key is read from; `""` when the runtime supplies it. */
	readonly env: string;
	/** The command-line flag that names its key; `""` for one the runtime supplies. */
	readonly flag: string;
	/** Where an owner makes a key for it; `""` for one that needs none. */
	readonly keyUrl: string;
	/** The models it offers, in picker order; the first is what it suggests as default. */
	readonly models: readonly ModelInfo[];
	/**
	 * How many of `models` lead the list as the ones worth starting on. A CLI
	 * question shows this many and takes any other id as typed.
	 */
	readonly head: number;
}

/** The model `value` names in `models`, or `undefined` when it names none. */
export function findModel(value: unknown, models: readonly ModelInfo[]): ModelInfo | undefined {
	return typeof value === "string" ? models.find((model) => model.id === value) : undefined;
}

/**
 * The model a new conversation starts on for this deployment: `DEFAULT_MODEL` from
 * the environment when it names a model this build offers, the first model
 * otherwise. A stored conversation keeps its own model, so this is the model a
 * conversation is created on, not one it is moved to.
 */
export function defaultModelFor(value: string | undefined, models: readonly ModelInfo[]): ModelInfo {
	return findModel(value, models) ?? models[0];
}

/**
 * The provider a full id names, when it names one: `google/gemini-3.5-flash`
 * is Google's `gemini-3.5-flash`, `openrouter/anthropic/claude-sonnet-5.5` is
 * OpenRouter's `anthropic/claude-sonnet-5.5`. An id that starts with no
 * provider id names none, so it is a custom id for the deployment's default
 * provider.
 */
export function providerOf(value: string): { provider: ProviderId; id: string } | undefined {
	for (const provider of PROVIDER_IDS) {
		if (value.startsWith(`${provider}/`)) {
			const id = value.slice(provider.length + 1);
			if (id !== "") return { provider, id };
		}
	}
	return undefined;
}

/**
 * Workers AI models on Cloudflare's free plan. The frontier ids
 * (`deepseek-v4.1-flash`, `kimi`, `glm`, …) need the paid plan or AI Gateway
 * credits, and a run asking for one ends `model_error`. The first is what a
 * new conversation starts on. Any other `@cf/…` id can still be asked for by name.
 */
export const WORKERS_AI_MODELS: readonly ModelInfo[] = [
	{ id: "@cf/google/gemma-4-26b-a4b-it", label: "Gemma 4 26B", provider: "cloudflare-workers-ai" },
	{ id: "@cf/meta/llama-4-scout-17b-16e-instruct", label: "Llama 4 Scout 17B", provider: "cloudflare-workers-ai" },
	{ id: "@cf/openai/gpt-oss-120b", label: "GPT-OSS 120B", provider: "cloudflare-workers-ai" },
	{ id: "@cf/qwen/qwen3.8-27b", label: "Qwen 3.8 27B", provider: "cloudflare-workers-ai" }
];

/**
 * One provider's catalog as the picker shows it: `preferred` first, in that
 * order (the models worth starting on), then the rest of pi-ai's catalog in
 * its own order. The catalog's label is the model's name.
 */
function catalogModels(provider: ProviderId, catalog: object, preferred: readonly string[]): ModelInfo[] {
	const all: ModelInfo[] = [];
	for (const entry of Object.values(catalog)) {
		if (typeof entry !== "object" || entry === null) continue;
		const { id, name } = entry as { id?: unknown; name?: unknown };
		if (typeof id !== "string" || id === "") continue;
		all.push({ id, label: typeof name === "string" && name !== "" ? name : id, provider });
	}
	const offered = new Map(all.map((model) => [model.id, model]));
	const first: ModelInfo[] = [];
	for (const id of preferred) {
		const model = offered.get(id);
		if (model !== undefined) {
			first.push(model);
			offered.delete(id);
		}
	}
	return [...first, ...all.filter((model) => offered.has(model.id))];
}

/**
 * Gemini API models, from pi-ai's catalog. A free `GEMINI_API_KEY` runs the
 * agent, and the 3.5 Flash-Lite ids lead because newer projects no longer
 * serve the 2.5 ids and answer them with 404.
 */
const GEMINI_PREFERRED = [
	"gemini-3.5-flash-lite",
	"gemini-3.5-flash",
	"gemini-3.1-flash-lite",
	"gemini-3.1-pro-preview",
	"gemini-2.5-flash-lite",
	"gemini-2.5-flash",
	"gemini-2.5-pro"
] as const;

const GEMINI_MODELS: readonly ModelInfo[] = catalogModels("google", GOOGLE_MODELS, GEMINI_PREFERRED);

/** OpenAI's chat models, from pi-ai's catalog; the cheaper current ids lead. */
const OPENAI_PREFERRED = [
	"gpt-5.4-mini",
	"gpt-5.4",
	"gpt-5.5",
	"gpt-5.4-nano",
	"gpt-5",
	"gpt-4.1-mini",
	"gpt-4.1"
] as const;

const OPENAI_MODELS_LIST: readonly ModelInfo[] = catalogModels("openai", OPENAI_MODELS, OPENAI_PREFERRED);

/** Anthropic's chat models, from pi-ai's catalog; the current Sonnets lead. */
const CLAUDE_PREFERRED = [
	"claude-sonnet-5.5",
	"claude-sonnet-5",
	"claude-opus-5.5",
	"claude-haiku-5.5",
	"claude-opus-4-8",
	"claude-sonnet-4-6"
] as const;

const CLAUDE_MODELS: readonly ModelInfo[] = catalogModels("anthropic", ANTHROPIC_MODELS, CLAUDE_PREFERRED);

/**
 * OpenRouter's curated set: one model per family most people reach for, so the
 * dropdown stays short. Any other OpenRouter id (`x-ai/…`, a `:free` variant,
 * anything new) is typed in instead — the agent builds it on the provider's
 * own transport and runs it.
 */
export const OPENROUTER_MODELS: readonly ModelInfo[] = [
	{ id: "google/gemini-3.5-flash", label: "Gemini 3.5 Flash", provider: "openrouter" },
	{ id: "anthropic/claude-sonnet-5.5", label: "Claude Sonnet 5.5", provider: "openrouter" },
	{ id: "openai/gpt-5.5", label: "GPT-5.5", provider: "openrouter" },
	{ id: "openai/gpt-5.4-mini", label: "GPT-5.4 mini", provider: "openrouter" },
	{ id: "anthropic/claude-opus-5.5", label: "Claude Opus 5.5", provider: "openrouter" },
	{ id: "anthropic/claude-haiku-5.5", label: "Claude Haiku 5.5", provider: "openrouter" },
	{ id: "google/gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview", provider: "openrouter" },
	{ id: "google/gemma-4-26b-a4b-it:free", label: "Gemma 4 26B (free)", provider: "openrouter" },
	{ id: "deepseek/deepseek-v4-pro", label: "DeepSeek V4 Pro", provider: "openrouter" },
	{ id: "moonshotai/kimi-k2.7-code", label: "Kimi K2.7 Code", provider: "openrouter" },
	{ id: "qwen/qwen3.8-27b", label: "Qwen 3.8 27B", provider: "openrouter" },
	{ id: "z-ai/glm-5.3", label: "GLM 5.3", provider: "openrouter" },
	{ id: "x-ai/grok-4.7", label: "Grok 4.7", provider: "openrouter" },
	{ id: "meta-llama/llama-4-maverick", label: "Llama 4 Maverick", provider: "openrouter" },
	{ id: "mistralai/mistral-large-4-0", label: "Mistral Large 4", provider: "openrouter" },
	{ id: "minimax/minimax-m3", label: "MiniMax M3", provider: "openrouter" }
];

/** Every provider this build knows, in the order the picker groups them. */
export const PROVIDERS: readonly ProviderInfo[] = [
	{
		id: "cloudflare-workers-ai",
		label: "Workers AI",
		env: "",
		flag: "",
		keyUrl: "",
		models: WORKERS_AI_MODELS,
		head: WORKERS_AI_MODELS.length
	},
	{
		id: "google",
		label: "Google",
		env: "GEMINI_API_KEY",
		flag: "--gemini-key",
		keyUrl: "https://aistudio.google.com/apikey",
		models: GEMINI_MODELS,
		head: GEMINI_PREFERRED.length
	},
	{
		id: "openai",
		label: "OpenAI",
		env: "OPENAI_API_KEY",
		flag: "--openai-key",
		keyUrl: "https://platform.openai.com/api-keys",
		models: OPENAI_MODELS_LIST,
		head: OPENAI_PREFERRED.length
	},
	{
		id: "anthropic",
		label: "Anthropic",
		env: "ANTHROPIC_API_KEY",
		flag: "--anthropic-key",
		keyUrl: "https://console.anthropic.com/settings/keys",
		models: CLAUDE_MODELS,
		head: CLAUDE_PREFERRED.length
	},
	{
		id: "openrouter",
		label: "OpenRouter",
		env: "OPENROUTER_API_KEY",
		flag: "--openrouter-key",
		keyUrl: "https://openrouter.ai/keys",
		models: OPENROUTER_MODELS,
		head: 8
	}
];

/** The providers that need an API key, in the order they are offered. */
export const KEYED_PROVIDERS: readonly ProviderInfo[] = PROVIDERS.filter((provider) => provider.env !== "");

/** The provider `id` names. */
export function providerInfo(id: ProviderId): ProviderInfo {
	const found = PROVIDERS.find((provider) => provider.id === id);
	if (found === undefined) throw new Error(`Unknown provider: ${id}`);
	return found;
}

/**
 * The models `ids` offer, in picker order: every provider's group in the order
 * {@link PROVIDERS} lists them, so a deployment's `/models` reads the same
 * whatever order its keys were registered in.
 */
export function modelsFor(ids: readonly ProviderId[]): ModelInfo[] {
	return PROVIDERS.filter((provider) => ids.includes(provider.id)).flatMap((provider) => [...provider.models]);
}

/**
 * The providers a deployment has: the ones it is built around (`builtIn`, such
 * as Workers AI on Cloudflare) plus the keyed ones `keys` holds a value for.
 */
export function providerIdsFrom(
	keys: Partial<Record<ProviderId, string>>,
	builtIn: readonly ProviderId[] = []
): ProviderId[] {
	return PROVIDERS.filter(
		(provider) =>
			builtIn.includes(provider.id) ||
			(provider.env !== "" && typeof keys[provider.id] === "string" && (keys[provider.id] ?? "").trim() !== "")
	).map((provider) => provider.id);
}

/**
 * The providers a set of environment values configures: `builtIn` plus every
 * keyed provider whose variable holds a value. This is how a runtime decides
 * what to register, from `process.env` on Node and from the Worker's own `env`.
 */
export function configuredProviders(
	env: Record<string, string | undefined>,
	builtIn: readonly ProviderId[] = []
): ProviderId[] {
	return PROVIDERS.filter(
		(provider) =>
			builtIn.includes(provider.id) ||
			(provider.env !== "" && (env[provider.env] ?? "").trim() !== "")
	).map((provider) => provider.id);
}
