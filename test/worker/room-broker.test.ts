import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
	type FanOutSocket,
	fanOutToSockets,
	isAllowedCloseCode,
	isValidCloseReason,
} from "../../app/durable-object/RoomBroker";

const WEBSOCKET_URL = "https://broker.test/api/room/receive-only/ws";
const BROADCAST_URL = "https://broker.test/broadcast";
const MESSAGE_TIMEOUT_MS = 1000;
const QUIET_WINDOW_MS = 300;

async function subscribe(stub: DurableObjectStub): Promise<WebSocket> {
	const response = await stub.fetch(WEBSOCKET_URL, {
		headers: { Upgrade: "websocket" },
	});
	const socket = response.webSocket;
	if (!socket) throw new Error("expected a WebSocket upgrade response");
	socket.accept();
	return socket;
}

function nextMessage(socket: WebSocket): Promise<string> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new Error("timed out waiting for a frame"));
		}, MESSAGE_TIMEOUT_MS);

		socket.addEventListener(
			"message",
			(event) => {
				clearTimeout(timer);
				resolve(typeof event.data === "string" ? event.data : "[binary]");
			},
			{ once: true },
		);
	});
}

function expectNoMessage(
	socket: WebSocket,
	windowMs = QUIET_WINDOW_MS,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			socket.removeEventListener("message", onMessage);
			resolve();
		}, windowMs);

		function onMessage(): void {
			clearTimeout(timer);
			socket.removeEventListener("message", onMessage);
			reject(new Error("received a frame that should not have been relayed"));
		}

		socket.addEventListener("message", onMessage);
	});
}

function openSocket(send: (data: string) => void): FanOutSocket {
	return { readyState: WebSocket.OPEN, send };
}

function closedSocket(): FanOutSocket {
	return {
		readyState: WebSocket.CLOSED,
		send: () => {
			throw new Error("closed socket must not be sent to");
		},
	};
}

describe("RoomBroker receive-only handling", () => {
	it("ignores a forged client text frame without relaying it to peers", async () => {
		// Arrange
		const namespace = env.ROOM_BROKER;
		const stub = namespace.get(namespace.idFromName("forged-text-frame"));
		const sender = await subscribe(stub);
		const receiver = await subscribe(stub);
		const quiet = expectNoMessage(receiver);

		// Act
		sender.send(
			JSON.stringify({
				type: "status",
				interviewersByRoom: { "room-redacted": [] },
			}),
		);

		// Assert
		await quiet;
		const pong = nextMessage(sender);
		sender.send("ping");
		expect(await pong).toBe("pong");

		sender.close(1000, "receive-only-complete");
		receiver.close(1000, "receive-only-complete");
	});

	it("ignores a forged binary frame without relaying it to peers", async () => {
		// Arrange
		const namespace = env.ROOM_BROKER;
		const stub = namespace.get(namespace.idFromName("forged-binary-frame"));
		const sender = await subscribe(stub);
		const receiver = await subscribe(stub);
		const quiet = expectNoMessage(receiver);

		// Act
		sender.send(new Uint8Array([1, 2, 3, 4]));

		// Assert
		await quiet;

		sender.close(1000, "receive-only-complete");
		receiver.close(1000, "receive-only-complete");
	});

	it("answers an exact ping with pong and ignores a near-match", async () => {
		// Arrange
		const namespace = env.ROOM_BROKER;
		const stub = namespace.get(namespace.idFromName("exact-ping"));
		const socket = await subscribe(stub);

		// Act
		const pong = nextMessage(socket);
		socket.send("ping");

		// Assert
		expect(await pong).toBe("pong");

		const quiet = expectNoMessage(socket);
		socket.send("ping!");
		await quiet;

		socket.close(1000, "receive-only-complete");
	});

	it("delivers server broadcasts to open subscribers", async () => {
		// Arrange
		const namespace = env.ROOM_BROKER;
		const stub = namespace.get(namespace.idFromName("server-broadcast"));
		const socket = await subscribe(stub);
		const message = nextMessage(socket);

		// Act
		const response = await stub.fetch(BROADCAST_URL, {
			method: "POST",
			body: JSON.stringify({ type: "broadcast", message: "server-update" }),
		});

		// Assert
		expect(response.status).toBe(200);
		expect(await message).toBe(
			JSON.stringify({ type: "broadcast", message: "server-update" }),
		);

		socket.close(1000, "receive-only-complete");
	});
});

describe("fanOutToSockets", () => {
	it("counts attempted, succeeded and failed sockets", () => {
		// Arrange
		const delivered: string[] = [];
		const logs: Array<{ event: string; errorName: string }> = [];
		const sockets: FanOutSocket[] = [
			openSocket((data) => delivered.push(data)),
			closedSocket(),
			openSocket(() => {
				throw new Error("unexpected send failure");
			}),
		];

		// Act
		const counts = fanOutToSockets(sockets, "server-payload", (event, details) =>
			logs.push({ event, errorName: details.errorName }),
		);

		// Assert
		expect(counts).toEqual({ attempted: 3, succeeded: 1, failed: 2 });
		expect(delivered).toEqual(["server-payload"]);
		expect(logs).toEqual([
			{
				event: "RoomBroker fan-out send failed",
				errorName: "Error",
			},
		]);
	});

	it("treats already-closed sockets as routine cleanup without logging", () => {
		// Arrange
		const logs: Array<{ event: string; errorName: string }> = [];
		const sockets: FanOutSocket[] = [closedSocket(), closedSocket()];

		// Act
		const counts = fanOutToSockets(sockets, "server-payload", (event, details) =>
			logs.push({ event, errorName: details.errorName }),
		);

		// Assert
		expect(counts).toEqual({ attempted: 2, succeeded: 0, failed: 2 });
		expect(logs).toEqual([]);
	});

	it("does not log message contents or interviewer data", () => {
		// Arrange
		const sensitivePayload = JSON.stringify({
			type: "status",
			interviewersByRoom: { "room-redacted": [{ name: "Interviewer Name" }] },
		});
		const logs: Array<{ event: string; errorName: string }> = [];
		const sockets: FanOutSocket[] = [
			openSocket(() => {
				throw new Error("room-secret-error-detail");
			}),
		];

		// Act
		fanOutToSockets(sockets, sensitivePayload, (event, details) =>
			logs.push({ event, errorName: details.errorName }),
		);

		// Assert
		expect(JSON.stringify(logs)).not.toContain("Interviewer Name");
		expect(JSON.stringify(logs)).not.toContain(sensitivePayload);
		expect(JSON.stringify(logs)).not.toContain("room-secret-error-detail");
	});

	it("reports zero counts when no sockets are connected", () => {
		// Act
		const counts = fanOutToSockets([], "server-payload");

		// Assert
		expect(counts).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
	});
});

describe("close frame safety", () => {
	it("permits sendable close codes and rejects reserved or out-of-range codes", () => {
		// Arrange
		const allowed = [1000, 1001, 1002, 1003, 1011, 3000, 4999];
		const rejected = [
			999,
			1004,
			1005,
			1006,
			1015,
			5000,
			1000.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
		];

		// Act and Assert
		for (const code of allowed) {
			expect(isAllowedCloseCode(code)).toBe(true);
		}
		for (const code of rejected) {
			expect(isAllowedCloseCode(code)).toBe(false);
		}
	});

	it("accepts a close reason up to 123 UTF-8 bytes", () => {
		// Arrange
		const asciiAtLimit = "a".repeat(123);
		const asciiOverLimit = "a".repeat(124);
		const multibyteAtLimit = "é".repeat(61);
		const multibyteOverLimit = "é".repeat(62);

		// Act and Assert
		expect(isValidCloseReason(asciiAtLimit)).toBe(true);
		expect(isValidCloseReason(asciiOverLimit)).toBe(false);
		expect(isValidCloseReason(multibyteAtLimit)).toBe(true);
		expect(isValidCloseReason(multibyteOverLimit)).toBe(false);
	});
});
