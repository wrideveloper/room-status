import type { Interviewer } from "~/lib/db/schema";
import type { ServerDatabase } from "~/lib/server/util.server";

export type RuntimeTransport = "ws" | "sse";

export interface RoomSnapshot {
	revision: number;
	interviewersByRoom: Record<string, Interviewer[]>;
}

// A receive-only subscription to the shared room channel. Both transports push
// raw protocol frames: JSON strings for status/broadcast and the exact "pong"
// token for WebSocket liveness. Only the WebSocket transport can send a client
// frame; SSE is one-way by construction.
export interface ServerSubscription {
	readonly sendable: boolean;
	send(data: string | ArrayBuffer): void;
	take(count?: number, timeoutMs?: number): Promise<unknown[]>;
	frames(): unknown[];
	close(): Promise<void>;
}

export interface RuntimeAdapter {
	readonly name: string;
	readonly transport: RuntimeTransport;
	readonly durable: boolean;
	setup(): Promise<void>;
	teardown(): Promise<void>;
	db(): ServerDatabase;
	subscribe(): Promise<ServerSubscription>;
	setRevision(revision: number): Promise<void>;
	failDelivery(): void;
	restoreDelivery(): void;
}

export class FrameQueue {
	private readonly received: unknown[] = [];

	push(frame: unknown): void {
		this.received.push(frame);
	}

	frames(): unknown[] {
		return [...this.received];
	}

	async take(count = 1, timeoutMs = 1_500): Promise<unknown[]> {
		await waitFor(() => this.received.length >= count, timeoutMs);
		return this.received.splice(0, count);
	}
}

export async function waitFor(
	predicate: () => boolean,
	timeoutMs: number,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error("Timed out waiting for a realtime frame");
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseFrame(frame: unknown): Record<string, unknown> {
	if (typeof frame !== "string") {
		throw new Error("Expected a text frame");
	}
	const value: unknown = JSON.parse(frame);
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("Expected a JSON object frame");
	}
	return value as Record<string, unknown>;
}
