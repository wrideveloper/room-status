import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	HEARTBEAT_INTERVAL_MS,
	HEARTBEAT_TIMEOUT_MS,
	RECONNECT_BASE_DELAY_MS,
	RECONNECT_MAX_DELAY_MS,
	subscribeToRoom,
} from "~/lib/realtime";
import { type RuntimeAdapter, sleep } from "./runtime";

type MessageListener = (event: { data: string }) => void;
type ErrorListener = () => void;
type CloseListener = (event: { code: number; reason: string }) => void;

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSED = 3;
const SSE_CONNECTING = 0;
const SSE_OPEN = 1;
const SSE_CLOSED = 2;
const QUIET_WINDOW_MS = 150;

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

	open(): void {
		this.readyState = WS_OPEN;
		this.onopen?.();
	}

	send(data: string): void {
		if (this.readyState !== WS_OPEN) throw new Error("socket is not open");
		this.sent.push(data);
	}

	emit(data: string): void {
		this.onmessage?.({ data });
	}

	fail(): void {
		this.onerror?.();
	}

	close(): void {
		this.closed = true;
		this.readyState = WS_CLOSED;
	}

	disconnect(code = 1006): void {
		this.closed = true;
		this.readyState = WS_CLOSED;
		this.onclose?.({ code, reason: "" });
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

	open(): void {
		this.readyState = SSE_OPEN;
		this.onopen?.();
	}

	emit(data: string): void {
		this.onmessage?.({ data });
	}

	fail(readyState = SSE_CONNECTING): void {
		this.readyState = readyState;
		this.onerror?.();
	}

	close(): void {
		this.closed = true;
		this.readyState = SSE_CLOSED;
	}
}

function stubBrowser(): void {
	vi.stubGlobal("WebSocket", FakeWebSocket);
	vi.stubGlobal("EventSource", FakeEventSource);
	vi.stubGlobal("window", {
		location: { protocol: "http:", host: "localhost:8787" },
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
	});
	vi.stubGlobal("document", {
		hidden: false,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
	});
	vi.stubGlobal("navigator", { onLine: true });
}

function latestWebSocket(): FakeWebSocket {
	const socket = FakeWebSocket.instances.at(-1);
	if (!socket) throw new Error("expected a fake WebSocket");
	return socket;
}

function latestEventSource(): FakeEventSource {
	const source = FakeEventSource.instances.at(-1);
	if (!source) throw new Error("expected a fake EventSource");
	return source;
}

export function defineTransportContract(runtime: RuntimeAdapter): void {
	describe(`realtime transport contract (${runtime.name})`, () => {
		beforeEach(() => {
			FakeWebSocket.instances = [];
			FakeEventSource.instances = [];
			vi.useFakeTimers();
			vi.spyOn(Math, "random").mockReturnValue(1);
			stubBrowser();
		});

		afterEach(() => {
			vi.useRealTimers();
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
		});

		if (runtime.transport === "ws") {
			it("uses exact ping/pong liveness and closes a stale socket after the heartbeat timeout", () => {
				// Arrange
				const onState = vi.fn();
				const cleanup = subscribeToRoom(vi.fn(), {
					transport: "ws",
					onState,
				});
				const socket = latestWebSocket();
				socket.open();

				// Act
				vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
				expect(socket.sent).toEqual(["ping"]);
				socket.emit("pong");
				vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
				expect(socket.sent).toEqual(["ping", "ping"]);

				// Assert
				vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS);
				expect(socket.closed).toBe(true);
				expect(onState).toHaveBeenLastCalledWith("offline");
				cleanup();
			});

			it("reconnects with capped jittered backoff after an unexpected close", () => {
				// Arrange
				const onOpen = vi.fn();
				const cleanup = subscribeToRoom(vi.fn(), {
					transport: "ws",
					onOpen,
				});
				const first = latestWebSocket();
				first.open();

				// Act
				first.disconnect(1006);
				vi.advanceTimersByTime(RECONNECT_BASE_DELAY_MS - 1);
				expect(FakeWebSocket.instances).toHaveLength(1);
				vi.advanceTimersByTime(1);

				// Assert
				expect(FakeWebSocket.instances).toHaveLength(2);
				latestWebSocket().open();
				expect(onOpen).toHaveBeenCalledTimes(2);
				vi.advanceTimersByTime(RECONNECT_BASE_DELAY_MS * 2);
				expect(FakeWebSocket.instances).toHaveLength(2);
				cleanup();
			});

			it("cleans up timers, sockets, and late frames idempotently", () => {
				// Arrange
				const onMessage = vi.fn();
				const cleanup = subscribeToRoom(onMessage, { transport: "ws" });
				const socket = latestWebSocket();
				socket.open();
				vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);

				// Act
				cleanup();
				cleanup();
				vi.advanceTimersByTime(RECONNECT_MAX_DELAY_MS * 4);
				socket.emit(JSON.stringify({ type: "broadcast", message: "late" }));

				// Assert
				expect(socket.closed).toBe(true);
				expect(FakeWebSocket.instances).toHaveLength(1);
				expect(onMessage).not.toHaveBeenCalled();
			});

			it("does not reconnect after a permanent close code but recovers from abnormal loss", () => {
				// Arrange
				const permanent = subscribeToRoom(vi.fn(), { transport: "ws" });
				latestWebSocket().open();

				// Act
				latestWebSocket().disconnect(1008);
				vi.advanceTimersByTime(RECONNECT_MAX_DELAY_MS * 4);
				expect(FakeWebSocket.instances).toHaveLength(1);

				// Assert
				permanent();
				const abnormal = subscribeToRoom(vi.fn(), { transport: "ws" });
				latestWebSocket().open();
				latestWebSocket().disconnect(1006);
				vi.advanceTimersByTime(RECONNECT_BASE_DELAY_MS);
				expect(FakeWebSocket.instances).toHaveLength(3);
				abnormal();
			});

			it("is receive-only and answers only the exact ping token", async () => {
				// Arrange: the real broker needs real timers for frame waits.
				vi.useRealTimers();
				const sender = await runtime.subscribe();
				const receiver = await runtime.subscribe();

				try {
					// Act: a forged status frame must not reach the peer.
					sender.send(
						JSON.stringify({
							type: "status",
							revision: 99,
							interviewersByRoom: {},
						}),
					);
					await sleep(QUIET_WINDOW_MS);
					expect(receiver.frames()).toEqual([]);

					// Assert: exact ping is answered, near-match is ignored.
					sender.send("ping");
					const pong = await sender.take(1);
					expect(pong[0]).toBe("pong");

					sender.send("ping!");
					await sleep(QUIET_WINDOW_MS);
					expect(sender.frames()).toEqual([]);
				} finally {
					await sender.close();
					await receiver.close();
				}
			});
		} else {
			it("is receive-only: the client never sends frames and drops exact pong", () => {
				// Arrange
				const onMessage = vi.fn();
				const cleanup = subscribeToRoom(onMessage, { transport: "sse" });
				const source = latestEventSource();

				// Act + Assert: EventSource is one-way and exact pong is not a message.
				expect("send" in source).toBe(false);
				source.emit("pong");
				expect(onMessage).not.toHaveBeenCalled();
				cleanup();
			});

			it("uses native retry: reconnecting on recoverable error, offline when closed", () => {
				// Arrange
				const onOpen = vi.fn();
				const onState = vi.fn();
				const cleanup = subscribeToRoom(vi.fn(), {
					transport: "sse",
					onOpen,
					onState,
				});
				const source = latestEventSource();
				expect(onState).toHaveBeenLastCalledWith("connecting");

				// Act
				source.open();
				expect(onOpen).toHaveBeenCalledTimes(1);
				source.fail(SSE_CONNECTING);
				expect(onState).toHaveBeenLastCalledWith("reconnecting");
				source.open();
				expect(onOpen).toHaveBeenCalledTimes(2);

				// Assert
				source.fail(SSE_CLOSED);
				expect(onState).toHaveBeenLastCalledWith("offline");
				cleanup();
			});

			it("does not apply a client heartbeat timeout to a healthy source", () => {
				// Arrange
				const cleanup = subscribeToRoom(vi.fn(), { transport: "sse" });
				const source = latestEventSource();
				source.open();

				// Act
				vi.advanceTimersByTime(
					HEARTBEAT_INTERVAL_MS + HEARTBEAT_TIMEOUT_MS * 3,
				);

				// Assert
				expect(source.closed).toBe(false);
				cleanup();
			});

			it("cleans up the source and ignores late frames idempotently", () => {
				// Arrange
				const onMessage = vi.fn();
				const cleanup = subscribeToRoom(onMessage, { transport: "sse" });
				const source = latestEventSource();
				source.open();

				// Act
				cleanup();
				cleanup();
				source.emit(JSON.stringify({ type: "broadcast", message: "late" }));

				// Assert
				expect(source.closed).toBe(true);
				expect(onMessage).not.toHaveBeenCalled();
			});

			it("has no close-code echo path: pending retries stay reconnecting, closed goes offline", () => {
				// Arrange
				const onState = vi.fn();
				const cleanup = subscribeToRoom(vi.fn(), {
					transport: "sse",
					onState,
				});
				const source = latestEventSource();
				source.open();

				// Act
				source.fail(SSE_OPEN);
				onState.mockClear();
				source.fail(SSE_CLOSED);

				// Assert
				expect(source.closed).toBe(false);
				expect(onState).toHaveBeenLastCalledWith("offline");
				cleanup();
			});
		}
	});
}
