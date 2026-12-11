import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import {
	type BetterSQLite3Database,
	drizzle,
} from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { realtimeChannels } from "~/lib/db/schema";
import { subscribeToRoom } from "~/lib/server/sse.server";
import type { ServerDatabase } from "~/lib/server/util.server";
import {
	FrameQueue,
	type RuntimeAdapter,
	type ServerSubscription,
} from "../shared/runtime";
import { setActiveDatabase } from "./db.node";
import { env } from "./platform.node";

const MIGRATIONS_FOLDER = fileURLToPath(
	new URL("../../../app/lib/db/drizzle", import.meta.url),
);

const DEFAULT_CHANNEL_ID = "0";
const FRAME_SEPARATOR = "\n\n";
const DATA_PREFIX = "data: ";

const FAILING_BROKER = {
	idFromName: (name: string) => name,
	get: () => ({
		fetch: () => Promise.resolve(new Response("unavailable", { status: 503 })),
	}),
};

function createSseSubscription(): ServerSubscription {
	const response = subscribeToRoom(DEFAULT_CHANNEL_ID);
	const body = response.body;
	if (!body) throw new Error("SSE response has no body");

	const reader = body.getReader();
	const decoder = new TextDecoder();
	const queue = new FrameQueue();
	let buffer = "";
	let closed = false;

	void (async () => {
		while (!closed) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let separator = buffer.indexOf(FRAME_SEPARATOR);
			while (separator >= 0) {
				const chunk = buffer.slice(0, separator);
				buffer = buffer.slice(separator + FRAME_SEPARATOR.length);
				for (const line of chunk.split("\n")) {
					if (line.startsWith(DATA_PREFIX)) {
						queue.push(line.slice(DATA_PREFIX.length));
					}
				}
				separator = buffer.indexOf(FRAME_SEPARATOR);
			}
		}
	})().catch(() => {
		// The stream owner closes it during teardown; a cancelled read is normal.
	});

	return {
		sendable: false,
		send() {
			throw new Error("SSE is receive-only");
		},
		take: (count, timeoutMs) => queue.take(count, timeoutMs),
		frames: () => queue.frames(),
		async close() {
			closed = true;
			await reader.cancel().catch(() => {});
		},
	};
}

export function createSqliteAdapter(): RuntimeAdapter {
	let sqlite: Database.Database | null = null;
	let database: BetterSQLite3Database | null = null;
	const subscriptions = new Set<ServerSubscription>();

	function requireDatabase(): BetterSQLite3Database {
		if (database === null) throw new Error("SQLite adapter is not ready");
		return database;
	}

	return {
		name: "SQLite/SSE",
		transport: "sse",
		durable: false,

		async setup() {
			sqlite?.close();
			const created = new Database(":memory:");
			const db = drizzle(created);
			migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
			sqlite = created;
			database = db;
			setActiveDatabase(db);
			env.ROOM_BROKER = undefined;
		},

		async teardown() {
			env.ROOM_BROKER = undefined;
			for (const subscription of subscriptions) {
				await subscription.close();
			}
			subscriptions.clear();
			setActiveDatabase(null);
			sqlite?.close();
			sqlite = null;
			database = null;
		},

		db(): ServerDatabase {
			return requireDatabase();
		},

		async subscribe() {
			const subscription = createSseSubscription();
			subscriptions.add(subscription);
			return subscription;
		},

		async setRevision(revision: number) {
			requireDatabase()
				.update(realtimeChannels)
				.set({ revision })
				.where(eq(realtimeChannels.id, DEFAULT_CHANNEL_ID))
				.run();
		},

		failDelivery() {
			env.ROOM_BROKER = FAILING_BROKER;
		},

		restoreDelivery() {
			env.ROOM_BROKER = undefined;
		},
	};
}

export const createRuntimeAdapter = createSqliteAdapter;
