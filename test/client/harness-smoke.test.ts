import { beforeEach, describe, expect, it, vi } from "vitest";
import { subscribeToRoom } from "~/lib/realtime";

type MessageListener = (event: { data: string }) => void;

const OPEN_DELAY_MS = 25;

class FakeWebSocket {
	static instances: FakeWebSocket[] = [];

	readonly url: string;
	closed = false;
	onopen: (() => void) | null = null;
	onmessage: MessageListener | null = null;

	constructor(url: string) {
		this.url = url;
		FakeWebSocket.instances.push(this);
		setTimeout(() => this.onopen?.(), OPEN_DELAY_MS);
	}

	emit(data: string) {
		this.onmessage?.({ data });
	}

	close() {
		this.closed = true;
	}
}

describe("client realtime harness", () => {
	beforeEach(() => {
		FakeWebSocket.instances = [];
		vi.useFakeTimers();
		vi.stubGlobal("WebSocket", FakeWebSocket);
		vi.stubGlobal("window", {
			location: { protocol: "http:", host: "localhost:8787" },
		});
	});

	it("opens, parses frames, and closes the socket on cleanup", () => {
		// Arrange
		const onMessage = vi.fn();
		const onOpen = vi.fn();

		// Act
		const cleanup = subscribeToRoom(onMessage, { onOpen });
		const socket = FakeWebSocket.instances[0];

		// Assert
		expect(socket.url).toBe("ws://localhost:8787/api/room/0/ws");
		expect(onOpen).not.toHaveBeenCalled();

		vi.advanceTimersByTime(OPEN_DELAY_MS);
		expect(onOpen).toHaveBeenCalledTimes(1);

		socket.emit(JSON.stringify({ type: "broadcast", message: "hello" }));
		expect(onMessage).toHaveBeenCalledWith({
			type: "broadcast",
			message: "hello",
		});

		cleanup();
		expect(socket.closed).toBe(true);
	});

	it("ignores malformed frames", () => {
		// Arrange
		const onMessage = vi.fn();
		const cleanup = subscribeToRoom(onMessage);
		const socket = FakeWebSocket.instances[0];

		// Act
		socket.emit("not-json");

		// Assert
		expect(onMessage).not.toHaveBeenCalled();
		cleanup();
	});
});
