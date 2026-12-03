/**
 * The models a deployment offers: what `GET /models` lists, what `forwardedProps.model`
 * accepts, and what a conversation switches to.
 *
 * Each runtime has its own catalog — the Worker runs Workers AI, the Node
 * server and Cloud Run run Gemini — but the rules around them are the same,
 * so they live here.
 */

/** One model a conversation can switch to, as `GET /models` offers it. */
export interface ModelInfo {
	/** The id `forwardedProps.model` carries. */
	id: string;
	/** The short name the model picker shows. */
	label: string;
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
 * Workers AI models on Cloudflare's free plan. The frontier ids
 * (`deepseek-v4.1-flash`, `kimi`, `glm`, …) need the paid plan or AI Gateway
 * credits, and a run asking for one ends `model_error`. The first is what a
 * new conversation starts on.
 */
export const WORKERS_AI_MODELS: readonly ModelInfo[] = [
	{ id: "@cf/google/gemma-4-26b-a4b-it", label: "Gemma 4 26B" },
	{ id: "@cf/meta/llama-4-scout-17b-16e-instruct", label: "Llama 4 Scout 17B" },
	{ id: "@cf/openai/gpt-oss-120b", label: "GPT-OSS 120B" },
	{ id: "@cf/qwen/qwen3.8-27b", label: "Qwen 3.8 27B" }
];

/**
 * Gemini API models on the free tier, so a free `GEMINI_API_KEY` runs the
 * agent. The first is what a new conversation starts on: 3.5 Flash-Lite, because
 * newer projects no longer serve the 2.5 ids and answer them with 404. The 2.5
 * ids stay as choices for projects that do.
 */
export const GEMINI_MODELS: readonly ModelInfo[] = [
	{ id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
	{ id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite" },
	{ id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" }
];
