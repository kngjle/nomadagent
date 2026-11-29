/**
 * The HTTP surface of one agent, the same in both runtimes: the Worker's
 * fetch handler and the Node server (`src/server.ts`) answer every route here,
 * with `AgentApi` as the only difference between them.
 */
import { isRecord, runAgentInput, SESSION_ID, type AgentRun } from "./agui.ts";
import { findModel, type ModelInfo } from "./models.ts";
import type { McpState } from "./mcp.ts";
import { isSnapshot, type ImportResult, type Snapshot } from "./ownership.ts";
import { page } from "./ui.ts";

export interface AskResult {
	/** The session the run answered on: the `sessionId` the caller sent, or the new one it created. */
	sessionId: string;
	/** `done` when the model answered, `unanswered` when it failed or was aborted. */
	status: "done" | "unanswered";
	text: string;
	/** pi's reason for an unanswered run, such as `model_error`. */
	reason?: string;
	/** The model the session runs on, as its own provider names it. */
	model: string;
	/** pi's own error text for an unanswered run, when pi kept one. */
	detail?: string;
}

/** What `/ask` answers with instead of a result: the `sessionId` names no session. */
export interface AskRefusal {
	/** The HTTP status for the refusal. */
	status: number;
	error: string;
}

/** One conversation in the agent, as pi lists it. */
export interface SessionInfo {
	/** pi's numeric conversation id, as a string. */
	id: string;
	/** The session this one was forked from, when there is one. */
	parent?: string;
	/** Whether pi is running a turn in it. */
	busy: boolean;
	lastAnswer?: string;
}

/** What the routes need from the runtime: the agent, as an HTTP caller sees it. */
export interface AgentApi {
	/** The models `GET /models` lists, with this deployment's default. */
	modelList(): { default: string; models: readonly ModelInfo[] };
	/** `POST /ask`: one prompt, answered on `sessionId` or a new session. */
	ask(prompt: string, sessionId: string | null, model: string | null): Promise<AskResult | AskRefusal>;
	/** `GET /sessions`: the newest conversations. */
	listSessions(): Promise<SessionInfo[]>;
	mcpState(): Promise<McpState>;
	addMcp(input: { name?: string; url: string; headers: Record<string, string> }): Promise<McpState>;
	toggleMcp(id: string, enabled: boolean): Promise<McpState>;
	refreshMcp(id?: string): Promise<McpState>;
	removeMcp(id: string): Promise<McpState>;
	/** `POST /agent`: one AG-UI run, streaming as the model writes. */
	agentResponse(run: AgentRun, signal: AbortSignal): Promise<Response>;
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

/** The deployment settings the routes read: the token, and the name on the page. */
export interface RouteEnv {
	AUTH_TOKEN?: string;
	/** The agent's own name, shown on the chat page. */
	AGENT_NAME?: string;
}

/** The CORS headers every response carries, so a browser client can call in. */
export const CORS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type, Accept, Authorization"
};

/**
 * Whether `request` may reach the agent's own routes: `GET /models`,
 * `GET /sessions`, `POST /ask`, `POST /agent`, and the MCP switchboard.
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

export async function handle(
	request: Request,
	env: RouteEnv,
	agent: AgentApi,
	ownership: OwnershipApi
): Promise<Response> {
	const url = new URL(request.url);

	if (request.method === "OPTIONS") {
		return new Response(null, { status: 204 });
	}

	if (url.pathname === "/" && request.method === "GET") {
		return new Response(page(env.AGENT_NAME?.trim() || "ownagent"), {
			headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }
		});
	}

	if (url.pathname === "/health") {
		return Response.json({ ok: true });
	}

	// Past the page, the health check and the preflight, every route is the
	// owner's: without the token they answer 401 instead of the agent's data.
	const guarded =
		(url.pathname === "/models" && request.method === "GET") ||
		(url.pathname === "/sessions" && request.method === "GET") ||
		(url.pathname === "/ask" && request.method === "POST") ||
		(url.pathname === "/agent" && request.method === "POST") ||
		(url.pathname === "/_export" && request.method === "GET") ||
		(url.pathname === "/_import" && request.method === "POST") ||
		url.pathname === "/mcp" ||
		url.pathname.startsWith("/mcp/");
	if (guarded && !(await authorized(request, env))) {
		return unauthorized();
	}

	if (url.pathname === "/models" && request.method === "GET") {
		return Response.json(agent.modelList());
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

	if (url.pathname === "/sessions" && request.method === "GET") {
		return Response.json({ sessions: await agent.listSessions() });
	}

	if (url.pathname === "/agent" && request.method === "POST") {
		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return Response.json({ error: "body must be JSON" }, { status: 400 });
		}

		const run = runAgentInput(body, agent.modelList().models);
		if ("error" in run) {
			// Nothing ran, so the refusal is a plain 400 instead of a RUN_ERROR on a stream.
			return Response.json({ error: run.error }, { status: 400 });
		}

		// The run streams as the model writes; the client hanging up aborts
		// `request.signal`, which ends the stream's watch.
		return agent.agentResponse(run, request.signal);
	}

	if (url.pathname === "/ask" && request.method === "POST") {
		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return Response.json({ error: "body must be JSON" }, { status: 400 });
		}

		if (!isRecord(body)) {
			return Response.json({ error: "body must be a JSON object" }, { status: 400 });
		}

		if (typeof body.prompt !== "string" || body.prompt.trim() === "") {
			return Response.json(
				{ error: "prompt must be a non-empty string" },
				{ status: 400 }
			);
		}

		if (body.sessionId !== undefined && typeof body.sessionId !== "string") {
			return Response.json({ error: "sessionId must be a string" }, { status: 400 });
		}
		// No id, or a blank one, starts a new session; the answer carries its id.
		const sessionId = body.sessionId?.trim() ?? "";
		if (sessionId !== "" && !SESSION_ID.test(sessionId)) {
			return Response.json(
				{ error: "sessionId must be an id from an earlier /ask" },
				{ status: 400 }
			);
		}

		// An unsupported model is refused before a session is opened or a turn runs.
		if (body.model !== undefined && findModel(body.model, agent.modelList().models) === undefined) {
			return Response.json({ error: "unsupported model" }, { status: 400 });
		}

		const answer = await agent.ask(
			body.prompt,
			sessionId === "" ? null : sessionId,
			findModel(body.model, agent.modelList().models)?.id ?? null
		);
		if ("error" in answer) {
			return Response.json({ error: answer.error }, { status: answer.status });
		}
		// `unanswered` carries pi's reason: model_error, no_model, interrupted…
		if (answer.status !== "done") {
			return Response.json(answer, { status: 502 });
		}
		return Response.json(answer);
	}

	return new Response("Not found", { status: 404 });
}
