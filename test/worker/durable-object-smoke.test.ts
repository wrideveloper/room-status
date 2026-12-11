import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const BROADCAST_URL = "https://broker.test/broadcast";
const WEBSOCKET_URL = "https://broker.test/api/room/smoke/ws";

describe("RoomBroker Workers pool", () => {
	it("resolves the ROOM_BROKER binding", () => {
		// Arrange
		const namespace = env.ROOM_BROKER;

		// Act
		const stub = namespace.get(namespace.idFromName("binding-smoke"));

		// Assert
		expect(stub).toBeDefined();
	});

	it("accepts a POST broadcast on the Durable Object stub", async () => {
		// Arrange
		const namespace = env.ROOM_BROKER;
		const stub = namespace.get(namespace.idFromName("broadcast-smoke"));

		// Act
		const response = await stub.fetch(BROADCAST_URL, {
			method: "POST",
			body: "hello",
		});

		// Assert
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("OK");
	});

	it("upgrades a WebSocket request through the Durable Object stub", async () => {
		// Arrange
		const namespace = env.ROOM_BROKER;
		const stub = namespace.get(namespace.idFromName("websocket-smoke"));

		// Act
		const response = await stub.fetch(WEBSOCKET_URL, {
			headers: { Upgrade: "websocket" },
		});

		// Assert
		expect(response.status).toBe(101);
		expect(response.webSocket).not.toBeNull();
		response.webSocket?.accept();
		response.webSocket?.close(1000, "smoke");
	});
});
