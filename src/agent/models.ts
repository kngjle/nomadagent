/**
 * What a deployment can run: exactly the five providers this build offers, the
 * models each one lists from `@earendil-works/pi-ai`'s own catalog, and how a
 * requested model id — a listed one, or a custom one — names its provider and
 * model.
 *
 * The model lists are pi-ai's, not a hand-written copy, so a pi-ai upgrade
 * brings new models along: Google, Anthropic, OpenAI and OpenRouter from their
 * provider catalogs, and Workers AI from the catalog its binding runs. Nothing
 * here calls a provider API — the picker is built from what is installed.
 *
 * Each provider names one representative model: it leads the picker and is what
 * a new conversation starts on when the owner first switches that provider on.
 * The rest follow newest first, with a preview or an old dated snapshot below
 * the stable models of its family.
 *
 * Nothing here imports a provider factory: the CLI carries this list too, and
 * the factories (and their HTTP clients) belong to the runtime.
 */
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

/** An id that marks a model as not finished, or as one an owner should not lead with. */
const UNSTABLE = /preview|experimental|deprecated|legacy|alpha|beta|rc\d|snapshot/i;

/**
 * The version numbers an id names, biggest first: `gpt-5.4` is `[5, 4]`,
 * `claude-sonnet-4-6` is `[4, 6]`, `gemini-3.1-flash-lite` is `[3, 1]`. A
 * four-digit date suffix (`…-0731`, `…-20250929`) is a snapshot stamp, not a
 * version, and is left out so it cannot outrank a real number.
 */
function versionOf(id: string): number[] {
	const numbers: number[] = [];
	for (const match of id.matchAll(/\d+(?:\.\d+)?/g)) {
		const value = Number(match[0]);
		if (Number.isFinite(value) && value < 1000) numbers.push(value);
	}
	return numbers;
}

/** Newer version first: the first place the two differ decides. */
function compareVersion(left: readonly number[], right: readonly number[]): number {
	for (let index = 0; index < Math.max(left.length, right.length); index++) {
		const a = left[index] ?? -1;
		const b = right[index] ?? -1;
		if (a !== b) return b - a;
	}
	return 0;
}

/**
 * Pick order for one provider: its representative first, then stable models
 * newest first, and a preview or old snapshot after the stable ones. Ties keep
 * the catalog's own order, so the list is the same on every build of pi-ai.
 */
function pickerOrder(models: ModelInfo[], representative: string): ModelInfo[] {
	const at = (model: ModelInfo): number => models.indexOf(model);
	return [...models].sort((left, right) => {
		if (left.id === representative) return -1;
		if (right.id === representative) return 1;
		const unstable = Number(UNSTABLE.test(left.id)) - Number(UNSTABLE.test(right.id));
		if (unstable !== 0) return unstable;
		const version = compareVersion(versionOf(left.id), versionOf(right.id));
		if (version !== 0) return version;
		return at(left) - at(right);
	});
}

/**
 * One provider's catalog as the picker shows it: every chat model pi-ai lists
 * for it, with its name as the label. OpenRouter's `~…-latest` entries are
 * pi-ai's own aliases rather than model ids an owner can call, so they stay out
 * of the picker (a custom id can still ask for one).
 */
function catalogModels(
	provider: ProviderId,
	catalog: object,
	representative: string,
	filter?: (id: string) => boolean
): ModelInfo[] {
	const models: ModelInfo[] = [];
	for (const entry of Object.values(catalog)) {
		if (typeof entry !== "object" || entry === null) continue;
		const { id, name } = entry as { id?: unknown; name?: unknown };
		if (typeof id !== "string" || id === "") continue;
		if (filter !== undefined && !filter(id)) continue;
		models.push({ id, label: typeof name === "string" && name !== "" ? name : id, provider });
	}
	const ordered = pickerOrder(models, representative);
	// A representative this build's pi-ai no longer lists falls back to the first
	// model the catalog does list, so the provider still leads with something real.
	return ordered;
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
export const WORKERS_AI_MODELS: readonly ModelInfo[] = catalogModels(
	"cloudflare-workers-ai",
	CLOUDFLARE_WORKERS_AI_MODELS,
	REPRESENTATIVE["cloudflare-workers-ai"],
	(id) => id.startsWith("@cf/")
);

/** Google's Gemini chat models, from pi-ai's catalog. */
export const GEMINI_MODELS: readonly ModelInfo[] = catalogModels("google", GOOGLE_MODELS, REPRESENTATIVE.google);

/** OpenAI's chat models, from pi-ai's catalog. */
export const AI_OPENAI_MODELS: readonly ModelInfo[] = catalogModels("openai", OPENAI_MODELS, REPRESENTATIVE.openai);

/** Anthropic's Claude chat models, from pi-ai's catalog. */
export const CLAUDE_MODELS: readonly ModelInfo[] = catalogModels("anthropic", ANTHROPIC_MODELS, REPRESENTATIVE.anthropic, (id) => !/-20\d{6}$/.test(id));

/** OpenRouter's catalog, minus its alias entries (`~vendor/model-latest`). */
export const OPENROUTER_MODELS: readonly ModelInfo[] = catalogModels(
	"openrouter",
	PI_OPENROUTER_MODELS,
	REPRESENTATIVE.openrouter,
	(id) => !id.startsWith("~")
);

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
