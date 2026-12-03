/**
 * The pi-durable extensions `nomadagent` carries on a Node runtime (a laptop, a
 * plain server, Cloud Run): they are part of the agent already, so the drawer
 * lists them beside the `--ext` ones and each starts off until its switch is
 * turned on.
 *
 * - `coding-tools` — `read`, `write`, `edit` and `bash`. They touch files and
 *   processes only through the conversation's `ExecutionEnv`, which the Node
 *   server gives the Harness (`node-server.ts`).
 * - `tool-search` — `tool_search`, which finds deferred tools (an MCP server's)
 *   and offers the matches to the model. Nothing is deferred in a fresh agent,
 *   so it earns its keep once servers are connected.
 * - `codemode` — `codemode`, which runs model-written JavaScript that calls the
 *   agent's tools. The QuickJS sandbox runs on the calling thread: the runtime
 *   bundle is one file with no `node_modules` beside it, so a worker thread has
 *   no worker file to start, and the wasm ships inside the bundle instead.
 *
 * The Worker runtime has its own list (`builtins.worker.ts`): it has no
 * `ExecutionEnv` to give `coding-tools`, and workerd cannot compile the QuickJS
 * wasm from bytes at runtime.
 */
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { InlineCodemodeSandbox } from "@earendil-works/pi-codemode/portable";
import { loadQuickJSWasm } from "@earendil-works/pi-codemode";
import type { BuiltinExtension } from "./extensions.ts";

/** What `scripts/build.mjs` puts in front of the server bundle: the QuickJS wasm, base64. */
const EMBEDDED_WASM = "__nomadagentQuickJSWasm";

/**
 * The QuickJS wasm as a compiled module, read once on the first script.
 *
 * A deployed server is one file (`dist/node-server.mjs`) with no `node_modules`
 * beside it, so the build embeds the wasm in the bundle and this decodes it. A
 * checkout — `npm run dev`, a test — has the package installed, so the fallback
 * reads the file from `quickjs-wasi` instead.
 */
let quickjs: Promise<object> | undefined;
function quickjsWasm(): Promise<object> {
	quickjs ??= (async () => {
		const embedded = (globalThis as Record<string, unknown>)[EMBEDDED_WASM];
		if (typeof embedded === "string" && embedded !== "") {
			return compileWasm(Buffer.from(embedded, "base64"));
		}
		return loadQuickJSWasm();
	})();
	return quickjs;
}

/** `WebAssembly.compile`, a host global the TypeScript libraries here do not declare. */
function compileWasm(bytes: Uint8Array): Promise<object> {
	const wasm = (globalThis as unknown as { WebAssembly?: { compile(bytes: Uint8Array): Promise<object> } })
		.WebAssembly;
	if (wasm === undefined) throw new Error("This runtime has no WebAssembly, so the codemode built-in cannot start.");
	return wasm.compile(bytes);
}

/** The built-in extensions of the Node runtime, off until switched on. */
export function nodeBuiltins(): readonly BuiltinExtension[] {
	return [
		{
			extension: CodingTools,
			description: "read, write, edit and bash, in this machine's files and shell"
		},
		{
			extension: createToolSearchExtension(),
			description: "tool_search finds tools an MCP server keeps deferred and offers them to the model"
		},
		{
			extension: createCodemodeExtension({
				sandbox: new InlineCodemodeSandbox({ wasm: quickjsWasm() })
			}),
			description: "codemode runs JavaScript the model writes, calling this agent's tools"
		}
	];
}
