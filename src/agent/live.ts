/**
 * The live side of a conversation: the events a running turn has published,
 * and the streams that follow it.
 *
 * `POST /run` answered as JSON admits the turn and starts it in the background
 * (`Agent.acceptedRun`), and `GET /threads/:id` with `Accept: text/event-stream`
 * follows it (`Agent.subscribe`). Both meet here: the turn publishes every
 * AG-UI event it produces into its thread's log, and every subscriber of that
 * thread is handed the same events.
 *
 * A stream that joins a turn already running replays the log first. The
 * transcript it is given alongside holds only what pi has committed, and the
 * generation in flight is not committed until it ends — so the replay is what
 * lets a client that reconnected in the middle of an answer pick it up where it
 * stopped, without the text it already saw being sent again.
 *
 * The log lives in the process that runs the agent (the Durable Object, the
 * Node server), so it survives clients coming and going and nothing more: a
 * restart loses it, and a client that returns after one starts from the
 * transcript the thread holds.
 */

/** What one subscriber is handed next: an event, a heartbeat's worth of quiet, or the end. */
export type LiveNext =
	| { readonly kind: "event"; readonly event: unknown }
	| { readonly kind: "timeout" }
	| { readonly kind: "closed" };

/** A stream following one thread: the events so far, then every later one. */
export interface LiveSubscription {
	/**
	 * The events published before this subscription was made, in the order the
	 * turn produced them. Handing these out and joining the stream happen
	 * together, so no event is both replayed and delivered again.
	 */
	readonly replay: readonly unknown[];
	/** The next event; `timeout` when `quietMs` passed with none, `closed` at the end. */
	next(quietMs: number): Promise<LiveNext>;
	/** Stop following: the stream's own end, or a client that went away. */
	close(): void;
}

/** The most events one turn keeps for replay; a longer turn replays only what fitted. */
const MAX_LOG = 20_000;

/** Events queued for one subscriber that is not reading: it is dropped, and reconnects. */
const MAX_QUEUE = 4_096;

/** One turn of a thread, as it published its events. */
interface LiveRun {
	readonly runId: string;
	readonly events: unknown[];
}

/** One conversation's live side: the turns in it, and the streams watching it. */
interface LiveThread {
	readonly runs: LiveRun[];
	readonly subscribers: Set<Subscriber>;
}

const CLOSED: LiveNext = { kind: "closed" };
const TIMEOUT: LiveNext = { kind: "timeout" };

/** One stream's queue: what it has not been handed yet. */
class Subscriber implements LiveSubscription {
	replay: readonly unknown[] = [];
	/** Called with every event the thread publishes while this stream is attached. */
	private readonly onDropped: () => void;
	private queue: unknown[] = [];
	private ended = false;
	private woken: (() => void) | undefined;

	constructor(onDropped: () => void) {
		this.onDropped = onDropped;
	}

	/** Hand this stream one event; it waits in the queue until the stream reads it. */
	push(event: unknown): void {
		if (this.ended) return;
		if (this.queue.length >= MAX_QUEUE) {
			// The stream is not reading: drop it rather than grow without bound. Its
			// client reconnects and gets the log, so nothing is lost.
			this.close();
			return;
		}
		this.queue.push(event);
		this.wake();
	}

	async next(quietMs: number): Promise<LiveNext> {
		if (this.queue.length > 0) return { kind: "event", event: this.queue.shift() };
		if (this.ended || quietMs <= 0) return this.ended ? CLOSED : TIMEOUT;
		const reached = await new Promise<"woken" | "timeout">((resolve) => {
			const timer = setTimeout(() => {
				this.woken = undefined;
				resolve("timeout");
			}, quietMs);
			this.woken = () => {
				clearTimeout(timer);
				resolve("woken");
			};
		});
		this.woken = undefined;
		if (this.queue.length > 0) return { kind: "event", event: this.queue.shift() };
		return this.ended ? CLOSED : reached === "timeout" ? TIMEOUT : CLOSED;
	}

	close(): void {
		if (this.ended) return;
		this.ended = true;
		this.queue = [];
		this.wake();
		this.onDropped();
	}

	private wake(): void {
		const woken = this.woken;
		this.woken = undefined;
		woken?.();
	}
}

/**
 * The turns of each thread that write its live events, one at a time.
 *
 * `POST /run` answered `202` admits its prompt to pi at once, but a thread's
 * events have one writer: the run that holds the thread's turn. Two runs that
 * both wrote — a second `acceptedRun()` opening a watch of its own on the same
 * conversation, say — would publish every event of the conversation twice, and
 * a client would draw one answer as two. So a run asks for the turn with
 * `enter()`, which waits for the turn in progress, and gives it back with
 * `release()` once it has written its last event.
 */
export class PublishingTurns {
	/** Each thread's queue: the turn last asked for, and how many are in it. */
	private readonly threads = new Map<string, { tail: Promise<void>; waiting: number }>();

	/** Whether a turn of this thread holds it or waits for it now. */
	writes(threadId: string): boolean {
		return (this.threads.get(threadId)?.waiting ?? 0) > 0;
	}

	/**
	 * Wait for this thread's earlier turns, then hold it. `waited` says whether
	 * another turn held the thread when this one asked — a run admitted while
	 * one was writing. Every call must `release()`, a turn that writes nothing
	 * included, or the runs behind it wait forever.
	 */
	async enter(threadId: string): Promise<PublishingTurn> {
		const known = this.threads.get(threadId);
		const entry = known ?? { tail: Promise.resolve(), waiting: 0 };
		if (known === undefined) this.threads.set(threadId, entry);
		const waited = entry.waiting > 0;
		const previous = entry.tail;
		entry.waiting += 1;
		let finish!: () => void;
		const mine = new Promise<void>((resolve) => {
			finish = resolve;
		});
		// This turn's place in the queue: the next one waits for this one's end.
		entry.tail = previous.then(() => mine);
		await previous;

		let held = true;
		return {
			waited,
			release: () => {
				if (!held) return;
				held = false;
				entry.waiting -= 1;
				finish();
				if (entry.waiting === 0 && this.threads.get(threadId) === entry) this.threads.delete(threadId);
			}
		};
	}
}

/** One thread's turn, as `PublishingTurns.enter()` hands it over. */
export interface PublishingTurn {
	/** Whether another turn held the thread when this one asked for it. */
	readonly waited: boolean;
	/** Give the thread to the turn waiting behind this one. Idempotent. */
	release(): void;
}

/**
 * Every thread's live turns, in the one process that runs the agent. One
 * instance per `Agent`: the events of a turn and the streams following it are
 * the same conversation's, and no other deployment's request reaches them.
 */
export class LiveThreads {
	private readonly threads = new Map<string, LiveThread>();

	/** Open the log of one turn: the events from here on replay to whoever joins. */
	begin(threadId: string, runId: string): void {
		const thread = this.thread(threadId);
		if (thread.runs.some((run) => run.runId === runId)) return;
		thread.runs.push({ runId, events: [] });
	}

	/**
	 * Record one event of a turn and hand it to every stream following the
	 * thread. An event of a turn this hub does not know — one already ended —
	 * is dropped.
	 */
	publish(threadId: string, runId: string, event: unknown): void {
		const thread = this.threads.get(threadId);
		if (thread === undefined) return;
		const run = thread.runs.find((entry) => entry.runId === runId);
		if (run === undefined) return;
		if (run.events.length >= MAX_LOG) run.events.shift();
		run.events.push(event);
		for (const subscriber of thread.subscribers) subscriber.push(event);
	}

	/**
	 * End one turn. Its log goes with it: by the time a turn publishes its
	 * terminal event, its transcript entry is committed, so a client that joins
	 * now reads the answer from the thread rather than from a replay of it.
	 */
	end(threadId: string, runId: string): void {
		const thread = this.threads.get(threadId);
		if (thread === undefined) return;
		const at = thread.runs.findIndex((run) => run.runId === runId);
		if (at >= 0) thread.runs.splice(at, 1);
		if (thread.runs.length === 0 && thread.subscribers.size === 0) this.threads.delete(threadId);
	}

	/**
	 * Follow one thread: the events of the turns it has running, then every
	 * later one. Taking the replay and joining the stream is one step, so an
	 * event published at that moment is replayed or queued, never both and
	 * never neither.
	 */
	attach(threadId: string): LiveSubscription {
		const thread = this.thread(threadId);
		const subscriber = new Subscriber(() => {
			thread.subscribers.delete(subscriber);
			if (thread.runs.length === 0 && thread.subscribers.size === 0) this.threads.delete(threadId);
		});
		subscriber.replay = thread.runs.flatMap((run) => run.events.slice());
		thread.subscribers.add(subscriber);
		return subscriber;
	}

	private thread(threadId: string): LiveThread {
		const known = this.threads.get(threadId);
		if (known !== undefined) return known;
		const created: LiveThread = { runs: [], subscribers: new Set() };
		this.threads.set(threadId, created);
		return created;
	}
}
