// WebSocket upgrade gate for the worker entry.
//
// These checks are cross-site WebSocket hijacking (CSWSH) protection, not
// authentication. They decide whether a browser on another site may open the
// room socket; they do not establish who the caller is, and non-browser clients
// can forge `Origin` freely. The HTTP API keeps its existing unauthenticated
// surface, so Origin validation must never be treated as a substitute for
// authentication or for protecting the API routes.
//
// Missing-Origin policy: browsers always send `Origin` on WebSocket
// handshakes, so a missing header identifies a non-browser client (CLI, test
// harness, server-side proxy). Those clients are allowed to upgrade as a
// compatibility allowance. This is explicitly not authentication: the socket
// remains unauthenticated regardless of Origin.

const ROOM_WS_PATH = /^\/api\/room\/([^/]+)\/ws$/;

export type UpgradeRejectionStatus = 400 | 403 | 404;

export type UpgradeDecision =
	| { readonly kind: "broker"; readonly roomId: string }
	| {
			readonly kind: "reject";
			readonly status: UpgradeRejectionStatus;
			readonly message: string;
	  }
	| { readonly kind: "pass-through" };

export interface UpgradeRequest {
	readonly method: string;
	readonly pathname: string;
	readonly upgradeHeader: string | null;
	readonly originHeader: string | null;
	readonly requestOrigin: string;
	readonly allowedOrigins: string | null | undefined;
}

// Decides whether a request is a room WebSocket upgrade, a rejection, or an
// ordinary request that belongs to React Router. The worker must call this
// before resolving `ROOM_BROKER.idFromName` so malformed upgrades never reach
// the Durable Object.
export function decideUpgrade(input: UpgradeRequest): UpgradeDecision {
	const roomId = readRoomId(input.pathname);
	const isUpgrade = isWebSocketUpgrade(input.upgradeHeader);

	if (!isUpgrade) {
		if (roomId) {
			return reject(400, "Bad Request: expected a WebSocket upgrade");
		}
		return { kind: "pass-through" };
	}

	if (!roomId) {
		return reject(404, "Not Found: unknown WebSocket endpoint");
	}

	if (input.method.toUpperCase() !== "GET") {
		return reject(400, "Bad Request: WebSocket upgrades must use GET");
	}

	return decideOrigin(input, roomId);
}

function decideOrigin(input: UpgradeRequest, roomId: string): UpgradeDecision {
	// Missing Origin is the non-browser compatibility path documented above.
	if (input.originHeader === null) {
		return { kind: "broker", roomId };
	}

	const origin = normalizeOrigin(input.originHeader);
	if (!origin) {
		return reject(403, "Forbidden: invalid Origin");
	}

	if (origin === normalizeOrigin(input.requestOrigin)) {
		return { kind: "broker", roomId };
	}

	if (readAllowedOrigins(input.allowedOrigins).has(origin)) {
		return { kind: "broker", roomId };
	}

	return reject(403, "Forbidden: Origin is not allowed");
}

function isWebSocketUpgrade(header: string | null): boolean {
	return header?.trim().toLowerCase() === "websocket";
}

function readRoomId(pathname: string): string | null {
	const match = ROOM_WS_PATH.exec(pathname);
	if (!match) return null;

	const roomId = match[1];
	return isSafeRoomId(roomId) ? roomId : null;
}

function isSafeRoomId(roomId: string): boolean {
	if (roomId === "." || roomId === "..") return false;

	let decoded: string;
	try {
		decoded = decodeURIComponent(roomId);
	} catch {
		return false;
	}

	if (decoded === "" || decoded === "." || decoded === "..") return false;
	if (decoded.includes("/") || decoded.includes("\\")) return false;

	// Reject control characters so ids cannot inject into logs or headers.
	return !hasControlCharacter(decoded);
}

function hasControlCharacter(value: string): boolean {
	return Array.from(value).some((character) => {
		const code = character.codePointAt(0) ?? 0;
		return code <= 0x1f || code === 0x7f;
	});
}

// `WS_ALLOWED_ORIGINS` is a comma-separated, non-secret list of extra origins
// (for example `https://app.example.com,https://preview.example.com`). Invalid
// entries are ignored rather than failing the upgrade path.
function readAllowedOrigins(
	raw: string | null | undefined,
): ReadonlySet<string> {
	const origins = new Set<string>();

	for (const entry of (raw ?? "").split(",")) {
		const origin = normalizeOrigin(entry.trim());
		if (origin) origins.add(origin);
	}

	return origins;
}

function normalizeOrigin(value: string | null): string | null {
	if (!value) return null;

	try {
		const url = new URL(value);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		return url.origin;
	} catch {
		return null;
	}
}

function reject(
	status: UpgradeRejectionStatus,
	message: string,
): UpgradeDecision {
	return { kind: "reject", status, message };
}
