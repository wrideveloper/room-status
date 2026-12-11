import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomMessage } from "~/lib/realtime";
import {
	HEARTBEAT_INTERVAL_MS,
	HEARTBEAT_TIMEOUT_MS,
	subscribeToRoom,
} from "~/lib/realtime";

type MessageListener = (event: { data: string }) => void;
type ErrorListener = () => void;
type CloseListener = (event: { code: number; reason: string }) => void;
type VisibilityListener = () => void;

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSED = 3;
const SSE_CONNECTING = 0;
const SSE_OPEN = 1;
const SSE_CLOSED = 2;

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

	disconnect() {
		this.closed = true;
		this.readyState = WS_CLOSED;
		this.onclose?.({ code: 1006, reason: "abnormal" });
	}
}

class FakeEventSource {
	static instances: FakeEventSource[] = [];

	readonly url: string;
	readyState = SSE_CONNECTING;
	closed = false;
	onopen: (() => void) | null = null;
	onmessage: MessageListener | null = null;
	onerror: ErrorListener | null = null;

	constructor(url: string) {
		this.url = url;
		FakeEventSource.instances.push(this);
	}

	open() {
		this.readyState = SSE_OPEN;
		this.onopen?.();
	}

	emit(data: string) {
		this.onmessage?.({ data });
	}

	fail(readyState = SSE_CONNECTING) {
		this.readyState = readyState;
		this.onerror?.();
	}

	close() {
		this.closed = true;
		this.readyState = SSE_CLOSED;
	}
}

function createDocumentStub() {
	const listeners = new Set<VisibilityListener>();
	const documentStub = {
		hidden: false,
		addEventListener: vi.fn((type: string, listener: VisibilityListener) => {
			if (type === "visibilitychange") listeners.add(listener);
		}),
		removeEventListener: vi.fn((type: string, listener: VisibilityListener) => {
			if (type === "visibilitychange") listeners.delete(listener);
		}),
	};

	return {
		documentStub,
		setHidden(hidden: boolean) {
			documentStub.hidden = hidden;
			for (const listener of listeners) listener();
		},
		listenerCount() {
			return listeners.size;
		},
	};
}

let page: ReturnType<typeof createDocumentStub>;

beforeEach(() => {
	FakeWebSocket.instances = [];
	FakeEventSource.instances = [];
	vi.useFakeTimers();
	vi.stubGlobal("WebSocket", FakeWebSocket);
	vi.stubGlobal("EventSource", FakeEventSource);
	vi.stubGlobal("window", {
		location: { protocol: "http:", host: "localhost:8787" },
	});
	page = createDocumentStub();
	vi.stubGlobal("document", page.documentStub);
});

describe("WebSocket heartbeat", () => {
	it("sends the exact ping only while the socket is OPEN", () => {
		// Arrange
		const cleanup = subscribeToRoom(vi.fn());
		const socket = FakeWebSocket.instances[0];

		// Act: advance while still connecting.
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 2);

		// Assert: no ping before open.
		expect(socket.sent).toEqual([]);

		// Act: open, ping, acknowledge, then lose OPEN state without a close event.
		socket.open();
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
		expect(socket.sent).toEqual(["ping"]);

		socket.emit("pong");
		socket.readyState = WS_CLOSED;
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);

		// Assert: still exactly one ping because the socket is no longer OPEN.
		expect(socket.sent).toEqual(["ping"]);
		cleanup();
	});

	it("resets the pong deadline when pong arrives in time", () => {
		// Arrange
		const cleanup = subscribeToRoom(vi.fn());
		const socket = FakeWebSocket.instances[0];
		socket.open();
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);

		// Act
		vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS - 1);
		socket.emit("pong");
		vi.advanceTimersByTime(1);

		// Assert: the timeout did not fire and the next ping is scheduled.
		expect(socket.closed).toBe(false);
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
		expect(socket.sent).toEqual(["ping", "ping"]);
		cleanup();
	});

	it("treats any inbound frame as liveness before the pong deadline", () => {
		// Arrange
		const onMessage = vi.fn();
		const cleanup = subscribeToRoom(onMessage);
		const socket = FakeWebSocket.instances[0];
		socket.open();
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
		const frame: RoomMessage = { type: "broadcast", message: "hello" };

		// Act
		vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS - 1);
		socket.emit(JSON.stringify(frame));
		vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS);

		// Assert
		expect(socket.closed).toBe(false);
		expect(onMessage).toHaveBeenCalledWith(frame);
		cleanup();
	});

	it("closes a stale socket when the pong is missing", () => {
		// Arrange
		const onState = vi.fn();
		const cleanup = subscribeToRoom(vi.fn(), { onState });
		const socket = FakeWebSocket.instances[0];
		socket.open();
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
		expect(socket.sent).toEqual(["ping"]);

		// Act
		vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS);

		// Assert
		expect(socket.closed).toBe(true);
		expect(onState).toHaveBeenLastCalledWith("offline");
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 2);
		expect(socket.sent).toEqual(["ping"]);
		cleanup();
	});

	it("suspends the heartbeat while hidden and resumes when visible", () => {
		// Arrange
		const cleanup = subscribeToRoom(vi.fn());
		const socket = FakeWebSocket.instances[0];
		socket.open();
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
		expect(socket.sent).toEqual(["ping"]);

		// Act: hide the tab while the pong is still outstanding.
		page.setHidden(true);
		vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS * 2 + HEARTBEAT_INTERVAL_MS);

		// Assert: throttling cannot turn the hidden tab into a stale socket.
		expect(socket.closed).toBe(false);
		expect(socket.sent).toEqual(["ping"]);

		// Act: return to the tab.
		page.setHidden(false);
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);

		// Assert
		expect(socket.sent).toEqual(["ping", "ping"]);
		expect(socket.closed).toBe(false);
		cleanup();
	});

	it("does not start a ping while the page is already hidden", () => {
		// Arrange
		const cleanup = subscribeToRoom(vi.fn());
		const socket = FakeWebSocket.instances[0];
		page.setHidden(true);

		// Act
		socket.open();
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 2);

		// Assert
		expect(socket.sent).toEqual([]);
		cleanup();
	});
});

describe("connection state", () => {
	it("reports connecting, open, reconnecting, and offline for WebSocket", () => {
		// Arrange
		const states: string[] = [];
		const cleanup = subscribeToRoom(vi.fn(), {
			onState: (state) => states.push(state),
		});
		const socket = FakeWebSocket.instances[0];

		// Assert: initial state is synchronous.
		expect(states).toEqual(["connecting"]);

		// Act + Assert
		socket.open();
		expect(states).toEqual(["connecting", "open"]);

		socket.fail();
		expect(states).toEqual(["connecting", "open", "reconnecting"]);

		socket.fail();
		expect(states).toEqual(["connecting", "open", "reconnecting"]);

		socket.disconnect();
		expect(states).toEqual(["connecting", "open", "reconnecting", "offline"]);
		cleanup();
	});

	it("reports SSE parity with native retry and preserves onOpen resync", () => {
		// Arrange
		const onMessage = vi.fn();
		const onOpen = vi.fn();
		const states: string[] = [];
		const cleanup = subscribeToRoom(onMessage, {
			transport: "sse",
			onOpen,
			onState: (state) => states.push(state),
		});

		// Assert: SSE is selected without creating a WebSocket.
		expect(FakeWebSocket.instances).toHaveLength(0);
		const source = FakeEventSource.instances[0];
		expect(source.url).toBe("/api/room/0/sse");
		expect(states).toEqual(["connecting"]);

		// Act + Assert: open triggers the existing resync callback.
		source.open();
		expect(onOpen).toHaveBeenCalledTimes(1);
		expect(states).toEqual(["connecting", "open"]);

		const frame: RoomMessage = { type: "broadcast", message: "hello" };
		source.emit(JSON.stringify(frame));
		expect(onMessage).toHaveBeenCalledWith(frame);

		// A recoverable error stays in reconnecting; native retry then reopens.
		source.fail(SSE_CONNECTING);
		expect(states.at(-1)).toBe("reconnecting");
		expect(source.closed).toBe(false);

		source.open();
		expect(onOpen).toHaveBeenCalledTimes(2);
		expect(states.at(-1)).toBe("open");

		// An exhausted EventSource reports offline.
		source.fail(SSE_CLOSED);
		expect(states.at(-1)).toBe("offline");

		// Act: cleanup is idempotent and closes the owned source.
		cleanup();
		cleanup();
		expect(source.closed).toBe(true);
		expect(FakeEventSource.instances).toHaveLength(1);

		// Assert: late frames are ignored after cleanup.
		source.emit(JSON.stringify(frame));
		expect(onMessage).toHaveBeenCalledTimes(1);
	});

	it("cleans up heartbeat timers, visibility listeners, and handlers", () => {
		// Arrange
		const onMessage = vi.fn();
		const cleanup = subscribeToRoom(onMessage);
		const socket = FakeWebSocket.instances[0];
		socket.open();
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
		expect(socket.sent).toEqual(["ping"]);
		expect(page.listenerCount()).toBe(1);

		// Act: cleanup twice.
		cleanup();
		cleanup();

		// Assert: timers and visibility listener are gone and the socket is closed.
		expect(socket.closed).toBe(true);
		expect(page.listenerCount()).toBe(0);
		vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS + HEARTBEAT_TIMEOUT_MS);
		expect(socket.sent).toEqual(["ping"]);

		// Assert: late frames are harmless after cleanup.
		socket.emit(JSON.stringify({ type: "broadcast", message: "late" }));
		expect(onMessage).not.toHaveBeenCalled();
	});
});
