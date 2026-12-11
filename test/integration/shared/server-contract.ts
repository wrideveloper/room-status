import { describe, expect, it } from "vitest";
import { loader as roomLoader } from "~/routes/api.room";
import { ROOM_ID, callBroadcast, callRegister } from "./actions";
import { type RuntimeAdapter, parseFrame, sleep } from "./runtime";

const MAX_BROADCAST_BYTES = 4096;
const QUIET_WINDOW_MS = 120;

function expectResponse(value: unknown): Response {
	expect(value).toBeInstanceOf(Response);
	return value as Response;
}

export function defineServerContract(runtime: RuntimeAdapter): void {
	describe(`realtime server contract (${runtime.name})`, () => {
		it("publishes exactly one revisioned status frame per committed registration", async () => {
			// Arrange
			const subscription = await runtime.subscribe();

			try {
				// Act
				const response = await callRegister();
				const frame = await subscription.take(1);

				// Assert
				expect(response.status).toBe(302);
				expect(parseFrame(frame[0])).toMatchObject({
					type: "status",
					revision: 1,
					interviewersByRoom: {
						[ROOM_ID]: [
							expect.objectContaining({ id: "alpha", status: "idle" }),
						],
					},
				});
				expect(subscription.frames()).toEqual([]);

				const snapshot = await roomLoader();
				expect(snapshot).toMatchObject({ revision: 1 });
				expect(snapshot.interviewersByRoom[ROOM_ID]?.[0]?.id).toBe("alpha");
			} finally {
				await subscription.close();
			}
		});

		it("rejects blank and oversized broadcasts before fanout", async () => {
			// Arrange
			const subscription = await runtime.subscribe();

			try {
				// Act
				const blank = expectResponse(await callBroadcast("  \n\t "));
				const oversize = expectResponse(
					await callBroadcast("é".repeat(MAX_BROADCAST_BYTES / 2 + 1)),
				);
				await sleep(QUIET_WINDOW_MS);

				// Assert
				expect(blank.status).toBe(400);
				expect(oversize.status).toBe(413);
				expect(subscription.frames()).toEqual([]);
			} finally {
				await subscription.close();
			}
		});

		it("delivers the exact 4096-byte broadcast boundary", async () => {
			// Arrange
			const subscription = await runtime.subscribe();
			const message = "a".repeat(MAX_BROADCAST_BYTES);

			try {
				// Act
				const result = await callBroadcast(message);
				const frame = await subscription.take(1);

				// Assert
				expect(result).toEqual({ success: true });
				expect(parseFrame(frame[0])).toEqual({
					type: "broadcast",
					message,
				});
			} finally {
				await subscription.close();
			}
		});

		it("keeps delivering to live subscribers when a peer is gone", async () => {
			// Arrange
			const live = await runtime.subscribe();
			const gone = await runtime.subscribe();
			await gone.close();

			try {
				// Act
				const first = await callBroadcast("partial-fanout");
				const frame = await live.take(1);
				await live.close();
				const second = await callBroadcast("after-cleanup");

				// Assert
				expect(first).toEqual({ success: true });
				expect(parseFrame(frame[0])).toEqual({
					type: "broadcast",
					message: "partial-fanout",
				});
				expect(gone.frames()).toEqual([]);
				expect(second).toEqual({ success: true });
			} finally {
				await live.close();
			}
		});
	});
}
