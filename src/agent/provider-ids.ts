/**
 * The providers this build can run models on, by the id `/models` names them by.
 *
 * It is its own module because the CLI names providers too — `cf` runs Workers
 * AI with no key, `gcp` and `server` need one — but never lists a model. Keeping
 * the ids here, apart from the catalogs in `./models.ts`, keeps pi-ai's model
 * data out of the CLI bundle: a type import alone would still pull that module in.
 */
export const PROVIDER_IDS = [
	"cloudflare-workers-ai",
	"google",
	"openai",
	"anthropic",
	"openrouter"
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];
