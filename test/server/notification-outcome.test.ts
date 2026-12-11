import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerDatabase } from "~/lib/server/util.server";
import {
	fetchRevisionedSnapshot,
	registerInterviewer,
} from "~/lib/server/util.server";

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

import {
	notifyRoomStatus,
	notifyRoomStatusSafely,
} from "~/lib/server/notify.server";

const MIGRATIONS_FOLDER = fileURLToPath(
	new URL("../../app/lib/db/drizzle", import.meta.url),
);

const FIXED_TIME = 1_700_000_000_000;

function createDatabase() {
	const sqlite = new Database(":memory:");
	const db = drizzle(sqlite);
	migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
	return { sqlite, db };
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

async function sentPayload(): Promise<{
	type: string;
	revision?: number;
	interviewersByRoom?: unknown;
}> {
	const call = mocks.brokerFetch.mock.calls[0];
	if (!call) throw new Error("expected a broker fanout");
	return JSON.parse(await call[0].text()) as {
		type: string;
		revision?: number;
		interviewersByRoom?: unknown;
	};
}

describe("revisioned status notification", () => {
	let sqlite: Database.Database;
	let db: ReturnType<typeof createDatabase>["db"];

	beforeEach(() => {
		const created = createDatabase();
		sqlite = created.sqlite;
		db = created.db;
		mocks.brokerFetch.mockReset();
		mocks.sseBroadcast.mockReset();
		mocks.sseBroadcast.mockResolvedValue(undefined);
		useBroker(new Response(null, { status: 204 }));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		sqlite.close();
	});

	async function committedInterviewer() {
		const revision = await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: FIXED_TIME },
			db,
		);
		return revision;
	}

	it("publishes the committed revision with the latest grouped snapshot", async () => {
		// Arrange
		const revision = await committedInterviewer();
		const before = await fetchRevisionedSnapshot("0", db);

		// Act
		await notifyRoomStatus("0", revision, db);

		// Assert
		expect(await sentPayload()).toEqual({
			type: "status",
			revision,
			interviewersByRoom: before.interviewersByRoom,
		});
		expect(mocks.brokerFetch).toHaveBeenCalledTimes(1);
	});

	it("does not allocate, write, or re-read a different revision", async () => {
		// Arrange
		const revision = await committedInterviewer();
		const before = await fetchRevisionedSnapshot("0", db);
		const insert = vi.spyOn(db, "insert");
		const update = vi.spyOn(db, "update");
		const remove = vi.spyOn(db, "delete");

		// Act
		await notifyRoomStatus("0", revision, db);

		// Assert
		expect(insert).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
		expect(await fetchRevisionedSnapshot("0", db)).toEqual(before);
	});

	it("fans out the same revisioned frame over SSE without a broker", async () => {
		// Arrange
		const revision = await committedInterviewer();
		useSse();

		// Act
		await notifyRoomStatus("0", revision, db);

		// Assert
		expect(mocks.sseBroadcast).toHaveBeenCalledTimes(1);
		const [roomId, payload] = mocks.sseBroadcast.mock.calls[0] ?? [];
		expect(roomId).toBe("0");
		expect(JSON.parse(payload ?? "")).toMatchObject({
			type: "status",
			revision,
		});
	});

	it("treats a non-OK durable object response as a notification failure", async () => {
		// Arrange
		const revision = await committedInterviewer();
		useBroker(new Response("unavailable", { status: 503 }));

		// Act + Assert
		await expect(notifyRoomStatus("0", revision, db)).rejects.toThrow("503");
	});
});

describe("safe post-commit notification outcome", () => {
	let sqlite: Database.Database;
	let db: ReturnType<typeof createDatabase>["db"];

	beforeEach(() => {
		const created = createDatabase();
		sqlite = created.sqlite;
		db = created.db;
		mocks.brokerFetch.mockReset();
		mocks.sseBroadcast.mockReset();
		mocks.sseBroadcast.mockResolvedValue(undefined);
		useBroker(new Response(null, { status: 204 }));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		sqlite.close();
	});

	async function committedInterviewer() {
		return registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: FIXED_TIME },
			db,
		);
	}

	function captureErrorLog() {
		return vi.spyOn(console, "error").mockImplementation(() => {});
	}

	function loggedText(spy: ReturnType<typeof captureErrorLog>) {
		return spy.mock.calls.map((call) => String(call[0])).join(" ");
	}

	it("returns a delivered outcome when notification succeeds", async () => {
		// Arrange
		const revision = await committedInterviewer();

		// Act
		const outcome = await notifyRoomStatusSafely({
			route: "room.$id:update",
			revision,
			db,
		});

		// Assert
		expect(outcome).toEqual({
			delivered: true,
			route: "room.$id:update",
			revision,
		});
	});

	it("returns a failed outcome and logs route plus revision for a non-OK DO", async () => {
		// Arrange
		const revision = await committedInterviewer();
		const log = captureErrorLog();
		useBroker(new Response("unavailable", { status: 502 }));

		// Act
		const outcome = await notifyRoomStatusSafely({
			route: "room.$id:break",
			revision,
			db,
		});

		// Assert
		expect(outcome).toMatchObject({
			delivered: false,
			route: "room.$id:break",
			revision,
			errorName: "NotificationDeliveryError",
		});
		expect(loggedText(log)).toContain("room.$id:break");
		expect(loggedText(log)).toContain(String(revision));
	});

	it("catches a thrown durable object failure", async () => {
		// Arrange
		const revision = await committedInterviewer();
		const log = captureErrorLog();
		useBroker(() => Promise.reject(new Error("broker offline")));

		// Act
		const outcome = await notifyRoomStatusSafely({
			route: "room.$id:reset",
			revision,
			db,
		});

		// Assert
		expect(outcome.delivered).toBe(false);
		expect(outcome.errorName).toBe("Error");
		expect(loggedText(log)).toContain("room.$id:reset");
		expect(loggedText(log)).toContain(String(revision));
	});

	it("catches a thrown SSE failure", async () => {
		// Arrange
		const revision = await committedInterviewer();
		const log = captureErrorLog();
		useSse();
		mocks.sseBroadcast.mockRejectedValue(new Error("sse hub closed"));

		// Act
		const outcome = await notifyRoomStatusSafely({
			route: "register._index",
			revision,
			db,
		});

		// Assert
		expect(outcome.delivered).toBe(false);
		expect(outcome.errorName).toBe("Error");
		expect(loggedText(log)).toContain("register._index");
		expect(loggedText(log)).toContain(String(revision));
	});

	it("catches a thrown snapshot failure", async () => {
		// Arrange
		const log = captureErrorLog();
		const failingDb = {
			select() {
				throw new Error("snapshot unavailable");
			},
		} as unknown as ServerDatabase;

		// Act
		const outcome = await notifyRoomStatusSafely({
			route: "api.room",
			revision: 4,
			db: failingDb,
		});

		// Assert
		expect(outcome.delivered).toBe(false);
		expect(outcome.errorName).toBe("Error");
		expect(loggedText(log)).toContain("api.room");
		expect(loggedText(log)).toContain("4");
	});

	it("preserves the committed result and database state when notification fails", async () => {
		// Arrange
		const revision = await committedInterviewer();
		const committed = { id: "alpha", revision };
		captureErrorLog();
		useBroker(new Response("unavailable", { status: 503 }));

		// Act
		const outcome = await notifyRoomStatusSafely({
			route: "room.$id:quit",
			revision,
			db,
		});

		// Assert
		expect(outcome.delivered).toBe(false);
		expect(committed).toEqual({ id: "alpha", revision });
		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(revision);
		expect(snapshot.interviewersByRoom["lpy-4"]?.[0]?.id).toBe("alpha");
	});
});
