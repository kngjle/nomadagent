/**
 * The pi-durable extensions `nomadagent` carries on Cloudflare Workers.
 *
 * Only `tool-search` travels: `coding-tools` needs an `ExecutionEnv` (files and
 * a shell) that a Worker does not have, and `codemode` needs the QuickJS wasm
 * compiled by Wrangler's `CompiledWasm` rule, which a bundle built by esbuild
 * has already passed by. Both are offered on a Node runtime instead
 * (`builtins.node.ts`).
 */
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import type { BuiltinExtension } from "./extensions.ts";

/** The built-in extensions of the Worker runtime, off until switched on. */
export function workerBuiltins(): readonly BuiltinExtension[] {
	return [
		{
			extension: createToolSearchExtension(),
			description: "tool_search finds tools an MCP server keeps deferred and offers them to the model"
		}
	];
}
