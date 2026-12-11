import { getDb } from "~/lib/db/client";
import { notifyRoomStatusSafely } from "~/lib/server/notify.server";
import {
	DEFAULT_CHANNEL_ID,
	clearInterviewers,
	fetchRevisionedSnapshot,
} from "~/lib/server/util.server";

export async function loader() {
	const db = getDb();

	// Revision and roster come from one committed read so clients never combine
	// a revision from one write with interviewers from another.
	return fetchRevisionedSnapshot(DEFAULT_CHANNEL_ID, db);
}

export async function action({ request }: { request: Request }) {
	if (request.method !== "DELETE") {
		return new Response("Method Not Allowed", {
			status: 405,
			headers: { Allow: "DELETE" },
		});
	}

	const db = getDb();

	// Deletes the roster and advances the revision in one transaction. The
	// channel row itself is never removed or reset by clearInterviewers.
	const revision = await clearInterviewers(db);

	await notifyRoomStatusSafely({
		route: "api.room:delete-all",
		revision,
		db,
	});

	// The mutation already committed; a failed fanout must not turn it into an
	// error response or the client would retry a successful delete.
	return new Response(null, { status: 204 });
}
