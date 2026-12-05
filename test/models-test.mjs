#!/usr/bin/env node
// 프로바이더·모델 카탈로그 시험:
//   node test/models-test.mjs
//  - 프로바이더별 모델 목록: 프로바이더마다 4~6개만 큐레이션하고(카탈로그 전체가 아니라),
//    id 는 pi-ai 카탈로그에서 오고, provider 를 달고, picker 순서가 고정된다.
//  - 설정된 프로바이더만 목록에 들어간다 (키가 있는 것 + 타깃이 기본으로 가진 것).
//  - 모델 id 해석: 목록의 id, `<provider>/<id>`, OpenRouter 의 `vendor/model`,
//    그 밖의 커스텀 id — 모두 같은 레지스트리에서 실제 Model 로 풀린다 (pi-durable 이 찾을 수 있게).
//  - 런타임이 주는 builtIn 프로바이더(Workers AI)를 끄면 그 "끔"이 저장·재로드·
//    move 뒤에도 남는다 (미설정 = 기본 켜짐과 구분된다).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { KEYED_PROVIDERS, PROVIDERS, modelsFor, providerOf } from "../src/agent/models.ts";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { Agent } from "../src/agent/core.ts";
import { ModelCatalog } from "../src/agent/registry.ts";
import {
	MemorySettingsStore,
	ModelSettings,
	SqlSettingsStore,
	defaultEnabled,
	normalizeSettings
} from "../src/agent/settings.ts";

let passed = 0;
const failures = [];
function check(name, condition, detail) {
	if (condition) {
		passed += 1;
		console.log(`  ok   ${name}`);
		return;
	}
	failures.push(name);
	console.log(`  FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`);
}

// ── 카탈로그 ───────────────────────────────────────────────────────────
check("프로바이더는 다섯", PROVIDERS.length === 5 && KEYED_PROVIDERS.length === 4, PROVIDERS.map((p) => p.id).join(","));
check(
	"키가 필요한 프로바이더에는 환경변수와 키 발급 주소가 있다",
	KEYED_PROVIDERS.every((provider) => provider.env !== "" && provider.keyUrl !== "")
);
check(
	"프로바이더마다 대표 모델이 목록 맨 위에 있다",
	PROVIDERS.every((provider) => provider.models[0]?.id === provider.representative),
	PROVIDERS.map((provider) => `${provider.id}:${provider.models[0]?.id}`).join(",")
);
check(
	"프로바이더마다 4~6개만 노출한다 (카탈로그 전체가 아니다)",
	PROVIDERS.every((provider) => provider.models.length >= 4 && provider.models.length <= 6),
	PROVIDERS.map((provider) => `${provider.id}:${provider.models.length}`).join(",")
);

const google = modelsFor(["google"]);
check("Google 목록은 큐레이션 다섯 개다", google.length === 5, String(google.length));
check(
	"Google 의 대표 모델 gemini-3.5-flash-lite 가 맨 위에 있다",
	google[0].id === "gemini-3.5-flash-lite" && google[0].label === "Gemini 3.5 Flash Lite",
	JSON.stringify(google[0])
);
check(
	"Google 목록은 확정한 순서 그대로다",
	JSON.stringify(google.map((model) => model.id)) ===
		JSON.stringify([
			"gemini-3.5-flash-lite",
			"gemini-3.5-flash",
			"gemini-2.5-flash",
			"gemini-2.5-flash-lite",
			"gemini-2.5-pro"
		]),
	google.map((model) => model.id).join(",")
);
check(
	"다른 프로바이더도 확정한 대표 모델로 시작한다",
	["anthropic", "openai", "cloudflare-workers-ai", "openrouter"].every(
		(id) => modelsFor([id])[0]?.id === PROVIDERS.find((provider) => provider.id === id)?.representative
	)
);
check(
	"큐레이션한 모델은 pi-ai 이름을 라벨로 쓴다",
	google.every((model) => model.label !== "" && model.label !== model.id) &&
		modelsFor(["openrouter"]).every((model) => model.label !== ""),
	google.map((model) => `${model.id}=${model.label}`).join(",")
);
check(
	"모델마다 provider 가 있다",
	google.every((model) => model.provider === "google") && modelsFor(["openai"]).every((model) => model.provider === "openai")
);

const both = modelsFor(["google", "openai"]);
check(
	"두 프로바이더 목록은 provider 순서로 묶인다",
	both[0].provider === "google" && both[both.length - 1].provider === "openai" && both.length === google.length + modelsFor(["openai"]).length
);
check(
	"키를 준 순서가 달라도 목록 순서는 같다",
	JSON.stringify(modelsFor(["openai", "google"])) === JSON.stringify(both)
);
check(
	"모델 id 는 목록 안에서 유일하다",
	new Set(both.map((model) => model.id)).size === both.length
);

// ── 무엇이 설정되었나 ──────────────────────────────────────────────────
// 프로바이더를 켜고 키를 저장하는 판단은 `ModelSettings` 가 한다 (server-test 의
// /settings 시험이 본다). 여기서는 카탈로그가 다섯 프로바이더만 다루는지만 본다.
check(
	"카탈로그는 다섯 프로바이더만 노출한다",
	JSON.stringify(PROVIDERS.map((provider) => provider.id)) ===
		JSON.stringify(["cloudflare-workers-ai", "google", "openai", "anthropic", "openrouter"]),
	PROVIDERS.map((provider) => provider.id).join(",")
);

// ── id 해석 ────────────────────────────────────────────────────────────
check(
	"<provider>/<id> 는 그 프로바이더를 가리킨다",
	JSON.stringify(providerOf("openai/gpt-5.4-mini")) === JSON.stringify({ provider: "openai", id: "gpt-5.4-mini" }),
	JSON.stringify(providerOf("openai/gpt-5.4-mini"))
);
check(
	"OpenRouter id 의 vendor 는 프로바이더가 아니다",
	JSON.stringify(providerOf("openrouter/anthropic/claude-sonnet-5.5")) ===
		JSON.stringify({ provider: "openrouter", id: "anthropic/claude-sonnet-5.5" })
);
check("프로바이더가 없는 id 는 undefined", providerOf("gemini-3.5-flash") === undefined);

// ── 레지스트리 ─────────────────────────────────────────────────────────
const sources = [
	{ id: "google", provider: googleProvider() },
	{ id: "openai", provider: openaiProvider() },
	{ id: "openrouter", provider: openrouterProvider() }
];
const catalog = new ModelCatalog(sources);
const list = catalog.modelList();

check("기본 모델은 첫 프로바이더의 대표 모델", list.default === "gemini-3.5-flash-lite", list.default);
check("목록은 등록된 프로바이더의 모델을 모두 담는다", list.models.length === modelsFor(["google", "openai", "openrouter"]).length);

const listed = catalog.resolve("gemini-2.5-pro");
check("목록의 id 가 그 모델로 풀린다", listed?.provider === "google" && listed?.id === "gemini-2.5-pro", JSON.stringify(listed?.id));
check("레지스트리도 같은 모델을 찾는다", catalog.registry.getModel("google", "gemini-2.5-pro")?.id === "gemini-2.5-pro");

// 목록에 없어도 `<provider>/<id>` 는 그 프로바이더의 것이다. `openai/gpt-5.4-mini`
// 는 OpenRouter 카탈로그에도 있지만 앞의 openai 가 켜져 있으므로 OpenAI 의 것으로
// 풀린다 (OpenRouter 로 보내려면 `openrouter/openai/…` 처럼 명시한다).
check(
	"<provider>/<id> 는 그 프로바이더의 모델로 풀린다 (다른 프로바이더의 같은 모양 id 보다 먼저)",
	catalog.resolve("openai/gpt-5.4-mini")?.provider === "openai" &&
		catalog.resolve("openai/gpt-5.4-mini")?.id === "gpt-5.4-mini",
	JSON.stringify({ provider: catalog.resolve("openai/gpt-5.4-mini")?.provider, id: catalog.resolve("openai/gpt-5.4-mini")?.id })
);
const outside = catalog.resolve("gemini-3.8-flash");
check(
	"큐레이션 밖 모델도 그 프로바이더의 모델로 풀린다 (Google 카탈로그에 있다)",
	outside?.provider === "google" && outside?.id === "gemini-3.8-flash",
	JSON.stringify(outside?.id)
);
const prefixed = catalog.resolve("openrouter/anthropic/claude-sonnet-5-5");
check(
	"목록에 없는 `<provider>/<id>` 는 그 프로바이더의 커스텀 모델로 풀린다",
	prefixed?.provider === "openrouter" && prefixed?.id === "anthropic/claude-sonnet-5-5",
	JSON.stringify({ provider: prefixed?.provider, id: prefixed?.id })
);

// 꺼진 프로바이더를 이름에 붙인 id 는 다른 프로바이더로 넘어가지 않는다.
// 이것이 `openai/gpt-6-luna` 가 Workers AI 로 가서 엉뚱한 과금 오류를 내던 길이다.
const googleOnly = new ModelCatalog([{ id: "google", provider: googleProvider() }]);
check(
	"꺼진 프로바이더를 이름에 붙인 id 는 해석되지 않는다 (첫 프로바이더로 넘어가지 않는다)",
	googleOnly.resolve("anthropic/claude-sonnet-5-5") === undefined,
	JSON.stringify(googleOnly.resolve("anthropic/claude-sonnet-5-5")?.provider)
);
check(
	"꺼진 openai 를 이름에 붙인 커스텀 id 도 해석되지 않는다",
	googleOnly.resolve("openai/gpt-6-luna") === undefined,
	JSON.stringify(googleOnly.resolve("openai/gpt-6-luna")?.provider)
);
check(
	"꺼진 Workers AI 의 @cf/ id 도 해석되지 않는다",
	googleOnly.resolve("@cf/meta/llama-9") === undefined,
	JSON.stringify(googleOnly.resolve("@cf/meta/llama-9")?.provider)
);
check(
	"꺼진 OpenRouter 모양(vendor/model) id 도 해석되지 않는다",
	googleOnly.resolve("x-ai/grok-9") === undefined,
	JSON.stringify(googleOnly.resolve("x-ai/grok-9")?.provider)
);
const withoutOpenai = new ModelCatalog([
	{ id: "google", provider: googleProvider() },
	{ id: "openrouter", provider: openrouterProvider() }
]);
check(
	"openai 가 꺼져 있으면 openai/… 커스텀 id 는 OpenRouter 로 우회하지 않는다",
	withoutOpenai.resolve("openai/gpt-6-luna") === undefined,
	JSON.stringify(withoutOpenai.resolve("openai/gpt-6-luna")?.provider)
);
check(
	"같은 배포에서도 openrouter/… 는 OpenRouter 의 커스텀 모델로 풀린다",
	withoutOpenai.resolve("openrouter/openai/gpt-6-luna")?.provider === "openrouter" &&
		withoutOpenai.resolve("openrouter/openai/gpt-6-luna")?.id === "openai/gpt-6-luna",
	JSON.stringify(withoutOpenai.resolve("openrouter/openai/gpt-6-luna")?.provider)
);

// 커스텀 id: 카탈로그에 없어도 그 프로바이더의 transport 로 만들고, 레지스트리에 등록해
// pi-durable 이 provider+modelId 로 다시 찾을 수 있게 한다.
const custom = catalog.resolve("openai/gpt-9-ultra");
check(
	"카탈로그에 없는 커스텀 id 도 OpenA​I 로 풀린다",
	custom !== undefined && custom.provider === "openai" && custom.id === "gpt-9-ultra",
	JSON.stringify({ provider: custom?.provider, id: custom?.id })
);
check(
	"켜진 프로바이더를 이름에 붙인 커스텀 id 는 그 프로바이더로 풀린다",
	catalog.resolve("openai/gpt-6-luna")?.provider === "openai" &&
		catalog.resolve("openai/gpt-6-luna")?.id === "gpt-6-luna",
	JSON.stringify(catalog.resolve("openai/gpt-6-luna")?.provider)
);
check(
	"커스텀 모델은 레지스트리에 등록되어 pi-durable 이 다시 찾는다",
	catalog.registry.getModel("openai", "gpt-9-ultra") === custom
);
check(
	"커스텀 모델은 중립적인 한도·비용·추론 설정을 쓴다",
	custom?.contextWindow === 128000 && custom?.maxTokens === 8192 && custom?.cost.output === 0 && custom?.reasoning === false,
	JSON.stringify({ c: custom?.contextWindow, m: custom?.maxTokens, r: custom?.reasoning })
);
check(
	"같은 커스텀 id 는 같은 모델 객체다",
	catalog.resolve("openai/gpt-9-ultra") === custom
);

const vendorModel = catalog.resolve("x-ai/grok-4.7");
check(
	"OpenRouter 모양의 id (vendor/model) 는 OpenRouter 로 간다 (목록 밖이어도)",
	vendorModel?.provider === "openrouter" && vendorModel?.id === "x-ai/grok-4.7",
	JSON.stringify({ provider: vendorModel?.provider, id: vendorModel?.id })
);
check("빈 id 는 풀리지 않는다", catalog.resolve("   ") === undefined);
check(
	"저장된 세션의 {provider, modelId} 도 풀린다",
	catalog.resolve({ provider: "openai", modelId: "openai/gpt-5.4-mini" })?.id === "openai/gpt-5.4-mini"
);

// 기본 모델: <provider>/<id>, 커스텀 id 둘 다 목록에 들어오고, 그 프로바이더로 풀린다.
const withCustomDefault = new ModelCatalog(sources, { defaultModel: "openai/gpt-9-ultra" });
check(
	"커스텀 기본 모델은 레지스트리에 등록되고 기본으로 보고된다",
	withCustomDefault.defaultModel.provider === "openai" && withCustomDefault.modelList().default === "gpt-9-ultra",
	withCustomDefault.modelList().default
);
check(
	"커스텀 기본 모델도 /models 목록에 들어 있다",
	withCustomDefault.modelList().models.some((model) => model.id === "gpt-9-ultra" && model.provider === "openai"),
	JSON.stringify(withCustomDefault.modelList().models.slice(-2))
);
check(
	"커스텀 기본 모델은 custom 표시로 들어 있다 (picker 가 Custom… 으로 그린다)",
	withCustomDefault.modelList().models.find((model) => model.id === "gpt-9-ultra")?.custom === true,
	JSON.stringify(withCustomDefault.modelList().models.find((model) => model.id === "gpt-9-ultra"))
);
check(
	"카탈로그가 실제로 가진 모델에는 custom 표시가 없다",
	withCustomDefault.modelList().models.every((model) => model.custom !== true || model.id === "gpt-9-ultra"),
	JSON.stringify(withCustomDefault.modelList().models.filter((model) => model.custom === true).map((model) => model.id))
);

const prefixedDefault = new ModelCatalog(sources, { defaultModel: "openrouter/anthropic/claude-sonnet-5.5" });
check(
	"<provider>/<id> 기본 모델도 그 프로바이더로 풀린다",
	prefixedDefault.defaultModel.provider === "openrouter" &&
		prefixedDefault.defaultModel.id === "anthropic/claude-sonnet-5.5",
	JSON.stringify({ provider: prefixedDefault.defaultModel.provider, id: prefixedDefault.defaultModel.id })
);

const noGoogle = new ModelCatalog(
	[
		{ id: "openai", provider: openaiProvider() },
		{ id: "openrouter", provider: openrouterProvider() }
	],
	{ defaultModel: "google/gemini-9-flash" }
);
check(
	"키 없는 프로바이더를 가리키는 기본 모델은 첫 프로바이더의 대표 모델로 떨어진다",
	noGoogle.defaultModel.provider === "openai" && noGoogle.modelList().default === "gpt-5.4",
	JSON.stringify({ provider: noGoogle.defaultModel.provider, id: noGoogle.modelList().default })
);

// ── 턴마다 프로바이더를 바꾼다 (faux 프로바이더 — 네트워크 없이) ────────
// 한 대화가 Google 모델로 시작해 OpenAI 모델로, 다시 카탈로그에 없는 커스텀 id 로
// 옮겨 간다. pi-durable 은 세션에 저장된 provider+modelId 를 레지스트리에서 다시
// 찾으므로, 두 번째 프로바이더와 커스텀 모델이 실제로 그 턴을 답해야 한다.
const googleFaux = fauxProvider({ provider: "google", api: "faux", models: [{ id: "gemini-faux" }] });
const openaiFaux = fauxProvider({ provider: "openai", api: "faux", models: [{ id: "gpt-faux" }] });
const switching = new ModelCatalog([
	{ id: "google", provider: googleFaux.provider },
	{ id: "openai", provider: openaiFaux.provider }
]);
const storage = new MemoryStorage();
const harness = await Harness.open(
	storage,
	{ models: switching.registry, registry: createRegistry() },
	BACKGROUND_CONTEXT
);
const conversation = await harness.createConversation(
	{ ownership: { kind: "ownerless" }, agent: { model: { provider: "google", modelId: "gemini-faux" } } },
	BACKGROUND_CONTEXT
);

/** One turn: switch to `model` when given, submit, and wait for the answer. */
async function turn(model) {
	googleFaux.setResponses([fauxAssistantMessage("google answered")]);
	openaiFaux.setResponses([fauxAssistantMessage("openai answered")]);
	if (model !== undefined) {
		await conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT);
	}
	const requestId = crypto.randomUUID();
	await conversation.submit({ type: "input", content: "안녕", requestId }, BACKGROUND_CONTEXT);
	const record = await storage.submissionByRequest(conversation.id, requestId, BACKGROUND_CONTEXT);
	const submission = await harness.submission(record.id, BACKGROUND_CONTEXT);
	return submission.wait(BACKGROUND_CONTEXT);
}

const first = await turn(undefined);
check("첫 턴은 기본 프로바이더(Google)에서 답한다", first.status === "done" && googleFaux.state.callCount === 1, JSON.stringify(first));
const second = await turn(switching.resolve("openai/gpt-faux"));
check(
	"둘째 턴은 OpenAI 모델로 바뀌어 답한다",
	second.status === "done" && openaiFaux.state.callCount === 1 && googleFaux.state.callCount === 1,
	JSON.stringify({ settled: second.status, google: googleFaux.state.callCount, openai: openaiFaux.state.callCount })
);
const third = await turn(switching.resolve("openai/gpt-9-ultra"));
const current = (await conversation.agent(BACKGROUND_CONTEXT)).model;
check(
	"셋째 턴은 카탈로그에 없는 커스텀 id 로 답한다",
	third.status === "done" && openaiFaux.state.callCount === 2,
	JSON.stringify({ settled: third.status, openai: openaiFaux.state.callCount })
);
check(
	"세션은 마지막 모델(provider 와 id)을 기억한다",
	current?.provider === "openai" && current?.modelId === "gpt-9-ultra",
	JSON.stringify(current)
);

// ── 설정이 ctx.run 의 모델을 정한다 (웹 UI 없이 들어오는 호출) ────────────
// 슬랙 같은 확장은 `ctx.run` 으로 들어온다. 그 턴도 웹 UI 에서 저장한 기본 모델과
// 키를 그대로 쓴다: 여기서는 런타임이 주는 provider(faux)로 그 경로를 확인한다.
const settingsFaux = fauxProvider({ provider: "genesys", api: "faux", models: [{ id: "faux-1" }] });
const settingsCatalog = new ModelCatalog();
const settingsStore = new MemorySettingsStore();
const modelSettings = new ModelSettings({
	store: settingsStore,
	catalog: settingsCatalog,
	available: ["cloudflare-workers-ai"],
	runtimeProvider: () => settingsFaux.provider
});
await modelSettings.load();
await modelSettings.setDefaultModel("faux-1");
check("저장한 기본 모델이 카탈로그의 기본이 된다", settingsCatalog.modelList().default === "faux-1", settingsCatalog.modelList().default);

const loaded = new Map();
let nextConversation = 1;
function settingsConversation() {
	const id = String(nextConversation++);
	const conversation = {
		id,
		async exists() {
			return loaded.has(id);
		},
		async settings() {
			return {};
		},
		async configure() {},
		async setModel() {},
		async messages() {
			return [];
		},
		async entries() {
			return { items: [] };
		},
		async watch() {
			return { start() {}, stop() {} };
		},
		async submit() {
			settingsFaux.setResponses([fauxAssistantMessage("settings answered")]);
			return { operationId: "op" };
		},
		async wait() {
			return { status: "done", text: "settings answered" };
		},
		async abort() {}
	};
	loaded.set(id, conversation);
	return conversation;
}
const settingsAgent = new Agent({
	conversations: {
		create: async () => settingsConversation(),
		get: (id) => loaded.get(id),
		list: async () => []
	},
	threads: {
		conversation: async () => undefined,
		link: async () => undefined,
		list: async () => [],
		state: async () => ({}),
		saveState: async () => undefined,
		titles: async () => new Map(),
		saveTitle: async () => undefined
	},
	models: () => settingsCatalog.models,
	resolveModel: (value) => settingsCatalog.resolve(value),
	defaultModel: () => settingsCatalog.defaultModel,
	settings: modelSettings,
	systemPrompt: ""
});
const ran = await settingsAgent.runForExtension({ threadId: "thr-settings", message: "안녕" });
check(
	"ctx.run 은 웹 UI 에서 저장한 기본 모델로 답한다",
	ran.status === "done" && ran.model === "faux-1" && ran.text === "settings answered",
	JSON.stringify(ran)
);

// 명시한 모델을 이 배포가 돌릴 수 없으면(그 프로바이더가 꺼져 있으면) 기본 모델로
// 답하지 않는다. 조용히 다른 모델로 답하면 부른 쪽은 자기가 고른 모델의 답으로 안다.
let refused = null;
try {
	await settingsAgent.runForExtension({ threadId: "thr-refused", message: "안녕", model: "openai/gpt-6-luna" });
} catch (error) {
	refused = error;
}
check(
	"꺼진 프로바이더를 명시한 실행은 기본 모델 대신 그 모델을 이름으로 거부한다",
	refused instanceof Error && refused.message.includes("openai/gpt-6-luna") && refused.message.includes("cannot run"),
	refused && refused.message
);

// ── Workers AI: 런타임이 주는 프로바이더를 끄면 꺼진 채로 남는다 ──────────
// Workers AI 는 키 없이 `AI` 바인딩으로 도는 builtIn 프로바이더라 설정 전에도
// 켜져 있다. 주인이 Settings 에서 끄면 그 "끔"은 미설정(기본 켜짐)과 구분돼야
// 하고, 저장·재로드·move 뒤에도 꺼진 채여야 한다.
const workersFaux = fauxProvider({
	provider: "cloudflare-workers-ai",
	api: "faux",
	models: [{ id: "faux-1" }]
});

function workersSettings(store) {
	const catalog = new ModelCatalog();
	const settings = new ModelSettings({
		store,
		catalog,
		available: ["cloudflare-workers-ai"],
		runtimeProvider: () => workersFaux.provider
	});
	return { catalog, settings };
}

check(
	"builtIn 프로바이더만 설정 전에 켜져 있다",
	defaultEnabled("cloudflare-workers-ai") && !defaultEnabled("google") && !defaultEnabled("openrouter")
);
check(
	"끈 builtIn 레코드는 normalizeSettings 가 남긴다",
	normalizeSettings({ providers: { "cloudflare-workers-ai": { enabled: false, apiKey: "" } } }).providers[
		"cloudflare-workers-ai"
	]?.enabled === false
);
check(
	"키 없는 keyed 프로바이더의 빈 레코드는 기존처럼 버린다",
	normalizeSettings({ providers: { google: { enabled: false, apiKey: "" } } }).providers.google === undefined
);

const memoryStore = new MemorySettingsStore();
const memory = workersSettings(memoryStore);
await memory.settings.load();
check(
	"Workers AI 는 설정 전에도 켜져 있다",
	memory.settings.view().providers[0]?.enabled === true && memory.catalog.modelList().models.length > 0,
	JSON.stringify(memory.settings.view().providers)
);
const offView = await memory.settings.setProvider("cloudflare-workers-ai", { enabled: false });
check(
	"POST /settings/providers/cloudflare-workers-ai { enabled: false } 가 끈다",
	offView.providers[0]?.enabled === false,
	JSON.stringify(offView.providers)
);
check(
	"끈 프로바이더의 모델은 /models 에서 빠진다",
	memory.catalog.modelList().models.length === 0,
	String(memory.catalog.modelList().models.length)
);
check(
	"저장소에도 끈 레코드가 남는다 (미설정과 구분)",
	(await memoryStore.read()).providers["cloudflare-workers-ai"]?.enabled === false,
	JSON.stringify(await memoryStore.read())
);
await memory.settings.reload();
check(
	"재로드 뒤에도 꺼져 있다",
	memory.settings.view().providers[0]?.enabled === false && memory.catalog.modelList().models.length === 0,
	JSON.stringify(memory.settings.view().providers)
);
const onView = await memory.settings.setProvider("cloudflare-workers-ai", { enabled: true });
check(
	"다시 켤 수 있고 모델 목록도 돌아온다",
	onView.providers[0]?.enabled === true && memory.catalog.modelList().models.length > 0,
	JSON.stringify(onView.providers)
);

// SQLite(`agent_settings`)에 저장한 뒤 새 인스턴스가 시작하는 것 = 재시작·재로드.
function sqlOver(db) {
	return {
		exec(query, ...bindings) {
			const statement = db.prepare(query);
			if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)) {
				const rows = statement.all(...bindings);
				return { toArray: () => rows };
			}
			statement.run(...bindings);
			return { toArray: () => [] };
		}
	};
}

const settingsDir = mkdtempSync(join(tmpdir(), "ownagent-settings-"));
const settingsDb = new DatabaseSync(join(settingsDir, "settings.db"));
const saved = workersSettings(new SqlSettingsStore(sqlOver(settingsDb)));
await saved.settings.load();
await saved.settings.setProvider("cloudflare-workers-ai", { enabled: false });
const restarted = workersSettings(new SqlSettingsStore(sqlOver(settingsDb)));
await restarted.settings.load();
check(
	"SQLite 에 저장한 끈 상태가 새 인스턴스 시작에도 유지된다",
	restarted.settings.view().providers[0]?.enabled === false && restarted.catalog.modelList().models.length === 0,
	JSON.stringify(restarted.settings.view().providers)
);
const snapshot = saved.settings.exported();
check(
	"_export 스냅샷이 끈 상태를 담는다",
	snapshot.providers["cloudflare-workers-ai"]?.enabled === false,
	JSON.stringify(snapshot)
);
const moved = workersSettings(new MemorySettingsStore());
await moved.settings.load();
await moved.settings.adopt(snapshot);
check(
	"move(adopt) 뒤에도 꺼져 있다",
	moved.settings.view().providers[0]?.enabled === false && moved.catalog.modelList().models.length === 0,
	JSON.stringify(moved.settings.view().providers)
);
settingsDb.close();
rmSync(settingsDir, { recursive: true, force: true });

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
