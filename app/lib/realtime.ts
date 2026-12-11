import type { Interviewer } from "~/lib/db/schema";

// Typed messages for the room realtime channel.
export type RoomMessage =
	| {
			type: "status";
			interviewersByRoom: Record<string, Interviewer[]>;
			revision: number;
	  }
	| { type: "broadcast"; message: string };

// Connection lifecycle surfaced to callers so a route can render a live/offline
// indicator. "reconnecting" is emitted while the WebSocket reconnect layer is
// waiting for or attempting a replacement connection; SSE reports it while the
// EventSource is still retrying natively.
export type ConnectionState =
	| "connecting"
	| "open"
	| "reconnecting"
	| "offline";

export type RealtimeTransport = "ws" | "sse";

// A successful (re)open triggers a fresh HTTP resync. The signal is aborted when
// the subscription is cleaned up or when a newer connection replaces the one
// that started the request, so callers can cancel stale resync work.
export type ResyncCallback = (signal: AbortSignal) => void | Promise<void>;

export type RoomSubscriptionOptions = {
	onOpen?: ResyncCallback;
	onState?: (state: ConnectionState) => void;
	// Defaults to VITE_REALTIME. An explicit transport keeps the SSE fallback
	// testable in the client project, which pins VITE_REALTIME to "ws".
	transport?: RealtimeTransport;
};

type Cleanup = () => void;

// WebSocket heartbeat cadence. The broker replies to the exact "ping" token
// with "pong". The timeout is deliberately generous so a slow frame or a
// throttled background tab is not mistaken for a dead connection.
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const HEARTBEAT_TIMEOUT_MS = 15_000;

// Reconnect backoff: the first retry window starts at one second, each failed
// round doubles the ceiling, and the ceiling stops at thirty seconds. Delays use
// full jitter (a random point in the window) so many clients do not stampede a
// recovering broker. A small floor keeps a zero-valued jitter from turning into
// a tight loop.
export const RECONNECT_BASE_DELAY_MS = 1_000;
export const RECONNECT_MAX_DELAY_MS = 30_000;
export const RECONNECT_MIN_DELAY_MS = 100;

const RECONNECT_MAX_EXPONENT = 5;
const ONERROR_CLOSE_FALLBACK_MS = 1_000;

// Close codes that will not succeed on an immediate retry: normal completion,
// unsupported data, policy violations, and the common application-level
// authentication/authorization codes.
const PERMANENT_CLOSE_CODES = new Set([
	1000,
	1003,
	1008,
	1009,
	4001,
	4003,
	4401,
	4403,
]);

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const EVENT_SOURCE_CLOSED = 2;
const PING = "ping";

export function getReconnectDelay(
	attempt: number,
	random: () => number = Math.random,
): number {
	const safeAttempt = Number.isFinite(attempt)
		? Math.max(0, Math.floor(attempt))
		: 0;
	const exponent = Math.min(safeAttempt, RECONNECT_MAX_EXPONENT);
	const ceiling = Math.min(
		RECONNECT_MAX_DELAY_MS,
		RECONNECT_BASE_DELAY_MS * 2 ** exponent,
	);
	const value = random();
	const bounded = Number.isFinite(value)
		? Math.min(Math.max(value, 0), 1)
		: 0;
	return Math.max(RECONNECT_MIN_DELAY_MS, Math.floor(bounded * ceiling));
}

function isPermanentCloseCode(code: number | undefined): boolean {
	if (code === undefined) return false;
	return PERMANENT_CLOSE_CODES.has(code);
}

function isNavigatorOffline(): boolean {
	return typeof navigator !== "undefined" && navigator.onLine === false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStatus(value: unknown): value is Interviewer["status"] {
	return value === "idle" || value === "interviewing" || value === "break";
}

function isRevision(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isFinite(value) &&
		Number.isInteger(value) &&
		value >= 0
	);
}

function isNullableString(value: unknown): value is string | null {
	return value === null || typeof value === "string";
}

function isNullableFiniteNumber(value: unknown): value is number | null {
	return (
		value === null || (typeof value === "number" && Number.isFinite(value))
	);
}

function isInterviewer(value: unknown): value is Interviewer {
	if (!isRecord(value)) return false;

	return (
		typeof value.id === "string" &&
		typeof value.name === "string" &&
		typeof value.room === "string" &&
		isStatus(value.status) &&
		isNullableString(value.interviewee) &&
		isNullableFiniteNumber(value.interview_started_at) &&
		isNullableFiniteNumber(value.updated_at)
	);
}

function isInterviewersByRoom(
	value: unknown,
): value is Record<string, Interviewer[]> {
	if (!isRecord(value)) return false;

	return Object.values(value).every(
		(interviewers) =>
			Array.isArray(interviewers) && interviewers.every(isInterviewer),
	);
}

// Validates an already-parsed frame against the discriminated union and its
// fields. Unknown keys are ignored so additive server fields stay compatible.
export function isRoomMessage(value: unknown): value is RoomMessage {
	if (!isRecord(value)) return false;

	if (value.type === "broadcast") {
		return typeof value.message === "string";
	}

	if (value.type !== "status") return false;

	return (
		isRevision(value.revision) && isInterviewersByRoom(value.interviewersByRoom)
	);
}

// Parses a raw frame. The broker answers "pong" outside the JSON protocol, so
// the exact token is dropped before parsing. Invalid JSON or shapes return null
// instead of throwing, keeping the subscription alive.
export function parseRoomMessage(raw: string): RoomMessage | null {
	if (raw === "pong") return null;

	let value: unknown = null;
	try {
		value = JSON.parse(raw);
	} catch {
		return null;
	}

	return isRoomMessage(value) ? value : null;
}

// Tracks the latest connection state and de-duplicates repeated transitions so
// callers only see meaningful changes.
function createStateReporter(onState?: (state: ConnectionState) => void) {
	let current: ConnectionState | null = null;
	let disposed = false;

	return {
		set(next: ConnectionState) {
			if (disposed || next === current) return;
			current = next;
			onState?.(next);
		},
		dispose() {
			disposed = true;
		},
	};
}

function isPageHidden(): boolean {
	if (typeof document === "undefined") return false;
	return document.hidden === true || document.visibilityState === "hidden";
}

function bindVisibility(onChange: (hidden: boolean) => void): Cleanup {
	if (typeof document === "undefined") return () => {};

	const handleVisibility = () => onChange(isPageHidden());
	document.addEventListener("visibilitychange", handleVisibility);

	return () => {
		document.removeEventListener("visibilitychange", handleVisibility);
	};
}

// Network transitions let the browser act as the retry coordinator while the
// machine is offline: pending retries are paused and a single immediate
// reconnect is attempted when connectivity returns.
function bindNetwork(online: () => void, offline: () => void): Cleanup {
	if (
		typeof window === "undefined" ||
		typeof window.addEventListener !== "function"
	) {
		return () => {};
	}

	window.addEventListener("online", online);
	window.addEventListener("offline", offline);

	return () => {
		window.removeEventListener("online", online);
		window.removeEventListener("offline", offline);
	};
}

// Owns the in-flight resync request so every open (and cleanup) can abort work
// started by an older connection. The callback is optional for callers that do
// not resync (the interviewer route only listens for broadcasts).
function createResync(onOpen?: ResyncCallback) {
	let controller: AbortController | null = null;

	return {
		run() {
			if (!onOpen) return;

			controller?.abort();
			const next = new AbortController();
			controller = next;

			try {
				const result = onOpen(next.signal);
				void Promise.resolve(result).catch(() => {});
			} catch {
				// A failed resync must not take down the live connection.
			}
		},
		abort() {
			controller?.abort();
			controller = null;
		},
	};
}

// Pings only while the socket is OPEN and closes it when the matching pong does
// not arrive before the timeout. Any inbound frame counts as liveness, and
// visibility changes suspend the timers so a throttled hidden tab cannot be
// declared stale while the browser is not running its timers normally.
function createHeartbeat(
	socket: WebSocket,
	isInactive: () => boolean,
	onStale: () => void,
) {
	let running = false;
	let pingTimer: ReturnType<typeof setTimeout> | null = null;
	let pongTimer: ReturnType<typeof setTimeout> | null = null;

	function clearPing() {
		if (pingTimer === null) return;
		clearTimeout(pingTimer);
		pingTimer = null;
	}

	function clearPong() {
		if (pongTimer === null) return;
		clearTimeout(pongTimer);
		pongTimer = null;
	}

	function clearTimers() {
		clearPing();
		clearPong();
	}

	function isActive() {
		return (
			running &&
			!isInactive() &&
			socket.readyState === WS_OPEN &&
			!isPageHidden()
		);
	}

	function stale() {
		running = false;
		clearTimers();
		if (isInactive()) return;
		onStale();
	}

	function schedule() {
		clearPing();
		if (!isActive()) return;

		pingTimer = setTimeout(() => {
			pingTimer = null;
			if (!isActive()) return;

			try {
				socket.send(PING);
			} catch {
				stale();
				return;
			}

			clearPong();
			pongTimer = setTimeout(stale, HEARTBEAT_TIMEOUT_MS);
		}, HEARTBEAT_INTERVAL_MS);
	}

	return {
		start() {
			running = true;
			clearPong();
			schedule();
		},
		ack() {
			// Any inbound frame proves the connection is alive, even after an
			// error or while visibility handling had paused the timers.
			running = true;
			clearPong();
			schedule();
		},
		suspend() {
			running = false;
			clearTimers();
		},
		stop() {
			running = false;
			clearTimers();
		},
	};
}

type SocketAttempt = {
	socket: WebSocket;
	generation: number;
	heartbeat: ReturnType<typeof createHeartbeat>;
	settled: boolean;
	invalidated: boolean;
	closeFallback: ReturnType<typeof setTimeout> | null;
};

function connectWebSocket(
	onMessage: (message: RoomMessage) => void,
	options: RoomSubscriptionOptions,
): Cleanup {
	const state = createStateReporter(options.onState);
	const resync = createResync(options.onOpen);
	let disposed = false;
	let terminal = false;
	let generation = 0;
	let current: SocketAttempt | null = null;
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let retryAttempt = 0;

	function clearReconnect() {
		if (reconnectTimer === null) return;
		clearTimeout(reconnectTimer);
		reconnectTimer = null;
	}

	function clearCloseFallback(attempt: SocketAttempt) {
		if (attempt.closeFallback === null) return;
		clearTimeout(attempt.closeFallback);
		attempt.closeFallback = null;
	}

	function isCurrent(attempt: SocketAttempt): boolean {
		return (
			!disposed &&
			attempt === current &&
			attempt.generation === generation
		);
	}

	function hasLiveSocket(): boolean {
		if (current === null || current.settled || current.invalidated) {
			return false;
		}
		return (
			current.socket.readyState === WS_CONNECTING ||
			current.socket.readyState === WS_OPEN
		);
	}

	function safeClose(socket: WebSocket) {
		try {
			socket.close();
		} catch {
			// The transport may already be closed; cleanup still proceeds.
		}
	}

	function scheduleReconnect() {
		if (disposed || terminal || reconnectTimer !== null) return;
		if (isNavigatorOffline()) {
			state.set("offline");
			return;
		}

		const delay = getReconnectDelay(retryAttempt);
		retryAttempt += 1;
		reconnectTimer = setTimeout(() => {
			reconnectTimer = null;
			if (disposed || terminal) return;
			if (isNavigatorOffline()) {
				state.set("offline");
				return;
			}
			openSocket(true);
		}, delay);
	}

	// The single owner of reconnect scheduling. onclose, the heartbeat timeout,
	// and the error fallback all funnel here, and the per-attempt settled flag
	// makes duplicate close/error events harmless.
	function conclude(
		attempt: SocketAttempt,
		nextState: ConnectionState,
		permanent: boolean,
	) {
		if (!isCurrent(attempt)) return;

		clearCloseFallback(attempt);
		attempt.heartbeat.stop();
		state.set(nextState);

		const firstSettlement = !attempt.settled;
		attempt.settled = true;
		safeClose(attempt.socket);

		if (permanent) {
			terminal = true;
			clearReconnect();
			return;
		}

		if (firstSettlement) scheduleReconnect();
	}

	function openSocket(reconnecting: boolean) {
		if (disposed || terminal) return;
		if (isNavigatorOffline()) {
			state.set("offline");
			return;
		}
		if (hasLiveSocket()) return;

		if (current !== null) {
			clearCloseFallback(current);
			current.heartbeat.stop();
			current.settled = true;
		}

		const protocol = window.location.protocol === "https:" ? "wss" : "ws";
		const socket = new WebSocket(
			`${protocol}://${window.location.host}/api/room/0/ws`,
		);
		const socketGeneration = ++generation;
		const attempt: SocketAttempt = {
			socket,
			generation: socketGeneration,
			settled: false,
			invalidated: false,
			closeFallback: null,
			heartbeat: createHeartbeat(
				socket,
				() =>
					current?.generation !== socketGeneration ||
					current?.settled === true ||
					current?.invalidated === true,
				() => {
					if (
						current !== null &&
						current.generation === socketGeneration
					) {
						conclude(current, "offline", false);
					}
				},
			),
		};
		current = attempt;

		state.set(reconnecting ? "reconnecting" : "connecting");

		socket.onopen = () => {
			if (!isCurrent(attempt) || attempt.settled || attempt.invalidated) {
				return;
			}
			retryAttempt = 0;
			clearCloseFallback(attempt);
			attempt.heartbeat.start();
			state.set("open");
			resync.run();
		};

		socket.onmessage = (event) => {
			if (!isCurrent(attempt) || attempt.settled || attempt.invalidated) {
				return;
			}
			attempt.heartbeat.ack();
			const message = parseRoomMessage(String(event.data));
			if (message !== null) onMessage(message);
		};

		socket.onerror = () => {
			if (!isCurrent(attempt) || attempt.settled) return;
			attempt.invalidated = true;
			attempt.heartbeat.suspend();
			state.set("reconnecting");
			safeClose(socket);
			if (attempt.settled) return;

			// Browsers normally dispatch close after error, but the fallback
			// guarantees recovery when a transport never emits it.
			if (attempt.closeFallback !== null) return;
			attempt.closeFallback = setTimeout(() => {
				attempt.closeFallback = null;
				conclude(attempt, "offline", false);
			}, ONERROR_CLOSE_FALLBACK_MS);
		};

		socket.onclose = (event) => {
			if (!isCurrent(attempt)) return;
			const code =
				typeof event?.code === "number" ? event.code : undefined;
			conclude(attempt, "offline", isPermanentCloseCode(code));
		};
	}

	const removeNetwork = bindNetwork(
		() => {
			if (disposed || terminal) return;
			if (hasLiveSocket()) {
				if (current !== null && current.socket.readyState === WS_OPEN) {
					current.heartbeat.start();
				}
				return;
			}
			clearReconnect();
			retryAttempt = 0;
			openSocket(true);
		},
		() => {
			if (disposed || terminal) return;
			clearReconnect();
			current?.heartbeat.suspend();
			if (!hasLiveSocket()) state.set("offline");
		},
	);

	const removeVisibility = bindVisibility((hidden) => {
		if (disposed || terminal) return;
		if (hidden) {
			current?.heartbeat.suspend();
			return;
		}
		if (
			current !== null &&
			current.socket.readyState === WS_OPEN &&
			!current.settled
		) {
			current.heartbeat.start();
		}
	});

	openSocket(false);

	return () => {
		if (disposed) return;
		disposed = true;
		terminal = true;
		generation += 1;
		clearReconnect();
		removeNetwork();
		removeVisibility();
		resync.abort();

		const attempt = current;
		current = null;
		if (attempt !== null) {
			clearCloseFallback(attempt);
			attempt.heartbeat.stop();
			attempt.settled = true;
			attempt.socket.onopen = null;
			attempt.socket.onmessage = null;
			attempt.socket.onerror = null;
			attempt.socket.onclose = null;
			safeClose(attempt.socket);
		}

		state.dispose();
	};
}

// SSE relies on EventSource's native retry loop. State is still reported so
// callers get open/error/offline parity with the WebSocket transport.
function connectEventSource(
	onMessage: (message: RoomMessage) => void,
	options: RoomSubscriptionOptions,
): Cleanup {
	const source = new EventSource("/api/room/0/sse");
	const state = createStateReporter(options.onState);
	const resync = createResync(options.onOpen);
	let disposed = false;

	state.set("connecting");

	source.onopen = () => {
		if (disposed) return;
		state.set("open");
		resync.run();
	};

	source.onmessage = (event) => {
		if (disposed) return;
		const message = parseRoomMessage(event.data);
		if (message !== null) onMessage(message);
	};

	source.onerror = () => {
		if (disposed) return;
		state.set(
			source.readyState === EVENT_SOURCE_CLOSED ? "offline" : "reconnecting",
		);
	};

	return () => {
		if (disposed) return;
		disposed = true;
		state.dispose();
		resync.abort();
		source.onopen = null;
		source.onmessage = null;
		source.onerror = null;
		source.close();
	};
}

// Subscribes to the room channel. Uses WebSocket on Cloudflare (Durable Object
// with the Hibernation API) and SSE on Node/SQLite (in-memory hub).
export function subscribeToRoom(
	onMessage: (message: RoomMessage) => void,
	options: RoomSubscriptionOptions = {},
): Cleanup {
	const transport =
		options.transport ??
		(import.meta.env.VITE_REALTIME === "ws" ? "ws" : "sse");

	return transport === "ws"
		? connectWebSocket(onMessage, options)
		: connectEventSource(onMessage, options);
}
