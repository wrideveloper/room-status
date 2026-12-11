import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
	const brokerFetch = vi.fn<(input: Request) => Promise<Response>>();
	const sseBroadcast =
		vi.fn<(roomId: string, payload: string) => Promise<void>>();
	const env: {
		ROOM_BROKER?: {
			idFromName(name: string): string;
			get(id: string): { fetch: typeof brokerFetch };
		};
	} = {};
	return { brokerFetch, sseBroadcast, env };
});

vi.mock("~/lib/platform", () => ({ env: mocks.env }));
vi.mock("~/lib/server/sse.server", () => ({
	broadcastToRoom: mocks.sseBroadcast,
}));
vi.mock("~/lib/server/util.server", () => ({
	fetchInterviewersGroupedByRoom: vi.fn(),
}));

import { action } from "~/routes/api.room.$id.broadcast";

const MAX_BROADCAST_BYTES = 4096;

function broadcastRequest(body: string) {
	return new Request("http://localhost/api/room/0/broadcast", {
		method: "POST",
		body,
	});
}

function useBroker(response: Response | (() => Promise<Response>)) {
	mocks.env.ROOM_BROKER = {
		idFromName: (name) => name,
		get: () => ({ fetch: mocks.brokerFetch }),
	};

	if (typeof response === "function") {
		mocks.brokerFetch.mockImplementation(response);
		return;
	}
	mocks.brokerFetch.mockResolvedValue(response);
}

function useSse() {
	mocks.env.ROOM_BROKER = undefined;
}

async function sentPayload() {
	const call = mocks.brokerFetch.mock.calls[0];
	if (!call) throw new Error("expected a broker fanout");
	return JSON.parse(await call[0].text()) as { type: string; message: string };
}

describe("broadcast limits", () => {
	beforeEach(() => {
		mocks.brokerFetch.mockReset();
		mocks.sseBroadcast.mockReset();
		useBroker(new Response("OK"));
	});

	it("rejects a blank message with 400 before any fanout", async () => {
		// Arrange
		const request = broadcastRequest("  \n\t  ");

		// Act
		const response = await action({ params: { id: "0" }, request });

		// Assert
		expect(response).toBeInstanceOf(Response);
		expect((response as Response).status).toBe(400);
		expect(mocks.brokerFetch).not.toHaveBeenCalled();
	});

	it("accepts a message of exactly 4096 UTF-8 bytes", async () => {
		// Arrange
		const body = "a".repeat(MAX_BROADCAST_BYTES);

		// Act
		const response = await action({
			params: { id: "0" },
			request: broadcastRequest(body),
		});

		// Assert
		expect(response).toEqual({ success: true });
		expect(mocks.brokerFetch).toHaveBeenCalledTimes(1);
		expect(await sentPayload()).toEqual({ type: "broadcast", message: body });
	});

	it("rejects an oversize multibyte message with 413 before any fanout", async () => {
		// Arrange
		const body = "é".repeat(MAX_BROADCAST_BYTES / 2 + 1);

		// Act
		const response = await action({
			params: { id: "0" },
			request: broadcastRequest(body),
		});

		// Assert
		expect(response).toBeInstanceOf(Response);
		expect((response as Response).status).toBe(413);
		expect(mocks.brokerFetch).not.toHaveBeenCalled();
	});

	it("trims the message once and preserves internal whitespace", async () => {
		// Arrange
		const request = broadcastRequest("  halo   dunia  ");

		// Act
		const response = await action({ params: { id: "0" }, request });

		// Assert
		expect(response).toEqual({ success: true });
		expect(await sentPayload()).toEqual({
			type: "broadcast",
			message: "halo   dunia",
		});
	});

	it("measures the byte limit after trimming surrounding whitespace", async () => {
		// Arrange
		const body = `  ${"a".repeat(MAX_BROADCAST_BYTES)}  `;

		// Act
		const response = await action({
			params: { id: "0" },
			request: broadcastRequest(body),
		});

		// Assert
		expect(response).toEqual({ success: true });
		expect(await sentPayload()).toEqual({
			type: "broadcast",
			message: "a".repeat(MAX_BROADCAST_BYTES),
		});
	});

	it("returns 502 when the room broker responds with a non-OK status", async () => {
		// Arrange
		useBroker(new Response("broker failed", { status: 500 }));

		// Act
		const response = await action({
			params: { id: "0" },
			request: broadcastRequest("halo"),
		});

		// Assert
		expect(response).toBeInstanceOf(Response);
		expect((response as Response).status).toBe(502);
	});

	it("does not fan out when the message is rejected", async () => {
		// Arrange
		useSse();
		const blank = broadcastRequest("");
		const oversize = broadcastRequest("b".repeat(MAX_BROADCAST_BYTES * 2));

		// Act
		await action({ params: { id: "0" }, request: blank });
		await action({ params: { id: "0" }, request: oversize });

		// Assert
		expect(mocks.brokerFetch).not.toHaveBeenCalled();
		expect(mocks.sseBroadcast).not.toHaveBeenCalled();
	});
});
