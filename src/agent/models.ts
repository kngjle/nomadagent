/**
 * What a deployment can run: exactly the five providers this build offers, a
 * short curated list of chat models for each, and how a requested model id —
 * a listed one, or a custom one — names its provider and model.
 *
 * The picker offers five models per provider, each an id from
 * `@earendil-works/pi-ai`'s own catalog, so its label and metadata are pi-ai's
 * and nothing here calls a provider API. A model outside the lists still runs
 * when an owner types its id in the web UI's custom model field.
 *
 * Each provider names one representative model: it leads the picker and is what
 * a new conversation starts on when the owner first switches that provider on.
 *
 * Nothing here imports a provider factory: the factories (and their HTTP
 * clients) belong to the runtime. Only the ids live in `./provider-ids.ts`, so
 * the CLI — which names providers but never lists a model — carries no catalog.
 */
import { PROVIDER_IDS, type ProviderId } from "./provider-ids.ts";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { CLOUDFLARE_WORKERS_AI_MODELS } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { OPENROUTER_MODELS as PI_OPENROUTER_MODELS } from "@earendil-works/pi-ai/providers/openrouter.models";

/** One model a conversation can switch to, as `GET /models` offers it. */
export interface ModelInfo {
	/** The id `forwardedProps.model` carries. */
	id: string;
	/** The short name the model picker shows. */
	label: string;
	/** The provider that runs it; the picker groups models by it. */
	provider: string;
	/** True for a saved custom default: no provider's catalog lists this id. */
	custom?: boolean;
}

export { PROVIDER_IDS, type ProviderId };

/** One provider: what it is called, where its key comes from, and what it offers. */
export interface ProviderInfo {
	readonly id: ProviderId;
	/** The name the model picker groups its models under. */
	readonly label: string;
	/** The environment variable its API key is read from; `""` when the runtime supplies it. */
	readonly env: string;
	/** Where an owner makes a key for it; `""` for one that needs none. */
	readonly keyUrl: string;
	/** The models it offers, in picker order: the representative first, then newest first. */
	readonly models: readonly ModelInfo[];
	/** The model that leads `models`: the one a new conversation starts on. */
	readonly representative: string;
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
 * The models each provider offers in the picker, representative first. Five
 * chat models an owner actually reaches for are enough: pi-ai's full catalog
 * (OpenRouter alone lists 417) buries them and makes `/models` heavy. The ids
 * are pi-ai's own, so every one can run with that provider's metadata; a model
 * outside these lists is still reachable as a custom model id in the web UI.
 *
 * Adding a model here is a curation choice, so re-check the lists on a pi-ai
 * upgrade: `curatedModels` leaves out an id the new catalog no longer holds.
 */
const CURATED: Record<ProviderId, readonly string[]> = {
	"cloudflare-workers-ai": [
		"@cf/google/gemma-4-26b-a4b-it",
		"@cf/meta/llama-4-scout-17b-16e-instruct",
		"@cf/openai/gpt-oss-120b",
		"@cf/qwen/qwen3.8-27b",
		"@cf/zai-org/glm-5.3-flash"
	],
	google: ["gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro"],
	openai: ["gpt-5.4", "gpt-5.4-mini", "gpt-5.5", "gpt-4.1", "o4-mini"],
	anthropic: ["claude-sonnet-4-6", "claude-sonnet-5-5", "claude-opus-4-6", "claude-haiku-4-5", "claude-sonnet-4-5"],
	openrouter: [
		"anthropic/claude-sonnet-5.5",
		"openai/gpt-5.4",
		"google/gemini-3.5-flash",
		"deepseek/deepseek-v4.1-flash",
		"x-ai/grok-4.7"
	]
};

/**
 * One provider's picker list: the curated ids this build's pi-ai catalog holds,
 * in the order above, each labelled with pi-ai's own name. An id pi-ai drops is
 * left out rather than offered as a model the provider cannot run.
 */
function curatedModels(provider: ProviderId, catalog: object): ModelInfo[] {
	const named = new Map<string, string>();
	for (const entry of Object.values(catalog)) {
		if (typeof entry !== "object" || entry === null) continue;
		const { id, name } = entry as { id?: unknown; name?: unknown };
		if (typeof id !== "string" || id === "") continue;
		named.set(id, typeof name === "string" && name !== "" ? name : id);
	}
	const models: ModelInfo[] = [];
	for (const id of CURATED[provider]) {
		const label = named.get(id);
		if (label !== undefined) models.push({ id, label, provider });
	}
	return models;
}

/**
 * The representative model for each provider, in picker order. Google and
 * Workers AI lead with the model a new, free-tier project can call today:
 * a fresh Gemini project answers 404 for the older 2.5 ids, and Workers AI's
 * free plan runs Gemma rather than the larger gpt-oss ids.
 */
const REPRESENTATIVE: Record<ProviderId, string> = {
	"cloudflare-workers-ai": "@cf/google/gemma-4-26b-a4b-it",
	google: "gemini-3.5-flash-lite",
	openai: "gpt-5.4",
	anthropic: "claude-sonnet-4-6",
	openrouter: "anthropic/claude-sonnet-5.5"
};

/** Workers AI: the chat models its binding runs, not the binding's image/classifier ids. */
export const WORKERS_AI_MODELS: readonly ModelInfo[] = curatedModels("cloudflare-workers-ai", CLOUDFLARE_WORKERS_AI_MODELS);

/** Google's Gemini chat models, from pi-ai's catalog. */
export const GEMINI_MODELS: readonly ModelInfo[] = curatedModels("google", GOOGLE_MODELS);

/** OpenAI's chat models, from pi-ai's catalog. */
export const AI_OPENAI_MODELS: readonly ModelInfo[] = curatedModels("openai", OPENAI_MODELS);

/** Anthropic's Claude chat models, from pi-ai's catalog. */
export const CLAUDE_MODELS: readonly ModelInfo[] = curatedModels("anthropic", ANTHROPIC_MODELS);

/** OpenRouter's chat models, from pi-ai's catalog. */
export const OPENROUTER_MODELS: readonly ModelInfo[] = curatedModels("openrouter", PI_OPENROUTER_MODELS);

/** Every provider this build knows, in the order the picker groups them. */
export const PROVIDERS: readonly ProviderInfo[] = [
	{
		id: "cloudflare-workers-ai",
		label: "Workers AI",
		env: "",
		keyUrl: "",
		models: WORKERS_AI_MODELS,
		representative: REPRESENTATIVE["cloudflare-workers-ai"]
	},
	{
		id: "google",
		label: "Google",
		env: "GEMINI_API_KEY",
		keyUrl: "https://aistudio.google.com/apikey",
		models: GEMINI_MODELS,
		representative: REPRESENTATIVE.google
	},
	{
		id: "openai",
		label: "OpenAI",
		env: "OPENAI_API_KEY",
		keyUrl: "https://platform.openai.com/api-keys",
		models: AI_OPENAI_MODELS,
		representative: REPRESENTATIVE.openai
	},
	{
		id: "anthropic",
		label: "Anthropic",
		env: "ANTHROPIC_API_KEY",
		keyUrl: "https://console.anthropic.com/settings/keys",
		models: CLAUDE_MODELS,
		representative: REPRESENTATIVE.anthropic
	},
	{
		id: "openrouter",
		label: "OpenRouter",
		env: "OPENROUTER_API_KEY",
		keyUrl: "https://openrouter.ai/keys",
		models: OPENROUTER_MODELS,
		representative: REPRESENTATIVE.openrouter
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
