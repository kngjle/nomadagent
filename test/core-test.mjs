#!/usr/bin/env node
// 에이전트 코어 시험:
//   node test/core-test.mjs
//  - `GET /threads`(Agent.listThreads)가 pi 의 session id 대신 `/run` 이 받은
//    threadId 를 준다. threadId 가 없는 대화만 session id 로 남는다.
//  - parent 도 같은 규칙으로 이름이 바뀌고, 목록은 최근 10개를 오래된 것부터 준다.
//  - 웹 UI 는 그 순서를 그대로 뒤집어 최신 대화를 위에 두고, threadId 를 숫자로
//    정렬하지 않는다(threadId 는 UUID 다). 생성된 페이지의 `renderThreads` 를
//    작은 가짜 DOM 위에서 돌려, 그리는 순서와 글자까지 본다.
import vm from "node:vm";
import { Agent } from "../src/agent/core.ts";import { GEMINI_MODELS } from "../src/agent/models.ts";
import { page } from "../src/agent/ui.ts";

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

/** A session list as a runtime hands it over: one row per conversation. */
function fakeSessions(rows) {
	return {
		create: async () => {
			throw new Error("listThreads 는 대화를 만들지 않는다");
		},
		get(id) {
			const row = rows.find((item) => item.id === id);
			return {
				id,
				exists: async () => row !== undefined,
				entries: async () => ({ items: row?.entries ?? [] })
			};
		},
		list: async () => rows.map((row) => ({ id: row.id, parent: row.parent, busy: row.busy ?? false }))
	};
}

/** The thread store, from its `threadId -> sessionId` pairs and the titles each thread saved. */
function fakeThreads(links, savedTitles = []) {
	const map = new Map(links);
	const titled = new Map(savedTitles);
	return {
		session: async (threadId) => map.get(threadId),
		link: async (threadId, sessionId) => void map.set(threadId, sessionId),
		list: async () => [...map.keys()],
		state: async () => ({}),
		saveState: async () => {},
		titles: async (threadIds) => {
			const found = new Map();
			for (const threadId of threadIds) {
				if (titled.has(threadId)) found.set(threadId, titled.get(threadId));
			}
			return found;
		},
		saveTitle: async (threadId, title) => {
			if (!titled.has(threadId)) titled.set(threadId, title);
		}
	};
}

function agentWith({ sessions, threads }) {
	return new Agent({
		sessions,
		threads,
		models: GEMINI_MODELS,
		switchable: new Map(),
		defaultModel: GEMINI_MODELS[0],
		systemPrompt: ""
	});
}

/** One assistant entry, the way `lastAnswer` reads an answer. */
function answer(text) {
	return {
		id: 1,
		conversationId: 1,
		kind: "assistant",
		model: [{ role: "assistant", content: [{ type: "text", text }], timestamp: 1 }]
	};
}

const A = "6f2b1c4e-9a10-4c2b-9f00-7b3a1e2d4c55";
const B = "1d8e7f60-2b3c-4a5d-8e9f-0a1b2c3d4e5f";
const C = "c4a5b6d7-e8f9-4a0b-9c1d-2e3f4a5b6c7d";

// ── threadId 로 이름 붙이기 ─────────────────────────────────────────────
const agent = agentWith({
	sessions: fakeSessions([
		{ id: "1" },
		{ id: "2", entries: [answer("두 번째 대화의 답")] },
		{ id: "3", parent: "2" }
	]),
	threads: fakeThreads([
		[A, "1"],
		[B, "2"],
		[C, "3"]
	])
});
const threads = await agent.listThreads();
check(
	"대화는 클라이언트의 threadId 로, 오래된 것부터 온다",
	threads.map((info) => info.id).join(",") === [A, B, C].join(","),
	JSON.stringify(threads)
);
check(
	"pi 의 session id 는 목록에 나오지 않는다",
	!threads.some((info) => /^\d+$/.test(info.id)),
	threads.map((info) => info.id).join(",")
);
check("parent 도 threadId 로 바뀐다", threads[2]?.parent === B, JSON.stringify(threads[2]));
check("마지막 답은 그대로 온다", threads[1]?.lastAnswer === "두 번째 대화의 답", JSON.stringify(threads[1]));

// ── 저장된 제목이 있으면 그 대화는 기록을 읽지 않는다 ────────────────────
const titledAgent = agentWith({
	sessions: fakeSessions([{ id: "1" }, { id: "2", entries: [answer("두 번째 대화의 답")] }]),
	threads: fakeThreads([[A, "1"], [B, "2"]], [[B, "첫 질문으로 붙인 제목"]])
});
const titled = await titledAgent.listThreads();
check("제목이 있으면 그 제목으로 부른다", titled[1]?.title === "첫 질문으로 붙인 제목", JSON.stringify(titled[1]));
check(
	"제목이 있는 대화는 마지막 답을 읽지 않는다",
	titled[1]?.lastAnswer === undefined && titled[0]?.lastAnswer === undefined,
	JSON.stringify(titled)
);

// ── 이름이 없을 때 ──────────────────────────────────────────────────────
// 숫자 threadId 는 pi 의 session id 다: 링크가 없어도 그 id 의 제목을 찾는다.
const selfNamed = agentWith({
	sessions: fakeSessions([{ id: "7" }]),
	threads: fakeThreads([], [["7", "숫자 id 로 붙인 제목"]])
});
const named = await selfNamed.listThreads();
check("스레드가 없는 세션은 session id 로 제목을 찾는다", named[0]?.title === "숫자 id 로 붙인 제목", JSON.stringify(named));

const orphan = agentWith({ sessions: fakeSessions([{ id: "7", entries: [answer("혼자 남은 대화")] }]), threads: fakeThreads([]) });
const orphaned = await orphan.listThreads();
check("threadId 가 없으면 session id 로 남는다", orphaned[0]?.id === "7", JSON.stringify(orphaned));

// 숫자 threadId 는 pi 의 session id 다. 다른 세션의 이름으로 돌려주면
// 그 대화를 열었을 때 엉뚱한 세션이 이어진다.
const clash = agentWith({
	sessions: fakeSessions([{ id: "5" }, { id: "9" }]),
	threads: fakeThreads([["9", "5"]])
});
const clashed = await clash.listThreads();
check(
	"다른 세션 번호와 겹치는 threadId 는 이름으로 쓰지 않는다",
	clashed
		.map((info) => info.id)
		.sort()
		.join(",") === "5,9",
	JSON.stringify(clashed)
);

// ── 최근 10개 ───────────────────────────────────────────────────────────
const many = agentWith({
	sessions: fakeSessions(Array.from({ length: 12 }, (_, index) => ({ id: String(index + 1) }))),
	threads: fakeThreads([])
});
const recent = (await many.listThreads()).map((info) => info.id);
check("최근 10개만 준다", recent.length === 10, recent.join(","));
check("그 10개도 오래된 것부터다", recent[0] === "3" && recent[9] === "12", recent.join(","));

// ── 웹 UI ───────────────────────────────────────────────────────────────
const html = page("mybot");
check("웹 UI 는 threadId 를 숫자로 정렬하지 않는다", !html.includes("Number(b.id)"), html.match(/Number\(b\.id\)[^\n]{0,40}/)?.[0]);
check("웹 UI 는 /threads 의 순서를 뒤집어 최신을 위에 둔다", html.includes("threads.slice().reverse()"));
check("답이 없는 대화는 New conversation 이다", html.includes('label.textContent=title||"New conversation"'));
check("웹 UI 는 대화 id 를 화면에 쓰지 않는다", !html.includes("shortId"));
// 대화를 열면 그 기록을 받아 오는 동안 뜨는 안내 — 여기에도 id 는 붙지 않는다.
const openSource = html.slice(html.indexOf("function open(id){"), html.indexOf("function showWelcome(){"));
check(
	"이어가는 대화 안내에도 id 가 없다",
	openSource.includes("Loading conversation") && !/columnNote\([^)]*\bid\b/.test(openSource),
	openSource.match(/columnNote\([^)]*\)/g)?.join(" ")
);

// 페이지가 실제로 그리는 순서와 글자: 생성된 페이지에서 `renderThreads` 를
// 떠내, 작은 가짜 DOM 위에서 그대로 돌려 본다.
function drawSidebar(list, current) {
	const from = html.indexOf("function renderThreads(){");
	const to = html.indexOf("function loadThreads(){");
	const source = html.slice(from, to);
	const threadList = {
		textContent: "",
		children: [],
		appendChild(node) {
			this.children.push(node);
		}
	};
	const sandbox = {
		threads: list,
		threadId: current,
		threadList,
		document: {
			createElement(tag) {
				return {
					tagName: tag,
					children: [],
					className: "",
					textContent: "",
					classList: { add() {} },
					addEventListener() {},
					appendChild(node) {
						this.children.push(node);
					}
				};
			}
		}
	};
	vm.runInContext(source, vm.createContext(sandbox));
	sandbox.renderThreads();
	return threadList.children.map((item) => ({
		label: item.children[0].textContent,
		meta: item.children[1]?.textContent
	}));
}

const drawn = drawSidebar(
	[
		{ id: A, busy: false, lastAnswer: "" },
		{ id: B, busy: true, lastAnswer: "두 번째 대화의 답" }
	],
	B
);
check("웹 UI 는 최신 대화를 위에 그린다", drawn[0]?.label === "두 번째 대화의 답", JSON.stringify(drawn));
check("답이 없는 대화는 New conversation 으로 나온다", drawn[1]?.label === "New conversation", JSON.stringify(drawn));
check(
	"항목은 id 대신 돌고 있을 때만 running 을 붙인다",
	drawn[0]?.meta === "running" && drawn[1]?.meta === undefined,
	JSON.stringify(drawn)
);

const titledDrawing = drawSidebar(
	[{ id: B, busy: false, title: "첫 질문", lastAnswer: "두 번째 대화의 답" }],
	B
);
check("웹 UI 는 저장된 제목을 마지막 답보다 먼저 쓴다", titledDrawing[0]?.label === "첫 질문", JSON.stringify(titledDrawing));

console.log(`\n${passed} 통과, ${failures.length} 실패`);
if (failures.length > 0) {
	for (const name of failures) console.log(`  - ${name}`);
	process.exit(1);
}
