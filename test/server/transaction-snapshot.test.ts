import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import {
	type BetterSQLite3Database,
	drizzle,
} from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { interviewers, realtimeChannels } from "~/lib/db/schema";
import {
	clearInterviewers,
	fetchRevisionedSnapshot,
	groupInterviewersByRoom,
	markInterviewerBreak,
	registerInterviewer,
	removeInterviewer,
	resetInterviewer,
	startInterview,
} from "~/lib/server/util.server";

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

// A D1-like facade over better-sqlite3: `batch` is the only extra method the
// shared helper looks for. Each statement executes in one transaction, which
// mirrors D1's all-or-nothing batch semantics and lets the same test assert
// rollback behavior on both runtimes.
function isSelectStatement(statement: unknown): boolean {
	if (typeof statement !== "object" || statement === null) return false;
	if (!("toSQL" in statement)) return false;
	const query = (statement as { toSQL: () => { sql: string } }).toSQL();
	return query.sql.trimStart().toLowerCase().startsWith("select");
}

function createD1LikeDatabase(db: BetterSQLite3Database) {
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

describe("atomic interviewer mutations", () => {
	let sqlite: Database.Database;
	let db: BetterSQLite3Database;

	beforeEach(() => {
		const created = createDatabase();
		sqlite = created.sqlite;
		db = created.db;
	});

	afterEach(() => {
		sqlite.close();
	});

	it("registers an interviewer and commits revision 1", async () => {
		const revision = await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: FIXED_TIME },
			db,
		);

		expect(revision).toBe(1);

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
				updated_at: FIXED_TIME,
			},
		]);
	});

	it("increments the revision for start, break, reset and quit", async () => {
		await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: 1 },
			db,
		);

		expect(
			await startInterview(
				{ id: "alpha", interviewee: "Participant", now: 2 },
				db,
			),
		).toBe(2);

		let snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(2);
		expect(snapshot.interviewersByRoom["lpy-4"]?.[0]).toMatchObject({
			status: "interviewing",
			interviewee: "Participant",
			interview_started_at: 2,
			updated_at: 2,
		});

		expect(await markInterviewerBreak({ id: "alpha", now: 3 }, db)).toBe(3);
		snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(3);
		expect(snapshot.interviewersByRoom["lpy-4"]?.[0]).toMatchObject({
			status: "break",
			interviewee: null,
			interview_started_at: null,
			updated_at: 3,
		});

		expect(await resetInterviewer({ id: "alpha", now: 4 }, db)).toBe(4);
		snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(4);
		expect(snapshot.interviewersByRoom["lpy-4"]?.[0]).toMatchObject({
			status: "idle",
			interviewee: null,
			interview_started_at: null,
			updated_at: 4,
		});

		expect(await removeInterviewer({ id: "alpha" }, db)).toBe(5);
		snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(5);
		expect(snapshot.interviewersByRoom).toEqual({});
	});

	it("clears every interviewer without deleting or resetting the channel", async () => {
		await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: 1 },
			db,
		);
		await registerInterviewer(
			{ id: "beta", name: "Beta", room: "lkj-3", now: 2 },
			db,
		);

		db.update(realtimeChannels)
			.set({ revision: 7 })
			.where(eq(realtimeChannels.id, "0"))
			.run();

		expect(await clearInterviewers(db)).toBe(8);

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(8);
		expect(snapshot.interviewersByRoom).toEqual({});
		expect(await db.select().from(realtimeChannels)).toEqual([
			{ id: "0", revision: 8 },
		]);
	});

	it("rolls back the revision when a mutation fails", async () => {
		await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: 1 },
			db,
		);

		await expect(
			registerInterviewer(
				{ id: "alpha", name: "Duplicate", room: "lkj-3", now: 2 },
				db,
			),
		).rejects.toThrow();

		const snapshot = await fetchRevisionedSnapshot("0", db);
		expect(snapshot.revision).toBe(1);
		expect(snapshot.interviewersByRoom["lpy-4"]).toHaveLength(1);
		expect(snapshot.interviewersByRoom["lkj-3"]).toBeUndefined();
	});

	it("runs a mutation inside one SQLite transaction", async () => {
		const transaction = vi.spyOn(db, "transaction");

		await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: 1 },
			db,
		);

		expect(transaction).toHaveBeenCalledTimes(1);
	});
});

describe("revisioned snapshot", () => {
	let sqlite: Database.Database;
	let db: BetterSQLite3Database;

	beforeEach(() => {
		const created = createDatabase();
		sqlite = created.sqlite;
		db = created.db;
	});

	afterEach(() => {
		sqlite.close();
	});

	it("reads the revision and grouped interviewers from one committed state", async () => {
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

		const snapshot = await fetchRevisionedSnapshot("0", db);

		expect(snapshot.revision).toBe(3);
		expect(Object.keys(snapshot.interviewersByRoom).sort()).toEqual([
			"lkj-3",
			"lpy-4",
		]);
		expect(snapshot.interviewersByRoom["lpy-4"]?.map((row) => row.id)).toEqual([
			"alpha",
			"gamma",
		]);
		expect(snapshot.interviewersByRoom["lkj-3"]?.map((row) => row.id)).toEqual([
			"beta",
		]);
	});

	it("groups rows by room without mutating the input", () => {
		const rows = [
			{
				id: "alpha",
				name: "Alpha",
				room: "lpy-4",
				status: "idle" as const,
				interviewee: null,
				interview_started_at: null,
				updated_at: null,
			},
		];

		const grouped = groupInterviewersByRoom(rows);

		expect(grouped).toEqual({ "lpy-4": rows });
		expect(rows).toHaveLength(1);
	});

	it("reads the snapshot inside one SQLite transaction", async () => {
		const transaction = vi.spyOn(db, "transaction");

		await fetchRevisionedSnapshot("0", db);

		expect(transaction).toHaveBeenCalledTimes(1);
	});
});

describe("D1 batch semantics", () => {
	let sqlite: Database.Database;
	let db: BetterSQLite3Database;

	beforeEach(() => {
		const created = createDatabase();
		sqlite = created.sqlite;
		db = created.db;
	});

	afterEach(() => {
		sqlite.close();
	});

	it("executes mutations and snapshots as one batch", async () => {
		const d1 = createD1LikeDatabase(db);

		const revision = await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: 1 },
			d1.db,
		);

		expect(revision).toBe(1);
		expect(d1.batch).toHaveBeenCalledTimes(1);

		const snapshot = await fetchRevisionedSnapshot("0", d1.db);

		expect(snapshot.revision).toBe(1);
		expect(d1.batch).toHaveBeenCalledTimes(2);
	});

	it("rolls back every batched statement when a write fails", async () => {
		const d1 = createD1LikeDatabase(db);

		await registerInterviewer(
			{ id: "alpha", name: "Alpha", room: "lpy-4", now: 1 },
			d1.db,
		);

		await expect(
			registerInterviewer(
				{ id: "alpha", name: "Duplicate", room: "lkj-3", now: 2 },
				d1.db,
			),
		).rejects.toThrow();

		const snapshot = await fetchRevisionedSnapshot("0", d1.db);
		expect(snapshot.revision).toBe(1);
		expect(snapshot.interviewersByRoom["lpy-4"]).toHaveLength(1);
	});
});
