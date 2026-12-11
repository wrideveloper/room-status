import { DurableObject } from "cloudflare:workers";

const RESERVED_CLOSE_CODES = new Set([1004, 1005, 1006, 1015]);
const MAX_CLOSE_REASON_BYTES = 123;

export interface FanOutCounts {
	attempted: number;
	succeeded: number;
	failed: number;
}

export interface FanOutSocket {
	readonly readyState: number;
	send(data: string): void;
}

export type FanOutLog = (
	event: string,
	details: { errorName: string },
) => void;

// Close codes that may legitimately be sent back in a close frame. Reserved
// codes (1004, 1005, 1006, 1015) and out-of-range values must never be echoed.
export function isAllowedCloseCode(code: number): boolean {
	return (
		Number.isInteger(code) &&
		code >= 1000 &&
		code <= 4999 &&
		!RESERVED_CLOSE_CODES.has(code)
	);
}

// A close reason is limited to 123 UTF-8 bytes by the WebSocket protocol.
export function isValidCloseReason(reason: string): boolean {
	return new TextEncoder().encode(reason).byteLength <= MAX_CLOSE_REASON_BYTES;
}

// Fans a server-originated message out to the currently connected sockets and
// reports how many sends were attempted, succeeded, or failed. Sockets that are
// already closing/closed are routine cleanup: they count as failed but are not
// logged. Unexpected send failures are logged by error name only, never with
// the message body or any client data.
export function fanOutToSockets(
	sockets: Iterable<FanOutSocket>,
	message: string,
	log: FanOutLog = (event, details) => console.error(event, details),
): FanOutCounts {
	let attempted = 0;
	let succeeded = 0;
	let failed = 0;

	for (const socket of sockets) {
		attempted += 1;

		if (socket.readyState !== WebSocket.OPEN) {
			failed += 1;
			continue;
		}

		try {
			socket.send(message);
			succeeded += 1;
		} catch (error) {
			failed += 1;

			// The socket closed between the readyState check and the send.
			if (socket.readyState !== WebSocket.OPEN) continue;

			log("RoomBroker fan-out send failed", {
				errorName: error instanceof Error ? error.name : "UnknownError",
			});
		}
	}

	return { attempted, succeeded, failed };
}

// Receive-only broadcast hub for a room.
//
// Uses the WebSocket Hibernation API: `ctx.acceptWebSocket()` tells the runtime
// the connection is hibernatable, so the Durable Object can be evicted from
// memory while clients stay connected, and is re-initialized when an event
// arrives. We do not keep per-connection state, so `ctx.getWebSockets()` is the
// source of truth for connected clients (no `sessions` map needed).
//
// Clients are subscribers only: their frames are never relayed. This is a
// transport restriction, not authentication. Anyone who can reach the HTTP API
// can still call it directly, so the residual unauthenticated API risk remains.
export class RoomBroker extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);

		// App-level exact "ping"/"pong" answered by the runtime without waking
		// the object from hibernation.
		this.ctx.setWebSocketAutoResponse(
			new WebSocketRequestResponsePair("ping", "pong"),
		);
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		// A WebSocket upgrade is a subscribe. The Worker entry forwards the raw
		// request (preserving the Upgrade header), so the path here is the
		// original /api/room/:id/ws.
		if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
			const pair = new WebSocketPair();
			const [client, server] = Object.values(pair);

			// Hibernatable accept: the runtime owns the connection across evictions.
			this.ctx.acceptWebSocket(server);

			return new Response(null, { status: 101, webSocket: client });
		}

		if (url.pathname === "/broadcast" && request.method === "POST") {
			this.fanOut(await request.text());
			return new Response("OK");
		}

		return new Response("Not found", { status: 404 });
	}

	private fanOut(message: string): FanOutCounts {
		return fanOutToSockets(this.ctx.getWebSockets(), message);
	}

	async webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer) {
		// Receive-only: ignore every client frame, text or binary, rather than
		// relaying it to peers. Exact "ping" never reaches this handler because
		// `setWebSocketAutoResponse` answers it first; anything else is dropped.
		return;
	}

	async webSocketClose(ws: WebSocket, code: number, reason: string) {
		// Never echo the peer's close code or reason. At compatibility date
		// 2026-10-07, `web_socket_auto_reply_to_close` already completes the
		// handshake, so the readyState guard makes this a no-op. On older
		// compatibility dates the runtime has not replied yet: validate the peer
		// frame and close with a fixed normal code instead of echoing it.
		if (!isAllowedCloseCode(code) || !isValidCloseReason(reason)) return;
		if (ws.readyState !== WebSocket.OPEN) return;

		try {
			ws.close(1000, "");
		} catch {
			// The runtime already completed the close handshake.
		}
	}

	async webSocketError(_ws: WebSocket, error: unknown) {
		console.error("RoomBroker socket error", error);
	}
}
