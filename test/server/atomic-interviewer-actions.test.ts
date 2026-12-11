import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	fetchRevisionedSnapshot,
	registerInterviewer,
} from "~/lib/server/util.server";

const mocks = vi.hoisted(() => {
	const brokerFetch = vi.fn<(input: Request) => Promise<Response>>();
	const env: {
		ROOM_BROKER?: {
			idFromName(name: string): string;
			get(id: string): { fetch: typeof brokerFetch };
		};
	} = {};
	const getDb = vi.fn();
	return { brokerFetch, env, getDb };
});

vi.mock("~/lib/platform", () => ({ env: mocks.env }));
vi.mock("~/lib/db/client", () => ({ getDb: mocks.getDb }));

import { action } from "~/routes/room.$id";

const MIGRATIONS_FOLDER = fileURLToPath(
	new URL("../../app/lib/db/drizzle", import.meta.url),
);

const INTERVIEWER_ID = "alpha";
const ROOM = "lpy-4";
const FIXED_TIME = 1_700_000_000_000;

function createDatabase() {
	const sqlite = new Database(":memory:");
	const db = drizzle(sqlite);
	migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
	return { sqlite, db };
}

type TestDatabase = ReturnType<typeof createDatabase>["db"];

type RoomAction = typeof action;
type ActionArgs = Parameters<RoomAction>[0];

function roomRequest(id: string, form: FormData): Request {
	return new Request(`http://localhost/room/${id}`, {
		method: "POST",
		body: form,
	});
}

function actionArgs(id: string, form: FormData): ActionArgs {
	return {
		request: roomRequest(id, form),
		params: { id },
	} as unknown as ActionArgs;
}

function formFor(action: string, interviewee?: string): FormData {
	const form = new FormData();
	form.set("_action", action);
	if (interviewee !== undefined) form.set("interviewee", interviewee);
	return form;
}

function useBroker() {
	mocks.env.ROOM_BROKER = {
		idFromName: (name) => name,
		get: () => ({ fetch: mocks.brokerFetch }),
	};
}

function captureErrorLog() {
	return vi.spyOn(console, "error").mockImplementation(() => {});
}

function loggedText(spy: ReturnType<typeof captureErrorLog>): string {
	return spy.mock.calls.map((call) => String(call[0])).join(" ");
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

describe("atomic interviewer actions with best-effort notification", () => {
	let sqlite: Database.Database;
	let db: TestDatabase;

	beforeEach(async () => {
		const created = createDatabase();
		sqlite = created.sqlite;
		db = created.db;
		mocks.getDb.mockReturnValue(db);
		mocks.brokerFetch.mockReset();
		useBroker();
		await registerInterviewer(
			{ id: INTERVIEWER_ID, name: "Alpha", room: ROOM, now: FIXED_TIME },
			db,
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		sqlite.close();
	});

	it("starts an interview and notifies under the committed revision", async () => {
		// Arrange
		mocks.brokerFetch.mockResolvedValue(new Response(null, { status: 204 }));
		const before = await fetchRevisionedSnapshot("0", db);
		const form = formFor("update", "Participant");

		// Act
		const result = await action(actionArgs(INTERVIEWER_ID, form));

		// Assert
		const after = await fetchRevisionedSnapshot("0", db);
		expect(result).toEqual({ id: INTERVIEWER_ID });
		expect(after.revision).toBe(before.revision + 1);
		expect(after.interviewersByRoom[ROOM]?.[0]).toMatchObject({
			status: "interviewing",
			interviewee: "Participant",
			interview_started_at: expect.any(Number),
		});
		expect(
			after.interviewersByRoom[ROOM]?.[0]?.interview_started_at,
		).not.toBeNull();
		expect(await sentPayload()).toEqual({
			type: "status",
			revision: after.revision,
			interviewersByRoom: after.interviewersByRoom,
		});
	});

	const failures = [
		{
			label: "the durable object rejects",
			apply: () =>
				mocks.brokerFetch.mockRejectedValue(
					new Error("durable object unavailable"),
				),
		},
		{
			label: "the durable object returns a non-OK response",
			apply: () =>
				mocks.brokerFetch.mockResolvedValue(
					new Response("unavailable", { status: 503 }),
				),
		},
	];

	const actions = [
		{
			label: "update/start",
			route: "room.$id:update",
			form: () => formFor("update", "Participant"),
			assert: (after: Awaited<ReturnType<typeof fetchRevisionedSnapshot>>) => {
				const row = after.interviewersByRoom[ROOM]?.[0];
				expect(row).toMatchObject({
					status: "interviewing",
					interviewee: "Participant",
					interview_started_at: expect.any(Number),
				});
				expect(row?.interview_started_at).not.toBeNull();
			},
		},
		{
			label: "break",
			route: "room.$id:break",
			form: () => formFor("break"),
			assert: (after: Awaited<ReturnType<typeof fetchRevisionedSnapshot>>) => {
				expect(after.interviewersByRoom[ROOM]?.[0]).toMatchObject({
					status: "break",
					interviewee: null,
					interview_started_at: null,
				});
			},
		},
		{
			label: "reset/done",
			route: "room.$id:reset",
			form: () => formFor("reset"),
			assert: (after: Awaited<ReturnType<typeof fetchRevisionedSnapshot>>) => {
				expect(after.interviewersByRoom[ROOM]?.[0]).toMatchObject({
					status: "idle",
					interviewee: null,
					interview_started_at: null,
				});
			},
		},
		{
			label: "quit",
			route: "room.$id:quit",
			form: () => formFor("quit"),
			assert: (after: Awaited<ReturnType<typeof fetchRevisionedSnapshot>>) => {
				expect(after.interviewersByRoom).toEqual({});
			},
		},
	];

	for (const subject of actions) {
		for (const failure of failures) {
			it(`${subject.label} still commits and reports success when ${failure.label}`, async () => {
				// Arrange
				failure.apply();
				const log = captureErrorLog();
				const before = await fetchRevisionedSnapshot("0", db);
				const form = subject.form();

				// Act
				const result = await action(actionArgs(INTERVIEWER_ID, form));

				// Assert — the committed mutation and revision survive the outage.
				const after = await fetchRevisionedSnapshot("0", db);
				expect(after.revision).toBe(before.revision + 1);
				subject.assert(after);

				// Assert — the action result is unchanged by notification failure.
				if (subject.label === "quit") {
					expect(result).toBeInstanceOf(Response);
					const response = result as Response;
					expect(response.status).toBe(302);
					expect(response.headers.get("Location")).toBe("/");
				} else {
					expect(result).toEqual({ id: INTERVIEWER_ID });
				}

				// Assert — exactly one notification attempt, logged with context,
				// and no retry that re-runs the mutation.
				expect(mocks.brokerFetch).toHaveBeenCalledTimes(1);
				expect(loggedText(log)).toContain(subject.route);
				expect(loggedText(log)).toContain(String(after.revision));
			});
		}
	}
});
