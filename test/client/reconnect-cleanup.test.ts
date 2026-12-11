import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomSubscriptionOptions } from "~/lib/realtime";
import {
	HEARTBEAT_INTERVAL_MS,
	HEARTBEAT_TIMEOUT_MS,
	RECONNECT_BASE_DELAY_MS,
	RECONNECT_MAX_DELAY_MS,
	RECONNECT_MIN_DELAY_MS,
	getReconnectDelay,
	subscribeToRoom,
} from "~/lib/realtime";

type MessageListener = (event: { data: string }) => void;
type ErrorListener = () => void;
type CloseListener = (event: { code: number; reason?: string }) => void;
type WindowListener = () => void;

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSED = 3;

class FakeWebSocket {
	static instances: FakeWebSocket[] = [];

	readonly url: string;
	readyState = WS_CONNECTING;
	closed = false;
	sent: string[] = [];
	onopen: (() => void) | null = null;
	onmessage: MessageListener | null = null;
	onerror: ErrorListener | null = null;
	onclose: CloseListener | null = null;

	constructor(url: string) {
		this.url = url;
		FakeWebSocket.instances.push(this);
	}

	open() {
		this.readyState = WS_OPEN;
		this.onopen?.();
	}

	send(data: string) {
		if (this.readyState !== WS_OPEN) throw new Error("socket is not open");
		this.sent.push(data);
	}

	emit(data: string) {
		this.onmessage?.({ data });
	}

	fail() {
		this.onerror?.();
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		this.readyState = WS_CLOSED;
	}

	disconnect(code = 1006) {
		this.closed = true;
		this.readyState = WS_CLOSED;
		this.onclose?.({ code, reason: "" });
	}
}

function createWindowStub() {
	const listeners = new Map<string, Set<WindowListener>>();

	function set(type: string) {
		let matching = listeners.get(type);
		if (!matching) {
			matching = new Set();
			listeners.set(type, matching);
		}
		return matching;
	}

	const windowStub = {
		location: { protocol: "http:", host: "localhost:8787" },
		addEventListener: vi.fn((type: string, listener: WindowListener) => {
			set(type).add(listener);
		}),
		removeEventListener: vi.fn((type: string, listener: WindowListener) => {
			set(type).delete(listener);
		}),
	};

	return {
		windowStub,
		dispatch(type: string) {
			for (const listener of set(type)) listener();
		},
		count(type: string) {
			return set(type).size;
		},
	};
}

function createDocumentStub() {
	const listeners = new Set<WindowListener>();
	const documentStub = {
		hidden: false,
		addEventListener: vi.fn((type: string, listener: WindowListener) => {
			if (type === "visibilitychange") listeners.add(listener);
		}),
		removeEventListener: vi.fn((type: string, listener: WindowListener) => {
			if (type === "visibilitychange") listeners.delete(listener);
		}),
	};

	return {
		documentStub,
		setHidden(hidden: boolean) {
			documentStub.hidden = hidden;
			for (const listener of listeners) listener();
		},
		count() {
			return listeners.size;
		},
	};
}

let page: ReturnType<typeof createDocumentStub>;
let network: { onLine: boolean };
let browser: ReturnType<typeof createWindowStub>;

beforeEach(() => {
	FakeWebSocket.instances = [];
	vi.useFakeTimers();
	// Deterministic full jitter: the retry lands on the window ceiling.
	vi.spyOn(Math, "random").mockReturnValue(1);
	vi.stubGlobal("WebSocket", FakeWebSocket);
	browser = createWindowStub();
	vi.stubGlobal("window", browser.windowStub);
	page = createDocumentStub();
	vi.stubGlobal("document", page.documentStub);
	network = { onLine: true };
	vi.stubGlobal("navigator", network);
});

function firstSocket(): FakeWebSocket {
	const socket = FakeWebSocket.instances[0];
	if (!socket) throw new Error("expected a socket");
	return socket;
}

function latestSocket(): FakeWebSocket {
	const socket = FakeWebSocket.instances.at(-1);
	if (!socket) throw new Error("expected a socket");
	return socket;
}

function subscribe(
	overrides: Omit<RoomSubscriptionOptions, "transport"> = {},
) {
	const onMessage = vi.fn();
	const onOpen = vi.fn();
	const onState = vi.fn();
	const cleanup = subscribeToRoom(onMessage, {
		onOpen,
		onState,
		...overrides,
	});

	return { cleanup, onMessage, onOpen, onState };
}

describe("WebSocket reconnect lifecycle", () => {
	it("schedules exactly one reconnect and resyncs after the replacement opens", () => {
		// Arrange
		const { cleanup, onOpen, onState } = subscribe();
		const first = firstSocket();
		first.open();
		expect(onOpen).toHaveBeenCalledTimes(1);

		// Act: unexpected close at the transport layer.
		first.disconnect(1006);

		// Assert: close reports offline, then one retry starts after the window.
		expect(onState).toHaveBeenLastCalledWith("offline");
		vi.advanceTimersByTime(RECONNECT_BASE_DELAY_MS - 1);
		expect(FakeWebSocket.instances).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(FakeWebSocket.instances).toHaveLength(2);
		expect(onState).toHaveBeenLastCalledWith("reconnecting");

		const second = latestSocket();
		second.open();
		expect(onOpen).toHaveBeenCalledTimes(2);
		expect(onState).toHaveBeenLastCalledWith("open");

		// Act: a healthy replacement must not accumulate more sockets.
		vi.advanceTimersByTime(RECONNECT_BASE_DELAY_MS * 2);
		expect(FakeWebSocket.instances).toHaveLength(2);
		cleanup();
	});

	it("ignores duplicate error and close events while a retry is pending", () => {
		// Arrange
		const { cleanup } = subscribe();
		const socket = firstSocket();
		socket.open();

		// Act: error, close, and a duplicate close all arrive together.
		socket.fail();
		socket.disconnect(1006);
		socket.disconnect(1006);
		vi.advanceTimersByTime(RECONNECT_MAX_DELAY_MS);

		// Assert: exactly one replacement socket.
		expect(FakeWebSocket.instances).toHaveLength(2);
		cleanup();
	});

	it("recovers through the timeout fallback when error has no close event", () => {
		// Arrange
		const { cleanup } = subscribe();
		const socket = firstSocket();
		socket.open();

		// Act: error closes the transport but no close callback is delivered.
		socket.fail();
		vi.advanceTimersByTime(RECONNECT_BASE_DELAY_MS * 2 - 1);

		// Assert: the fallback settles the attempt at +1s, then backs off +1s.
		expect(FakeWebSocket.instances).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(FakeWebSocket.instances).toHaveLength(2);
		cleanup();
	});

	it("doubles the jitter window and caps it at thirty seconds", () => {
		// Arrange
		const ceiling = () => 1;
		const minimum = () => 0;

		// Assert: full jitter covers [floor, ceiling] with a capped ceiling.
		expect(getReconnectDelay(0, ceiling)).toBe(RECONNECT_BASE_DELAY_MS);
		expect(getReconnectDelay(1, ceiling)).toBe(2_000);
		expect(getReconnectDelay(2, ceiling)).toBe(4_000);
		expect(getReconnectDelay(3, () => 0.5)).toBe(4_000);
		expect(getReconnectDelay(5, ceiling)).toBe(RECONNECT_MAX_DELAY_MS);
		expect(getReconnectDelay(50, ceiling)).toBe(RECONNECT_MAX_DELAY_MS);
		expect(getReconnectDelay(0, minimum)).toBe(RECONNECT_MIN_DELAY_MS);
	});

	it("applies the capped backoff window to consecutive failed attempts", () => {
		// Arrange
		const { cleanup } = subscribe();
		let socket = firstSocket();
		socket.open();

		const delays = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
		let expectedSockets = 1;

		// Act + Assert: every failed replacement waits its full-jitter ceiling.
		for (const delay of delays) {
			socket.disconnect(1006);
			vi.advanceTimersByTime(delay - 1);
			expect(FakeWebSocket.instances).toHaveLength(expectedSockets);

			vi.advanceTimersByTime(1);
			expectedSockets += 1;
			expect(FakeWebSocket.instances).toHaveLength(expectedSockets);
			socket = latestSocket();
		}

		cleanup();
	});

	it("resets the retry state after a successful reopen", () => {
		// Arrange
		const { cleanup } = subscribe();
		const first = firstSocket();
		first.open();
		first.disconnect(1006);
		vi.advanceTimersByTime(RECONNECT_BASE_DELAY_MS);

		// Act: the second attempt opens, then fails again.
		const second = latestSocket();
		second.open();
		second.disconnect(1006);

		// Assert: the next wait is the base window again, not a doubled one.
		vi.advanceTimersByTime(RECONNECT_BASE_DELAY_MS - 1);
		expect(FakeWebSocket.instances).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(FakeWebSocket.instances).toHaveLength(3);
		cleanup();
	});

	it("reconnects after the heartbeat timeout closes a stale socket", () => {
		// Arrange
		const { cleanup, onState } = subscribe();
		const socket = firstSocket();
		socket.open();
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
		expect(socket.sent).toEqual(["ping"]);

		// Act: the pong never arrives.
		vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS);

		// Assert
		expect(socket.closed).toBe(true);
		expect(onState).toHaveBeenLastCalledWith("offline");
		vi.advanceTimersByTime(RECONNECT_BASE_DELAY_MS);
		expect(FakeWebSocket.instances).toHaveLength(2);
		cleanup();
	});
});

describe("cleanup and Strict Mode", () => {
	it("never reconnects after cleanup and ignores captured stale callbacks", () => {
		// Arrange
		const { cleanup, onMessage, onOpen } = subscribe();
		const socket = firstSocket();
		socket.open();
		const staleOpen = socket.onopen;
		const staleMessage = socket.onmessage;
		const staleClose = socket.onclose;

		// Act: Strict Mode can invoke cleanup more than once.
		cleanup();
		cleanup();

		// Assert: the owned socket is closed, listeners are gone, timers are clear.
		expect(socket.closed).toBe(true);
		expect(browser.count("online")).toBe(0);
		expect(browser.count("offline")).toBe(0);
		expect(page.count()).toBe(0);
		vi.advanceTimersByTime(RECONNECT_MAX_DELAY_MS * 4);
		expect(FakeWebSocket.instances).toHaveLength(1);

		// Act: callbacks captured before cleanup are harmless.
		staleOpen?.();
		staleMessage?.({
			data: JSON.stringify({ type: "broadcast", message: "late" }),
		});
		staleClose?.({ code: 1006 });
		vi.advanceTimersByTime(RECONNECT_MAX_DELAY_MS * 4);

		// Assert
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(onOpen).toHaveBeenCalledTimes(1);
		expect(onMessage).not.toHaveBeenCalled();
	});

	it("keeps one live socket across a Strict Mode effect replay", () => {
		// Arrange: first effect setup.
		const onMessage = vi.fn();
		const onOpen = vi.fn();
		const firstCleanup = subscribeToRoom(onMessage, { onOpen });
		const first = firstSocket();
		const staleClose = first.onclose;

		// Act: cleanup then setup again (Strict Mode double-invoked effect).
		firstCleanup();
		const replayCleanup = subscribeToRoom(onMessage, { onOpen });
		expect(first.closed).toBe(true);
		expect(FakeWebSocket.instances).toHaveLength(2);

		// Assert: a stale close from the discarded socket cannot spawn a socket.
		staleClose?.({ code: 1006 });
		vi.advanceTimersByTime(RECONNECT_MAX_DELAY_MS * 2);
		expect(FakeWebSocket.instances).toHaveLength(2);

		const replaySocket = latestSocket();
		replaySocket.open();
		expect(onOpen).toHaveBeenCalledTimes(1);
		replayCleanup();
	});

	it("aborts an older resync when a replacement connection opens", () => {
		// Arrange
		const signals: AbortSignal[] = [];
		const cleanup = subscribeToRoom(vi.fn(), {
			onOpen: (signal) => {
				signals.push(signal);
			},
		});
		const first = firstSocket();
		first.open();
		expect(signals).toHaveLength(1);
		expect(signals[0]?.aborted).toBe(false);

		// Act: reconnect and open the replacement.
		first.disconnect(1006);
		vi.advanceTimersByTime(RECONNECT_BASE_DELAY_MS);
		latestSocket().open();

		// Assert: the old request was invalidated, the new one is current.
		expect(signals).toHaveLength(2);
		expect(signals[0]?.aborted).toBe(true);
		expect(signals[1]?.aborted).toBe(false);

		// Act: cleanup invalidates the current resync too.
		cleanup();
		expect(signals[1]?.aborted).toBe(true);
	});
});

describe("network and terminal failures", () => {
	it("pauses retries while offline and reconnects once when online", () => {
		// Arrange
		const { cleanup, onOpen, onState } = subscribe();
		const socket = firstSocket();
		socket.open();

		// Act: connectivity drops, then the transport closes.
		network.onLine = false;
		browser.dispatch("offline");
		socket.disconnect(1006);
		vi.advanceTimersByTime(RECONNECT_MAX_DELAY_MS * 2);

		// Assert: no retry while offline.
		expect(onState).toHaveBeenLastCalledWith("offline");
		expect(FakeWebSocket.instances).toHaveLength(1);

		// Act: connectivity returns.
		network.onLine = true;
		browser.dispatch("online");

		// Assert: exactly one immediate replacement, which then resyncs.
		expect(FakeWebSocket.instances).toHaveLength(2);
		latestSocket().open();
		expect(onOpen).toHaveBeenCalledTimes(2);
		cleanup();
	});

	it.each([1008, 4001, 4003, 4401, 4403])(
		"does not reconnect after permanent close code %i",
		(code) => {
			// Arrange
			const { cleanup, onState } = subscribe();
			const socket = firstSocket();
			socket.open();

			// Act: the broker rejects the connection permanently.
			socket.disconnect(code);
			vi.advanceTimersByTime(RECONNECT_MAX_DELAY_MS * 4);

			// Assert
			expect(onState).toHaveBeenLastCalledWith("offline");
			expect(FakeWebSocket.instances).toHaveLength(1);
			cleanup();
		},
	);

	it("does not reconnect after an intentional normal close", () => {
		// Arrange
		const { cleanup } = subscribe();
		const socket = firstSocket();
		socket.open();

		// Act
		socket.disconnect(1000);
		vi.advanceTimersByTime(RECONNECT_MAX_DELAY_MS * 4);

		// Assert
		expect(FakeWebSocket.instances).toHaveLength(1);
		cleanup();
	});
});
