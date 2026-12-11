import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import {
	type BetterSQLite3Database,
	drizzle,
} from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realtimeChannels } from "~/lib/db/schema";
import {
	clearInterviewers,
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

import { loader } from "~/routes/api.room";

const MIGRATIONS_FOLDER = fileURLToPath(
	new URL("../../app/lib/db/drizzle", import.meta.url),
);

const README = fileURLToPath(new URL("../../README.md", import.meta.url));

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

describe("revisioned GET /api/room on SQLite", () => {
	let sqlite: Database.Database;
	let db: SqliteDb;

	beforeEach(() => {
		const created = createDatabase();
		sqlite = created.sqlite;
		db = created.db;
		mocks.dbRef.current = db;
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
		await registerInterviewer(
			{ id: "gamma", name: "Gamma", room: "lpy-4", now: 3 },
			db,
		);
	}

	it("returns the revision and roster grouped by room", async () => {
		// Arrange
		await seedRoster();

		// Act
		const payload = await loader();

		// Assert
		expect(Object.keys(payload).sort()).toEqual([
			"interviewersByRoom",
			"revision",
		]);
		expect(payload.revision).toBe(3);
		expect(Object.keys(payload.interviewersByRoom).sort()).toEqual([
			"lkj-3",
			"lpy-4",
		]);
		expect(payload.interviewersByRoom["lpy-4"]?.map((row) => row.id)).toEqual([
			"alpha",
			"gamma",
		]);
		expect(payload.interviewersByRoom["lkj-3"]?.map((row) => row.id)).toEqual([
			"beta",
		]);
	});

	it("reads revision and interviewers through one transaction", async () => {
		// Arrange
		await seedRoster();
		const transaction = vi.spyOn(db, "transaction");

		// Act
		await loader();

		// Assert
		expect(transaction).toHaveBeenCalledTimes(1);
	});

	it("reports gaps as the stored revision and never resets it", async () => {
		// Arrange
		await seedRoster();
		db.update(realtimeChannels)
			.set({ revision: 7 })
			.where(eq(realtimeChannels.id, "0"))
			.run();

		// Act
		const afterGap = await loader();
		const clearedRevision = await clearInterviewers(db);
		const afterClear = await loader();

		// Assert
		expect(afterGap.revision).toBe(7);
		expect(clearedRevision).toBe(8);
		expect(afterClear).toEqual({ revision: 8, interviewersByRoom: {} });
		expect(await db.select().from(realtimeChannels)).toEqual([
			{ id: "0", revision: 8 },
		]);
	});
});

describe("revisioned GET /api/room on a D1-like database", () => {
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
	});

	afterEach(() => {
		vi.restoreAllMocks();
		sqlite.close();
	});

	it("returns one committed revisioned snapshot from a single batch", async () => {
		// Arrange
		await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: 1 },
			db,
		);
		await registerInterviewer(
			{ id: "beta", name: "Beta", room: "lkj-3", now: 2 },
			db,
		);
		await registerInterviewer(
			{ id: "gamma", name: "Gamma", room: "lpy-4", now: 3 },
			db,
		);
		batch.mockClear();

		// Act
		const payload = await loader();

		// Assert
		expect(batch).toHaveBeenCalledTimes(1);
		expect(payload.revision).toBe(3);
		expect(payload.interviewersByRoom["lpy-4"]?.map((row) => row.id)).toEqual([
			"alpha",
			"gamma",
		]);
		expect(payload.interviewersByRoom["lkj-3"]?.map((row) => row.id)).toEqual([
			"beta",
		]);
	});

	it("returns an empty roster with a preserved revision after DELETE-all", async () => {
		// Arrange
		await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: 1 },
			db,
		);
		const revision = await clearInterviewers(db);
		batch.mockClear();

		// Act
		const payload = await loader();

		// Assert
		expect(batch).toHaveBeenCalledTimes(1);
		expect(payload).toEqual({ revision, interviewersByRoom: {} });
		expect(await db.select().from(realtimeChannels)).toEqual([
			{ id: "0", revision },
		]);
	});
});

describe("residual unauthenticated API warning", () => {
	it("stays documented for the HTTP API", () => {
		// Arrange
		const readme = readFileSync(README, "utf8");

		// Act
		const warning =
			/- \*\*No authentication\.\*\*/.test(readme) &&
			/not authentication and does not cover the HTTP API/.test(readme) &&
			/public\s+deployment, add a separate authorization pass/.test(readme);

		// Assert
		expect(warning).toBe(true);
	});
});
