import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Characterization (hardened behavior): the Durable Object is receive-only.
// A crafted client "status" frame must not reach any peer, while exact
// "ping"/"pong" still works through the runtime auto-response.
const WEBSOCKET_URL = "https://broker.test/api/room/characterization/ws";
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

describe("RoomBroker characterization: forged client frames", () => {
	it("does not relay a crafted client status frame to another client", async () => {
		// Arrange
		const namespace = env.ROOM_BROKER;
		const stub = namespace.get(namespace.idFromName("forged-status-frame"));
		const sender = await subscribe(stub);
		const receiver = await subscribe(stub);
		const quiet = expectNoMessage(receiver);
		const crafted = JSON.stringify({
			type: "status",
			interviewersByRoom: { "room-redacted": [] },
		});

		// Act
		sender.send(crafted);

		// Assert
		await quiet;

		sender.close(1000, "characterization-complete");
		receiver.close(1000, "characterization-complete");
	});

	it("still answers an exact ping with pong after the crafted frame", async () => {
		// Arrange
		const namespace = env.ROOM_BROKER;
		const stub = namespace.get(namespace.idFromName("forged-status-ping"));
		const socket = await subscribe(stub);
		const quiet = expectNoMessage(socket);
		socket.send(
			JSON.stringify({
				type: "status",
				interviewersByRoom: { "room-redacted": [] },
			}),
		);
		await quiet;
		const pong = nextMessage(socket);

		// Act
		socket.send("ping");

		// Assert
		expect(await pong).toBe("pong");

		socket.close(1000, "characterization-complete");
	});
});
