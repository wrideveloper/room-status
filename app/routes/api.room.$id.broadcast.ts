import { notifyBroadcast } from "~/lib/server/notify.server";

const MAX_BROADCAST_BYTES = 4096;
const textEncoder = new TextEncoder();

type BroadcastValidation =
	| { ok: true; message: string }
	| { ok: false; status: 400 | 413; error: string };

function validate(body: string): BroadcastValidation {
	// Trim exactly once: the normalized value is what gets measured and fanned
	// out, so surrounding whitespace never counts toward the byte limit.
	const message = body.trim();
	if (message.length === 0) {
		return { ok: false, status: 400, error: "Message is required" };
	}

	const bytes = textEncoder.encode(message).byteLength;
	if (bytes > MAX_BROADCAST_BYTES) {
		return { ok: false, status: 413, error: "Message exceeds 4096 bytes" };
	}

	return { ok: true, message };
}

export async function action({
	params,
	request,
}: {
	params: { id?: string };
	request: Request;
}) {
	const roomId = params.id;
	if (!roomId) return new Response("Room ID is required", { status: 400 });

	const result = validate(await request.text());
	if (!result.ok) return new Response(result.error, { status: result.status });

	try {
		await notifyBroadcast(roomId, result.message);
	} catch {
		return new Response("Broadcast delivery failed", { status: 502 });
	}

	return { success: true };
}
