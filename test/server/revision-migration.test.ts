import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const MIGRATIONS_FOLDER = fileURLToPath(
	new URL("../../app/lib/db/drizzle", import.meta.url),
);

interface ChannelRow {
	id: string;
	revision: number;
}

interface ColumnInfo {
	name: string;
	type: string;
	notnull: number;
	dflt_value: string | null;
	pk: number;
}

interface CountRow {
	count: number;
}

function isChannelRow(value: unknown): value is ChannelRow {
	if (typeof value !== "object" || value === null) return false;
	if (!("id" in value) || typeof value.id !== "string") return false;
	if (!("revision" in value) || typeof value.revision !== "number")
		return false;
	return true;
}

function isColumnInfo(value: unknown): value is ColumnInfo {
	if (typeof value !== "object" || value === null) return false;
	if (!("name" in value) || typeof value.name !== "string") return false;
	if (!("type" in value) || typeof value.type !== "string") return false;
	if (!("notnull" in value) || typeof value.notnull !== "number") return false;
	if (!("dflt_value" in value)) return false;
	if (!("pk" in value) || typeof value.pk !== "number") return false;
	return true;
}

function isCountRow(value: unknown): value is CountRow {
	if (typeof value !== "object" || value === null) return false;
	return "count" in value && typeof value.count === "number";
}

function readChannel(
	sqlite: Database.Database,
	id: string,
): ChannelRow | undefined {
	const row = sqlite
		.prepare("SELECT id, revision FROM realtime_channels WHERE id = ?")
		.get(id);
	return isChannelRow(row) ? row : undefined;
}

function readColumns(sqlite: Database.Database): ColumnInfo[] {
	const rows = sqlite.prepare("PRAGMA table_info('realtime_channels')").all();
	return rows.flatMap((row) => (isColumnInfo(row) ? [row] : []));
}

function createMigratedDatabase(): Database.Database {
	const sqlite = new Database(":memory:");
	migrate(drizzle(sqlite), { migrationsFolder: MIGRATIONS_FOLDER });
	return sqlite;
}

describe("realtime channel revision migration", () => {
	let sqlite: Database.Database;

	beforeEach(() => {
		sqlite = createMigratedDatabase();
	});

	afterEach(() => {
		sqlite.close();
	});

	it("creates a text primary key with a non-null integer revision defaulting to 0", () => {
		const columns = readColumns(sqlite);
		const id = columns.find((column) => column.name === "id");
		const revision = columns.find((column) => column.name === "revision");

		expect(id).toBeDefined();
		expect(id?.pk).toBe(1);
		expect(id?.type.toLowerCase()).toBe("text");
		expect(revision).toBeDefined();
		expect(revision?.notnull).toBe(1);
		expect(revision?.type.toLowerCase()).toBe("integer");
		expect(Number(revision?.dflt_value)).toBe(0);
	});

	it("seeds channel 0 at revision 0", () => {
		expect(readChannel(sqlite, "0")).toEqual({ id: "0", revision: 0 });
	});

	it("keeps the seeded channel row when every interviewer is deleted", () => {
		sqlite
			.prepare("INSERT INTO interviewers (id, name, room) VALUES (?, ?, ?)")
			.run("interviewer-1", "Interviewer", "lpy-4");

		sqlite.prepare("DELETE FROM interviewers").run();

		const remaining = sqlite
			.prepare("SELECT count(*) AS count FROM interviewers")
			.get();
		expect(isCountRow(remaining) ? remaining.count : -1).toBe(0);
		expect(readChannel(sqlite, "0")).toEqual({ id: "0", revision: 0 });
	});

	it("does not reset an advanced revision when every interviewer is deleted", () => {
		sqlite
			.prepare("UPDATE realtime_channels SET revision = 8 WHERE id = ?")
			.run("0");

		sqlite.prepare("DELETE FROM interviewers").run();

		expect(readChannel(sqlite, "0")).toEqual({ id: "0", revision: 8 });
	});
});
