import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionState } from "~/lib/realtime";
import {
	RECONNECT_BASE_DELAY_MS,
	RECONNECT_MAX_DELAY_MS,
} from "~/lib/realtime";

const mocks = vi.hoisted(() => ({
	getDb: vi.fn(),
	notifyRoomStatusSafely: vi.fn(),
	notifyRoomStatus: vi.fn(),
	notifyBroadcast: vi.fn(),
	startInterview: vi.fn(),
	markInterviewerBreak: vi.fn(),
	resetInterviewer: vi.fn(),
	removeInterviewer: vi.fn(),
}));

vi.mock("~/lib/db/client", () => ({ getDb: mocks.getDb }));
vi.mock("~/lib/server/notify.server", () => ({
	notifyRoomStatusSafely: mocks.notifyRoomStatusSafely,
	notifyRoomStatus: mocks.notifyRoomStatus,
	notifyBroadcast: mocks.notifyBroadcast,
}));
vi.mock("~/lib/server/util.server", () => ({
	startInterview: mocks.startInterview,
	markInterviewerBreak: mocks.markInterviewerBreak,
	resetInterviewer: mocks.resetInterviewer,
	removeInterviewer: mocks.removeInterviewer,
}));

import {
	action,
	connectionView,
	startTicker,
	subscribeInterviewerConsole,
} from "~/routes/room.$id";

type MessageListener = (event: { data: string }) => void;
type ErrorListener = () => void;
type CloseListener = (event: { code: number; reason?: string }) => void;

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSED = 3;

const INTERVIEWER_ID = "interviewer-1";
const CONNECTION_STATES: ConnectionState[] = [
	"connecting",
	"open",
	"reconnecting",
	"offline",
];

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

	emit(message: unknown) {
		this.onmessage?.({ data: JSON.stringify(message) });
	}

	fail() {
		this.onerror?.();
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		this.readyState = WS_CLOSED;
	}

	disconnect(code = 1006) {
		this.closed = true;
		this.readyState = WS_CLOSED;
		this.onclose?.({ code, reason: "" });
	}
}

function createWindowStub() {
	return {
		location: { protocol: "http:", host: "localhost:8787" },
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
	};
}

function socketAt(index: number): FakeWebSocket {
	const socket = FakeWebSocket.instances[index];
	if (!socket) throw new Error(`expected socket ${index}`);
	return socket;
}

function latestSocket(): FakeWebSocket {
	const socket = FakeWebSocket.instances.at(-1);
	if (!socket) throw new Error("expected a socket");
	return socket;
}

function createConsoleHandlers() {
	const broadcasts: string[] = [];
	const states: ConnectionState[] = [];
	const resync = vi.fn();

	return {
		broadcasts,
		states,
		resync,
		handlers: {
			onBroadcast: (message: string) => broadcasts.push(message),
			onState: (state: ConnectionState) => states.push(state),
			onResync: resync,
		},
	};
}

function formFor(actionName: string, interviewee?: string): FormData {
	const form = new FormData();
	form.set("_action", actionName);
	if (interviewee !== undefined) form.set("interviewee", interviewee);
	return form;
}

function argsFor(form: FormData): Parameters<typeof action>[0] {
	return {
		request: new Request(`http://localhost/room/${INTERVIEWER_ID}`, {
			method: "POST",
			body: form,
		}),
		params: { id: INTERVIEWER_ID },
	} as unknown as Parameters<typeof action>[0];
}

beforeEach(() => {
	FakeWebSocket.instances = [];
	vi.useFakeTimers();
	// Deterministic full jitter: reconnect timers land on the window ceiling.
	vi.spyOn(Math, "random").mockReturnValue(1);
	vi.stubGlobal("WebSocket", FakeWebSocket);
	vi.stubGlobal("window", createWindowStub());
	vi.stubGlobal("navigator", { onLine: true });
});

describe("interviewer console connection indicator", () => {
	it("uses a distinct label for every connection state", () => {
		// Arrange + Act
		const labels = CONNECTION_STATES.map(
			(state) => connectionView(state).label,
		);

		// Assert
		expect(new Set(labels).size).toBe(CONNECTION_STATES.length);
		expect(labels).toEqual([
			"Menghubungkan",
			"Terhubung",
			"Menyambung ulang",
			"Offline",
		]);
	});

	for (const state of CONNECTION_STATES) {
		it(`describes ${state} without claiming guaranteed delivery`, () => {
			// Arrange + Act
			const view = connectionView(state);

			// Assert
			expect(view.hint).toContain("bisa tertunda atau tidak sampai");
			expect(view.hint).not.toMatch(
				/dijamin|terjamin|pasti sampai|selalu sampai|semua (klien|perangkat)/i,
			);
			expect(view.label.length).toBeGreaterThan(0);
			expect(view.dotClassName).toMatch(/^bg-/);
		});
	}

	it("maps the live state to the expected tone", () => {
		// Arrange + Act + Assert
		expect(connectionView("open").dotClassName).toBe("bg-emerald-500");
		expect(connectionView("connecting").dotClassName).toBe("bg-amber-500");
		expect(connectionView("reconnecting").dotClassName).toBe("bg-amber-500");
		expect(connectionView("offline").dotClassName).toBe("bg-red-500");
	});

	it("renders the header indicator from the live connection state", () => {
		// The client project is node-only (no DOM renderer), so the JSX wiring is
		// pinned at the source boundary while the behavior above is exercised
		// through the extracted view helper.
		const source = readFileSync(
			fileURLToPath(new URL("../../app/routes/room.$id.tsx", import.meta.url)),
			"utf8",
		);

		expect(source).toContain("connectionView(connectionState)");
		expect(source).toContain("data-connection-state={connectionState}");
		expect(source).toContain("const [connectionState, setConnectionState]");
		expect(source).not.toContain(
			'<span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-75"',
		);
	});
});

describe("interviewer console room subscription", () => {
	it("reports transitions, resyncs, and keeps broadcasts across reconnects", () => {
		// Arrange
		const consoleHandlers = createConsoleHandlers();
		const cleanup = subscribeInterviewerConsole(consoleHandlers.handlers);

		// Assert: the initial state is reported synchronously.
		expect(consoleHandlers.states).toEqual(["connecting"]);

		// Act: the first connection opens and delivers a broadcast.
		const first = socketAt(0);
		first.open();
		expect(consoleHandlers.states).toEqual(["connecting", "open"]);
		expect(consoleHandlers.resync).toHaveBeenCalledTimes(1);

		first.emit({ type: "broadcast", message: "sebelum putus" });
		expect(consoleHandlers.broadcasts).toEqual(["sebelum putus"]);

		// Act: the transport drops and the realtime layer reconnects.
		first.disconnect(1006);
		expect(consoleHandlers.states.at(-1)).toBe("offline");

		vi.advanceTimersByTime(RECONNECT_BASE_DELAY_MS);
		expect(consoleHandlers.states.at(-1)).toBe("reconnecting");

		const second = latestSocket();
		expect(second).not.toBe(first);

		second.open();
		expect(consoleHandlers.states).toEqual([
			"connecting",
			"open",
			"offline",
			"reconnecting",
			"open",
		]);
		expect(consoleHandlers.resync).toHaveBeenCalledTimes(2);

		// Assert: the same handler still receives broadcasts after the reconnect.
		second.emit({ type: "broadcast", message: "sesudah pulih" });
		expect(consoleHandlers.broadcasts).toEqual([
			"sebelum putus",
			"sesudah pulih",
		]);

		cleanup();
	});

	it("cleans up the socket, timers, and handlers idempotently", () => {
		// Arrange
		const consoleHandlers = createConsoleHandlers();
		const cleanup = subscribeInterviewerConsole(consoleHandlers.handlers);
		const socket = socketAt(0);
		socket.open();
		const staleMessage = socket.onmessage;

		// Act
		cleanup();
		cleanup();

		// Assert
		expect(socket.closed).toBe(true);
		expect(vi.getTimerCount()).toBe(0);

		staleMessage?.({
			data: JSON.stringify({ type: "broadcast", message: "terlambat" }),
		});
		expect(consoleHandlers.broadcasts).toEqual([]);

		vi.advanceTimersByTime(RECONNECT_MAX_DELAY_MS * 2);
		expect(FakeWebSocket.instances).toHaveLength(1);
	});

	it("keeps exactly one active subscription after a Strict Mode replay", () => {
		// Arrange: Strict Mode runs setup, cleanup, then setup again.
		const consoleHandlers = createConsoleHandlers();
		const firstCleanup = subscribeInterviewerConsole(consoleHandlers.handlers);
		const first = socketAt(0);
		first.open();
		const staleMessage = first.onmessage;

		// Act
		firstCleanup();
		const cleanup = subscribeInterviewerConsole(consoleHandlers.handlers);
		const live = latestSocket();

		// Assert: the discarded socket is closed and cannot deliver messages.
		expect(first.closed).toBe(true);
		expect(live).not.toBe(first);
		live.open();

		live.emit({ type: "broadcast", message: "aktif" });
		staleMessage?.({
			data: JSON.stringify({ type: "broadcast", message: "basi" }),
		});
		expect(consoleHandlers.broadcasts).toEqual(["aktif"]);

		// Assert: no duplicate socket accumulates from the discarded attempt.
		cleanup();
		vi.advanceTimersByTime(RECONNECT_MAX_DELAY_MS * 2);
		expect(FakeWebSocket.instances).toHaveLength(2);
	});
});

describe("interviewer console ticker", () => {
	it("leaves exactly one interval after a Strict Mode replay", () => {
		// Arrange
		const onTick = vi.fn();
		const stopFirst = startTicker(onTick, 1_000);

		// Act: cleanup then setup again.
		stopFirst();
		const stopReplay = startTicker(onTick, 1_000);

		// Assert: only the replay timer remains.
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(3_000);
		expect(onTick).toHaveBeenCalledTimes(3);

		stopReplay();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(1_000);
		expect(onTick).toHaveBeenCalledTimes(3);
	});
});

describe("committed action results under notification failure", () => {
	beforeEach(() => {
		mocks.notifyRoomStatusSafely.mockReset();
		mocks.startInterview.mockReset();
		mocks.markInterviewerBreak.mockReset();
		mocks.resetInterviewer.mockReset();
		mocks.removeInterviewer.mockReset();
		mocks.notifyRoomStatusSafely.mockResolvedValue({
			delivered: false,
			route: "room.$id:update",
			revision: 1,
			errorName: "NotificationDeliveryError",
		});
	});

	it("keeps a committed start result and does not retry the mutation or timer", async () => {
		// Arrange
		mocks.startInterview.mockResolvedValue(21);
		const form = formFor("update", "Peserta");

		// Act
		const result = await action(argsFor(form));

		// Assert: the committed action result survives the failed notification.
		expect(result).toEqual({ id: INTERVIEWER_ID });
		expect(mocks.startInterview).toHaveBeenCalledTimes(1);
		expect(mocks.startInterview).toHaveBeenCalledWith({
			id: INTERVIEWER_ID,
			interviewee: "Peserta",
		});
		expect(mocks.notifyRoomStatusSafely).toHaveBeenCalledTimes(1);
		expect(mocks.notifyRoomStatusSafely).toHaveBeenCalledWith({
			route: "room.$id:update",
			revision: 21,
		});

		// Assert: no delayed retry re-runs the start and resets the timer anchor.
		vi.advanceTimersByTime(RECONNECT_MAX_DELAY_MS * 2);
		expect(mocks.startInterview).toHaveBeenCalledTimes(1);
		expect(mocks.notifyRoomStatusSafely).toHaveBeenCalledTimes(1);
	});

	it("keeps a committed result when the safe wrapper unexpectedly rejects", async () => {
		// Arrange
		mocks.startInterview.mockResolvedValue(25);
		mocks.notifyRoomStatusSafely.mockRejectedValue(
			new Error("wrapper contract violated"),
		);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});

		// Act
		const result = await action(argsFor(formFor("update", "Peserta")));

		// Assert: the committed mutation still succeeds and is not retried.
		expect(result).toEqual({ id: INTERVIEWER_ID });
		expect(mocks.startInterview).toHaveBeenCalledTimes(1);
		expect(mocks.notifyRoomStatusSafely).toHaveBeenCalledTimes(1);
		expect(String(log.mock.calls[0]?.[0])).toContain("room.$id:update");
		expect(String(log.mock.calls[0]?.[0])).toContain("25");
	});

	it("keeps a committed break result", async () => {
		// Arrange
		mocks.markInterviewerBreak.mockResolvedValue(22);

		// Act
		const result = await action(argsFor(formFor("break")));

		// Assert
		expect(result).toEqual({ id: INTERVIEWER_ID });
		expect(mocks.markInterviewerBreak).toHaveBeenCalledTimes(1);
		expect(mocks.notifyRoomStatusSafely).toHaveBeenCalledWith({
			route: "room.$id:break",
			revision: 22,
		});
	});

	it("keeps a committed done/reset result", async () => {
		// Arrange
		mocks.resetInterviewer.mockResolvedValue(23);

		// Act
		const result = await action(argsFor(formFor("reset")));

		// Assert
		expect(result).toEqual({ id: INTERVIEWER_ID });
		expect(mocks.resetInterviewer).toHaveBeenCalledTimes(1);
		expect(mocks.notifyRoomStatusSafely).toHaveBeenCalledWith({
			route: "room.$id:reset",
			revision: 23,
		});
	});

	it("keeps a committed quit redirect", async () => {
		// Arrange
		mocks.removeInterviewer.mockResolvedValue(24);

		// Act
		const result = await action(argsFor(formFor("quit")));

		// Assert
		expect(result).toBeInstanceOf(Response);
		const response = result as Response;
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe("/");
		expect(mocks.removeInterviewer).toHaveBeenCalledTimes(1);
		expect(mocks.notifyRoomStatusSafely).toHaveBeenCalledWith({
			route: "room.$id:quit",
			revision: 24,
		});
	});
});
