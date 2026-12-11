import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import {
	type BetterSQLite3Database,
	drizzle,
} from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { ActionFunctionArgs } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { interviewers, realtimeChannels } from "~/lib/db/schema";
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
	const dbRef: { current: unknown } = { current: null };
	return { brokerFetch, sseBroadcast, env, dbRef };
});

vi.mock("~/lib/db/client", () => ({
	getDb: () => mocks.dbRef.current,
}));
vi.mock("~/lib/platform", () => ({ env: mocks.env }));
vi.mock("~/lib/server/sse.server", () => ({
	broadcastToRoom: mocks.sseBroadcast,
}));

import { action as deleteAll } from "~/routes/api.room";
import { action as register } from "~/routes/register._index";

const MIGRATIONS_FOLDER = fileURLToPath(
	new URL("../../app/lib/db/drizzle", import.meta.url),
);

const FIXED_TIME = 1_700_000_000_000;

type SqliteDb = BetterSQLite3Database;

function createDatabase() {
	const sqlite = new Database(":memory:");
	const db = drizzle(sqlite);
	migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
	return { sqlite, db };
}

function isSelectStatement(statement: unknown): boolean {
	if (typeof statement !== "object" || statement === null) return false;
	if (!("toSQL" in statement)) return false;
	const query = (statement as { toSQL: () => { sql: string } }).toSQL();
	return query.sql.trimStart().toLowerCase().startsWith("select");
}

// D1 exposes `batch`; the shared helper only probes for that method, so a
// transactional facade over better-sqlite3 exercises the same D1 code path.
function createD1LikeDatabase(db: SqliteDb) {
	const batch = vi.fn(async (statements: readonly unknown[]) => {
		return db.transaction(() =>
			statements.map((statement) =>
				isSelectStatement(statement)
					? (statement as { all: () => unknown }).all()
					: (statement as { run: () => unknown }).run(),
			),
		);
	});

	Object.assign(db, { batch });
	return { db, batch };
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

function registrationRequest(id: string, name: string, room: string) {
	const form = new FormData();
	form.set("name", JSON.stringify({ id, name }));
	form.set("room", room);
	return new Request("http://localhost/register", {
		method: "POST",
		body: form,
	});
}

function callRegister(request: Request) {
	return register({
		request,
		params: {},
		context: {},
	} as unknown as ActionFunctionArgs);
}

function callDeleteAll() {
	return deleteAll({
		request: new Request("http://localhost/api/room", { method: "DELETE" }),
	});
}

function silenceFailures() {
	return vi.spyOn(console, "error").mockImplementation(() => {});
}

describe("atomic registration on SQLite", () => {
	let sqlite: Database.Database;
	let db: SqliteDb;

	beforeEach(() => {
		const created = createDatabase();
		sqlite = created.sqlite;
		db = created.db;
		mocks.dbRef.current = db;
		mocks.brokerFetch.mockReset();
		mocks.sseBroadcast.mockReset();
		mocks.sseBroadcast.mockResolvedValue(undefined);
		useBroker(new Response(null, { status: 204 }));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		sqlite.close();
	});

	it("commits the insert and revision before redirecting", async () => {
		// Arrange
		const request = registrationRequest("alpha", "Alpha", "lpy-4");

		// Act
		const response = await callRegister(request);

		// Assert
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe("/room/alpha");

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(1);
		expect(snapshot.interviewersByRoom["lpy-4"]).toEqual([
			{
				id: "alpha",
				name: "Alpha",
				room: "lpy-4",
				status: "idle",
				interviewee: null,
				interview_started_at: null,
				updated_at: expect.any(Number),
			},
		]);
	});

	it("still redirects when the post-commit notification fails", async () => {
		// Arrange
		const log = silenceFailures();
		useBroker(() => Promise.reject(new Error("broker offline")));
		const request = registrationRequest("alpha", "Alpha", "lpy-4");

		// Act
		const response = await callRegister(request);

		// Assert
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe("/room/alpha");
		expect(log).toHaveBeenCalled();

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(1);
		expect(snapshot.interviewersByRoom["lpy-4"]?.[0]?.id).toBe("alpha");
	});

	it("does not advance the revision for an already registered interviewer", async () => {
		// Arrange
		await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: FIXED_TIME },
			db,
		);

		// Act
		const response = await callRegister(
			registrationRequest("alpha", "Alpha", "lkj-3"),
		);

		// Assert
		expect(response.status).toBe(302);
		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(1);
		expect(snapshot.interviewersByRoom["lpy-4"]).toHaveLength(1);
		expect(snapshot.interviewersByRoom["lkj-3"]).toBeUndefined();
	});
});

describe("atomic registration on a D1-like database", () => {
	let sqlite: Database.Database;
	let db: BetterSQLite3Database;
	let batch: ReturnType<typeof createD1LikeDatabase>["batch"];

	beforeEach(() => {
		const created = createDatabase();
		sqlite = created.sqlite;
		const d1 = createD1LikeDatabase(created.db);
		db = d1.db;
		batch = d1.batch;
		mocks.dbRef.current = db;
		mocks.brokerFetch.mockReset();
		mocks.sseBroadcast.mockReset();
		mocks.sseBroadcast.mockResolvedValue(undefined);
		useBroker(new Response(null, { status: 204 }));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		sqlite.close();
	});

	it("performs the insert and revision bump in one batch", async () => {
		// Act
		const response = await callRegister(
			registrationRequest("alpha", "Alpha", "lpy-4"),
		);

		// Assert
		expect(response.status).toBe(302);
		expect(batch).toHaveBeenCalledTimes(1);

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(1);
		expect(snapshot.interviewersByRoom["lpy-4"]?.[0]?.id).toBe("alpha");
	});

	it("commits and redirects even when the notification fails", async () => {
		// Arrange
		silenceFailures();
		useBroker(new Response("unavailable", { status: 503 }));

		// Act
		const response = await callRegister(
			registrationRequest("alpha", "Alpha", "lpy-4"),
		);

		// Assert
		expect(response.status).toBe(302);
		expect(batch).toHaveBeenCalledTimes(1);

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(1);
		expect(snapshot.interviewersByRoom["lpy-4"]).toHaveLength(1);
	});
});

describe("atomic DELETE-all on SQLite", () => {
	let sqlite: Database.Database;
	let db: SqliteDb;

	beforeEach(() => {
		const created = createDatabase();
		sqlite = created.sqlite;
		db = created.db;
		mocks.dbRef.current = db;
		mocks.brokerFetch.mockReset();
		mocks.sseBroadcast.mockReset();
		mocks.sseBroadcast.mockResolvedValue(undefined);
		useBroker(new Response(null, { status: 204 }));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		sqlite.close();
	});

	async function seedRoster() {
		await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: 1 },
			db,
		);
		await registerInterviewer(
			{ id: "beta", name: "Beta", room: "lkj-3", now: 2 },
			db,
		);
	}

	it("clears interviewers and advances the revision in one committed 204", async () => {
		// Arrange
		await seedRoster();

		// Act
		const response = await callDeleteAll();

		// Assert
		expect(response.status).toBe(204);

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(3);
		expect(snapshot.interviewersByRoom).toEqual({});
		expect(await db.select().from(realtimeChannels)).toEqual([
			{ id: "0", revision: 3 },
		]);
	});

	it("returns the committed 204 when the notification fails", async () => {
		// Arrange
		await seedRoster();
		silenceFailures();
		useBroker(() => Promise.reject(new Error("broker offline")));

		// Act
		const response = await callDeleteAll();

		// Assert
		expect(response.status).toBe(204);

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(3);
		expect(snapshot.interviewersByRoom).toEqual({});
		expect(await db.select().from(realtimeChannels)).toEqual([
			{ id: "0", revision: 3 },
		]);
	});

	it("keeps a monotonic revision across deletes and later registrations", async () => {
		// Arrange
		await seedRoster();
		db.update(realtimeChannels)
			.set({ revision: 7 })
			.where(eq(realtimeChannels.id, "0"))
			.run();

		// Act
		const first = await callDeleteAll();
		const second = await callDeleteAll();
		const response = await callRegister(
			registrationRequest("gamma", "Gamma", "lig-1"),
		);

		// Assert
		expect(first.status).toBe(204);
		expect(second.status).toBe(204);
		expect(response.status).toBe(302);

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(10);
		expect(snapshot.interviewersByRoom["lig-1"]?.[0]?.id).toBe("gamma");
		expect(await db.select().from(realtimeChannels)).toEqual([
			{ id: "0", revision: 10 },
		]);
	});

	it("rejects a non-DELETE request without mutating the roster", async () => {
		// Arrange
		await seedRoster();

		// Act
		const response = await deleteAll({
			request: new Request("http://localhost/api/room"),
		});

		// Assert
		expect(response.status).toBe(405);
		expect(response.headers.get("Allow")).toBe("DELETE");

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(2);
		expect(Object.keys(snapshot.interviewersByRoom).sort()).toEqual([
			"lkj-3",
			"lpy-4",
		]);
	});
});

describe("atomic DELETE-all on a D1-like database", () => {
	let sqlite: Database.Database;
	let db: BetterSQLite3Database;
	let batch: ReturnType<typeof createD1LikeDatabase>["batch"];

	beforeEach(() => {
		const created = createDatabase();
		sqlite = created.sqlite;
		const d1 = createD1LikeDatabase(created.db);
		db = d1.db;
		batch = d1.batch;
		mocks.dbRef.current = db;
		mocks.brokerFetch.mockReset();
		mocks.sseBroadcast.mockReset();
		mocks.sseBroadcast.mockResolvedValue(undefined);
		useBroker(new Response(null, { status: 204 }));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		sqlite.close();
	});

	it("clears the roster and bumps the revision in one batch", async () => {
		// Arrange
		await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: 1 },
			db,
		);
		await registerInterviewer(
			{ id: "beta", name: "Beta", room: "lkj-3", now: 2 },
			db,
		);
		batch.mockClear();

		// Act
		const response = await callDeleteAll();

		// Assert
		expect(response.status).toBe(204);
		expect(batch).toHaveBeenCalledTimes(1);

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(3);
		expect(snapshot.interviewersByRoom).toEqual({});
		expect(await db.select().from(realtimeChannels)).toEqual([
			{ id: "0", revision: 3 },
		]);
	});

	it("keeps the 204 and the channel row when the notification fails", async () => {
		// Arrange
		await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: 1 },
			db,
		);
		silenceFailures();
		useBroker(new Response("unavailable", { status: 502 }));

		// Act
		const response = await callDeleteAll();

		// Assert
		expect(response.status).toBe(204);

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(2);
		expect(snapshot.interviewersByRoom).toEqual({});
		expect(await db.select().from(realtimeChannels)).toEqual([
			{ id: "0", revision: 2 },
		]);
	});
});

describe("registration and DELETE-all stay atomic together", () => {
	let sqlite: Database.Database;
	let db: SqliteDb;

	beforeEach(() => {
		const created = createDatabase();
		sqlite = created.sqlite;
		db = created.db;
		mocks.dbRef.current = db;
		mocks.brokerFetch.mockReset();
		mocks.sseBroadcast.mockReset();
		mocks.sseBroadcast.mockResolvedValue(undefined);
		useBroker(new Response(null, { status: 204 }));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		sqlite.close();
	});

	it("leaves no revision gap when DELETE-all follows a failed registration notification", async () => {
		// Arrange
		silenceFailures();
		useBroker(new Response("unavailable", { status: 503 }));

		// Act
		const registered = await callRegister(
			registrationRequest("alpha", "Alpha", "lpy-4"),
		);
		const cleared = await callDeleteAll();

		// Assert
		expect(registered.status).toBe(302);
		expect(cleared.status).toBe(204);

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(2);
		expect(snapshot.interviewersByRoom).toEqual({});
		expect(await db.select().from(interviewers)).toEqual([]);
	});
});
