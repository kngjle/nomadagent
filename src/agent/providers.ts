/**
 * The pi-ai providers this build registers, by public id.
 *
 * `cloudflare-workers-ai` is not here: a Worker reaches it through its `AI`
 * binding (`agents/models/pi-ai` builds that provider), and a Node process
 * would need a Cloudflare account id and token, which is the `cf` target's job
 * rather than a server's. Everything else reads its key from the environment.
 */
import type { Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import type { ProviderId } from "./models.ts";

/** The providers a process reaches over HTTP with a key. */
export type KeyedProviderId = Exclude<ProviderId, "cloudflare-workers-ai">;

/** The pi-ai provider `id` names, ready for a `Models` registry. */
export function keyedProvider(id: KeyedProviderId): Provider {
	switch (id) {
		case "google":
			return googleProvider();
		case "openai":
			return openaiProvider();
		case "anthropic":
			return anthropicProvider();
		case "openrouter":
			return openrouterProvider();
	}
}

/** Whether `id` is one of the keyed providers. */
export function isKeyedProvider(id: ProviderId): id is KeyedProviderId {
	return id !== "cloudflare-workers-ai";
}
