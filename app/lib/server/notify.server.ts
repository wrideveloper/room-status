import type { Interviewer } from "~/lib/db/schema";
import { env } from "~/lib/platform";
import { broadcastToRoom } from "~/lib/server/sse.server";
import {
	type ServerDatabase,
	fetchInterviewersGroupedByRoom,
	fetchRevisionedSnapshot,
} from "~/lib/server/util.server";

// All clients subscribe to the same channel (see app/lib/realtime.ts).
const DEFAULT_ROOM_ID = "0";

class BroadcastDeliveryError extends Error {
	constructor(upstreamStatus: number) {
		super(`Room broker rejected broadcast (${upstreamStatus})`);
		this.name = "BroadcastDeliveryError";
	}
}

class NotificationDeliveryError extends Error {
	readonly status: number;

	constructor(upstreamStatus: number) {
		super(`Room notification delivery failed (${upstreamStatus})`);
		this.name = "NotificationDeliveryError";
		this.status = upstreamStatus;
	}
}

async function fanOut(roomId: string, payload: string) {
	const roomBroker = env?.ROOM_BROKER;
	if (!roomBroker) {
		await broadcastToRoom(roomId, payload);
		return;
	}

	const id = roomBroker.idFromName(roomId);
	return roomBroker.get(id).fetch(
		new Request("http://internal/broadcast", {
			method: "POST",
			body: payload,
		}),
	);
}

function assertCommittedRevision(revision: number) {
	if (!Number.isInteger(revision) || revision < 0) {
		throw new RangeError("Committed revision must be a non-negative integer");
	}
}

async function publishStatus(
	roomId: string,
	revision: number,
	interviewersByRoom: Record<string, Interviewer[]>,
) {
	const response = await fanOut(
		roomId,
		JSON.stringify({ type: "status", revision, interviewersByRoom }),
	);

	// A status notification is still a delivery attempt: an internal non-OK
	// response must surface as a failure so the safe wrapper can report it.
	if (response && !response.ok) {
		throw new NotificationDeliveryError(response.status);
	}
}

// Reads the roster after the mutation has committed and publishes it under the
// revision that was already persisted. This helper never advances the revision;
// that only happens inside the mutation transaction.
export async function notifyRoomStatus(
	roomId: string = DEFAULT_ROOM_ID,
	committedRevision?: number,
	db?: ServerDatabase,
) {
	// Legacy callers that do not yet pass a revision still get a valid frame: the
	// revision is read from the committed snapshot, never allocated here.
	if (committedRevision === undefined) {
		const snapshot = await fetchRevisionedSnapshot(DEFAULT_ROOM_ID, db);
		await publishStatus(roomId, snapshot.revision, snapshot.interviewersByRoom);
		return;
	}

	assertCommittedRevision(committedRevision);
	const interviewersByRoom = await fetchInterviewersGroupedByRoom(db);
	await publishStatus(roomId, committedRevision, interviewersByRoom);
}

export async function notifyBroadcast(roomId: string, message: string) {
	const response = await fanOut(
		roomId,
		JSON.stringify({ type: "broadcast", message }),
	);

	// Standalone broadcasts own their failure semantics: a non-OK Durable
	// Object response must fail the action instead of looking like success.
	// Status notifications use their own delivery error in publishStatus.
	if (response && !response.ok) {
		throw new BroadcastDeliveryError(response.status);
	}
}

export interface NotificationOutcome {
	delivered: boolean;
	route: string;
	revision: number;
	errorName?: string;
}

export interface SafeNotificationInput {
	route: string;
	revision: number;
	roomId?: string;
	db?: ServerDatabase;
	// Test seam: production callers omit this and use notifyRoomStatus.
	notify?: () => Promise<void>;
}

function errorName(error: unknown): string {
	return error instanceof Error ? error.name : typeof error;
}

// Post-commit wrapper: notification is best-effort. A DO/SSE/snapshot failure is
// logged with route and revision context and returned as a structured outcome,
// so a caller never loses an already-committed mutation result.
export async function notifyRoomStatusSafely(
	input: SafeNotificationInput,
): Promise<NotificationOutcome> {
	const revision = input.revision;
	try {
		const notify =
			input.notify ??
			(() =>
				notifyRoomStatus(input.roomId ?? DEFAULT_ROOM_ID, revision, input.db));
		await notify();
		return { delivered: true, route: input.route, revision };
	} catch (error) {
		const name = errorName(error);
		console.error(
			`[notify] status notification failed (route=${input.route}, revision=${revision})`,
			{ error: name },
		);
		return {
			delivered: false,
			route: input.route,
			revision,
			errorName: name,
		};
	}
}

export const safeNotifyRoomStatus = notifyRoomStatusSafely;
