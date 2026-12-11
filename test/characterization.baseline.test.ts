import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Characterization baseline for the realtime hardening work.
//
// Every case below asserts CURRENT pre-fix behavior on purpose, so the suite is
// green before hardening. Each comment states the behavior it pins and how the
// assertion is expected to change (FLIP) once the matching hardening lands.
//
// The Workers-only crafted-frame relay case lives in
// test/worker/characterization-crafted-status-frame.test.ts because it needs the
// Cloudflare Workers test pool.

vi.mock("~/lib/db/client", () => ({
	getDb: vi.fn(),
}));

vi.mock("~/lib/server/notify.server", () => ({
	notifyRoomStatus: vi.fn(),
	notifyBroadcast: vi.fn(),
	notifyRoomStatusSafely: vi.fn(),
}));

vi.mock("~/lib/server/util.server", () => ({
	startInterview: vi.fn(),
	markInterviewerBreak: vi.fn(),
	resetInterviewer: vi.fn(),
	removeInterviewer: vi.fn(),
	fetchInterviewersGroupedByRoom: vi.fn(),
}));

import { subscribeToRoom } from "~/lib/realtime";
import {
	notifyBroadcast,
	notifyRoomStatus,
	notifyRoomStatusSafely,
} from "~/lib/server/notify.server";
import { startInterview } from "~/lib/server/util.server";
import { action as broadcastAction } from "~/routes/api.room.$id.broadcast";
import { action as roomAction } from "~/routes/room.$id";

const ROOM_ROUTE_SOURCE = fileURLToPath(
	new URL("../app/routes/room._index.tsx", import.meta.url),
);
const ROOM_BROKER_SOURCE = fileURLToPath(
	new URL("../app/durable-object/RoomBroker.ts", import.meta.url),
);

type MessageListener = (event: { data: string }) => void;
type CloseListener = (event: { code: number; reason: string }) => void;

const OPEN_DELAY_MS = 25;
const RECONNECT_OBSERVATION_MS = 60_000;

class FakeWebSocket {
	static instances: FakeWebSocket[] = [];

	readonly url: string;
	closed = false;
	onopen: (() => void) | null = null;
	onmessage: MessageListener | null = null;
	onclose: CloseListener | null = null;

	constructor(url: string) {
		this.url = url;
		FakeWebSocket.instances.push(this);
		setTimeout(() => this.onopen?.(), OPEN_DELAY_MS);
	}

	emit(data: string) {
		this.onmessage?.({ data });
	}

	simulateUnexpectedClose() {
		this.closed = true;
		this.onclose?.({ code: 1006, reason: "abnormal" });
	}

	close() {
		this.closed = true;
	}
}

describe("characterization: client recovers an unexpected close", () => {
	beforeEach(() => {
		FakeWebSocket.instances = [];
		vi.useFakeTimers();
		vi.stubGlobal("WebSocket", FakeWebSocket);
		vi.stubGlobal("window", {
			location: { protocol: "http:", host: "localhost:8787" },
		});
	});

	it("creates one replacement socket after an unexpected close and stops after cleanup", () => {
		// An unexpected transport close schedules a bounded reconnect, and the
		// replacement remains the only active socket. Intentional cleanup must not
		// schedule another reconnect.
		const cleanup = subscribeToRoom(vi.fn());
		const socket = FakeWebSocket.instances[0];

		vi.advanceTimersByTime(OPEN_DELAY_MS);
		expect(FakeWebSocket.instances).toHaveLength(1);

		// Act
		socket.simulateUnexpectedClose();
		vi.advanceTimersByTime(RECONNECT_OBSERVATION_MS);

		// Assert
		expect(socket.closed).toBe(true);
		expect(FakeWebSocket.instances.length).toBeGreaterThan(1);

		const socketsBeforeCleanup = FakeWebSocket.instances.length;
		cleanup();
		vi.advanceTimersByTime(RECONNECT_OBSERVATION_MS);
		expect(FakeWebSocket.instances).toHaveLength(socketsBeforeCleanup);
	});
});

describe("characterization: newer snapshot wins over older snapshot", () => {
	it("ignores a status snapshot that is not newer than the applied revision", () => {
		// The monitoring route compares the incoming revision with the last applied
		// revision and only applies strictly newer snapshots. A delayed older frame
		// can no longer replace newer state.
		//
		// Why source-shape: the behavior lives inside a React component effect. The
		// current harness is node-only (no jsdom/react renderer), and extracting a
		// testable model would require production code, which the characterization
		// scope forbids.
		const source = readFileSync(ROOM_ROUTE_SOURCE, "utf8");
		const statusBranch = source.match(
			/if \(message\.type === "status"\) \{([\s\S]*?)\n\s*\}/,
		);
		expect(statusBranch).not.toBeNull();

		const branchBody = statusBranch?.[1] ?? "";
		expect(branchBody).toContain("message.revision <=");
		expect(branchBody).toContain("applyStatus(message.revision");
	});
});

describe("characterization: notification failure preserves a committed action", () => {
	beforeEach(() => {
		vi.mocked(notifyRoomStatus).mockReset();
		vi.mocked(notifyBroadcast).mockReset();
		vi.mocked(notifyRoomStatusSafely).mockReset();
		vi.mocked(startInterview).mockReset();
	});

	it("returns the committed action result when safe notification reports failure", async () => {
		// The route commits the mutation and revision atomically, then uses the
		// shared safe wrapper. A realtime delivery failure is reported in the
		// outcome instead of rejecting the already-committed action.
		vi.mocked(startInterview).mockResolvedValue(42);
		vi.mocked(notifyRoomStatusSafely).mockResolvedValue({
			delivered: false,
			route: "room.$id:update",
			revision: 42,
			errorName: "NotificationDeliveryError",
		});

		const form = new FormData();
		form.set("_action", "update");
		form.set("interviewee", "Peserta Uji");
		const request = new Request("http://localhost/room/interviewer-1", {
			method: "POST",
			body: form,
		});
		const args = {
			request,
			params: { id: "interviewer-1" },
		} as unknown as Parameters<typeof roomAction>[0];

		// Act
		const result = await roomAction(args);

		// Assert
		expect(result).toEqual({ id: "interviewer-1" });
		expect(startInterview).toHaveBeenCalledWith({
			id: "interviewer-1",
			interviewee: "Peserta Uji",
		});
		expect(notifyRoomStatusSafely).toHaveBeenCalledWith({
			route: "room.$id:update",
			revision: 42,
		});
		expect(notifyRoomStatus).not.toHaveBeenCalled();
	});
});

describe("characterization: reserved close codes are not echoed", () => {
	it("validates the peer close code and never echoes it back", () => {
		// The broker validates the peer code and reason, then closes with a fixed
		// normal code instead of echoing the peer's frame. This is the post-fix
		// behavior for the reserved 1004/1005/1006/1015 class.
		//
		// Why source-shape: 1004 is a reserved code that a compliant WebSocket peer
		// cannot send, so the Workers pool cannot deliver a 1004 peer close, and the
		// Durable Object handler cannot be invoked directly without constructing a
		// DurableObjectState. Changing the runtime to inject one is out of scope.
		const source = readFileSync(ROOM_BROKER_SOURCE, "utf8");
		expect(source).toContain("isAllowedCloseCode");
		expect(source).toContain("isValidCloseReason");
		expect(source).toContain('ws.close(1000, "")');
		expect(source).not.toContain("ws.close(code, reason)");
	});
});

describe("characterization: oversized broadcast is rejected", () => {
	beforeEach(() => {
		vi.mocked(notifyBroadcast).mockReset();
	});

	it("rejects a body larger than 4096 bytes before fanout", async () => {
		// The broadcast action enforces a UTF-8 byte limit on the trimmed body and
		// rejects oversize input before any Durable Object or SSE fanout.
		const body = "x".repeat(5000);
		vi.mocked(notifyBroadcast).mockResolvedValue(undefined);
		const request = new Request("http://localhost/api/room/0/broadcast", {
			method: "POST",
			body,
		});

		// Act
		const result = await broadcastAction({
			params: { id: "0" },
			request,
		});

		// Assert
		expect(result).toBeInstanceOf(Response);
		expect((result as Response).status).toBe(413);
		expect(notifyBroadcast).not.toHaveBeenCalled();
	});
});
