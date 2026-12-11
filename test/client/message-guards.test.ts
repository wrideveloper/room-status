import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Interviewer } from "~/lib/db/schema";
import type { RoomMessage } from "~/lib/realtime";
import { isRoomMessage, subscribeToRoom } from "~/lib/realtime";

type MessageListener = (event: { data: string }) => void;

class FakeWebSocket {
	static instances: FakeWebSocket[] = [];

	readonly url: string;
	closed = false;
	onopen: (() => void) | null = null;
	onmessage: MessageListener | null = null;

	constructor(url: string) {
		this.url = url;
		FakeWebSocket.instances.push(this);
	}

	emit(data: string) {
		this.onmessage?.({ data });
	}

	close() {
		this.closed = true;
	}
}

const INTERVIEWER: Interviewer = {
	id: "interviewer-1",
	name: "Interviewer One",
	room: "lpy-4",
	status: "idle",
	interviewee: null,
	interview_started_at: null,
	updated_at: 1,
};

function connect(onMessage: (message: RoomMessage) => void) {
	const cleanup = subscribeToRoom(onMessage);
	return { cleanup, socket: FakeWebSocket.instances[0] };
}

beforeEach(() => {
	FakeWebSocket.instances = [];
	vi.stubGlobal("WebSocket", FakeWebSocket);
	vi.stubGlobal("window", {
		location: { protocol: "http:", host: "localhost:8787" },
	});
});

describe("room message guards", () => {
	it("delivers a valid status frame with its revision", () => {
		// Arrange
		const onMessage = vi.fn();
		const { cleanup, socket } = connect(onMessage);
		const message: RoomMessage = {
			type: "status",
			interviewersByRoom: { "lpy-4": [INTERVIEWER] },
			revision: 0,
		};

		// Act
		socket.emit(JSON.stringify(message));

		// Assert
		expect(onMessage).toHaveBeenCalledTimes(1);
		expect(onMessage).toHaveBeenCalledWith(message);
		cleanup();
	});

	it("delivers a valid broadcast frame without a revision", () => {
		// Arrange
		const onMessage = vi.fn();
		const { cleanup, socket } = connect(onMessage);
		const message: RoomMessage = { type: "broadcast", message: "hello" };

		// Act
		socket.emit(JSON.stringify(message));

		// Assert
		expect(onMessage).toHaveBeenCalledTimes(1);
		expect(onMessage).toHaveBeenCalledWith(message);
		cleanup();
	});

	it("ignores malformed JSON", () => {
		// Arrange
		const onMessage = vi.fn();
		const { cleanup, socket } = connect(onMessage);

		// Act
		socket.emit("{not-json");

		// Assert
		expect(onMessage).not.toHaveBeenCalled();
		cleanup();
	});

	it("ignores frames with an unknown type", () => {
		// Arrange
		const onMessage = vi.fn();
		const { cleanup, socket } = connect(onMessage);

		// Act
		socket.emit(JSON.stringify({ type: "unknown", message: "hello" }));

		// Assert
		expect(onMessage).not.toHaveBeenCalled();
		cleanup();
	});

	it("ignores frames whose fields do not match the union", () => {
		// Arrange
		const onMessage = vi.fn();
		const { cleanup, socket } = connect(onMessage);
		const frames: unknown[] = [
			{ type: "status", revision: 1 },
			{ type: "status", revision: 1, interviewersByRoom: [] },
			{
				type: "status",
				revision: 1,
				interviewersByRoom: {
					"lpy-4": [{ ...INTERVIEWER, status: "unknown" }],
				},
			},
			{ type: "broadcast", message: 42 },
		];

		// Act
		for (const frame of frames) socket.emit(JSON.stringify(frame));

		// Assert
		expect(onMessage).not.toHaveBeenCalled();
		cleanup();
	});

	it("ignores status frames whose revision is not a finite nonnegative integer", () => {
		// Arrange
		const onMessage = vi.fn();
		const { cleanup, socket } = connect(onMessage);
		const frames: unknown[] = [
			{ type: "status", interviewersByRoom: {} },
			{ type: "status", interviewersByRoom: {}, revision: -1 },
			{ type: "status", interviewersByRoom: {}, revision: 1.5 },
			{ type: "status", interviewersByRoom: {}, revision: "1" },
			{ type: "status", interviewersByRoom: {}, revision: null },
		];

		// Act
		for (const frame of frames) socket.emit(JSON.stringify(frame));

		// Assert
		expect(onMessage).not.toHaveBeenCalled();
		cleanup();
	});

	it("rejects NaN and infinite revisions in the guard", () => {
		// Arrange
		const revisions = [
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
		];

		// Act + Assert
		for (const revision of revisions) {
			expect(
				isRoomMessage({
					type: "status",
					interviewersByRoom: {},
					revision,
				}),
			).toBe(false);
		}
	});

	it("handles exact pong before JSON parsing and never forwards it", () => {
		// Arrange
		const onMessage = vi.fn();
		const parse = vi.spyOn(JSON, "parse");
		const { cleanup, socket } = connect(onMessage);

		// Act
		socket.emit("pong");

		// Assert
		expect(parse).not.toHaveBeenCalled();
		expect(onMessage).not.toHaveBeenCalled();
		cleanup();
	});
});
