/**
 * `--ext`: bundle pi-durable extensions into the runtime bundle a target
 * uploads, so the deployment carries them without changing `nomadagent` itself.
 *
 * An installed `nomadagent` ships its runtime as one fat bundle (`dist/cf-worker.mjs`
 * or `dist/node-server.mjs`) plus its sources, without `node_modules` — so the
 * extensions are bundled *around* that prebuilt file, not rebuilt from `src/`.
 * A generated entry imports each extension and hands the list to the runtime on
 * `globalThis.__nomadagentExtensions` (the entry and the runtime are two bundles
 * sharing no module instance), then starts the runtime:
 *
 *   - `node-server`: `await import(runtime)` — the runtime's entry check then
 *     runs `main()`, which reads the list before the first request.
 *   - `cf-worker`: re-exports the runtime's `Agent` class and `default` worker,
 *     so wrangler still finds `class_name: "Agent"` in the bundle.
 *
 * Each spec is a path (`./my-ext.ts`, `ext.js`) or an npm package (`some-ext`).
 * A module exports its extension as `default` or as `extension`.
 */
import { existsSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { ensureBundle, extensionSpecs, fail, temporaryDir, type Values } from "../kit.ts";

/**
 * The generated entry also records *which specifier* each bundled module came
 * from, on `globalThis.__nomadagentExtensionSpecs`, beside the extensions
 * themselves. That is the build-time half of the record: the runtime reports it
 * with each extension on `GET /extensions`, and every target also writes the
 * same list as `PACKAGE_EXTENSIONS` in the deployment's environment, which is
 * what `upgrade` reads back when it is not given `--ext`.
 */

/**
 * The environment variable every target writes the `--ext` list into: JSON
 * text, so a specifier with a space or a scope survives, and the same name on
 * cf, gcp and server.
 */
export const EXTENSIONS_VAR = "PACKAGE_EXTENSIONS";

/** The value a deployment writes for `specs`: JSON text, or `""` when it has none. */
export function extensionsValue(specs: readonly string[]): string {
	return specs.length === 0 ? "" : JSON.stringify(specs);
}

/**
 * The specifiers a deployment recorded (`extensionsValue`), read back. A value
 * written by hand — one per line, or comma-separated — is read too, and the
 * result keeps the order it was written in with duplicates dropped.
 */
export function specsOfValue(value: string): string[] {
	const text = value.trim();
	if (text === "") return [];
	let items: unknown[] = text.split(/[\n,]/);
	if (text.startsWith("[")) {
		try {
			const parsed: unknown = JSON.parse(text);
			if (Array.isArray(parsed)) items = parsed;
		} catch {
			// Not JSON after all: the plain list below is the value.
		}
	}
	const specs: string[] = [];
	for (const item of items) {
		if (typeof item !== "string") continue;
		const spec = item.trim();
		if (spec !== "" && !specs.includes(spec)) specs.push(spec);
	}
	return specs;
}

/**
 * The extensions a deploy or an upgrade bundles: `--ext` names the whole list
 * and replaces the old one, `--no-ext` asks for none, and with neither the
 * list the deployment already records is kept as it is — so `nomadagent upgrade`
 * alone never drops the extensions an agent was built with.
 */
export function carriedSpecs(values: Values, stored: readonly string[]): string[] {
	if (values["no-ext"] === true) {
		if (values.ext !== undefined) fail("--ext and --no-ext cannot be used together.");
		return [];
	}
	if (values.ext !== undefined) return extensionSpecs(values);
	return [...stored];
}

/** The runtime a bundle is built for. */
export type ExtensionTarget = "cf-worker" | "node-server";

export interface BundleExtensionsOptions {
	/** This package's root: its `dist/` holds the runtime bundle to wrap. */
	packageRoot: string;
	/** `--ext` values, as given. */
	specs: readonly string[];
	target: ExtensionTarget;
	/** The directory `nomadagent` was run in: relative specs and their packages resolve from here. */
	cwd: string;
}

/**
 * An extension spec as something the generated entry can import.
 */
function importSpec(spec: string, cwd: string): string {
	if (isAbsolute(spec) || spec.startsWith(".")) {
		const path = isAbsolute(spec) ? spec : resolve(cwd, spec);
		if (!existsSync(path)) {
			fail(
				`--ext: no module at ${path}\n` +
					`  A path is read on this machine, from the directory nomadagent is run in: ${cwd}\n` +
					"  Run it from the directory the extension lives in (or pass its absolute path),\n" +
					"  or give an npm package name instead so it is found in node_modules."
			);
		}
		return path;
	}
	// A bare file name (`my-ext.ts`) is a path when that file is here; anything
	// else is an npm package, which esbuild resolves from `node_modules`.
	const path = resolve(cwd, spec);
	if (/\.(?:[cm]?[jt]sx?)$/.test(spec) && existsSync(path)) return path;
	return spec;
}

/** One module the entry imports: the specifier it was named by, and what to import. */
interface EntryModule {
	/** The `--ext` value as given — what the deployment records and an upgrade re-runs. */
	specifier: string;
	/** The path or package name the generated import uses. */
	module: string;
}

/** The generated entry: the extensions, then the runtime that uses them. */
function entrySource(target: ExtensionTarget, modules: readonly EntryModule[], runtime: string): string {
	const imports = modules.map(
		(entry, index) => `import * as extension${index} from ${JSON.stringify(entry.module)};`
	);
	const list = modules.map((_, index) => `extension${index}`).join(", ");
	const specs = modules.map((entry) => JSON.stringify(entry.specifier)).join(", ");
	const head = [
		"// Generated by `nomadagent --ext`: the extensions this deployment bundles.",
		...imports,
		`globalThis.__nomadagentExtensions = [${list}];`,
		"// The specifier each one came from, in the same order: the build's own record.",
		`globalThis.__nomadagentExtensionSpecs = [${specs}];`,
		""
	];
	return target === "cf-worker"
		? [...head, `export * from ${JSON.stringify(runtime)};`, `export { default } from ${JSON.stringify(runtime)};`, ""].join("\n")
		: [...head, `await import(${JSON.stringify(runtime)});`, ""].join("\n");
}

/** esbuild's errors as lines a person can read, or the thrown value's own message. */
function reason(error: unknown): string {
	const errors = (error as { errors?: { text: string; location?: { file?: string; line?: number } | null }[] }).errors;
	if (Array.isArray(errors) && errors.length > 0) {
		return errors
			.map((item) => {
				const at = item.location === undefined || item.location === null ? "" : ` (${item.location.file ?? ""}:${item.location.line ?? 0})`;
				return `  ${item.text}${at}`;
			})
			.join("\n");
	}
	return `  ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Bundle `specs` into a copy of the target's runtime bundle, and return the
 * path of that file. The caller stages it where the target expects the bundle
 * (`dist/cf-worker.mjs`, `dist/node-server.mjs`).
 */
export async function bundleExtensions(options: BundleExtensionsOptions): Promise<string> {
	const { packageRoot, specs, target, cwd } = options;
	if (specs.length === 0) fail("--ext: no extension was named.");
	const runtime = await ensureBundle(packageRoot, target === "cf-worker" ? "cf-worker.mjs" : "node-server.mjs");
	const dir = temporaryDir("nomadagent-ext-");
	const entry = join(dir, "entry.mjs");
	const outfile = join(dir, target === "cf-worker" ? "cf-worker.mjs" : "node-server.mjs");

	const modules: EntryModule[] = [];
	for (const spec of specs) {
		const resolved = importSpec(spec, cwd);
		if (modules.some((entry) => entry.module === resolved)) {
			// The same module twice would install two extensions with one name.
			continue;
		}
		modules.push({ specifier: spec, module: resolved });
	}
	writeFileSync(entry, entrySource(target, modules, runtime));

	// esbuild is a dependency of this package, imported only when `--ext` is
	// used: a plain deploy never loads it.
	const { build } = await import("esbuild");
	try {
		await build({
			entryPoints: [entry],
			outfile,
			bundle: true,
			format: "esm",
			legalComments: "none",
			logLevel: "silent",
			// Where an extension's own imports come from: the user's project
			// first, then this package (a checkout has the extensions' deps too).
			nodePaths: [join(cwd, "node_modules"), join(packageRoot, "node_modules")],
			...(target === "cf-worker"
				? {
						platform: "browser" as const,
						conditions: ["workerd", "worker"],
						target: "es2022",
						external: ["cloudflare:*", "node:*"]
					}
				: {
						platform: "node" as const,
						target: "node22",
						external: ["node:*"]
						// The prebuilt bundle already carries the `createRequire` banner that
						// `scripts/build.mjs` put in front of it; repeating it here would
						// declare the same identifier twice.
					})
		});
	} catch (error) {
		fail(`--ext: could not bundle ${specs.join(", ")} into ${target === "cf-worker" ? "dist/cf-worker.mjs" : "dist/node-server.mjs"}\n${reason(error)}`);
	}
	return outfile;
}
