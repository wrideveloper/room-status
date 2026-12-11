import { describe, expect, it, vi } from "vitest";
import type { Interviewer } from "~/lib/db/schema";
import { registerInterviewer } from "~/lib/server/util.server";
import { loader as roomLoader } from "~/routes/api.room";
import { createMonitorStore, parseRevision } from "~/routes/room._index";
import {
	INTERVIEWER_ID,
	ROOM_ID,
	callDeleteAll,
	callRegister,
	callRoom,
	registrationRequest,
} from "./actions";
import { type RuntimeAdapter, parseFrame } from "./runtime";

function interviewers(name: string): Record<string, Interviewer[]> {
	return {
		[ROOM_ID]: [
			{
				id: INTERVIEWER_ID,
				name,
				room: ROOM_ID,
				status: "idle",
				interviewee: null,
				interview_started_at: null,
				updated_at: 1,
			},
		],
	};
}

function snapshot(revision: number, name = "alpha") {
	return { revision, interviewersByRoom: interviewers(name) };
}

export function defineOrderingContract(runtime: RuntimeAdapter): void {
	describe(`revision ordering and recovery (${runtime.name})`, () => {
		it("keeps the newest pushed snapshot and rejects a stale push", () => {
			// Arrange
			const store = createMonitorStore(snapshot(4));

			// Act
			const newer = store.applyStatus(5, interviewers("newer"));
			const stale = store.applyStatus(3, interviewers("older"));

			// Assert
			expect(newer).toBe(true);
			expect(stale).toBe(false);
			expect(store.snapshot()).toEqual(snapshot(5, "newer"));
		});

		it("rejects a stale resync that loses to a newer pushed frame", () => {
			// Arrange
			const store = createMonitorStore(snapshot(4));
			const generation = store.beginResync();

			// Act
			expect(store.applyStatus(7, interviewers("socket"))).toBe(true);
			const accepted = store.applyResync(generation, snapshot(6, "http"));

			// Assert
			expect(accepted).toBe(false);
			expect(store.snapshot()).toEqual(snapshot(7, "socket"));
		});

		it("rejects a resync from a superseded generation", () => {
			// Arrange
			const store = createMonitorStore(snapshot(4));
			const first = store.beginResync();
			const second = store.beginResync();

			// Act + Assert
			expect(store.applyResync(first, snapshot(9, "stale-http"))).toBe(false);
			expect(store.snapshot().revision).toBe(4);
			expect(store.applyResync(second, snapshot(9, "current-http"))).toBe(true);
		});

		it("tolerates revision gaps and duplicate revisions without moving backward", () => {
			// Arrange
			const store = createMonitorStore(snapshot(3));

			// Act + Assert: a forward gap applies, duplicates and older frames do not.
			expect(store.applyStatus(9, interviewers("gap"))).toBe(true);
			expect(store.applyStatus(9, interviewers("duplicate"))).toBe(false);
			expect(store.applyStatus(5, interviewers("older"))).toBe(false);
			expect(store.applyStatus(10, interviewers("newer"))).toBe(true);
			expect(store.snapshot()).toEqual(snapshot(10, "newer"));
		});

		it("clears DELETE-all state only through a newer committed revision", () => {
			// Arrange
			const store = createMonitorStore(snapshot(5));

			// Act + Assert
			expect(store.applyStatus(5, {})).toBe(false);
			expect(store.applyStatus(4, {})).toBe(false);
			expect(store.applyStatus(6, {})).toBe(true);
			expect(store.snapshot()).toEqual({ revision: 6, interviewersByRoom: {} });
		});

		it("ignores malformed push and resync revisions without touching state", () => {
			// Arrange
			const store = createMonitorStore(snapshot(5));
			const malformed = ["6", Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5];
			const generation = store.beginResync();

			// Act + Assert
			for (const revision of malformed) {
				expect(store.applyStatus(revision, interviewers("bad"))).toBe(false);
			}
			expect(
				store.applyResync(generation, {
					revision: "6",
					interviewersByRoom: {},
				}),
			).toBe(false);
			expect(store.snapshot()).toEqual(snapshot(5));
			expect(parseRevision(0)).toBe(0);
			expect(parseRevision("0")).toBeNull();
		});

		it("advances the revision exactly once for register, start, break, and reset", async () => {
			// Arrange
			const store = createMonitorStore({ revision: 0, interviewersByRoom: {} });
			let expected = 0;

			async function commit(act: () => Promise<unknown>) {
				// Act
				await act();
				expected += 1;
				const current = await roomLoader();

				// Assert
				expect(current.revision).toBe(expected);
				expect(
					store.applyStatus(current.revision, current.interviewersByRoom),
				).toBe(true);
				return current;
			}

			// Act + Assert
			const registered = await commit(callRegister);
			expect(registered.interviewersByRoom[ROOM_ID]?.[0]).toMatchObject({
				id: INTERVIEWER_ID,
				status: "idle",
			});

			const started = await commit(() => callRoom("update", "Participant"));
			expect(started.interviewersByRoom[ROOM_ID]?.[0]).toMatchObject({
				status: "interviewing",
				interviewee: "Participant",
			});

			const onBreak = await commit(() => callRoom("break"));
			expect(onBreak.interviewersByRoom[ROOM_ID]?.[0]).toMatchObject({
				status: "break",
				interviewee: null,
			});

			const reset = await commit(() => callRoom("reset"));
			expect(reset.interviewersByRoom[ROOM_ID]?.[0]).toMatchObject({
				status: "idle",
				interviewee: null,
			});
			expect(store.snapshot().revision).toBe(4);
		});

		it("advances the revision exactly once for quit, re-register, and DELETE-all", async () => {
			// Arrange
			await callRegister();
			const subscription = await runtime.subscribe();

			try {
				// Act
				const quit = await callRoom("quit");
				const afterQuit = await roomLoader();
				const reRegister = await callRegister(
					registrationRequest("beta", "Beta", ROOM_ID),
				);
				const afterRegister = await roomLoader();
				const cleared = await callDeleteAll();
				const afterClear = await roomLoader();
				const frames = await subscription.take(3);

				// Assert
				expect(quit).toBeInstanceOf(Response);
				expect((quit as Response).status).toBe(302);
				expect(afterQuit).toEqual({ revision: 2, interviewersByRoom: {} });
				expect(reRegister.status).toBe(302);
				expect(afterRegister.revision).toBe(3);
				expect(afterRegister.interviewersByRoom[ROOM_ID]?.[0]?.id).toBe("beta");
				expect(cleared.status).toBe(204);
				expect(afterClear).toEqual({ revision: 4, interviewersByRoom: {} });
				expect(frames.map((frame) => parseFrame(frame).revision)).toEqual([
					2, 3, 4,
				]);
			} finally {
				await subscription.close();
			}
		});

		it("does not advance the revision when a mutation rolls back", async () => {
			// Arrange
			await callRegister();

			// Act
			await expect(
				registerInterviewer(
					{ id: INTERVIEWER_ID, name: "Duplicate", room: "lkj-3", now: 2 },
					runtime.db(),
				),
			).rejects.toThrow();
			const duplicateRoute = await callRegister(
				registrationRequest(INTERVIEWER_ID, "Alpha", "lkj-3"),
			);

			// Assert
			expect(duplicateRoute.status).toBe(302);
			const current = await roomLoader();
			expect(current.revision).toBe(1);
			expect(current.interviewersByRoom[ROOM_ID]).toHaveLength(1);
			expect(current.interviewersByRoom["lkj-3"]).toBeUndefined();
		});

		it("orders a real pushed frame and a later resync without moving backward", async () => {
			// Arrange
			const store = createMonitorStore({ revision: 0, interviewersByRoom: {} });
			const subscription = await runtime.subscribe();

			try {
				// Act: consume the committed frame from the active transport.
				await callRegister();
				const frames = await subscription.take(1);
				const pushed = parseFrame(frames[0]);

				// Assert
				expect(pushed.revision).toBe(1);
				expect(
					store.applyStatus(pushed.revision, pushed.interviewersByRoom),
				).toBe(true);
				expect(store.applyStatus(0, {})).toBe(false);

				// Act: a delayed resync must not overwrite newer committed state.
				const generation = store.beginResync();
				await callRoom("update", "Participant");
				const current = await roomLoader();
				expect(store.applyResync(generation, snapshot(1, "stale"))).toBe(false);
				expect(store.applyResync(generation, current)).toBe(true);

				// Assert
				expect(current.revision).toBe(2);
				expect(store.snapshot()).toEqual(current);
			} finally {
				await subscription.close();
			}
		});

		it("continues from a stored revision gap and rejects a delayed older frame", async () => {
			// Arrange
			await runtime.setRevision(7);
			const before = await roomLoader();
			const store = createMonitorStore(before);

			// Act
			await callRegister();
			const after = await roomLoader();

			// Assert
			expect(before.revision).toBe(7);
			expect(after.revision).toBe(8);
			expect(store.applyStatus(after.revision, after.interviewersByRoom)).toBe(
				true,
			);
			expect(store.applyStatus(6, interviewers("late"))).toBe(false);
			expect(store.snapshot().revision).toBe(8);
		});

		it("preserves committed data and action success when delivery is rejected after commit", async () => {
			// Arrange
			await callRegister();
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			runtime.failDelivery();

			try {
				// Act
				const result = await callRoom("update", "Participant");
				const committed = await roomLoader();

				// Assert
				expect(result).toEqual({ id: INTERVIEWER_ID });
				expect(committed.revision).toBe(2);
				expect(committed.interviewersByRoom[ROOM_ID]?.[0]).toMatchObject({
					status: "interviewing",
					interviewee: "Participant",
				});
				expect(log).toHaveBeenCalled();
			} finally {
				runtime.restoreDelivery();
			}

			// Act: the next committed action delivers the recovered revision.
			const subscription = await runtime.subscribe();
			try {
				await callDeleteAll();
				const cleared = await roomLoader();
				const frames = await subscription.take(1);

				// Assert
				expect(cleared).toEqual({ revision: 3, interviewersByRoom: {} });
				expect(parseFrame(frames[0])).toMatchObject({
					type: "status",
					revision: 3,
				});
			} finally {
				await subscription.close();
				log.mockRestore();
			}
		});
	});
}
