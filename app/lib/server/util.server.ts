import { eq, sql } from "drizzle-orm";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import {
	type Interviewer,
	interviewers,
	realtimeChannels,
} from "~/lib/db/schema";

// All room clients currently share channel "0" (see app/lib/realtime.ts).
export const DEFAULT_CHANNEL_ID = "0";

// D1 (`DrizzleD1Database`) and better-sqlite3 both extend this base database.
// The shared helpers only build statements against it, so each runtime can run
// them through its own atomic primitive.
export type ServerDatabase = BaseSQLiteDatabase<"sync" | "async", unknown>;

interface AtomicWrite {
	run(): unknown;
}

interface AtomicRead {
	all(): unknown;
}

interface AtomicPlan {
	writes: AtomicWrite[];
	reads: AtomicRead[];
}

// D1 exposes `batch`; better-sqlite3 exposes `transaction` instead.
interface BatchDatabase {
	batch(statements: readonly unknown[]): Promise<unknown[]>;
}

function isBatchDatabase(
	db: ServerDatabase,
): db is ServerDatabase & BatchDatabase {
	return (
		"batch" in db && typeof (db as { batch?: unknown }).batch === "function"
	);
}

async function resolveDb(db?: ServerDatabase): Promise<ServerDatabase> {
	if (db !== undefined) return db;

	// Import lazily so node-only tests can import these helpers without the
	// runtime-selected client (which pulls in `cloudflare:workers` on D1).
	const { getDb } = await import("~/lib/db/client");
	return getDb() as unknown as ServerDatabase;
}

// Runs every write and every read in one committed unit. D1 executes the
// statements as one atomic batch; better-sqlite3 executes them inside a
// synchronous transaction. Reads are returned in declaration order.
async function runAtomic(
	db: ServerDatabase,
	build: (handle: ServerDatabase) => AtomicPlan,
): Promise<unknown[]> {
	if (isBatchDatabase(db)) {
		const plan = build(db);
		const results = await db.batch([...plan.writes, ...plan.reads]);
		return results.slice(results.length - plan.reads.length);
	}

	return db.transaction((tx) => {
		const plan = build(tx);
		for (const write of plan.writes) write.run();
		return plan.reads.map((read) => read.all());
	});
}

function revisionBump(handle: ServerDatabase) {
	return handle
		.insert(realtimeChannels)
		.values({ id: DEFAULT_CHANNEL_ID, revision: 1 })
		.onConflictDoUpdate({
			target: realtimeChannels.id,
			set: { revision: sql`${realtimeChannels.revision} + 1` },
		});
}

function revisionRead(handle: ServerDatabase, channelId: string) {
	return handle
		.select({ revision: realtimeChannels.revision })
		.from(realtimeChannels)
		.where(eq(realtimeChannels.id, channelId));
}

function asRows(value: unknown): unknown[] {
	if (!Array.isArray(value)) {
		throw new Error("Atomic read did not return rows");
	}
	return value;
}

function asRevision(value: unknown): number {
	const [row] = asRows(value);
	if (
		typeof row !== "object" ||
		row === null ||
		!("revision" in row) ||
		typeof row.revision !== "number"
	) {
		throw new Error("Revision row is missing");
	}
	return row.revision;
}

function asInterviewers(value: unknown): Interviewer[] {
	return asRows(value) as Interviewer[];
}

// Each mutation and its revision bump commit together, so the returned value
// is the revision that was actually persisted.
async function commitMutation(
	db: ServerDatabase | undefined,
	buildWrites: (handle: ServerDatabase) => AtomicWrite[],
): Promise<number> {
	const database = await resolveDb(db);
	const [revisionRows] = await runAtomic(database, (handle) => ({
		writes: [...buildWrites(handle), revisionBump(handle)],
		reads: [revisionRead(handle, DEFAULT_CHANNEL_ID)],
	}));
	return asRevision(revisionRows);
}

export interface RegisterInterviewerInput {
	id: string;
	name: string;
	room: string;
	now?: number;
}

export async function registerInterviewer(
	input: RegisterInterviewerInput,
	db?: ServerDatabase,
): Promise<number> {
	const now = input.now ?? Date.now();
	return commitMutation(db, (handle) => [
		handle.insert(interviewers).values({
			id: input.id,
			name: input.name,
			room: input.room,
			status: "idle",
			interviewee: null,
			interview_started_at: null,
			updated_at: now,
		}),
	]);
}

export interface StartInterviewInput {
	id: string;
	interviewee: string;
	now?: number;
}

// Starts a session, or updates the participant of an existing session.
export async function startInterview(
	input: StartInterviewInput,
	db?: ServerDatabase,
): Promise<number> {
	const now = input.now ?? Date.now();
	return commitMutation(db, (handle) => [
		handle
			.update(interviewers)
			.set({
				status: "interviewing",
				interviewee: input.interviewee,
				interview_started_at: now,
				updated_at: now,
			})
			.where(eq(interviewers.id, input.id)),
	]);
}

export interface InterviewerTransitionInput {
	id: string;
	now?: number;
}

export async function markInterviewerBreak(
	input: InterviewerTransitionInput,
	db?: ServerDatabase,
): Promise<number> {
	const now = input.now ?? Date.now();
	return commitMutation(db, (handle) => [
		handle
			.update(interviewers)
			.set({
				status: "break",
				interviewee: null,
				interview_started_at: null,
				updated_at: now,
			})
			.where(eq(interviewers.id, input.id)),
	]);
}

// "Done" and the break countdown both return the interviewer to idle.
export async function resetInterviewer(
	input: InterviewerTransitionInput,
	db?: ServerDatabase,
): Promise<number> {
	const now = input.now ?? Date.now();
	return commitMutation(db, (handle) => [
		handle
			.update(interviewers)
			.set({
				status: "idle",
				interviewee: null,
				interview_started_at: null,
				updated_at: now,
			})
			.where(eq(interviewers.id, input.id)),
	]);
}

export interface RemoveInterviewerInput {
	id: string;
}

export async function removeInterviewer(
	input: RemoveInterviewerInput,
	db?: ServerDatabase,
): Promise<number> {
	return commitMutation(db, (handle) => [
		handle.delete(interviewers).where(eq(interviewers.id, input.id)),
	]);
}

// Clears the roster only. The realtime channel row stays in place and its
// revision advances, so a delete-all is not mistaken for a fresh channel.
export async function clearInterviewers(db?: ServerDatabase): Promise<number> {
	return commitMutation(db, (handle) => [handle.delete(interviewers)]);
}

export function groupInterviewersByRoom(
	rows: Interviewer[],
): Record<string, Interviewer[]> {
	const grouped: Record<string, Interviewer[]> = {};
	for (const interviewer of rows) {
		const room = grouped[interviewer.room];
		if (room) {
			room.push(interviewer);
		} else {
			grouped[interviewer.room] = [interviewer];
		}
	}
	return grouped;
}

export interface RevisionedSnapshot {
	revision: number;
	interviewersByRoom: Record<string, Interviewer[]>;
}

// The revision and roster come from one committed read, so clients never see a
// revision from one write combined with interviewers from another.
export async function fetchRevisionedSnapshot(
	channelId: string = DEFAULT_CHANNEL_ID,
	db?: ServerDatabase,
): Promise<RevisionedSnapshot> {
	const database = await resolveDb(db);
	const [revisionRows, interviewerRows] = await runAtomic(
		database,
		(handle) => ({
			writes: [],
			reads: [
				revisionRead(handle, channelId),
				handle.select().from(interviewers),
			],
		}),
	);

	return {
		revision: asRevision(revisionRows),
		interviewersByRoom: groupInterviewersByRoom(
			asInterviewers(interviewerRows),
		),
	};
}

export async function fetchInterviewersGroupedByRoom(
	db?: ServerDatabase,
): Promise<Record<string, Interviewer[]>> {
	const database = await resolveDb(db);
	const rows = await database.select().from(interviewers);
	return groupInterviewersByRoom(rows);
}
