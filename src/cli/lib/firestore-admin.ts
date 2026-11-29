/**
 * One agent's Firestore database, as the CLI makes and removes it: the name
 * rule (`<이름>-db`), the `__name__` descending indexes the Firestore storage
 * reads with, and deleting the whole database.
 *
 * An agent owns a database, so removing the agent removes documents and
 * indexes in one operation, and nothing of another agent's database — or the
 * project's `(default)` — is touched. Only the Admin REST API is used: no
 * package, no client library.
 */

/** The Firestore Admin v1 REST root. */
export const FIRESTORE_ADMIN = "https://firestore.googleapis.com/v1";

/** What an agent's database is called: its name plus this. */
export const DATABASE_SUFFIX = "-db";

/** How long deleting a database is waited for, and how often it is checked. */
export const DELETE_WAIT_MS = 10 * 60 * 1000;
export const DELETE_POLL_MS = 3000;

/** How long a new index is waited for, and how often it is checked. */
export const INDEX_WAIT_MS = 10 * 60 * 1000;
export const INDEX_POLL_MS = 10 * 1000;

/**
 * The collections read newest-first, so each needs a `__name__ DESCENDING`
 * index: `src/runtimes/firestore.ts` reads the first three that way, and pi's
 * storage contract scans the last three newest-first too.
 */
export const FIRESTORE_INDEXES = [
	{ collection: "documents", usedBy: "findDocument · findLatestRevision(최신 리비전)" },
	{ collection: "convHeads", usedBy: "findLatestHeadMarker(마지막 head)" },
	{ collection: "entries", usedBy: "entrySegment(order 내림차순) — 최신 답 읽기" },
	{ collection: "conversations", usedBy: "scanRecords(order 내림차순)" },
	{ collection: "tasks", usedBy: "scanRecords(order 내림차순)" },
	{ collection: "submissions", usedBy: "scanRecords(order 내림차순)" }
];

/** Every index has the same shape: `__name__`, descending. */
export const INDEX_FIELDS = [{ fieldPath: "__name__", order: "DESCENDING" }];

/** The database an agent's name makes. */
export function databaseIdFor(agentName: string): string {
	return `${agentName}${DATABASE_SUFFIX}`;
}

/**
 * Why a database name cannot be used, or `null` when it can.
 *
 * Firestore's rule (documented under "Database ID"): starts with a lowercase
 * letter, lowercase letters, digits and hyphens only, ends with a letter or
 * digit, 4 to 63 characters. `(default)` is the project's own database and is
 * never an agent's. Names starting `goog` are reserved by Google.
 */
export function databaseIdError(database: string): string | null {
	if (typeof database !== "string" || database === "") return "데이터베이스 이름이 비어 있습니다.";
	if (database === "(default)") return "`(default)` 는 에이전트 전용 데이터베이스가 아닙니다 — 에이전트는 `<이름>-db` 를 씁니다.";
	if (database.length < 4) return `영문 소문자로 시작하는 4자 이상이어야 합니다 (지금 ${database.length}자).`;
	if (database.length > 63) return `63자 이하여야 합니다 (지금 ${database.length}자).`;
	if (!/^[a-z]/.test(database)) return "영문 소문자로 시작해야 합니다.";
	if (!/^[a-z0-9-]+$/.test(database)) return "영문 소문자·숫자·하이픈(-)만 쓸 수 있습니다.";
	if (!/[a-z0-9]$/.test(database)) return "영문 소문자나 숫자로 끝나야 합니다.";
	if (database.startsWith("goog")) return "`goog` 로 시작하는 이름은 Google 예약 접두사라 쓸 수 없습니다.";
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
 */
export async function ensureIndexes(input: {
	project: string;
	database: string;
	token: string;
	collections?: readonly string[];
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

	for (const collection of collections) {
		const url = urlOf(collection);
		const listed = await request({ method: "GET", url, token: input.token });
		if (listed.status !== 200) {
			failed.push({ collection, reason: reasonOf(listed) });
			log(`  - ${collection}: 목록을 읽지 못했습니다 (${reasonOf(listed)})`);
			continue;
		}
		const indexes = (Array.isArray(listed.body.indexes) ? listed.body.indexes : []).filter((index) =>
			isCollectionIndex(index, collection)
		);
		if (indexes.some((index) => isDescendingNameIndex(index))) {
			kept.push(collection);
			continue;
		}

		const post = await request({ method: "POST", url, token: input.token, body: CREATE_INDEX_BODY });
		if (post.status === 409) {
			kept.push(collection);
			continue;
		}
		if (post.status < 200 || post.status > 299) {
			failed.push({ collection, reason: reasonOf(post) });
			log(`  - ${collection}: 만들지 못했습니다 (${reasonOf(post)})`);
			continue;
		}
		created.push(collection);
		log(`  - ${collection}: 만들었습니다 — READY 를 기다립니다`);
	}

	const pending = new Set(created);
	if (pending.size > 0) {
		const deadline = Date.now() + waitMs;
		while (pending.size > 0 && Date.now() < deadline) {
			await sleep(intervalMs);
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
	return typeof message === "string" && message !== "" ? message : "알 수 없는 오류";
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
			`데이터베이스 이름이 올바르지 않습니다: ${JSON.stringify(input.database)} — ${problem}`
		);
	}
	const request = input.request ?? fetchJson;
	const sleep = input.sleep ?? ((ms: number) => new Promise<void>((settle) => setTimeout(settle, ms)));
	const log = input.log ?? (() => undefined);
	const base = input.base ?? FIRESTORE_ADMIN;
	const url = `${base}/projects/${input.project}/databases/${input.database}`;

	const deleted = await request({ method: "DELETE", url, token: input.token });
	if (deleted.status === 404) {
		log(`  - ${input.database}: 없습니다 — 건너뜀`);
		return { deleted: false, missing: true, pending: false };
	}
	if (deleted.status < 200 || deleted.status > 299) {
		throw new FirestoreDatabaseError(
			deleted.status,
			`데이터베이스 ${input.database} 를 지우지 못했습니다: ${reasonOf(deleted)}`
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
				`데이터베이스 ${input.database} 삭제 상태를 읽지 못했습니다: ${reasonOf(polled)}`
			);
		}
		operation = polled.body;
	}

	const failure = operationError(operation);
	if (failure !== "") {
		throw new FirestoreDatabaseError(500, `데이터베이스 ${input.database} 를 지우지 못했습니다: ${failure}`);
	}
	if (operation.done === true) {
		log(`  - ${input.database}: 지웠습니다`);
		return { deleted: true, missing: false, operation: name === "" ? undefined : name, pending: false };
	}
	log(`  - ${input.database}: 지우는 중입니다 (끝나기를 기다리지 못했습니다)`);
	return { deleted: true, missing: false, operation: name === "" ? undefined : name, pending: true };
}
