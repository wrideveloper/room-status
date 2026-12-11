import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { realtimeChannels } from "~/lib/db/schema";
import type { ServerDatabase } from "~/lib/server/util.server";
import migrate0000 from "../../../app/lib/db/drizzle/0000_fluffy_celestials.sql?raw";
import migrate0001 from "../../../app/lib/db/drizzle/0001_hot_the_liberteens.sql?raw";
import migrate0002 from "../../../app/lib/db/drizzle/0002_add-interviewees.sql?raw";
import migrate0003 from "../../../app/lib/db/drizzle/0003_closed_big_bertha.sql?raw";
import {
	FrameQueue,
	type RuntimeAdapter,
	type ServerSubscription,
	sleep,
} from "../shared/runtime";

const MIGRATIONS = [migrate0000, migrate0001, migrate0002, migrate0003];
const DEFAULT_CHANNEL_ID = "0";
const BROKER_URL = "https://broker.test/api/room/0/ws";
const CLOSE_SETTLE_MS = 10;

type BrokerNamespace = typeof env.ROOM_BROKER;

const FAILING_BROKER = {
	idFromName: (name: string) => name,
	get: () => ({
		fetch: () => Promise.resolve(new Response("unavailable", { status: 503 })),
	}),
};

async function resetDatabase(): Promise<void> {
	await env.DB.exec(
		"DROP TABLE IF EXISTS interviewers; DROP TABLE IF EXISTS interviewees; DROP TABLE IF EXISTS realtime_channels;",
	);
	for (const migration of MIGRATIONS) {
		for (const statement of migration.split(";")) {
			const trimmed = statement.trim();
			if (trimmed.length > 0) await env.DB.prepare(trimmed).run();
		}
	}
}

async function createDoSubscription(): Promise<ServerSubscription> {
	const namespace = env.ROOM_BROKER;
	const stub = namespace.get(namespace.idFromName(DEFAULT_CHANNEL_ID));
	const response = await stub.fetch(BROKER_URL, {
		headers: { Upgrade: "websocket" },
	});
	const socket = response.webSocket;
	if (!socket) throw new Error("Expected a WebSocket upgrade response");
	socket.accept();

	const queue = new FrameQueue();
	const handleMessage = (event: MessageEvent) => {
		queue.push(typeof event.data === "string" ? event.data : "[binary]");
	};
	socket.addEventListener("message", handleMessage);

	return {
		sendable: true,
		send(data) {
			socket.send(data);
		},
		take: (count, timeoutMs) => queue.take(count, timeoutMs),
		frames: () => queue.frames(),
		async close() {
			socket.removeEventListener("message", handleMessage);
			socket.close(1000, "contract-complete");
			await sleep(CLOSE_SETTLE_MS);
		},
	};
}

export function createWorkersAdapter(): RuntimeAdapter {
	const database = drizzle(env.DB);
	let originalBroker: BrokerNamespace | null = null;
	const subscriptions = new Set<ServerSubscription>();

	return {
		name: "D1/Workers",
		transport: "ws",
		durable: true,

		async setup() {
			restoreBroker();
			await resetDatabase();
		},

		async teardown() {
			restoreBroker();
			for (const subscription of subscriptions) {
				await subscription.close();
			}
			subscriptions.clear();
		},

		db(): ServerDatabase {
			return database;
		},

		async subscribe() {
			const subscription = await createDoSubscription();
			subscriptions.add(subscription);
			return subscription;
		},

		async setRevision(revision: number) {
			await database
				.update(realtimeChannels)
				.set({ revision })
				.where(eq(realtimeChannels.id, DEFAULT_CHANNEL_ID));
		},

		failDelivery() {
			if (originalBroker === null) originalBroker = env.ROOM_BROKER;
			(env as unknown as { ROOM_BROKER: unknown }).ROOM_BROKER = FAILING_BROKER;
		},

		restoreDelivery() {
			restoreBroker();
		},
	};

	function restoreBroker() {
		if (originalBroker === null) return;
		(env as unknown as { ROOM_BROKER: BrokerNamespace }).ROOM_BROKER =
			originalBroker;
		originalBroker = null;
	}
}

export const createRuntimeAdapter = createWorkersAdapter;
