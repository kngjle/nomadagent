/**
 * The HTTP surface of one agent, the same in both runtimes: the Worker's
 * fetch handler and the Node server (`src/server.ts`) answer every route here,
 * with `AgentApi` as the only difference between them.
 *
 * AG-UI names the resources, so the routes do too: a conversation is a
 * thread (`GET /threads`), and a turn on it is a run (`POST /run`).
 *
 * A bundled package extension may bring its own routes under `/ext/<name>`
 * (`extensions.ts`); those are answered before the token gate, because the
 * caller is a webhook that verifies itself, and `handle()` reaches them
 * through the `ExtensionHttp` its runtime supplies.
 */
import { isRecord, runAgentInput, type AgentRun, type AgUiMessage } from "./agui.ts";
import { extensionPath, type ExtensionsState } from "./extensions.ts";
import type { ModelInfo } from "./models.ts";
import type { McpState } from "./mcp.ts";
import { isSnapshot, type ImportResult, type Snapshot } from "./ownership.ts";
import { NO_MODEL_MESSAGE, type ProviderChange, type SettingsView } from "./settings.ts";
import { page } from "./ui.ts";

/** One conversation in the agent — one thread, in AG-UI's words — as the thread list shows it. */
export interface ThreadInfo {
	/**
	 * The thread id a run on this conversation was made on, as `POST /run` takes
	 * it. pi's conversation id stands in only when no thread names the conversation.
	 */
	id: string;
	/** The thread this one was forked from, when there is one, named the same way. */
	parent?: string;
	/** Whether pi is running a turn in it. */
	busy: boolean;
	/**
	 * The conversation's first prompt, which is the name the list shows it by;
	 * `""` for one from before titles were saved.
	 */
	title: string;
}

/**
 * One conversation as `GET /threads/:id` returns it: the newest part of its
 * transcript, the thread's state, and the id the request named.
 */
export interface ThreadHistory {
	/** A conversation id from `GET /threads`, or a thread id a run was mapped to. */
	id: string;
	messages: AgUiMessage[];
	state: Record<string, unknown>;
}

/**
 * What `POST /run` answers at once when the client takes its answer as JSON:
 * the run it accepted, which `GET /threads/:id` then streams.
 */
export interface AcceptedRun {
	/** The thread the run was made on. */
	threadId: string;
	/** The run's id, as every event of it carries it. */
	runId: string;
	/** pi's id for the admitted prompt. */
	operationId: string;
}

/** What the routes need from the runtime: the agent, as an HTTP caller sees it. */
export interface AgentApi {
	/** The models `GET /models` lists, with this deployment's default. */
	modelList(): Promise<{ default: string; models: readonly ModelInfo[] }>;
	/** `GET /settings`: the providers this deployment offers, what is saved, and the models. */
	providerSettings(): Promise<SettingsView>;
	/** `POST` or `PUT /settings/providers/:id`: switch a provider on or off, or save its key. */
	setProvider(id: string, change: ProviderChange): Promise<SettingsView>;
	/** `POST /settings/model`: the model a new conversation starts on. */
	setDefaultModel(model: string): Promise<SettingsView>;
	/** `GET /threads`: the newest threads, each with the conversation behind it. */
	listThreads(): Promise<ThreadInfo[]>;
	/** `GET /extensions`: the bundled package extensions and the MCP servers, as one list. */
	extensionsState(): Promise<ExtensionsState>;
	/** `POST /extensions/:name/toggle`: switch one bundled package extension. */
	toggleExtension(name: string, enabled: boolean): Promise<ExtensionsState>;
	/** `POST /extensions/:name/config`: save one bundled package extension's settings. */
	setExtensionConfig(name: string, config: Readonly<Record<string, string>>): Promise<ExtensionsState>;
	/** `GET /threads/:id`: one thread's transcript and state, or nothing when it is not there. */
	threadHistory(id: string, limit?: number): Promise<ThreadHistory | undefined>;
	/**
	 * `POST /threads/:id/abort`: stop the turn the thread is running, and answer
	 * once it has ended. Nothing when the thread names no conversation (`404`).
	 */
	abortThread(id: string): Promise<{ aborted: boolean } | undefined>;
	/**
	 * `GET /threads/:id` with `Accept: text/event-stream`: the thread's stored
	 * transcript and state as a `MESSAGES_SNAPSHOT` and a `STATE_SNAPSHOT`, then
	 * every event of a run on it as it happens, until `signal` aborts. A thread
	 * that does not exist yet opens empty rather than 404s, so a client can
	 * follow a conversation it is about to start.
	 */
	subscribeThread(id: string, signal: AbortSignal): Promise<Response>;
	mcpState(): Promise<McpState>;
	addMcp(input: { name?: string; url: string; headers: Record<string, string> }): Promise<McpState>;
	toggleMcp(id: string, enabled: boolean): Promise<McpState>;
	refreshMcp(id?: string): Promise<McpState>;
	removeMcp(id: string): Promise<McpState>;
	/** `POST /run`: one AG-UI run, streaming as the model writes. */
	runResponse(run: AgentRun, signal: AbortSignal): Promise<Response>;
	/**
	 * `POST /run` answered as JSON: admit the run, finish it in the background,
	 * and answer `202` with what it was given. Its events reach the thread's
	 * `text/event-stream` subscribers, and its transcript is committed whether
	 * or not anyone is still listening.
	 */
	startRun(run: AgentRun): Promise<AcceptedRun>;
}

/**
 * What the routes need to hand the agent's whole state out and take it back:
 * the two calls behind `/_export` and `/_import`, over the runtime's storage.
 */
export interface OwnershipApi {
	/** The agent's state as one snapshot. */
	export(): Promise<Snapshot>;
	/** Write a snapshot back, keeping records the target already holds. */
	import(snapshot: Snapshot): Promise<ImportResult>;
}

/**
 * What `/ext/<name>` needs: one bundled package extension's own `fetch`,
 * answered with its settings and the agent behind it. A runtime that forwards
 * those requests itself (the Worker hands the object the request as it came)
 * leaves this out.
 */
export interface ExtensionHttp {
	/** Answer one request under `/ext/<name>`; `subpath` is the part after the name. */
	serve(name: string, request: Request, subpath: string): Promise<Response>;
}

/** The deployment settings the routes read: the token, and the name on the page. */
export interface RouteEnv {
	AUTH_TOKEN?: string;
	/** The agent's own name, shown on the chat page. */
	AGENT_NAME?: string;
}

/** The CORS headers every response carries, so a browser client can call in. */
export const CORS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type, Accept, Authorization"
};

/**
 * Whether `request` may reach the agent's own routes: `GET /models`,
 * `GET /threads`, `POST /run`, and the extensions switchboard (the unified
 * `/extensions` plus the MCP routes it still serves).
 * Without `AUTH_TOKEN` every caller may; with it, only a request
 * that carries it as `Authorization: Bearer <token>`.
 */
async function authorized(request: Request, env: RouteEnv): Promise<boolean> {
	const expected = env.AUTH_TOKEN ?? "";
	if (expected === "") return true;

	const header = request.headers.get("Authorization") ?? "";
	// The scheme name is case-insensitive (RFC 7235); the token is not.
	const BEARER = "bearer ";
	if (header.slice(0, BEARER.length).toLowerCase() !== BEARER) return false;

	// Compare digests, not the strings: both are 32 bytes whatever the token's
	// length, so the time taken says nothing about where the guess differs.
	const encoder = new TextEncoder();
	const [given, wanted] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(header.slice(BEARER.length))),
		crypto.subtle.digest("SHA-256", encoder.encode(expected))
	]);
	const a = new Uint8Array(given);
	const b = new Uint8Array(wanted);
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
	return diff === 0;
}

/** A JSON object body, or why it is not one. */
async function jsonBody(request: Request): Promise<{ value: Record<string, unknown> } | { error: string }> {
	try {
		const body: unknown = await request.json();
		if (isRecord(body)) return { value: body };
		return { error: "body must be a JSON object" };
	} catch {
		return { error: "body must be JSON" };
	}
}

/** A value longer than this is refused: settings are keys and tokens, not documents. */
const MAX_CONFIG_VALUE = 8192;

/** An error's message, for a 400's `error` field. */
function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function unauthorized(): Response {
	return Response.json({ error: "unauthorized" }, { status: 401 });
}

/** The headers of an AG-UI run's SSE stream. */
export const SSE_HEADERS = {
	"Content-Type": "text/event-stream; charset=utf-8",
	"Cache-Control": "no-cache",
	"Connection": "keep-alive",
	...CORS
};

/**
 * The headers of `GET /threads/:id`'s subscription stream: the same events, but
 * a snapshot that must not be cached and an answer that depends on `Accept`.
 */
export const SUBSCRIBE_HEADERS = {
	"Content-Type": "text/event-stream; charset=utf-8",
	"Cache-Control": "no-store",
	"Vary": "Accept",
	"Connection": "keep-alive",
	...CORS
};

/**
 * Whether a request asks for the live event stream rather than the JSON answer.
 * Both `GET /threads/:id` and `POST /run` read it; the EventSource-style client
 * and the chat page send it.
 */
function wantsStream(request: Request): boolean {
	return (request.headers.get("Accept") ?? "").toLowerCase().includes("text/event-stream");
}

/**
 * Whether a request asks to be answered at once, with the run continuing in the
 * background: `Accept: application/json`. A request that names no `Accept` keeps
 * the streaming answer, so an AG-UI client written before this existed reads
 * what it always did.
 */
function wantsAccepted(request: Request): boolean {
	const accept = (request.headers.get("Accept") ?? "").toLowerCase();
	return accept.includes("application/json") && !accept.includes("text/event-stream");
}

/** A JSON answer that varies on `Accept`, as every route that negotiates it does. */
function negotiatedJson(body: unknown, init?: ResponseInit): Response {
	const response = Response.json(body, init);
	response.headers.set("Vary", "Accept");
	return response;
}

export async function handle(
	request: Request,
	env: RouteEnv,
	agent: AgentApi,
	ownership: OwnershipApi,
	extensions?: ExtensionHttp
): Promise<Response> {
	const url = new URL(request.url);

	if (request.method === "OPTIONS") {
		return new Response(null, { status: 204 });
	}

	if (url.pathname === "/" && request.method === "GET") {
		return new Response(page(env.AGENT_NAME?.trim() || "OwnAgent"), {
			headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }
		});
	}

	if (url.pathname === "/health") {
		return Response.json({ ok: true });
	}

	// A package extension's own routes (`/ext/<name>/...`) are answered before
	// the token gate and are not behind it: a webhook sender — Slack, a form, a
	// cron pinger — verifies its own signature and cannot carry the owner's
	// token. The extension judges the caller; the agent only finds it.
	const extension = extensionPath(url.pathname);
	if (extension !== undefined) {
		if (extensions === undefined) {
			return Response.json(
				{ error: `no package extension ${JSON.stringify(extension.name)}` },
				{ status: 404 }
			);
		}
		return extensions.serve(extension.name, request, extension.subpath);
	}

	// Past the page, the health check, the preflight and the extensions' own
	// routes, every route is the owner's: without the token they answer 401
	// instead of the agent's data.
	const guarded =
		(url.pathname === "/models" && request.method === "GET") ||
		url.pathname === "/settings" ||
		url.pathname.startsWith("/settings/") ||
		(url.pathname === "/threads" && request.method === "GET") ||
		(url.pathname.startsWith("/threads/") && (request.method === "GET" || request.method === "POST")) ||
		(url.pathname === "/run" && request.method === "POST") ||
		(url.pathname === "/_export" && request.method === "GET") ||
		(url.pathname === "/_import" && request.method === "POST") ||
		url.pathname === "/extensions" ||
		url.pathname.startsWith("/extensions/") ||
		url.pathname === "/mcp" ||
		url.pathname.startsWith("/mcp/");
	if (guarded && !(await authorized(request, env))) {
		return unauthorized();
	}

	if (url.pathname === "/models" && request.method === "GET") {
		return Response.json(await agent.modelList());
	}

	// What the owner set up: which providers are on, that a key is saved (never
	// the key), and the models those providers offer. The web UI's settings sheet
	// reads this and writes it below; nothing about a key comes from an env.
	if (url.pathname === "/settings" && request.method === "GET") {
		return Response.json(await agent.providerSettings());
	}

	const providerRoute = /^\/settings\/providers\/([^/]+)$/.exec(url.pathname);
	if (providerRoute !== null && (request.method === "POST" || request.method === "PUT")) {
		const id = decodeURIComponent(providerRoute[1] ?? "");
		const body = await jsonBody(request);
		if ("error" in body) return Response.json({ error: body.error }, { status: 400 });
		const change: { enabled?: boolean; apiKey?: string } = {};
		if (body.value.enabled !== undefined) {
			if (typeof body.value.enabled !== "boolean") {
				return Response.json({ error: "enabled must be a boolean" }, { status: 400 });
			}
			change.enabled = body.value.enabled;
		}
		if (body.value.apiKey !== undefined) {
			if (typeof body.value.apiKey !== "string") {
				return Response.json({ error: "apiKey must be a string" }, { status: 400 });
			}
			change.apiKey = body.value.apiKey;
		}
		try {
			return Response.json(await agent.setProvider(id, change));
		} catch (error) {
			return Response.json({ error: message(error) }, { status: 400 });
		}
	}

	if (url.pathname === "/settings/model" && request.method === "POST") {
		const body = await jsonBody(request);
		if ("error" in body) return Response.json({ error: body.error }, { status: 400 });
		if (typeof body.value.model !== "string") {
			return Response.json({ error: "model must be a string" }, { status: 400 });
		}
		try {
			return Response.json(await agent.setDefaultModel(body.value.model));
		} catch (error) {
			return Response.json({ error: message(error) }, { status: 400 });
		}
	}

	// The owner's whole state, and the same state put back. Both are token-guarded
	// above: a snapshot holds every conversation this agent has.
	if (url.pathname === "/_export" && request.method === "GET") {
		return Response.json(await ownership.export());
	}

	if (url.pathname === "/_import" && request.method === "POST") {
		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return Response.json({ error: "body must be JSON" }, { status: 400 });
		}
		if (!isSnapshot(body)) {
			return Response.json(
				{ error: "body must be a snapshot from ownagent /_export (this version)" },
				{ status: 400 }
			);
		}
		try {
			return Response.json(await ownership.import(body));
		} catch (error) {
			return Response.json({ error: message(error) }, { status: 409 });
		}
	}

	if (url.pathname === "/extensions" && request.method === "GET") {
		return Response.json(await agent.extensionsState());
	}

	// The package extensions' switch. The MCP half of the same list keeps its own
	// routes below, because adding, reconnecting and deleting are its own work.
	const extensionRoute = /^\/extensions\/([^/]+)\/toggle$/.exec(url.pathname);
	if (extensionRoute !== null && request.method === "POST") {
		const name = decodeURIComponent(extensionRoute[1] ?? "");
		const body = await jsonBody(request);
		if ("error" in body) return Response.json({ error: body.error }, { status: 400 });
		if (typeof body.value.enabled !== "boolean") {
			return Response.json({ error: "enabled must be a boolean" }, { status: 400 });
		}
		try {
			return Response.json(await agent.toggleExtension(name, body.value.enabled));
		} catch (error) {
			return Response.json({ error: message(error) }, { status: 400 });
		}
	}

	// A package extension's settings, set in the drawer. The body is the fields
	// to change (`{ config: { key: value } }`); a key it leaves out keeps what
	// was saved, which is how a secret the drawer never showed stays put.
	const configRoute = /^\/extensions\/([^/]+)\/config$/.exec(url.pathname);
	if (configRoute !== null && request.method === "POST") {
		const name = decodeURIComponent(configRoute[1] ?? "");
		const body = await jsonBody(request);
		if ("error" in body) return Response.json({ error: body.error }, { status: 400 });
		if (!isRecord(body.value.config)) {
			return Response.json({ error: "config must be an object of strings" }, { status: 400 });
		}
		const config: Record<string, string> = {};
		for (const [key, value] of Object.entries(body.value.config)) {
			if (typeof value !== "string") {
				return Response.json({ error: `config.${key} must be a string` }, { status: 400 });
			}
			if (value.length > MAX_CONFIG_VALUE) {
				return Response.json(
					{ error: `config.${key} is longer than ${MAX_CONFIG_VALUE} characters` },
					{ status: 400 }
				);
			}
			config[key] = value;
		}
		try {
			return Response.json(await agent.setExtensionConfig(name, config));
		} catch (error) {
			return Response.json({ error: message(error) }, { status: 400 });
		}
	}

	if (url.pathname === "/mcp" && request.method === "GET") {
		return Response.json(await agent.mcpState());
	}

	if (url.pathname === "/mcp" && request.method === "POST") {
		const body = await jsonBody(request);
		if ("error" in body) return Response.json({ error: body.error }, { status: 400 });
		const { name, url: serverUrl, headers } = body.value;
		if (typeof serverUrl !== "string" || serverUrl.trim() === "") {
			return Response.json({ error: "url must be a non-empty string" }, { status: 400 });
		}
		if (name !== undefined && typeof name !== "string") {
			return Response.json({ error: "name must be a string" }, { status: 400 });
		}
		if (headers !== undefined && !isRecord(headers)) {
			return Response.json({ error: "headers must be an object of strings" }, { status: 400 });
		}
		const plain: Record<string, string> = {};
		for (const [key, value] of Object.entries(headers ?? {})) {
			if (typeof value === "string") plain[key] = value;
		}
		const input: { name?: string; url: string; headers: Record<string, string> } = { url: serverUrl, headers: plain };
		if (typeof name === "string" && name.trim() !== "") input.name = name.trim();
		try {
			return Response.json(await agent.addMcp(input));
		} catch (error) {
			return Response.json({ error: message(error) }, { status: 400 });
		}
	}

	const mcpRoute = /^\/mcp\/([^/]+)(\/(toggle|refresh))?$/.exec(url.pathname);
	if (mcpRoute !== null) {
		const id = decodeURIComponent(mcpRoute[1] ?? "");
		const action = mcpRoute[3];
		try {
			if (action === "toggle" && request.method === "POST") {
				const body = await jsonBody(request);
				if ("error" in body) return Response.json({ error: body.error }, { status: 400 });
				if (typeof body.value.enabled !== "boolean") {
					return Response.json({ error: "enabled must be a boolean" }, { status: 400 });
				}
				return Response.json(await agent.toggleMcp(id, body.value.enabled));
			}
			if (action === "refresh" && request.method === "POST") {
				return Response.json(await agent.refreshMcp(id));
			}
			if (action === undefined && request.method === "DELETE") {
				return Response.json(await agent.removeMcp(id));
			}
		} catch (error) {
			return Response.json({ error: message(error) }, { status: 400 });
		}
		return new Response("Not found", { status: 404 });
	}

	if (url.pathname === "/threads" && request.method === "GET") {
		return Response.json({ threads: await agent.listThreads() });
	}

	// `POST /threads/:id/abort`: stop the turn the thread is running. pi ends it
	// where it is (its partial answer stays in the transcript) and this answers
	// once the conversation is idle again, so the client's next `POST /run` on
	// the thread starts a turn of its own rather than queueing behind it.
	const abortRoute = /^\/threads\/([^/]+)\/abort$/.exec(url.pathname);
	if (abortRoute !== null && request.method === "POST") {
		let id: string;
		try {
			id = decodeURIComponent(abortRoute[1] ?? "");
		} catch {
			return new Response("Not found", { status: 404 });
		}
		try {
			const stopped = await agent.abortThread(id);
			if (stopped === undefined) {
				return negotiatedJson({ error: "thread not found" }, { status: 404 });
			}
			return negotiatedJson(stopped);
		} catch (error) {
			return Response.json({ error: message(error) }, { status: 409 });
		}
	}

	// One conversation's transcript, for a client that opens it: the newest
	// entries (50 by default, `?limit=` asks for another count up to 500). With
	// `Accept: text/event-stream` it is the same transcript and state as the
	// stream's first two events, followed by the thread's live events until the
	// client goes away — a thread nothing has run on yet opens empty.
	const threadRoute = /^\/threads\/([^/]+)$/.exec(url.pathname);
	if (threadRoute !== null && request.method === "GET") {
		let id: string;
		try {
			id = decodeURIComponent(threadRoute[1] ?? "");
		} catch {
			return new Response("Not found", { status: 404 });
		}
		if (wantsStream(request)) {
			return agent.subscribeThread(id, request.signal);
		}
		const raw = url.searchParams.get("limit");
		let limit: number | undefined;
		if (raw !== null) {
			limit = Number(raw);
			if (!Number.isInteger(limit) || limit < 1) {
				return Response.json({ error: "limit must be a positive integer" }, { status: 400 });
			}
		}
		const history = await agent.threadHistory(id, limit);
		if (history === undefined) {
			return negotiatedJson({ error: "thread not found" }, { status: 404 });
		}
		return negotiatedJson(history);
	}

	if (url.pathname === "/run" && request.method === "POST") {
		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return Response.json({ error: "body must be JSON" }, { status: 400 });
		}

		const run = runAgentInput(body);
		if ("error" in run) {
			// Nothing ran, so the refusal is a plain 400 instead of a RUN_ERROR on a stream.
			return Response.json({ error: run.error }, { status: 400 });
		}

		// A deployment nobody set up has no model to answer with: say so, with what
		// to do about it, rather than admitting a run that could only fail.
		if ((await agent.modelList()).models.length === 0) {
			return negotiatedJson({ error: NO_MODEL_MESSAGE }, { status: 400 });
		}

		// `Accept: application/json` asks for the turn to run on its own: the
		// answer is the run that was admitted, and its events go to the thread's
		// subscribers until it ends (the client hangs up, the turn does not).
		if (wantsAccepted(request)) {
			try {
				const accepted = await agent.startRun(run);
				return negotiatedJson(accepted, {
					status: 202,
					headers: { Location: `/threads/${encodeURIComponent(accepted.threadId)}` }
				});
			} catch (error) {
				return negotiatedJson({ error: message(error) }, { status: 503 });
			}
		}

		// The run streams as the model writes; the client hanging up aborts
		// `request.signal`, which ends the stream's watch.
		return agent.runResponse(run, request.signal);
	}

	return new Response("Not found", { status: 404 });
}
