/**
 * Firestore 스토리지 어댑터: Cloud Run 처럼 디스크가 없는 런타임에서도 pi 의
 * 대화·태스크·문서를 잃지 않게, 같은 `Storage` 계약을 Firestore 위에 구현한다.
 * SQLite 어댑터가 테이블에 두는 것을 여기서는 문서로 둔다.
 *
 * Firestore REST API v1 만 쓴다 — 새 런타임 의존성은 없다. 인증은 Cloud Run
 * 메타데이터 서버의 서비스 계정 토큰이 기본이고, 로컬 시험을 위해
 * `GOOGLE_ACCESS_TOKEN`, 서비스계정 키 파일(`GOOGLE_APPLICATION_CREDENTIALS`),
 * 에뮬레이터·목 서버(`FIRESTORE_EMULATOR_HOST`·`FIRESTORE_BASE_URL`)를 받는다.
 *
 * 에이전트 하나가 데이터베이스 하나를 갖는다(`agent-<이름>`, `FIRESTORE_DATABASE`).
 * 에이전트끼리 섞이지 않는 것은 컬렉션 접두사가 아니라 데이터베이스 자체로 보장한다.
 *
 * 그 데이터베이스의 루트에서 주인이 둘이다. pi 의 것은 모두 `pi_` 접두사를 달고,
 * 이 에이전트 자신의 것(`aguiThreads`, `mcpServers`, `extensions`)은 접두사 없이 둔다 —
 * SQLite 쪽(`agent.sqlite` 의 `pi_*` 테이블과 `agui_threads`·`mcp_servers`)과 같은
 * 자리다. 그래서 한 데이터베이스 어디를 봐도 그 문서의 주인이 이름으로 드러난다.
 *
 * ## 문서 배치 (데이터베이스 루트 기준)
 *
 *   mcpServers/{id}                       MCP 서버
 *   aguiThreads/{threadId}                AG-UI 스레드: conversationId·state·title (SQLite 의 agui_threads 한 줄)
 *   extensions/{name}                     패키지 확장 스위치
 *   settings/providers                    프로바이더 설정·API 키·기본 모델 (SQLite 의 agent_settings 한 줄)
 *
 * id 는 16자리 0 패딩 문자열로 적는다. Firestore 는 문서 id 로 정렬하므로
 * 패딩이 있으면 사전순이 곧 숫자순이고, 한 대화의 엔트리를 id 범위로 잘라
 * 읽을 때 필드 조건이 붙지 않아 복합 인덱스가 필요 없다. 거르는 조건(소유자·상태
 * 등)은 필드가 아니라 읽은 뒤 코드에서 거른다.
 *
 * 다만 id 내림차순(`__name__ DESCENDING`) 질의는 컬렉션마다 복합 인덱스를 요구한다.
 * 배포 CLI 가 그 인덱스를 만든다 — `src/cli/lib/firestore-admin.ts` 의
 * `FIRESTORE_INDEXES`. 어댑터 자신은 인덱스를 만들지 않는다.
 */
import { Buffer } from "node:buffer";
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import { apply, type Op } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import { StorageRequestError } from "@earendil-works/pi-durable";
import { EMPTY_SETTINGS, normalizeSettings, type AgentSettings, type SettingsStore } from "../agent/settings.ts";
import type {
	CommitResult,
	ConversationId,
	ConversationQuery,
	ConversationRecord,
	Cursor,
	DocumentAddress,
	DocumentCreate,
	DocumentId,
	DocumentPoint,
	DocumentQuery,
	DocumentRecord,
	EntryId,
	EntryQuery,
	EntryRecord,
	Id,
	Page,
	ScanOrder,
	Seq,
	Storage,
	StorageWrite,
	StoredDocument,
	SubmissionId,
	SubmissionQuery,
	SubmissionRecord,
	TaskId,
	TaskQuery,
	TaskRecord
} from "@earendil-works/pi-durable";
import type { AgentThreads } from "../agent/core.ts";
import {
	extensionConfigText,
	parseExtensionConfig,
	type ExtensionRow,
	type ExtensionStore
} from "../agent/extensions.ts";
import type { McpRow, McpStore } from "../agent/mcp.ts";

/* ── 이름 ──────────────────────────────────────────────────────────────── */

/** id 를 문서 id 로 적을 때의 자릿수. 이 폭에서 사전순이 숫자순과 같다. */
const ID_DIGITS = 16;
/** 패딩한 id 의 최댓값 — 범위 질의의 끝으로 쓴다. */
const MAX_PADDED = "9".repeat(ID_DIGITS);
/** 한 commit 에 담을 Firestore 쓰기 수(상한 500). */
const MAX_WRITES = 450;
/** 메타 문서가 없는 새 저장소의 시작값 — SQLite 어댑터와 같다. */
const NEW_NEXT_ID = 2;
const NEW_NEXT_SEQ = 1;

/**
 * pi 의 루트 컬렉션. 모두 `pi_` 접두사를 달아, 한 데이터베이스 안에서 이
 * 에이전트 자신의 컬렉션(`aguiThreads`·`mcpServers`)과 이름으로 갈린다.
 * SQLite 쪽 `pi_*` 테이블 접두사와 같은 자리이고, 인덱스(`FIRESTORE_INDEXES`)도
 * 이 이름들로 만든다.
 */
const pi = {
	meta: "pi_meta",
	ids: "pi_ids",
	conversations: "pi_conversations",
	entries: "pi_entries",
	entryIds: "pi_entryIds",
	convHeads: "pi_convHeads",
	tasks: "pi_tasks",
	submissions: "pi_submissions",
	submissionRequests: "pi_submissionRequests",
	documents: "pi_documents",
	documentIds: "pi_documentIds"
} as const;

/** `value` 를 16자리 0 패딩 문자열로. */
function padId(value: number): string {
	return String(Math.max(0, Math.trunc(value))).padStart(ID_DIGITS, "0");
}

/** 패딩한 id 를 숫자로. */
function idNumber(text: string): number {
	return Number(text);
}

/**
 * 임의의 문자열을 Firestore 문서 id 의 한 조각으로: 안전하지 않은 바이트를
 * `%XX` 로 바꾼다. 문서 id 는 `/` 를 가질 수 없고 `.`·`..` 는 예약이다.
 */
function keyOf(text: string): string {
	let out = "";
	for (const byte of new TextEncoder().encode(text)) {
		const safe =
			(byte >= 0x30 && byte <= 0x39) ||
			(byte >= 0x41 && byte <= 0x5a) ||
			(byte >= 0x61 && byte <= 0x7a) ||
			byte === 0x2d ||
			byte === 0x5f;
		out += safe ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
	}
	return out === "" ? "_" : out;
}

/** 문서 scope 를 배치 키 한 조각으로. */
function scopeKey(scope: DocumentRecord["scope"]): string {
	switch (scope.kind) {
		case "session":
			return "session";
		case "conversation":
			return `c${Number(scope.conversationId)}`;
		case "task":
			return `t${Number(scope.taskId)}`;
	}
}

/** 문서 address 하나의 접두사: 같은 address 의 화신들이 이 접두사를 공유한다. */
function addressPrefix(record: { kind: string; scope: DocumentRecord["scope"]; key?: string }): string {
	return `${scopeKey(record.scope)}~${keyOf(record.kind)}~${record.key === undefined ? "0" : "1"}~${keyOf(record.key ?? "")}~`;
}

/** 문서 하나의 배치 문서 id: address 접두사 + 패딩한 문서 id. */
function documentDocId(record: DocumentRecord): string {
	return `${addressPrefix(record)}${padId(Number(record.id))}`;
}

/** address 의 모든 화신을 훑는 범위. */
function addressRange(record: { kind: string; scope: DocumentRecord["scope"]; key?: string }): Range {
	const prefix = `${pi.documents}/${addressPrefix(record)}`;
	return { lower: `${prefix}${padId(0)}`, upper: `${prefix}${MAX_PADDED}` };
}

/** scope 하나의 모든 문서를 훑는 범위. */
function scopeRange(scope: DocumentRecord["scope"]): Range {
	const prefix = `${pi.documents}/${scopeKey(scope)}~`;
	return { lower: prefix, upper: `${prefix}\u007f` };
}

/** 문서의 scope·kind·key 로 만드는 address 키 — 살아 있는 화신을 세는 데 쓴다. */
function addressKeyOf(record: { kind: string; scope: DocumentRecord["scope"]; key?: string }): string {
	return `${scopeKey(record.scope)}|${record.kind}|${record.key ?? ""}`;
}

/** 이 문서가 그 시점에 살아 있는지. */
function aliveAt(record: DocumentRecord, at: DocumentPoint): boolean {
	if (at === "current") return record.retiredAt === undefined;
	return record.createdAt <= at && (record.retiredAt === undefined || at < record.retiredAt);
}

/** 대화 문서라도 `history: "latest"` 면 현재 상태만 남긴다. */
function isCurrentOnly(record: DocumentRecord): boolean {
	return record.scope.kind !== "conversation" || record.history === "latest";
}

/** 숫자를 그대로 브랜드 타입으로. */
function asId<I extends Id<string>>(value: number): I {
	return value as unknown as I;
}

function asSeq(value: number): Seq {
	return value as unknown as Seq;
}

/** 상대 문서 경로의 범위(양끝 포함). */
interface Range {
	lower: string;
	upper: string;
}

/** 레코드 collection 의 id 범위. */
function idRange(collection: string, lower: number, upper: number): Range {
	return {
		lower: `${collection}/${padId(lower)}`,
		upper: `${collection}/${padId(Math.min(upper, Number(MAX_PADDED)))}`
	};
}

/** 대화 하나의 엔트리를 훑는 범위. */
function entryRange(conversationId: number, lower: number, upper: number): Range {
	const prefix = `${pi.entries}/${padId(conversationId)}~`;
	return {
		lower: `${prefix}${padId(lower)}`,
		upper: `${prefix}${padId(Math.min(upper, Number(MAX_PADDED)))}`
	};
}

/** 정렬 방향과 커서를 푼다: 커서는 만든 방향을 계속 쓰고, 다른 방향을 물으면 거절한다. */
function scanStart(
	requested: ScanOrder | undefined,
	cursor: Cursor | undefined,
	fallback: ScanOrder
): { order: ScanOrder; after?: number } {
	if (requested !== undefined && requested !== "ascending" && requested !== "descending") {
		throw new StorageRequestError(`Invalid scan order: ${String(requested)}`);
	}
	if (cursor === undefined) return requested === undefined ? { order: fallback } : { order: requested };
	const after = cursor.after;
	if (typeof after !== "number" || !Number.isSafeInteger(after)) throw new StorageRequestError("Invalid storage cursor");
	const stored = cursor.order;
	if (stored !== undefined && stored !== "ascending" && stored !== "descending") {
		throw new StorageRequestError("Invalid storage cursor");
	}
	const order = (stored ?? fallback) as ScanOrder;
	if (requested !== undefined && requested !== order) {
		throw new StorageRequestError(`The cursor continues a ${order} scan; the query asks for ${requested}`);
	}
	return { order, after };
}

/** 한 페이지와, 더 있으면 이어 읽을 커서. */
function page<T extends { readonly id: unknown }>(values: readonly T[], limit: number, order: ScanOrder): Page<T, Cursor> {
	const items = values.slice(0, limit);
	if (values.length <= limit) return { items };
	return { items, next: { after: Number(items.at(-1)?.id ?? 0), order } };
}

/* ── Firestore 값 ──────────────────────────────────────────────────────── */

type FsValue =
	| { stringValue: string }
	| { integerValue: string }
	| { doubleValue: number }
	| { booleanValue: boolean }
	| { nullValue: "NULL_VALUE" }
	| { mapValue: { fields: FsFields } }
	| { arrayValue: { values?: FsValue[] } };

type FsFields = Record<string, FsValue>;

/** JS 값을 Firestore `Value` 로. */
function encodeValue(value: unknown): FsValue {
	if (value === null || value === undefined) return { nullValue: "NULL_VALUE" };
	if (typeof value === "string") return { stringValue: value };
	if (typeof value === "boolean") return { booleanValue: value };
	if (typeof value === "number") {
		return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
	}
	if (Array.isArray(value)) return { arrayValue: value.length === 0 ? {} : { values: value.map(encodeValue) } };
	const fields: FsFields = {};
	for (const [key, item] of Object.entries(value as Record<string, unknown>)) fields[key] = encodeValue(item);
	return { mapValue: { fields } };
}

/** 평평한 필드 하나하나를 Firestore `Value` 로. */
function encodeFields(fields: Record<string, unknown>): FsFields {
	const out: FsFields = {};
	for (const [key, value] of Object.entries(fields)) out[key] = encodeValue(value);
	return out;
}

/** Firestore `Value` 를 JS 값으로. */
function decodeValue(value: FsValue): unknown {
	if ("stringValue" in value) return value.stringValue;
	if ("integerValue" in value) return Number(value.integerValue);
	if ("doubleValue" in value) return value.doubleValue;
	if ("booleanValue" in value) return value.booleanValue;
	if ("nullValue" in value) return null;
	if ("arrayValue" in value) return (value.arrayValue.values ?? []).map(decodeValue);
	if ("mapValue" in value) return decodeFields(value.mapValue.fields ?? {});
	return undefined;
}

function decodeFields(fields: FsFields): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(fields)) out[key] = decodeValue(value);
	return out;
}

/** Firestore 문서 하나. */
interface FsDocument {
	readonly id: string;
	readonly name?: string;
	readonly fields: Record<string, unknown>;
	/** 낙관적 잠금에 쓰는 서버 쪽 갱신 시각. */
	readonly updateTime?: string;
}

/** 서버가 돌려주는 문서 그대로. */
interface RawDocument {
	readonly name?: string;
	readonly fields?: FsFields;
	readonly updateTime?: string;
}

type FsPrecondition = { exists?: boolean; updateTime?: string };

type FsWrite =
	| {
			update: { name: string; fields: FsFields };
			/** 이 write 가 바꿀 필드 — `Write` 의 `updateMask`(update 옆)다. */
			updateMask?: { fieldPaths: string[] };
			currentDocument?: FsPrecondition;
	  }
	| { delete: string };

/* ── 접속 ──────────────────────────────────────────────────────────────── */

export interface FirestoreOptions {
	projectId: string;
	/** 에이전트 전용 데이터베이스 — `FIRESTORE_DATABASE`(`agent-<이름>`). 없으면 `(default)`. */
	databaseId?: string;
	/** 에뮬레이터·목 서버(`http://127.0.0.1:9000/v1`). 있으면 인증을 보내지 않는다. */
	baseUrl?: string;
	/** 이미 얻은 접근 토큰. 있으면 메타데이터 서버를 부르지 않는다. */
	accessToken?: string;
}

/** Firestore 가 거절한 이유. `status` 는 HTTP 상태 코드다. */
export class FirestoreError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

const sleep = (ms: number): Promise<void> => new Promise((settle) => setTimeout(settle, ms));

/** 다시 해 볼 만한 응답인지. */
function transient(status: number): boolean {
	return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/** `documents:runQuery` 한 번의 조건. */
interface QuerySpec {
	/** 컬렉션 경로 (예: `pi_entries`, `pi_documents/abc/revisions`). */
	collection: string;
	descending: boolean;
	/** 양끝을 포함하는 상대 문서 경로 범위. */
	lower?: string;
	upper?: string;
	limit: number;
	/** 내려받을 필드. 없으면 모든 필드 — 상태처럼 큰 필드는 빼고 읽는다. */
	fields?: readonly string[];
}

/** Firestore REST v1 클라이언트 하나. */
export class FirestoreClient {
	readonly projectId: string;
	readonly databaseId: string;
	private readonly base: string;
	private readonly documents: string;
	/** `none`: 인증 없이(에뮬레이터), `given`/`auto`: 주어진 토큰 · 환경에서 찾기. */
	private readonly auth: "none" | "given" | "auto";
	private readonly given?: string;
	private token?: { value: string; expires: number };

	constructor(options: FirestoreOptions) {
		this.projectId = options.projectId;
		this.databaseId = options.databaseId ?? "(default)";
		this.base = options.baseUrl ?? "https://firestore.googleapis.com/v1";
		this.documents = `projects/${this.projectId}/databases/${this.databaseId}/documents`;
		this.auth = options.baseUrl !== undefined ? (options.accessToken === undefined ? "none" : "given") : "auto";
		this.given = options.accessToken;
	}

	/** 상대 경로 하나를 완전한 문서 이름으로(보내는 이름 그대로). */
	full(relative: string): string {
		return `${this.documents}/${relative}`;
	}

	/**
	 * 완전한 문서 이름을 요청 경로로. 문서 id 에 들어갈 수 있는 `%` 가 URL 의
	 * 퍼센트 이스케이프로 잘못 읽히지 않도록 조각마다 인코딩한다.
	 */
	private href(name: string): string {
		return `/${name
			.split("/")
			.map((segment) => encodeURIComponent(segment))
			.join("/")}`;
	}

	/** collection 하나를 문서 id 순으로 질의한다. 오름차순은 기본 인덱스로 되고, 내림차순은 `__name__ DESCENDING` 복합 인덱스가 필요하다. */
	async query(spec: QuerySpec): Promise<FsDocument[]> {
		const segments = spec.collection.split("/");
		const collectionId = segments.pop() ?? "";
		// 부모가 없으면 컬렉션이 DB 루트 바로 아래다 — 질의 주소는 `documents` 뿌리에 붙는다.
		const parent = segments.join("/");
		const start = spec.descending ? spec.upper : spec.lower;
		const end = spec.descending ? spec.lower : spec.upper;
		const structuredQuery: Record<string, unknown> = {
			from: [{ collectionId, allDescendants: false }],
			orderBy: [{ field: { fieldPath: "__name__" }, direction: spec.descending ? "DESCENDING" : "ASCENDING" }],
			limit: spec.limit
		};
		if (start !== undefined) structuredQuery.startAt = { values: [{ referenceValue: this.full(start) }], before: true };
		if (end !== undefined) structuredQuery.endAt = { values: [{ referenceValue: this.full(end) }], before: false };
		if (spec.fields !== undefined) structuredQuery.select = { fields: spec.fields.map((fieldPath) => ({ fieldPath })) };
		const rows = await this.call<{ document?: RawDocument }>(`${this.href(parent === "" ? this.documents : `${this.documents}/${parent}`)}:runQuery`, {
			method: "POST",
			body: JSON.stringify({ structuredQuery })
		});
		const documents: FsDocument[] = [];
		for (const row of rows) {
			if (row.document !== undefined) documents.push(this.decoded(row.document));
		}
		return documents;
	}

	/** 문서 하나. `fields` 를 주면 그 필드만 받는다(`mask.fieldPaths`). 없으면 `undefined`. */
	async get(relative: string, fields?: readonly string[]): Promise<FsDocument | undefined> {
		const mask =
			fields === undefined
				? ""
				: `?${fields.map((fieldPath) => `mask.fieldPaths=${encodeURIComponent(fieldPath)}`).join("&")}`;
		try {
			const rows = await this.call<RawDocument>(this.href(this.full(relative)) + mask, { method: "GET" });
			const document = rows[0];
			return document === undefined ? undefined : this.decoded(document);
		} catch (error) {
			if (error instanceof FirestoreError && error.status === 404) return undefined;
			throw error;
		}
	}

	/** 여러 문서를 한 번에. 없는 경로는 결과에 없다. `fields` 를 주면 그 필드만 받는다. */
	async getMany(relatives: readonly string[], fields?: readonly string[]): Promise<Map<string, FsDocument>> {
		const found = new Map<string, FsDocument>();
		if (relatives.length === 0) return found;
		for (let start = 0; start < relatives.length; start += 300) {
			const chunk = relatives.slice(start, start + 300);
			const rows = await this.call<{ found?: RawDocument; missing?: string }>(`${this.href(this.documents)}:batchGet`, {
				method: "POST",
				body: JSON.stringify({
					documents: chunk.map((relative) => this.full(relative)),
					...(fields === undefined ? {} : { mask: { fieldPaths: [...fields] } })
				})
			});
			for (const row of rows) {
				if (row.found === undefined) continue;
				const document = this.decoded(row.found);
				const prefix = `${this.documents}/`;
				if (document.name === undefined || !document.name.startsWith(prefix)) continue;
				found.set(document.name.slice(prefix.length), document);
			}
		}
		return found;
	}

	/** 문서들을 한 commit 으로 쓴다. 원자적이며, 선조건이 깨지면 `409` 로 거절된다. */
	async commit(writes: readonly FsWrite[]): Promise<void> {
		if (writes.length === 0) return;
		await this.call(`${this.href(this.documents)}:commit`, { method: "POST", body: JSON.stringify({ writes }) });
	}

	/** 문서 하나를 쓴다(있으면 덮어쓴다). */
	fieldsOf(relative: string, fields: Record<string, unknown>): FsWrite {
		return { update: { name: this.full(relative), fields: encodeFields(fields) } };
	}

	/**
	 * 문서의 `fields` 만 쓴다(`updateMask`): 다른 필드는 그대로 둔다. 문서가 없으면
	 * 그 필드만 가진 문서를 만든다.
	 */
	patch(relative: string, fields: Record<string, unknown>, precondition?: FsPrecondition): FsWrite {
		return {
			update: { name: this.full(relative), fields: encodeFields(fields) },
			updateMask: { fieldPaths: Object.keys(fields) },
			...(precondition === undefined ? {} : { currentDocument: precondition })
		};
	}

	/** 문서 하나를 만든다 — 이미 있으면 `409`. */
	create(relative: string, fields: Record<string, unknown>): FsWrite {
		return { update: { name: this.full(relative), fields: encodeFields(fields) }, currentDocument: { exists: false } };
	}

	/** 조건을 붙여 문서 하나를 쓴다. */
	update(relative: string, fields: Record<string, unknown>, precondition: FsPrecondition): FsWrite {
		return { update: { name: this.full(relative), fields: encodeFields(fields) }, currentDocument: precondition };
	}

	/** 문서 하나를 지운다. */
	remove(relative: string): FsWrite {
		return { delete: this.full(relative) };
	}

	/** 서버가 돌려준 문서에 문서 id 를 붙인다. */
	private decoded(document: RawDocument): FsDocument {
		const name = document.name ?? "";
		const fields = decodeFields(document.fields ?? {});
		const decoded: FsDocument = { id: name.split("/").pop() ?? "", name, fields };
		return document.updateTime === undefined ? decoded : { ...decoded, updateTime: document.updateTime };
	}

	/** 한 번의 REST 호출. 일시 실패는 몇 번 다시 해 본다. */
	private async call<T>(path: string, init: { method: string; body?: string }): Promise<T[]> {
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		const token = await this.tokenValue();
		if (token !== "") headers.Authorization = `Bearer ${token}`;
		for (let attempt = 0; ; attempt++) {
			const response = await fetch(`${this.base}${path}`, { method: init.method, headers, body: init.body });
			const text = await response.text();
			if (response.ok) {
				if (text.trim() === "") return [];
				// 목록·질의 응답은 줄 단위 JSON 스트림이고, 문서 하나는 JSON 객체다.
				try {
					return this.rows(JSON.parse(text)) as T[];
				} catch {
					return this.rows(text) as T[];
				}
			}
			if (attempt < 3 && transient(response.status)) {
				await sleep(200 * (attempt + 1));
				continue;
			}
			throw new FirestoreError(response.status, this.messageOf(text, response.statusText));
		}
	}

	/** 스트리밍 응답(줄 단위 JSON)과 배열 응답을 모두 받아 준다. */
	private rows(parsed: unknown): unknown[] {
		if (Array.isArray(parsed)) return parsed;
		if (typeof parsed === "string") {
			const rows: unknown[] = [];
			for (const line of parsed.split("\n")) {
				if (line.trim() === "") continue;
				rows.push(JSON.parse(line));
			}
			return rows;
		}
		return [parsed];
	}

	/** 오류 본문에서 사람이 읽을 문장을 꺼낸다. */
	private messageOf(text: string, fallback: string): string {
		try {
			const parsed: unknown = JSON.parse(text);
			const error = (parsed as { error?: { message?: unknown } }).error;
			if (typeof error?.message === "string") return error.message;
		} catch {
			// JSON 이 아니면 본문을 그대로 줄여 쓴다.
		}
		return text.trim() === "" ? fallback : text.slice(0, 200);
	}

	/** 지금 쓸 접근 토큰. 빈 문자열이면 보내지 않는다(에뮬레이터). */
	private async tokenValue(): Promise<string> {
		if (this.auth === "none") return "";
		if (this.auth === "given") return this.given ?? "";
		if (this.token !== undefined && this.token.expires > Date.now() + 60_000) return this.token.value;
		const env = process.env;
		const fromEnv = env.GOOGLE_ACCESS_TOKEN?.trim();
		if (fromEnv !== undefined && fromEnv !== "") {
			this.token = { value: fromEnv, expires: Date.now() + 10 * 60_000 };
			return fromEnv;
		}
		const keyFile = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
		if (keyFile !== undefined && keyFile !== "") return this.serviceAccountToken(keyFile);
		return this.metadataToken();
	}

	/** 서비스계정 키로 JWT 를 서명해 접근 토큰을 받는다. */
	private async serviceAccountToken(path: string): Promise<string> {
		const key = JSON.parse(readFileSync(path, "utf8")) as {
			client_email?: string;
			private_key?: string;
			token_uri?: string;
		};
		if (key.client_email === undefined || key.private_key === undefined) {
			throw new Error(`Service account key has no client_email or private_key: ${path}`);
		}
		const issued = Math.floor(Date.now() / 1000);
		const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
		const claims = Buffer.from(
			JSON.stringify({
				iss: key.client_email,
				scope: "https://www.googleapis.com/auth/datastore",
				aud: key.token_uri ?? "https://oauth2.googleapis.com/token",
				iat: issued,
				exp: issued + 3600
			})
		).toString("base64url");
		const signer = createSign("RSA-SHA256");
		signer.update(`${header}.${claims}`);
		const assertion = `${header}.${claims}.${signer.sign(key.private_key).toString("base64url")}`;
		const response = await fetch(key.token_uri ?? "https://oauth2.googleapis.com/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
				assertion
			}).toString()
		});
		const body = (await response.json()) as { access_token?: string; expires_in?: number; error_description?: string };
		if (!response.ok || body.access_token === undefined) {
			throw new Error(`No service account token: ${body.error_description ?? response.statusText}`);
		}
		this.token = { value: body.access_token, expires: Date.now() + (body.expires_in ?? 3600) * 1000 };
		return body.access_token;
	}

	/** Cloud Run·GCE 의 메타데이터 서버에서 서비스 계정 토큰을 받는다. */
	private async metadataToken(): Promise<string> {
		const endpoint = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
		let response: Response;
		try {
			response = await fetch(endpoint, { headers: { "Metadata-Flavor": "Google" } });
		} catch (error) {
			throw new Error(
				"Could not get a Firestore access token. Outside Cloud Run, set GOOGLE_ACCESS_TOKEN or\n" +
					`  GOOGLE_APPLICATION_CREDENTIALS (a service account key file). (${error instanceof Error ? error.message : String(error)})`
			);
		}
		if (!response.ok) throw new Error(`Metadata server gave no token: HTTP ${response.status}`);
		const body = (await response.json()) as { access_token?: string; expires_in?: number };
		if (body.access_token === undefined) throw new Error("Metadata server response has no access_token.");
		this.token = { value: body.access_token, expires: Date.now() + (body.expires_in ?? 3600) * 1000 };
		return body.access_token;
	}
}

/* ── commit 의 검사 상태 ───────────────────────────────────────────────── */

/** 한 batch 가 주장하는 레코드 id 와 그 종류. */
function claimOf(write: StorageWrite): { id: number; table: string } | undefined {
	switch (write.type) {
		case "conversation":
		case "entry":
		case "task":
		case "submission":
			return { id: Number(write.value.id), table: write.type };
		case "document.create":
		case "document.copy":
			return { id: Number(write.record.id), table: "document" };
		case "document.change":
		case "document.retire":
			return undefined;
	}
}

/** 문서 하나에 대한 이번 batch 의 명령. */
interface DocumentAction {
	create?: DocumentCreate;
	content?: { version: number; kind: "base"; value: JsonValue } | { version: number; kind: "delta"; ops: readonly Op[] };
	copy?: { id: number; at: DocumentPoint };
	retire: boolean;
}

/** 문서 하나가 남긴 리비전. */
interface RevisionRow {
	readonly seq: number;
	readonly kind: "base" | "delta";
	readonly version: number;
	readonly content: unknown;
}

/** 저장된 문서 하나의 검사용 상태. */
interface StoredDocumentState {
	readonly record: DocumentRecord;
	/** 마지막 base 리비전의 seq. */
	readonly baseSeq?: number;
	/** 마지막 리비전의 정의 버전. */
	readonly latestVersion?: number;
}

/** batch 하나의 문서 명령을 모은다. 한 문서에 내용 명령이 둘이면 거절한다. */
function documentActions(writes: readonly StorageWrite[]): Map<number, DocumentAction> {
	const actions = new Map<number, DocumentAction>();
	for (const write of writes) {
		if (
			write.type !== "document.create" &&
			write.type !== "document.copy" &&
			write.type !== "document.change" &&
			write.type !== "document.retire"
		) {
			continue;
		}
		const id =
			write.type === "document.create" || write.type === "document.copy" ? Number(write.record.id) : Number(write.id);
		let action = actions.get(id);
		if (action === undefined) {
			action = { retire: false };
			actions.set(id, action);
		}
		switch (write.type) {
			case "document.create":
				if (action.create !== undefined || action.content !== undefined || action.copy !== undefined) {
					throw new Error(`Document ${id} has more than one content command`);
				}
				action.create = write.record;
				action.content = write.content;
				break;
			case "document.copy":
				if (action.create !== undefined || action.content !== undefined || action.copy !== undefined) {
					throw new Error(`Document ${id} has more than one content command`);
				}
				action.create = write.record;
				action.copy = { id: Number(write.source.id), at: write.source.at };
				break;
			case "document.change":
				if (action.content !== undefined || action.copy !== undefined) {
					throw new Error(`Document ${id} has more than one content command`);
				}
				action.content = write.content;
				break;
			case "document.retire":
				if (action.retire) throw new Error(`Document ${id} is retired more than once`);
				action.retire = true;
				break;
		}
	}
	return actions;
}

/**
 * 한 commit 호출이 건드리는 id·문서·address 의 저장된 상태. 호출 시작에 한 번
 * 읽고, 받아들인 batch 마다 메모리에서 앞으로 나아간다 — SQLite 어댑터와 같다.
 */
class CommitState {
	private readonly recordIds: Map<number, string>;
	private readonly documents: Map<number, StoredDocumentState>;
	private readonly current: Map<string, number | undefined>;

	private constructor(
		recordIds: Map<number, string>,
		documents: Map<number, StoredDocumentState>,
		current: Map<string, number | undefined>
	) {
		this.recordIds = recordIds;
		this.documents = documents;
		this.current = current;
	}

	static async read(storage: FirestoreStorage, batches: readonly (readonly StorageWrite[])[]): Promise<CommitState> {
		const ids = new Set<number>();
		const documentIds = new Set<number>();
		const addresses = new Map<string, { kind: string; scope: DocumentRecord["scope"]; key?: string }>();
		for (const writes of batches) {
			for (const write of writes) {
				const claim = claimOf(write);
				if (claim !== undefined) ids.add(claim.id);
				switch (write.type) {
					case "document.create":
					case "document.copy":
						documentIds.add(Number(write.record.id));
						addresses.set(addressKeyOf(write.record), {
							kind: write.record.kind,
							scope: write.record.scope,
							...(write.record.key === undefined ? {} : { key: write.record.key })
						});
						break;
					case "document.change":
					case "document.retire":
						documentIds.add(Number(write.id));
						break;
					default:
						break;
				}
			}
		}

		const recordIds = new Map<number, string>();
		if (ids.size > 0) {
			const found = await storage.client.getMany([...ids].map((id) => `${pi.ids}/${padId(id)}`));
			for (const [relative, document] of found) {
				const type = document.fields.type;
				if (typeof type === "string") recordIds.set(idNumber(relative.slice(`${pi.ids}/`.length)), type);
			}
		}

		const documents = new Map<number, StoredDocumentState>();
		if (documentIds.size > 0) {
			const pointers = await storage.client.getMany([...documentIds].map((id) => `${pi.documentIds}/${padId(id)}`));
			const wanted = new Map<string, number>();
			for (const [relative, document] of pointers) {
				const docId = document.fields.doc;
				if (typeof docId === "string") wanted.set(docId, idNumber(relative.slice(`${pi.documentIds}/`.length)));
			}
			const stored = await storage.client.getMany([...wanted.keys()].map((docId) => `${pi.documents}/${docId}`));
			for (const [relative, document] of stored) {
				const id = wanted.get(relative.slice(`${pi.documents}/`.length));
				if (id === undefined) continue;
				const state = storage.documentStateOf(document.fields);
				if (state !== undefined) documents.set(id, state);
			}
		}

		const current = new Map<string, number | undefined>();
		for (const [key] of addresses) current.set(key, undefined);
		for (const address of addresses.values()) {
			const range = addressRange(address);
			const rows = await storage.client.query({ collection: pi.documents, descending: true, lower: range.lower, upper: range.upper, limit: 10 });
			for (const row of rows) {
				const record = storage.recordOf(row.fields);
				if (record !== undefined && record.retiredAt === undefined) {
					current.set(addressKeyOf(address), Number(record.id));
					break;
				}
			}
		}
		return new CommitState(recordIds, documents, current);
	}

	/** 받아들일 batch 인지 검사한다. 거절이면 던진다. */
	check(writes: readonly StorageWrite[], actions: Map<number, DocumentAction>): void {
		this.checkIds(writes);
		this.checkDocuments(actions);
	}

	/** 받아들인 batch 를 `seq` 로 저장한 것으로 상태를 옮긴다. */
	apply(writes: readonly StorageWrite[], actions: Map<number, DocumentAction>, seq: number): void {
		for (const write of writes) {
			const claim = claimOf(write);
			if (claim !== undefined) this.recordIds.set(claim.id, claim.table);
		}
		for (const [id, action] of actions) {
			const existing = this.documents.get(id);
			if (action.create !== undefined) {
				const record = {
					...action.create,
					createdAt: asSeq(seq),
					...(action.retire ? { retiredAt: asSeq(seq) } : {})
				} as unknown as DocumentRecord;
				this.documents.set(id, {
					record,
					...(action.content === undefined ? {} : { baseSeq: seq, latestVersion: action.content.version })
				});
				if (!action.retire) this.current.set(addressKeyOf(record), id);
			} else if (existing !== undefined) {
				const record = action.retire
					? ({ ...existing.record, retiredAt: asSeq(seq) } as unknown as DocumentRecord)
					: existing.record;
				this.documents.set(id, {
					record,
					...(action.content?.kind === "base" ? { baseSeq: seq } : existing.baseSeq === undefined ? {} : { baseSeq: existing.baseSeq }),
					...(action.content === undefined
						? existing.latestVersion === undefined
							? {}
							: { latestVersion: existing.latestVersion }
						: { latestVersion: action.content.version })
				});
				if (action.retire) {
					const key = addressKeyOf(record);
					if (this.current.get(key) === id) this.current.set(key, undefined);
				}
			}
		}
	}

	/** 받아들인 batch 들이 남긴 문서 레코드. */
	document(id: number): DocumentRecord | undefined {
		return this.documents.get(id)?.record;
	}

	/** 받아들인 batch 들이 남긴 문서 상태(마지막 base seq 등). */
	documentState(id: number): StoredDocumentState | undefined {
		return this.documents.get(id);
	}

	private checkIds(writes: readonly StorageWrite[]): void {
		const claimed = new Map<number, string>();
		for (const write of writes) {
			const claim = claimOf(write);
			if (claim === undefined) continue;
			const existing = this.recordIds.get(claim.id);
			const earlier = claimed.get(claim.id);
			if (claim.table === "conversation" || claim.table === "entry" || claim.table === "document") {
				if (existing !== undefined) throw new Error(`ID ${claim.id} already belongs to ${existing}`);
				if (earlier !== undefined) throw new Error(`ID ${claim.id} is written more than once`);
			} else {
				if (existing !== undefined && existing !== claim.table) {
					throw new Error(`ID ${claim.id} already belongs to ${existing}`);
				}
				if (earlier !== undefined && earlier !== claim.table) {
					throw new Error(`ID ${claim.id} is written as two record types`);
				}
			}
			claimed.set(claim.id, claim.table);
		}
	}

	private checkDocuments(actions: Map<number, DocumentAction>): void {
		const liveCounts = new Map<string, number>();
		for (const [id, action] of actions) {
			if (action.copy !== undefined && actions.has(action.copy.id)) {
				throw new Error(`Document copy ${id} source is changed in the copy batch`);
			}
			const existing = this.documents.get(id);
			if (action.create === undefined && existing === undefined) throw new Error(`Unknown document: ${id}`);
			if (action.create !== undefined && existing !== undefined) throw new Error(`Document ${id} already exists`);
			if (existing?.record.retiredAt !== undefined) throw new Error(`Document ${id} is retired`);
			if (action.content?.kind === "delta") {
				const previous = existing?.latestVersion;
				if (previous === undefined) throw new Error(`Document ${id} delta has no base`);
				if (previous !== action.content.version) {
					throw new Error(`Document ${id} version transition requires a base`);
				}
			}
			if (action.create === undefined && !action.retire) continue;
			const record = action.create ?? existing?.record;
			if (record === undefined) continue;
			const key = addressKeyOf(record);
			let live = liveCounts.get(key);
			if (live === undefined) live = this.current.get(key) === undefined ? 0 : 1;
			if (action.retire && existing !== undefined) live--;
			if (action.create !== undefined && !action.retire) live++;
			liveCounts.set(key, live);
		}
		for (const live of liveCounts.values()) {
			if (live > 1) throw new Error("Document address already has a current incarnation");
		}
	}
}

/* ── commit 이 쓸 문서 ─────────────────────────────────────────────────── */

/** 받아들인 batch 들의 쓰기를 문서별 순효과로 모은다. */
class Pending {
	private readonly recordIds = new Map<number, string>();
	private readonly conversations = new Map<number, ConversationRecord>();
	private readonly entries = new Map<number, EntryRecord>();
	private readonly tasks = new Map<number, TaskRecord<JsonValue, JsonValue, JsonValue>>();
	private readonly submissions = new Map<number, SubmissionRecord>();
	private readonly documents = new Map<number, DocumentRecord>();
	/** 문서별로 원래 저장돼 있던 값 — 이번 batch 가 다루지 않은 필드를 덮어쓰지 않게. */
	private readonly priorBase = new Map<number, number | undefined>();
	private readonly cleared = new Set<number>();
	private readonly revisions = new Map<number, RevisionRow[]>();

	add(writes: readonly StorageWrite[], actions: Map<number, DocumentAction>, seq: number, state: CommitState): void {
		for (const write of writes) {
			const claim = claimOf(write);
			if (claim !== undefined) this.recordIds.set(claim.id, claim.table);
			switch (write.type) {
				case "conversation":
					this.conversations.set(Number(write.value.id), write.value);
					break;
				case "entry":
					this.entries.set(Number(write.value.id), write.value);
					break;
				case "task":
					this.tasks.set(Number(write.value.id), write.value);
					break;
				case "submission":
					this.submissions.set(Number(write.value.id), write.value);
					break;
				default:
					break;
			}
		}
		for (const [id, action] of actions) {
			const record = state.document(id);
			if (record === undefined) continue;
			if (action.create !== undefined || action.retire || action.content !== undefined) this.documents.set(id, record);
			const content = action.content;
			if (content !== undefined) {
				if (content.kind === "base" && isCurrentOnly(record)) this.clear(id);
				let rows = this.revisions.get(id);
				if (rows === undefined) {
					rows = [];
					this.revisions.set(id, rows);
				}
				rows.push({
					seq,
					kind: content.kind,
					version: content.version,
					content: content.kind === "base" ? content.value : content.ops
				});
			}
			if (action.retire && isCurrentOnly(record)) this.clear(id);
		}
	}

	/** 이번 commit 이 문서 하나에 남기는 리비전 — 복사본을 지금 상태에서 풀 때 쓴다. */
	revisionsOf(id: number): readonly RevisionRow[] | undefined {
		return this.revisions.get(id);
	}

	/** 지금까지 모은 쓰기를 Firestore 쓰기 목록으로. */
	async writes(client: FirestoreClient, state: CommitState): Promise<FsWrite[]> {
		const writes: FsWrite[] = [];
		for (const [id, type] of this.recordIds) writes.push(client.fieldsOf(`${pi.ids}/${padId(id)}`, { type }));
		for (const record of this.conversations.values()) {
			const owner = record.owner;
			writes.push(
				client.fieldsOf(`${pi.conversations}/${padId(Number(record.id))}`, {
					record: JSON.stringify(record),
					...(owner === undefined ? {} : { ownerConversationId: Number(owner.conversationId) })
				})
			);
		}
		for (const entry of this.entries.values()) {
			const id = Number(entry.id);
			const conversationId = Number(entry.conversationId);
			writes.push(
				client.fieldsOf(`${pi.entries}/${padId(conversationId)}~${padId(id)}`, { record: JSON.stringify(entry) }),
				client.fieldsOf(`${pi.entryIds}/${padId(id)}`, { conversationId })
			);
			if (entry.head !== undefined) {
				writes.push(client.fieldsOf(`${pi.convHeads}/${padId(conversationId)}~${padId(id)}`, { entryId: id }));
			}
		}
		for (const task of this.tasks.values()) {
			writes.push(
				client.fieldsOf(`${pi.tasks}/${padId(Number(task.id))}`, {
					record: JSON.stringify(task),
					conversationId: Number(task.conversationId)
				})
			);
		}
		for (const submission of this.submissions.values()) {
			const id = Number(submission.id);
			const conversationId = Number(submission.conversationId);
			writes.push(client.fieldsOf(`${pi.submissions}/${padId(id)}`, { record: JSON.stringify(submission), conversationId }));
			if (submission.requestId !== undefined) {
				writes.push(
					client.fieldsOf(`${pi.submissionRequests}/${padId(conversationId)}~${keyOf(submission.requestId)}`, { submissionId: id })
				);
			}
		}
		for (const [id, record] of this.documents) {
			const docId = documentDocId(record);
			const rows = this.revisions.get(id) ?? [];
			const base = [...rows].reverse().find((row) => row.kind === "base");
			const last = rows.at(-1);
			const prior = this.priorBase.get(id) ?? state.documentState(id)?.baseSeq;
			const fields: Record<string, unknown> = { record: JSON.stringify(record), doc: docId };
			const baseSeq = base?.seq ?? prior;
			if (baseSeq !== undefined) fields.baseSeq = baseSeq;
			if (last !== undefined) fields.latestVersion = last.version;
			writes.push(client.fieldsOf(`${pi.documents}/${docId}`, fields), client.fieldsOf(`${pi.documentIds}/${padId(id)}`, { doc: docId }));
			if (this.cleared.has(id)) {
				// 현재 상태만 남기는 문서는 새 base 를 쓰기 전의 리비전을 지운다.
				for (const seq of await this.storedRevisionSeqs(client, docId)) {
					writes.push(client.remove(`${pi.documents}/${docId}/revisions/${padId(seq)}`));
				}
			}
			for (const row of rows) {
				writes.push(
					client.fieldsOf(`${pi.documents}/${docId}/revisions/${padId(row.seq)}`, {
						kind: row.kind,
						version: row.version,
						content: JSON.stringify(row.content)
					})
				);
			}
		}
		return writes;
	}

	/** 저장된 리비전의 seq 들 — 지울 것을 알기 위해서만 읽는다. */
	private async storedRevisionSeqs(client: FirestoreClient, docId: string): Promise<number[]> {
		const seqs: number[] = [];
		let lower: string | undefined;
		for (;;) {
			const rows = await client.query({
				collection: `${pi.documents}/${docId}/revisions`,
				descending: false,
				...(lower === undefined ? {} : { lower }),
				limit: 300
			});
			for (const row of rows) {
				const seq = idNumber(row.id);
				if (!seqs.includes(seq)) seqs.push(seq);
			}
			const last = rows.at(-1);
			if (rows.length < 300 || last === undefined) return seqs;
			lower = `${pi.documents}/${docId}/revisions/${padId(idNumber(last.id) + 1)}`;
		}
	}

	private clear(id: number): void {
		this.cleared.add(id);
		this.revisions.delete(id);
	}
}

/* ── 스토리지 ──────────────────────────────────────────────────────────── */

/** Firestore 위의 `Storage` 하나. */
export class FirestoreStorage implements Storage {
	readonly client: FirestoreClient;
	private nextId: number;
	private closed = false;
	private queue: Promise<unknown> = Promise.resolve();

	private constructor(client: FirestoreClient, nextId: number) {
		this.client = client;
		this.nextId = nextId;
	}

	/** 저장소를 연다: 메타 문서를 확인하고 다음 id 를 읽는다. */
	static async open(client: FirestoreClient): Promise<FirestoreStorage> {
		const meta = `${pi.meta}/global`;
		const existing = await client.get(meta);
		if (existing === undefined) {
			try {
				await client.commit([client.create(meta, { nextId: NEW_NEXT_ID, nextSeq: NEW_NEXT_SEQ })]);
			} catch (error) {
				// 다른 인스턴스가 먼저 만들었다면 그대로 쓴다.
				if (!(error instanceof FirestoreError) || error.status !== 409) throw error;
			}
			return new FirestoreStorage(client, NEW_NEXT_ID);
		}
		const nextId = existing.fields.nextId;
		return new FirestoreStorage(client, typeof nextId === "number" ? nextId : NEW_NEXT_ID);
	}

	/** commit 을 하나씩 — 같은 프로세스 안에서 시퀀스가 겹치지 않게 한다. */
	async commit(
		batches: readonly (readonly StorageWrite[])[],
		receive: (index: number, seq: Seq) => void,
		_context: Context
	): Promise<CommitResult> {
		this.assertOpen();
		if (batches.length === 0) return { stored: 0 };
		const result = await this.serial(() => this.commitOnce(batches));
		for (const [index, seq] of result.seqs.entries()) receive(index, asSeq(seq));
		return result.refused === undefined
			? { stored: result.seqs.length }
			: { stored: result.seqs.length, refused: result.refused };
	}

	async mintId<I extends Id<string>>(): Promise<I> {
		this.assertOpen();
		if (!Number.isSafeInteger(this.nextId)) throw new Error("ID space is exhausted");
		return asId<I>(this.nextId++);
	}

	async conversation(id: ConversationId, _context: Context): Promise<ConversationRecord | undefined> {
		this.assertOpen();
		return this.readConversation(Number(id));
	}

	async scanConversations(
		query: ConversationQuery,
		limit: number,
		cursor: Cursor | undefined,
		_context: Context
	): Promise<Page<ConversationRecord, Cursor>> {
		this.assertOpen();
		const start = scanStart(query.order, cursor, "ascending");
		const values = await this.scanRecords<ConversationRecord>(pi.conversations, start, limit, (record) => {
			const owner = record.owner;
			if (query.ownerConversationId !== undefined && owner?.conversationId !== query.ownerConversationId) return false;
			if (query.ownerTaskId !== undefined && owner?.taskId !== query.ownerTaskId) return false;
			return true;
		});
		return page(values, limit, start.order);
	}

	entry(id: EntryId, context: Context): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
	entry(
		conversationId: ConversationId,
		id: EntryId,
		context: Context
	): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
	entry(
		idOrConversationId: EntryId | ConversationId,
		idOrContext: EntryId | Context,
		context?: Context
	): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
		this.assertOpen();
		if (context === undefined) return this.readEntry(Number(idOrConversationId));
		if (typeof idOrContext !== "number") {
			return Promise.reject(new StorageRequestError("Storage.entry() requires an entry ID"));
		}
		return this.readVisibleEntry(Number(idOrConversationId), Number(idOrContext));
	}

	async findLatestHeadMarker(
		conversationId: ConversationId,
		atOrBeforeEntryId: EntryId | undefined,
		_context: Context
	): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
		this.assertOpen();
		let current = Number(conversationId);
		let upper = atOrBeforeEntryId === undefined ? Number.POSITIVE_INFINITY : Number(atOrBeforeEntryId);
		for (;;) {
			const record = await this.requireConversation(current);
			const rows = await this.client.query({
				collection: pi.convHeads,
				descending: true,
				lower: `${pi.convHeads}/${padId(current)}~${padId(0)}`,
				upper: `${pi.convHeads}/${padId(current)}~${padId(Math.min(upper, Number(MAX_PADDED)))}`,
				limit: 1
			});
			const head = rows[0];
			if (head !== undefined) {
				const entry = await this.readEntry(idNumber(head.id.split("~")[1] ?? "0"));
				if (entry !== undefined) return entry.entry as EntryRecord & { readonly head: EntryId };
			}
			if (record.parent === undefined) return undefined;
			upper = Math.min(upper, Number(record.parent.at));
			current = Number(record.parent.conversationId);
		}
	}

	async scanEntries(
		query: EntryQuery,
		limit: number,
		cursor: Cursor | undefined,
		_context: Context
	): Promise<Page<EntryRecord, Cursor>> {
		this.assertOpen();
		const start = scanStart(query.order, cursor, "descending");
		let min = query.minEntryId === undefined ? Number.NEGATIVE_INFINITY : Number(query.minEntryId);
		let max = query.maxEntryId === undefined ? Number.POSITIVE_INFINITY : Number(query.maxEntryId);
		if (start.after !== undefined) {
			if (start.order === "descending") max = Math.min(max, start.after - 1);
			else min = Math.max(min, start.after + 1);
		}
		const segments = await this.segments(Number(query.conversationId));
		const chain = start.order === "descending" ? segments : [...segments].reverse();
		const values: EntryRecord[] = [];
		for (const segment of chain) {
			const upper = Math.min(segment.upper, max);
			if (upper < min) continue;
			const need = limit + 1 - values.length;
			if (need <= 0) break;
			values.push(...(await this.entrySegment(segment.conversationId, min, upper, start.order, need)));
		}
		return page(values, limit, start.order);
	}

	async task(id: TaskId, _context: Context): Promise<TaskRecord<JsonValue, JsonValue, JsonValue> | undefined> {
		this.assertOpen();
		const document = await this.client.get(`${pi.tasks}/${padId(Number(id))}`);
		return document === undefined
			? undefined
			: (this.recordOf(document.fields) as TaskRecord<JsonValue, JsonValue, JsonValue> | undefined);
	}

	async scanTasks(
		query: TaskQuery,
		limit: number,
		cursor: Cursor | undefined,
		_context: Context
	): Promise<Page<TaskRecord<JsonValue, JsonValue, JsonValue>, Cursor>> {
		this.assertOpen();
		const start = scanStart(query.order, cursor, "ascending");
		const values = await this.scanRecords<TaskRecord<JsonValue, JsonValue, JsonValue>>(pi.tasks, start, limit, (record) => {
			if (query.conversationId !== undefined && record.conversationId !== query.conversationId) return false;
			if (query.kind !== undefined && record.kind !== query.kind) return false;
			if (query.status !== undefined && record.state.status !== query.status) return false;
			if (query.abortRequested !== undefined && (record.abortRequested === true) !== query.abortRequested) return false;
			if (query.background !== undefined && (record.background === true) !== query.background) return false;
			return true;
		});
		return page(values, limit, start.order);
	}

	async submission(id: SubmissionId, _context: Context): Promise<SubmissionRecord | undefined> {
		this.assertOpen();
		const document = await this.client.get(`${pi.submissions}/${padId(Number(id))}`);
		return document === undefined ? undefined : (this.recordOf(document.fields) as SubmissionRecord | undefined);
	}

	async scanSubmissions(
		query: SubmissionQuery,
		limit: number,
		cursor: Cursor | undefined,
		_context: Context
	): Promise<Page<SubmissionRecord, Cursor>> {
		this.assertOpen();
		const start = scanStart(query.order, cursor, "ascending");
		const values = await this.scanRecords<SubmissionRecord>(pi.submissions, start, limit, (record) => {
			if (query.conversationId !== undefined && record.conversationId !== query.conversationId) return false;
			if (query.status !== undefined && record.status !== query.status) return false;
			return true;
		});
		return page(values, limit, start.order);
	}

	async submissionByRequest(
		conversationId: ConversationId,
		requestId: string,
		_context: Context
	): Promise<SubmissionRecord | undefined> {
		this.assertOpen();
		const pointer = await this.client.get(`${pi.submissionRequests}/${padId(Number(conversationId))}~${keyOf(requestId)}`);
		const id = pointer?.fields.submissionId;
		if (typeof id !== "number") return undefined;
		const document = await this.client.get(`${pi.submissions}/${padId(id)}`);
		return document === undefined ? undefined : (this.recordOf(document.fields) as SubmissionRecord | undefined);
	}

	async findDocument(address: DocumentAddress, at: DocumentPoint, _context: Context): Promise<DocumentRecord | undefined> {
		this.assertOpen();
		const range = addressRange(address);
		let upper: string | undefined = range.upper;
		for (;;) {
			const rows = await this.client.query({
				collection: pi.documents,
				descending: true,
				lower: range.lower,
				...(upper === undefined ? {} : { upper }),
				limit: 50
			});
			for (const row of rows) {
				const record = this.recordOf(row.fields);
				if (record !== undefined && aliveAt(record, at)) return record;
			}
			const last = rows.at(-1);
			if (rows.length < 50 || last === undefined) return undefined;
			// 방금 읽은 문서는 빼고 그 아래로 이어서 본다.
			const tail = last.id.slice(-ID_DIGITS);
			if (!/^[0-9]+$/.test(tail) || idNumber(tail) === 0) return undefined;
			upper = `${pi.documents}/${last.id.slice(0, -ID_DIGITS)}${padId(idNumber(tail) - 1)}`;
		}
	}

	async document(id: DocumentId, at: DocumentPoint, _context: Context): Promise<StoredDocument | undefined> {
		this.assertOpen();
		const pointer = await this.client.get(`${pi.documentIds}/${padId(Number(id))}`);
		const docId = pointer?.fields.doc;
		if (typeof docId !== "string") return undefined;
		return this.materialize(docId, Number(id), at);
	}

	async scanDocuments(
		query: DocumentQuery,
		limit: number,
		cursor: Cursor | undefined,
		_context: Context
	): Promise<Page<DocumentRecord, Cursor>> {
		this.assertOpen();
		const range = scopeRange(query.scope);
		if (cursor !== undefined) {
			const after = cursor.after;
			if (typeof after !== "number" || !Number.isSafeInteger(after)) throw new StorageRequestError("Invalid storage cursor");
			return this.scanDocumentsAfter(query, limit, after);
		}
		let lower: string | undefined = range.lower;
		const values: DocumentRecord[] = [];
		let upper: string | undefined = range.upper;
		for (;;) {
			const rows = await this.client.query({
				collection: pi.documents,
				descending: false,
				...(lower === undefined ? {} : { lower }),
				...(upper === undefined ? {} : { upper }),
				limit: 100
			});
			for (const row of rows) {
				const record = this.recordOf(row.fields);
				if (record === undefined) continue;
				if (query.kind !== undefined && record.kind !== query.kind) continue;
				if (!aliveAt(record, query.at)) continue;
				values.push(record);
				if (values.length > limit) return page(values, limit, "ascending");
			}
			const last = rows.at(-1);
			if (rows.length < 100 || last === undefined) break;
			lower = `${pi.documents}/${last.id}\u007f`;
		}
		return page(values, limit, "ascending");
	}

	async close(_context: Context): Promise<void> {
		this.closed = true;
	}

	/** 저장된 문서 필드에서 레코드를 꺼낸다. */
	recordOf(fields: Record<string, unknown>): DocumentRecord | undefined {
		const stored = fields.record;
		if (typeof stored !== "string") return undefined;
		try {
			return JSON.parse(stored) as DocumentRecord;
		} catch {
			return undefined;
		}
	}

	/** 저장된 문서 필드의 검사용 상태. */
	documentStateOf(fields: Record<string, unknown>): StoredDocumentState | undefined {
		const record = this.recordOf(fields);
		if (record === undefined) return undefined;
		const baseSeq = fields.baseSeq;
		const latestVersion = fields.latestVersion;
		return {
			record,
			...(typeof baseSeq === "number" ? { baseSeq } : {}),
			...(typeof latestVersion === "number" ? { latestVersion } : {})
		};
	}

	/* ── commit ── */

	/** 같은 프로세스의 commit 을 줄 세운다. */
	private serial<T>(work: () => Promise<T>): Promise<T> {
		const next = this.queue.then(work, work);
		this.queue = next.catch(() => undefined);
		return next;
	}

	private async commitOnce(batches: readonly (readonly StorageWrite[])[]): Promise<{ seqs: number[]; refused?: unknown }> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.tryCommit(batches);
			} catch (error) {
				// 선조건이 깨졌다는 것은 다른 writer 가 먼저 썼다는 뜻이다: 상태를 다시 읽고 또 쓴다.
				if (error instanceof FirestoreError && error.status === 409 && attempt < 5) {
					await sleep(150 * (attempt + 1));
					continue;
				}
				throw error;
			}
		}
	}

	private async tryCommit(
		batches: readonly (readonly StorageWrite[])[]
	): Promise<{ seqs: number[]; refused?: unknown }> {
		const meta = await this.client.get(`${pi.meta}/global`);
		if (meta === undefined) throw new Error(`Firestore storage has no ${pi.meta}/global document.`);
		const storedNextId = meta.fields.nextId;
		const storedNextSeq = meta.fields.nextSeq;
		const metaNextId = typeof storedNextId === "number" ? storedNextId : NEW_NEXT_ID;
		let next = typeof storedNextSeq === "number" ? storedNextSeq : NEW_NEXT_SEQ;

		const state = await CommitState.read(this, batches);
		const pending = new Pending();
		const seqs: number[] = [];
		let refused: unknown;
		let candidateNextId = Math.max(this.nextId, metaNextId);

		for (const writes of batches) {
			let accepted: readonly StorageWrite[];
			let actions: Map<number, DocumentAction>;
			try {
				accepted = await this.resolveCopies(writes, pending);
				actions = documentActions(accepted);
				state.check(accepted, actions);
			} catch (error) {
				refused = error;
				break;
			}
			const seq = next++;
			state.apply(accepted, actions, seq);
			pending.add(accepted, actions, seq, state);
			seqs.push(seq);
			for (const write of accepted) {
				const claim = claimOf(write);
				if (claim !== undefined) candidateNextId = Math.max(candidateNextId, claim.id + 1);
			}
		}

		if (seqs.length === 0) return { seqs, refused };

		const writes = await pending.writes(this.client, state);
		writes.push(
			this.client.update(
				`${pi.meta}/global`,
				{ nextId: Math.max(metaNextId, candidateNextId), nextSeq: next },
				meta.updateTime === undefined ? { exists: true } : { updateTime: meta.updateTime }
			)
		);
		if (writes.length > MAX_WRITES) {
			throw new Error(`Too many Firestore writes in one commit: ${writes.length} (max ${MAX_WRITES})`);
		}
		await this.client.commit(writes);
		this.nextId = Math.max(this.nextId, metaNextId, candidateNextId);
		return { seqs, refused };
	}

	/**
	 * 복사(copy) 명령을 그 원본의 지금 상태(base)로 바꾼다. 이번 commit 이 그
	 * 문서를 이미 바꿨다면 그 변경까지 반영한 상태에서 읽는다.
	 */
	private async resolveCopies(writes: readonly StorageWrite[], pending: Pending): Promise<readonly StorageWrite[]> {
		if (!writes.some((write) => write.type === "document.copy")) return writes;
		const resolved: StorageWrite[] = [];
		for (const write of writes) {
			if (write.type !== "document.copy") {
				resolved.push(write);
				continue;
			}
			try {
				const sourceId = write.source.id;
				const pointer = await this.client.get(`${pi.documentIds}/${padId(Number(sourceId))}`);
				const docId = pointer?.fields.doc;
				if (typeof docId !== "string") throw new Error(`Fork source document ${sourceId} cannot be read`);
				const source = await this.materialize(docId, Number(sourceId), write.source.at, pending.revisionsOf(Number(sourceId)));
				if (source === undefined) throw new Error(`Fork source document ${sourceId} cannot be read`);
				const record = write.record;
				if (
					source.record.scope.kind !== "conversation" ||
					record.scope.kind !== "conversation" ||
					source.record.kind !== record.kind ||
					source.record.key !== record.key ||
					source.record.history !== record.history ||
					source.record.fork !== record.fork
				) {
					throw new Error(`Fork source document ${sourceId} does not match the copied record`);
				}
				resolved.push({
					type: "document.create",
					record,
					content: { kind: "base", version: source.version, value: source.value }
				});
			} catch (error) {
				throw new Error(`Document copy ${write.record.id} was rejected`, { cause: error });
			}
		}
		return resolved;
	}

	/* ── 읽기 ── */

	private assertOpen(): void {
		if (this.closed) throw new Error("FirestoreStorage is closed");
	}

	/** 대화 레코드 하나. */
	private async readConversation(id: number): Promise<ConversationRecord | undefined> {
		const document = await this.client.get(`${pi.conversations}/${padId(id)}`);
		return document === undefined ? undefined : (this.recordOf(document.fields) as ConversationRecord | undefined);
	}

	/** 없으면 던진다 — 엔트리 스캔이 기대하는 오류. */
	private async requireConversation(id: number): Promise<ConversationRecord> {
		const record = await this.readConversation(id);
		if (record === undefined) throw new StorageRequestError(`Unknown conversation: ${id}`);
		return record;
	}

	/** 엔트리 하나(전역). */
	private async readEntry(id: number): Promise<{ entry: EntryRecord; commitSeq: Seq } | undefined> {
		const pointer = await this.client.get(`${pi.entryIds}/${padId(id)}`);
		const conversationId = pointer?.fields.conversationId;
		if (typeof conversationId !== "number") return undefined;
		const document = await this.client.get(`${pi.entries}/${padId(conversationId)}~${padId(id)}`);
		if (document === undefined) return undefined;
		const entry = this.recordOf(document.fields) as EntryRecord | undefined;
		if (entry === undefined) return undefined;
		const commitSeq = document.fields.commitSeq;
		return { entry, commitSeq: asSeq(typeof commitSeq === "number" ? commitSeq : 0) };
	}

	/** 대화 하나에서 보이는 엔트리 하나. */
	private async readVisibleEntry(
		conversationId: number,
		id: number
	): Promise<{ entry: EntryRecord; commitSeq: Seq } | undefined> {
		const stored = await this.readEntry(id);
		if (stored === undefined) return undefined;
		let conversation = await this.requireConversation(conversationId);
		let upper = Number.POSITIVE_INFINITY;
		while (Number(conversation.id) !== Number(stored.entry.conversationId)) {
			if (conversation.parent === undefined) return undefined;
			upper = Math.min(upper, Number(conversation.parent.at));
			conversation = await this.requireConversation(Number(conversation.parent.conversationId));
		}
		return Number(stored.entry.id) > upper ? undefined : stored;
	}

	/** 대화의 fork 사슬: 새 대화부터 위로, 각 구간의 위쪽 한계와 함께. */
	private async segments(conversationId: number): Promise<{ conversationId: number; upper: number }[]> {
		const segments: { conversationId: number; upper: number }[] = [];
		let current = conversationId;
		let upper = Number.POSITIVE_INFINITY;
		for (;;) {
			const record = await this.requireConversation(current);
			segments.push({ conversationId: current, upper });
			if (record.parent === undefined) return segments;
			upper = Math.min(upper, Number(record.parent.at));
			current = Number(record.parent.conversationId);
		}
	}

	/** 한 구간의 엔트리. */
	private async entrySegment(
		conversationId: number,
		min: number,
		max: number,
		order: ScanOrder,
		limit: number
	): Promise<EntryRecord[]> {
		const range = entryRange(conversationId, min, max);
		const rows = await this.client.query({
			collection: pi.entries,
			descending: order === "descending",
			lower: range.lower,
			upper: range.upper,
			limit
		});
		const entries: EntryRecord[] = [];
		for (const row of rows) {
			const entry = this.recordOf(row.fields) as EntryRecord | undefined;
			if (entry !== undefined) entries.push(entry);
		}
		return entries;
	}

	/**
	 * 레코드 collection 하나를 id 순으로 훑어 `accept` 를 통과한 것만 `limit + 1`
	 * 개까지 모은다. 거르는 조건을 코드에서 다는 이유는, 그 조건에 Firestore
	 * 복합 인덱스가 필요하지 않게 하기 위해서다.
	 */
	private async scanRecords<T extends { readonly id: unknown }>(
		collection: string,
		start: { order: ScanOrder; after?: number },
		limit: number,
		accept: (record: T) => boolean
	): Promise<T[]> {
		const descending = start.order === "descending";
		const values: T[] = [];
		let after = start.after;
		for (;;) {
			const need = limit + 1 - values.length;
			if (need <= 0) break;
			const chunk = Math.max(need, 50);
			let range: Range;
			if (after === undefined) range = idRange(collection, 0, Number(MAX_PADDED));
			else if (descending) range = idRange(collection, 0, after - 1);
			else range = idRange(collection, after + 1, Number(MAX_PADDED));
			const rows = await this.client.query({
				collection,
				descending,
				lower: range.lower,
				upper: range.upper,
				limit: chunk
			});
			for (const row of rows) {
				const record = this.recordOf(row.fields) as T | undefined;
				if (record === undefined || !accept(record)) continue;
				values.push(record);
				if (values.length > limit) return values;
			}
			const last = rows.at(-1);
			if (rows.length < chunk || last === undefined) return values;
			after = idNumber(last.id);
		}
		return values;
	}

	/** 커서 뒤의 문서 스캔 — `scanDocuments` 의 이어 읽기. */
	private async scanDocumentsAfter(query: DocumentQuery, limit: number, after: number): Promise<Page<DocumentRecord, Cursor>> {
		const range = scopeRange(query.scope);
		const values: DocumentRecord[] = [];
		let lower = `${range.lower}${padId(after + 1)}`;
		for (;;) {
			const rows = await this.client.query({ collection: pi.documents, descending: false, lower, upper: range.upper, limit: 100 });
			for (const row of rows) {
				const record = this.recordOf(row.fields);
				if (record === undefined) continue;
				if (query.kind !== undefined && record.kind !== query.kind) continue;
				if (!aliveAt(record, query.at)) continue;
				values.push(record);
				if (values.length > limit) return page(values, limit, "ascending");
			}
			const last = rows.at(-1);
			if (rows.length < 100 || last === undefined) break;
			lower = `${pi.documents}/${last.id}\u007f`;
		}
		return page(values, limit, "ascending");
	}

	/** 배치 문서 하나를 그 시점의 상태로 만든다. */
	private async materialize(
		docId: string,
		id: number,
		at: DocumentPoint,
		extra?: readonly RevisionRow[]
	): Promise<StoredDocument | undefined> {
		const document = await this.client.get(`${pi.documents}/${docId}`);
		if (document === undefined) return undefined;
		const record = this.recordOf(document.fields);
		if (record === undefined) return undefined;
		if (at !== "current" && isCurrentOnly(record)) {
			throw new StorageRequestError(`Document ${id} does not retain historical content`);
		}
		if (!aliveAt(record, at)) return undefined;
		const upper = at === "current" ? Number.POSITIVE_INFINITY : Number(at);
		const revisions = await this.revisionsOf(docId, upper, document.fields, extra);
		let baseIndex = revisions.length - 1;
		while (baseIndex >= 0 && revisions[baseIndex]?.kind !== "base") baseIndex--;
		const base = revisions[baseIndex];
		if (base === undefined) throw new Error(`Document ${id} is missing a required base`);
		let value = base.content as JsonValue;
		let deltas = 0;
		for (const revision of revisions.slice(baseIndex + 1)) {
			if (revision.kind !== "delta" || revision.version !== base.version) {
				throw new Error(`Document ${id} crosses a stored version boundary without a base`);
			}
			value = apply(value, revision.content as readonly Op[]);
			deltas++;
		}
		return { record, version: base.version, value: value as StoredDocument["value"], deltasSinceBase: deltas };
	}

	/** `upper` 까지의 리비전(작은 seq 부터), 이번 commit 이 대기 중인 것까지. */
	private async revisionsOf(
		docId: string,
		upper: number,
		fields: Record<string, unknown>,
		extra?: readonly RevisionRow[]
	): Promise<RevisionRow[]> {
		const stored: RevisionRow[] = [];
		let from = 0;
		const baseSeq = fields.baseSeq;
		if (typeof baseSeq === "number" && baseSeq <= upper) {
			const base = await this.client.get(`${pi.documents}/${docId}/revisions/${padId(baseSeq)}`);
			if (base !== undefined) {
				const row = this.revisionOf(base, baseSeq);
				if (row !== undefined) {
					stored.push(row);
					from = baseSeq + 1;
				}
			}
		}
		let lower = `${pi.documents}/${docId}/revisions/${padId(from)}`;
		const top = `${pi.documents}/${docId}/revisions/${padId(Math.min(upper, Number(MAX_PADDED)))}`;
		for (;;) {
			const rows = await this.client.query({
				collection: `${pi.documents}/${docId}/revisions`,
				descending: false,
				lower,
				upper: top,
				limit: 300
			});
			for (const row of rows) {
				const revision = this.revisionOf(row, idNumber(row.id));
				if (revision !== undefined) stored.push(revision);
			}
			const last = rows.at(-1);
			if (rows.length < 300 || last === undefined) break;
			lower = `${pi.documents}/${docId}/revisions/${padId(idNumber(last.id) + 1)}`;
			if (idNumber(last.id) >= upper) break;
		}
		const merged = [...stored];
		if (extra !== undefined) {
			for (const row of extra) {
				if (row.seq > upper) continue;
				const index = merged.findIndex((item) => item.seq === row.seq);
				if (index >= 0) merged.splice(index, 1, row);
				else merged.push(row);
			}
		}
		return merged.sort((left, right) => left.seq - right.seq);
	}

	/** 저장된 리비전 문서 하나. */
	private revisionOf(document: FsDocument, seq: number): RevisionRow | undefined {
		const kind = document.fields.kind;
		const version = document.fields.version;
		const content = document.fields.content;
		if ((kind !== "base" && kind !== "delta") || typeof version !== "number" || typeof content !== "string") return undefined;
		try {
			return { seq, kind, version, content: JSON.parse(content) };
		} catch {
			return undefined;
		}
	}
}

/* ── 에이전트 자체의 표 ────────────────────────────────────────────────── */

/** Firestore 위의 MCP 서버 표. */
export class FirestoreMcpStore implements McpStore {
	private readonly client: FirestoreClient;

	constructor(client: FirestoreClient) {
		this.client = client;
	}

	async list(): Promise<McpRow[]> {
		const rows: McpRow[] = [];
		let lower: string | undefined;
		for (;;) {
			const documents = await this.client.query({
				collection: "mcpServers",
				descending: false,
				...(lower === undefined ? {} : { lower }),
				limit: 300
			});
			for (const document of documents) {
				const row = this.rowOf(document);
				if (row !== undefined) rows.push(row);
			}
			const last = documents.at(-1);
			if (documents.length < 300 || last === undefined) break;
			lower = `mcpServers/${last.id}\u007f`;
		}
		return rows.sort((left, right) => left.updated_at - right.updated_at);
	}

	async get(id: string): Promise<McpRow | undefined> {
		const document = await this.client.get(`mcpServers/${keyOf(id)}`);
		return document === undefined ? undefined : this.rowOf(document);
	}

	async put(row: McpRow): Promise<void> {
		await this.client.commit([
			this.client.fieldsOf(`mcpServers/${keyOf(row.id)}`, {
				name: row.name,
				url: row.url,
				headers: row.headers,
				enabled: row.enabled === 1,
				tools: row.tools,
				error: row.error,
				updatedAt: row.updated_at
			})
		]);
	}

	async delete(id: string): Promise<void> {
		await this.client.commit([this.client.remove(`mcpServers/${keyOf(id)}`)]);
	}

	private rowOf(document: FsDocument): McpRow | undefined {
		const fields = document.fields;
		const name = fields.name;
		const url = fields.url;
		if (typeof name !== "string" || typeof url !== "string") return undefined;
		const headers = fields.headers;
		const tools = fields.tools;
		const error = fields.error;
		const updatedAt = fields.updatedAt;
		return {
			id: document.id,
			name,
			url,
			headers: typeof headers === "string" ? headers : "{}",
			enabled: fields.enabled === true ? 1 : 0,
			tools: typeof tools === "string" ? tools : "[]",
			error: typeof error === "string" ? error : null,
			updated_at: typeof updatedAt === "number" ? updatedAt : 0
		};
	}
}

/** The bundled package extensions' switches, one document per extension. */
export class FirestoreExtensionStore implements ExtensionStore {
	private readonly client: FirestoreClient;

	constructor(client: FirestoreClient) {
		this.client = client;
	}

	async list(): Promise<ExtensionRow[]> {
		const rows: ExtensionRow[] = [];
		let lower: string | undefined;
		for (;;) {
			const documents = await this.client.query({
				collection: "extensions",
				descending: false,
				...(lower === undefined ? {} : { lower }),
				limit: 300
			});
			for (const document of documents) {
				const row = this.rowOf(document);
				if (row !== undefined) rows.push(row);
			}
			const last = documents.at(-1);
			if (documents.length < 300 || last === undefined) break;
			lower = `extensions/${last.id}\u007f`;
		}
		return rows.sort((left, right) => left.name.localeCompare(right.name));
	}

	async get(name: string): Promise<ExtensionRow | undefined> {
		const document = await this.client.get(`extensions/${keyOf(name)}`);
		return document === undefined ? undefined : this.rowOf(document);
	}

	async put(row: ExtensionRow): Promise<void> {
		await this.client.commit([
			this.client.fieldsOf(`extensions/${keyOf(row.name)}`, {
				name: row.name,
				enabled: row.enabled === 1,
				// A map, so the settings read as settings in the console.
				config: parseExtensionConfig(row.config),
				updatedAt: row.updated_at
			})
		]);
	}

	async delete(name: string): Promise<void> {
		await this.client.commit([this.client.remove(`extensions/${keyOf(name)}`)]);
	}

	private rowOf(document: FsDocument): ExtensionRow | undefined {
		const fields = document.fields;
		const name = fields.name;
		if (typeof name !== "string") return undefined;
		const updatedAt = fields.updatedAt;
		// The settings are a map; a document written by an older build may carry
		// the JSON text instead, and one written before settings existed carries
		// neither.
		const stored = fields.config;
		const config =
			typeof stored === "string"
				? extensionConfigText(parseExtensionConfig(stored))
				: extensionConfigText(parseExtensionConfig(JSON.stringify(stored ?? {})));
		return {
			name,
			enabled: fields.enabled === true ? 1 : 0,
			config,
			updated_at: typeof updatedAt === "number" ? updatedAt : 0
		};
	}
}

/**
 * Firestore 위의 AG-UI 스레드 표: 스레드 하나가 `aguiThreads/{threadId}` 문서 하나다 —
 * SQLite 의 `agui_threads` 한 줄과 같은 자리로, 대화·상태·제목을 함께 둔다.
 *
 * 쓰기는 자기 필드만 쓴다(`updateMask`). 그래서 상태를 저장해도 제목이 지워지지
 * 않고, 제목을 저장해도 상태를 다시 내려받지 않는다. 목록·제목·상태를 읽을 때는
 * `state` 처럼 큰 필드를 빼고 필요한 필드만 받는다.
 */
export class FirestoreThreads implements AgentThreads {
	private readonly client: FirestoreClient;

	constructor(client: FirestoreClient) {
		this.client = client;
	}

	async conversation(threadId: string): Promise<string | undefined> {
		const document = await this.client.get(pathOf(threadId), ["conversationId"]);
		const conversationId = document?.fields.conversationId;
		return typeof conversationId === "string" ? conversationId : undefined;
	}

	async link(threadId: string, conversationId: string): Promise<void> {
		// 이미 있는 문서는 그대로 둔다(먼저 쓴 쪽이 이긴다). 상태·제목은 건드리지 않는다.
		try {
			await this.client.commit([this.client.create(pathOf(threadId), { threadId, conversationId })]);
			return;
		} catch (error) {
			if (!isConflict(error)) throw error;
		}
		// 문서는 있는데 아직 대화가 이어지지 않았으면(`POST /_import` 가 상태를 먼저 썼다) 그 필드만 채운다.
		const document = await this.client.get(pathOf(threadId), ["conversationId"]);
		if (document === undefined || typeof document.fields.conversationId === "string") return;
		await this.client
			.commit([this.client.patch(pathOf(threadId), { conversationId }, preconditionOf(document))])
			.catch((error: unknown) => {
				if (!isConflict(error)) throw error;
			});
	}

	async list(): Promise<string[]> {
		const ids: string[] = [];
		let lower: string | undefined;
		for (;;) {
			// `state` 는 내려받지 않는다: 이름과 이어짐만 있으면 목록이 선다.
			const documents = await this.client.query({
				collection: "aguiThreads",
				descending: false,
				...(lower === undefined ? {} : { lower }),
				limit: 300,
				fields: ["threadId", "conversationId"]
			});
			for (const document of documents) {
				// 이어지지 않은 문서는 제목이나 상태만 있는 자리다(스레드가 아니다).
				if (typeof document.fields.conversationId !== "string") continue;
				const threadId = document.fields.threadId;
				ids.push(typeof threadId === "string" ? threadId : document.id);
			}
			const last = documents.at(-1);
			if (documents.length < 300 || last === undefined) break;
			lower = `aguiThreads/${last.id}\u007f`;
		}
		return ids;
	}

	async state(threadId: string): Promise<Record<string, unknown>> {
		const document = await this.client.get(pathOf(threadId), ["state"]);
		const stored = document?.fields.state;
		if (typeof stored !== "string") return {};
		try {
			const parsed: unknown = JSON.parse(stored);
			return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		} catch {
			return {};
		}
	}

	async saveState(threadId: string, state: Record<string, unknown>): Promise<void> {
		// `state` 만 쓴다: 대화·제목 필드는 그대로 남는다. 아직 문서가 없는 스레드
		// (대화 id 로 온 실행의 첫 상태)면 그 필드만 가진 문서를 만든다.
		const stored = JSON.stringify(state);
		try {
			await this.client.commit([this.client.patch(pathOf(threadId), { state: stored })]);
		} catch (error) {
			if (!(error instanceof FirestoreError && error.status === 404)) throw error;
			await this.client.commit([this.client.create(pathOf(threadId), { threadId, state: stored })]);
		}
	}

	async titles(threadIds: readonly string[]): Promise<Map<string, string>> {
		const titles = new Map<string, string>();
		if (threadIds.length === 0) return titles;
		// 스레드 id 와 문서 경로를 함께 들고 있어야 batchGet 결과를 되살릴 수 있다.
		const paths = new Map<string, string>();
		for (const threadId of threadIds) paths.set(pathOf(threadId), threadId);
		// `state` 는 내려받지 않는다: 제목만 있으면 목록이 선다.
		const found = await this.client.getMany([...paths.keys()], ["title"]);
		for (const [relative, document] of found) {
			const threadId = paths.get(relative);
			const title = document.fields.title;
			if (threadId === undefined || typeof title !== "string") continue;
			titles.set(threadId, title);
		}
		return titles;
	}

	async saveTitle(threadId: string, title: string): Promise<void> {
		// 첫 질문이 제목이다: 이미 있는 제목은 그대로 둔다(먼저 쓴 쪽이 이긴다).
		const document = await this.client.get(pathOf(threadId), ["title"]);
		if (document !== undefined && typeof document.fields.title === "string") return;
		const write =
			document === undefined
				? this.client.create(pathOf(threadId), { threadId, title })
				: this.client.patch(pathOf(threadId), { title }, preconditionOf(document));
		try {
			await this.client.commit([write]);
		} catch (error) {
			if (!isConflict(error)) throw error;
		}
	}
}

/** `aguiThreads` 문서의 상대 경로. */
function pathOf(threadId: string): string {
	return `aguiThreads/${keyOf(threadId)}`;
}

/**
 * 먼저 쓴 쪽과 부딪혔다는 응답인지: 문서가 이미 있다는 `409`(ALREADY_EXISTS) 또는
 * 읽은 판이 바뀌었다는 `400`(FAILED_PRECONDITION, "the stored version … does not match").
 */
function isConflict(error: unknown): boolean {
	return error instanceof FirestoreError && (error.status === 409 || error.status === 400);
}

/** 이미 읽은 문서를 그대로 쓸 때의 선조건: 그 사이에 바뀌었으면 FAILED_PRECONDITION 으로 거절된다. */
function preconditionOf(document: FsDocument): FsPrecondition {
	return document.updateTime === undefined ? { exists: true } : { updateTime: document.updateTime };
}

/**
 * 환경변수에서 읽은 설정으로 클라이언트 하나를 만든다.
 * `projectId` 는 부르는 쪽이 정하고, 데이터베이스는 `FIRESTORE_DATABASE`(없으면 `(default)`).
 */
export function firestoreClient(projectId: string): FirestoreClient {
	const env = process.env;
	const emulator = env.FIRESTORE_EMULATOR_HOST?.trim();
	const configured = env.FIRESTORE_BASE_URL?.trim();
	const baseUrl =
		configured !== undefined && configured !== ""
			? configured
			: emulator === undefined || emulator === ""
				? undefined
				: `http://${emulator}/v1`;
	const accessToken = env.GOOGLE_ACCESS_TOKEN?.trim() ?? "";
	return new FirestoreClient({
		projectId,
		databaseId: env.FIRESTORE_DATABASE?.trim() || "(default)",
		...(baseUrl === undefined ? {} : { baseUrl }),
		...(accessToken === "" ? {} : { accessToken })
	});
}

/**
 * `SettingsStore` over one Firestore document (`settings/providers`): the
 * provider switches, the saved API keys and the chosen model, as one JSON
 * string. The same document shape the SQLite store keeps in one row, so a
 * snapshot moves between them unchanged.
 */
export class FirestoreSettingsStore implements SettingsStore {
	private readonly client: FirestoreClient;
	private readonly path = "settings/providers";

	constructor(client: FirestoreClient) {
		this.client = client;
	}

	async read(): Promise<AgentSettings> {
		const document = await this.client.get(this.path);
		const value = document?.fields.value;
		if (typeof value !== "string" || value.trim() === "") return EMPTY_SETTINGS;
		try {
			return normalizeSettings(JSON.parse(value) as unknown);
		} catch {
			return EMPTY_SETTINGS;
		}
	}

	async write(settings: AgentSettings): Promise<void> {
		await this.client.commit([
			this.client.fieldsOf(this.path, {
				value: JSON.stringify(normalizeSettings(settings)),
				updatedAt: Date.now()
			})
		]);
	}
}

/** Firestore 저장소를 연다. */
export async function openFirestoreStorage(client: FirestoreClient): Promise<FirestoreStorage> {
	return FirestoreStorage.open(client);
}
