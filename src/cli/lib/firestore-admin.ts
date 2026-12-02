/**
 * One agent's Firestore database, as the CLI makes and removes it: the name
 * rule (`agent-<이름>`), the `__name__` descending indexes the Firestore storage
 * reads with, and deleting the whole database.
 *
 * An agent owns a database, so removing the agent removes documents and
 * indexes in one operation, and nothing of another agent's database — or the
 * project's `(default)` — is touched. Only the Admin REST API is used: no
 * package, no client library.
 *
 * The `agent-` prefix is what makes every agent name an agent can have a usable
 * database: Firestore wants a lowercase letter first, and an agent name may
 * start with a digit. It also names the owner of a database in the project's
 * list, beside the other `agent-*` ones.
 */

/** The Firestore Admin v1 REST root. */
export const FIRESTORE_ADMIN = "https://firestore.googleapis.com/v1";

/** What an agent's database is called: this, then the agent's name. */
export const DATABASE_PREFIX = "agent-";

/** Firestore's longest database name. */
const MAX_DATABASE_ID = 63;

/** The longest agent name whose database (`agent-` + name) still fits Firestore's 63. */
export const MAX_AGENT_NAME = MAX_DATABASE_ID - DATABASE_PREFIX.length;

/** How long deleting a database is waited for, and how often it is checked. */
export const DELETE_WAIT_MS = 10 * 60 * 1000;
export const DELETE_POLL_MS = 3000;

/** How long a new index is waited for, and how often it is checked. */
export const INDEX_WAIT_MS = 10 * 60 * 1000;
export const INDEX_POLL_MS = 10 * 1000;

/**
 * The pi collections read newest-first, so each needs a `__name__ DESCENDING`
 * index: `src/runtimes/firestore.ts` reads the first three that way, and pi's
 * storage contract scans the last three newest-first too. The names carry the
 * `pi_` prefix pi's collections have there, and the agent's own collections
 * (`mcp`, `threads`) need none: they are only read ascending.
 */
export const FIRESTORE_INDEXES = [
	{ collection: "pi_documents", usedBy: "findDocument · findLatestRevision (latest revision)" },
	{ collection: "pi_convHeads", usedBy: "findLatestHeadMarker (last head)" },
	{ collection: "pi_entries", usedBy: "entrySegment (order descending) — reading the latest answer" },
	{ collection: "pi_conversations", usedBy: "scanRecords (order descending)" },
	{ collection: "pi_tasks", usedBy: "scanRecords (order descending)" },
	{ collection: "pi_submissions", usedBy: "scanRecords (order descending)" }
];

/** Every index has the same shape: `__name__`, descending. */
export const INDEX_FIELDS = [{ fieldPath: "__name__", order: "DESCENDING" }];

/** The database an agent's name makes (`agent-<name>`). */
export function databaseIdFor(agentName: string): string {
	return `${DATABASE_PREFIX}${agentName}`;
}

/**
 * Why a database name cannot be used, or `null` when it can.
 *
 * Firestore's rule (documented under "Database ID"): starts with a lowercase
 * letter, lowercase letters, digits and hyphens only, ends with a letter or
 * digit, 4 to 63 characters. `(default)` is the project's own database and is
 * never an agent's. Names starting `goog` are reserved by Google.
 *
 * `databaseIdFor` puts `agent-` in front, so the rule lands on the agent's name:
 * it may start with a digit or read `goog…` (the prefix does), it may not end
 * with a hyphen, and it is at most `MAX_AGENT_NAME` (57) characters.
 */
export function databaseIdError(database: string): string | null {
	if (typeof database !== "string" || database === "") return "the database name is empty.";
	if (database === "(default)") return "`(default)` is not an agent's own database — an agent uses `agent-<name>`.";
	if (database.length < 4) return `it must be at least 4 characters starting with a lowercase letter (currently ${database.length}).`;
	if (database.length > MAX_DATABASE_ID) {
		return `it must be at most ${MAX_DATABASE_ID} characters (currently ${database.length}) — an agent name of at most ${MAX_AGENT_NAME}.`;
	}
	if (!/^[a-z]/.test(database)) return "it must start with a lowercase letter.";
	if (!/^[a-z0-9-]+$/.test(database)) return "only lowercase letters, digits and hyphens (-) are allowed.";
	if (!/[a-z0-9]$/.test(database)) return "it must end with a lowercase letter or digit.";
	if (database.startsWith("goog")) return "names starting with `goog` are reserved by Google.";
	return null;
}

/** One Admin REST response: a failed call is reported, not thrown — 404 and 409 are normal flows. */
interface RestResponse {
	status: number;
	body: Record<string, unknown>;
}

/** One authenticated call. */
async function fetchJson(input: {
	method: string;
	url: string;
	token: string;
	body?: unknown;
}): Promise<RestResponse> {
	const response = await fetch(input.url, {
		method: input.method,
		headers: {
			Authorization: `Bearer ${input.token}`,
			...(input.body === undefined ? {} : { "Content-Type": "application/json" })
		},
		body: input.body === undefined ? undefined : JSON.stringify(input.body)
	});
	const text = await response.text();
	let parsed: Record<string, unknown> = {};
	if (text !== "") {
		try {
			parsed = JSON.parse(text) as Record<string, unknown>;
		} catch {
			parsed = { message: text.slice(0, 200) };
		}
	}
	return { status: response.status, body: parsed };
}

/** A failed response as one line. */
function reasonOf(response: RestResponse): string {
	const error = response.body.error;
	const message =
		typeof error === "object" && error !== null && typeof (error as { message?: unknown }).message === "string"
			? (error as { message: string }).message
			: typeof response.body.message === "string"
				? response.body.message
				: "";
	return message === "" ? `HTTP ${response.status}` : `HTTP ${response.status} — ${message}`;
}

/** One index list/create URL. */
export function indexesUrl(input: {
	project: string;
	collection: string;
	database?: string;
	base?: string;
	admin?: string;
}): string {
	const base = input.base ?? input.admin ?? FIRESTORE_ADMIN;
	return `${base}/projects/${input.project}/databases/${input.database ?? "(default)"}/collectionGroups/${input.collection}/indexes`;
}

/** Whether `index` is the `__name__ DESCENDING` index this tool makes. */
export function isDescendingNameIndex(index: unknown): boolean {
	if (index === null || typeof index !== "object") return false;
	const record = index as Record<string, unknown>;
	if (record.queryScope !== "COLLECTION") return false;
	const fields = record.fields;
	if (!Array.isArray(fields) || fields.length !== 1) return false;
	const field = fields[0] as Record<string, unknown> | null | undefined;
	return field?.fieldPath === "__name__" && String(field?.order ?? "").toUpperCase() === "DESCENDING";
}

/**
 * Whether `index` belongs to `collection`: the list endpoint answers with
 * indexes of other collections in the same database too (seen against the real
 * service), so the name is what tells them apart.
 */
export function isCollectionIndex(index: unknown, collection: string): boolean {
	const name = (index as { name?: unknown } | null)?.name;
	return typeof name === "string" && name.includes(`/collectionGroups/${collection}/`);
}

/** What one index pass did. */
export interface IndexResult {
	created: string[];
	kept: string[];
	failed: { collection: string; reason: string }[];
	pending: string[];
}

const CREATE_INDEX_BODY = { queryScope: "COLLECTION", fields: INDEX_FIELDS };

/**
 * Make the descending indexes this agent's database needs: skip what is there
 * (a 409 `ALREADY_EXISTS` counts as there), wait for what was just made to be
 * `READY` (up to `waitMs`), and report rather than throw, so the caller decides
 * what to say.
 *
 * `waitMs: 0` only sends the create requests and returns at once: the caller
 * has other work to do while the indexes build and comes back to them later
 * with `collections: pending` and `waitForReady: true`, which waits for an
 * index that is there but not `READY` instead of counting it as present.
 */
export async function ensureIndexes(input: {
	project: string;
	database: string;
	token: string;
	collections?: readonly string[];
	/** Wait for an index that is already there but not `READY` (a later pass over `pending`). */
	waitForReady?: boolean;
	base?: string;
	log?: (line: string) => void;
	request?: (input: { method: string; url: string; token: string; body?: unknown }) => Promise<RestResponse>;
	sleep?: (ms: number) => Promise<void>;
	waitMs?: number;
	intervalMs?: number;
}): Promise<IndexResult> {
	const request = input.request ?? fetchJson;
	const log = input.log ?? (() => undefined);
	const sleep = input.sleep ?? ((ms: number) => new Promise<void>((settle) => setTimeout(settle, ms)));
	const waitMs = input.waitMs ?? INDEX_WAIT_MS;
	const intervalMs = input.intervalMs ?? INDEX_POLL_MS;
	const collections = input.collections ?? FIRESTORE_INDEXES.map((entry) => entry.collection);
	const base = input.base ?? FIRESTORE_ADMIN;
	const urlOf = (collection: string): string =>
		indexesUrl({ project: input.project, collection, database: input.database, base });

	const created: string[] = [];
	const kept: string[] = [];
	const failed: { collection: string; reason: string }[] = [];
	/** Indexes that are not `READY` yet — what the wait below looks at. */
	const pending = new Set<string>();

	for (const collection of collections) {
		const url = urlOf(collection);
		const listed = await request({ method: "GET", url, token: input.token });
		if (listed.status !== 200) {
			failed.push({ collection, reason: reasonOf(listed) });
			log(`  - ${collection}: could not read the list (${reasonOf(listed)})`);
			continue;
		}
		const indexes = (Array.isArray(listed.body.indexes) ? listed.body.indexes : []).filter((index) =>
			isCollectionIndex(index, collection)
		);
		const present = indexes.find((index) => isDescendingNameIndex(index)) as { state?: unknown } | undefined;
		if (present !== undefined) {
			if (input.waitForReady !== true || present.state === "READY") {
				kept.push(collection);
				continue;
			}
			// Asked for earlier (by a pass that did not wait) and still building.
			pending.add(collection);
			log(`  - ${collection}: there, not READY yet — waiting`);
			continue;
		}

		const post = await request({ method: "POST", url, token: input.token, body: CREATE_INDEX_BODY });
		if (post.status === 409) {
			kept.push(collection);
			continue;
		}
		if (post.status < 200 || post.status > 299) {
			failed.push({ collection, reason: reasonOf(post) });
			log(`  - ${collection}: could not create it (${reasonOf(post)})`);
			continue;
		}
		created.push(collection);
		pending.add(collection);
		log(`  - ${collection}: created${waitMs === 0 ? "" : " — waiting for READY"}`);
	}

	if (pending.size > 0 && waitMs > 0) {
		const deadline = Date.now() + waitMs;
		// Look before sleeping: a later pass over `pending` usually finds them READY
		// already, and sleeping a full interval to learn that is pure delay.
		while (pending.size > 0 && Date.now() < deadline) {
			for (const collection of [...pending]) {
				const listed = await request({ method: "GET", url: urlOf(collection), token: input.token });
				const index = (Array.isArray(listed.body.indexes) ? listed.body.indexes : [])
					.filter((item) => isCollectionIndex(item, collection))
					.find((item) => isDescendingNameIndex(item)) as { state?: unknown } | undefined;
				if (index?.state === "READY") {
					pending.delete(collection);
					log(`  - ${collection}: READY`);
				}
			}
			if (pending.size === 0) break;
			await sleep(intervalMs);
		}
	}

	return { created, kept, failed, pending: [...pending] };
}

/** What deleting a database did. */
export interface DeleteDatabaseResult {
	deleted: boolean;
	missing: boolean;
	operation?: string;
	pending: boolean;
}

/** Firestore refused the database name or the deletion. */
export class FirestoreDatabaseError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

/** The reason a finished Operation carries, or `""`. */
function operationError(operation: Record<string, unknown> | undefined): string {
	const error = operation?.error;
	if (error === undefined || error === null) return "";
	const message = typeof error === "object" ? (error as { message?: unknown }).message : error;
	return typeof message === "string" && message !== "" ? message : "unknown error";
}

/**
 * Delete one agent's database and wait for it (up to `waitMs`). A database
 * that is already gone is a success — `missing` says the server said 404. The
 * name rule is checked first, so `(default)` can never be deleted from here.
 */
export async function deleteDatabase(input: {
	project: string;
	database: string;
	token: string;
	base?: string;
	request?: (input: { method: string; url: string; token: string; body?: unknown }) => Promise<RestResponse>;
	sleep?: (ms: number) => Promise<void>;
	waitMs?: number;
	intervalMs?: number;
	log?: (line: string) => void;
}): Promise<DeleteDatabaseResult> {
	const problem = databaseIdError(input.database);
	if (problem !== null) {
		throw new FirestoreDatabaseError(
			0,
			`Invalid database name: ${JSON.stringify(input.database)} — ${problem}`
		);
	}
	const request = input.request ?? fetchJson;
	const sleep = input.sleep ?? ((ms: number) => new Promise<void>((settle) => setTimeout(settle, ms)));
	const log = input.log ?? (() => undefined);
	const base = input.base ?? FIRESTORE_ADMIN;
	const url = `${base}/projects/${input.project}/databases/${input.database}`;

	const deleted = await request({ method: "DELETE", url, token: input.token });
	if (deleted.status === 404) {
		log(`  - ${input.database}: not found — skipped`);
		return { deleted: false, missing: true, pending: false };
	}
	if (deleted.status < 200 || deleted.status > 299) {
		throw new FirestoreDatabaseError(
			deleted.status,
			`Could not delete database ${input.database}: ${reasonOf(deleted)}`
		);
	}

	let operation = deleted.body;
	const name = typeof operation.name === "string" ? operation.name : "";
	const deadline = Date.now() + (input.waitMs ?? DELETE_WAIT_MS);
	while (operation.done !== true && name !== "" && Date.now() < deadline) {
		await sleep(input.intervalMs ?? DELETE_POLL_MS);
		const polled = await request({ method: "GET", url: `${base}/${name}`, token: input.token });
		if (polled.status < 200 || polled.status > 299) {
			throw new FirestoreDatabaseError(
				polled.status,
				`Could not read the deletion state of database ${input.database}: ${reasonOf(polled)}`
			);
		}
		operation = polled.body;
	}

	const failure = operationError(operation);
	if (failure !== "") {
		throw new FirestoreDatabaseError(500, `Could not delete database ${input.database}: ${failure}`);
	}
	if (operation.done === true) {
		log(`  - ${input.database}: deleted`);
		return { deleted: true, missing: false, operation: name === "" ? undefined : name, pending: false };
	}
	log(`  - ${input.database}: deleting (did not wait for it to finish)`);
	return { deleted: true, missing: false, operation: name === "" ? undefined : name, pending: true };
}
