import { describe, expect, it } from "vitest";
import {
	type UpgradeRequest,
	decideUpgrade,
} from "../../app/lib/server/ws-upgrade.server";

const REQUEST_ORIGIN = "https://rooms.example.com";
const ROOM_PATH = "/api/room/room-a/ws";

function upgrade(overrides: Partial<UpgradeRequest> = {}): UpgradeRequest {
	return {
		method: "GET",
		pathname: ROOM_PATH,
		upgradeHeader: "websocket",
		originHeader: REQUEST_ORIGIN,
		requestOrigin: REQUEST_ORIGIN,
		allowedOrigins: undefined,
		...overrides,
	};
}

describe("room WebSocket upgrade gate", () => {
	it("allows a browser upgrade from the public request origin", () => {
		// Arrange
		const request = upgrade();

		// Act
		const decision = decideUpgrade(request);

		// Assert
		expect(decision).toEqual({ kind: "broker", roomId: "room-a" });
	});

	it("allows an explicitly configured allowlisted origin", () => {
		// Arrange
		const request = upgrade({
			originHeader: "https://preview.example.com",
			allowedOrigins: "https://admin.example.com, https://preview.example.com",
		});

		// Act
		const decision = decideUpgrade(request);

		// Assert
		expect(decision).toEqual({ kind: "broker", roomId: "room-a" });
	});

	it("allows a missing Origin as the non-browser client case", () => {
		// Arrange
		const request = upgrade({ originHeader: null });

		// Act
		const decision = decideUpgrade(request);

		// Assert
		expect(decision).toEqual({ kind: "broker", roomId: "room-a" });
	});

	it("rejects a disallowed cross-site browser origin with 403", () => {
		// Arrange
		const request = upgrade({ originHeader: "https://evil.example" });

		// Act
		const decision = decideUpgrade(request);

		// Assert
		expect(decision).toMatchObject({ kind: "reject", status: 403 });
	});

	it("rejects an invalid Origin value with 403", () => {
		// Arrange
		const request = upgrade({ originHeader: "not-a-url" });

		// Act
		const decision = decideUpgrade(request);

		// Assert
		expect(decision).toMatchObject({ kind: "reject", status: 403 });
	});

	it("rejects a malformed room WebSocket path with 404", () => {
		// Arrange
		const request = upgrade({ pathname: "/api/room/room-a/ws/extra" });

		// Act
		const decision = decideUpgrade(request);

		// Assert
		expect(decision).toMatchObject({ kind: "reject", status: 404 });
	});

	it("rejects an encoded path separator in the room id with 404", () => {
		// Arrange
		const request = upgrade({ pathname: "/api/room/room%2Fa/ws" });

		// Act
		const decision = decideUpgrade(request);

		// Assert
		expect(decision).toMatchObject({ kind: "reject", status: 404 });
	});

	it("rejects a room WebSocket path without an Upgrade header with 400", () => {
		// Arrange
		const request = upgrade({ upgradeHeader: null });

		// Act
		const decision = decideUpgrade(request);

		// Assert
		expect(decision).toMatchObject({ kind: "reject", status: 400 });
	});

	it("rejects a non-WebSocket Upgrade value on the room path with 400", () => {
		// Arrange
		const request = upgrade({ upgradeHeader: "h2c" });

		// Act
		const decision = decideUpgrade(request);

		// Assert
		expect(decision).toMatchObject({ kind: "reject", status: 400 });
	});

	it("rejects a non-GET WebSocket upgrade with 400", () => {
		// Arrange
		const request = upgrade({ method: "POST" });

		// Act
		const decision = decideUpgrade(request);

		// Assert
		expect(decision).toMatchObject({ kind: "reject", status: 400 });
	});

	it("passes a normal non-WebSocket request through to React Router", () => {
		// Arrange
		const request = upgrade({
			pathname: "/api/room/0/sse",
			upgradeHeader: null,
			originHeader: null,
		});

		// Act
		const decision = decideUpgrade(request);

		// Assert
		expect(decision).toEqual({ kind: "pass-through" });
	});

	it("passes an unauthenticated cross-origin HTTP API request through unchanged", () => {
		// Arrange: Origin checks protect browsers from cross-site WebSockets,
		// not the unauthenticated HTTP API, which keeps its existing behavior.
		const request = upgrade({
			method: "POST",
			pathname: "/api/room/0/broadcast",
			upgradeHeader: null,
			originHeader: "https://evil.example",
		});

		// Act
		const decision = decideUpgrade(request);

		// Assert
		expect(decision).toEqual({ kind: "pass-through" });
	});
});
