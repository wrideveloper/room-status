import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/lib/server/util.server", () => ({
	fetchRevisionedSnapshot: vi.fn(),
}));

import type { Interviewer } from "~/lib/db/schema";
import type { RoomSnapshot } from "~/routes/room._index";
import {
	createMonitorStore,
	loader,
	monitorIndicator,
	parseRevision,
	readSnapshot,
} from "~/routes/room._index";
import { fetchRevisionedSnapshot } from "~/lib/server/util.server";

const ROOM_ROUTE_SOURCE = fileURLToPath(
	new URL("../../app/routes/room._index.tsx", import.meta.url),
);

function interviewers(name: string): Record<string, Interviewer[]> {
	return {
		roomA: [
			{
				id: "alpha",
				name,
				room: "roomA",
				status: "idle",
				interviewee: null,
				interview_started_at: null,
				updated_at: 1,
			},
		],
	};
}

function snapshot(revision: number, name = "alpha"): RoomSnapshot {
	return { revision, interviewersByRoom: interviewers(name) };
}

describe("monitor revision ordering", () => {
	it("keeps a newer revision when a pushed status arrives out of order", () => {
		// Arrange
		const store = createMonitorStore(snapshot(4));

		// Act: revision 5 lands, then a delayed revision 3 arrives.
		expect(store.applyStatus(5, interviewers("newer"))).toBe(true);
		const accepted = store.applyStatus(3, interviewers("older"));

		// Assert
		expect(accepted).toBe(false);
		expect(store.snapshot().revision).toBe(5);
		expect(store.snapshot().interviewersByRoom).toEqual(interviewers("newer"));
	});

	it("ignores duplicate, equal, and malformed revisions", () => {
		// Arrange
		const store = createMonitorStore(snapshot(5));
		const rows = interviewers("same");
		const malformed = [
			5,
			"7",
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			-1,
			1.5,
			null,
			undefined,
		];

		// Act + Assert
		for (const revision of malformed) {
			expect(store.applyStatus(revision, rows)).toBe(false);
		}
		expect(store.snapshot().revision).toBe(5);
	});

	it("handles the initial loader revision 0 and a first revision 0 resync deliberately", () => {
		// Arrange: revision 0 is valid, not a falsy missing value.
		expect(parseRevision(0)).toBe(0);
		expect(readSnapshot(snapshot(0))).toEqual(snapshot(0));

		const store = createMonitorStore(snapshot(0));

		// Act: the first revision-0 resync and push duplicate the loader snapshot.
		const generation = store.beginResync();
		const duplicateResync = store.applyResync(generation, snapshot(0));
		const duplicatePush = store.applyStatus(0, snapshot(0).interviewersByRoom);

		// Assert: both are ignored as equal revisions, not malformed values.
		expect(duplicateResync).toBe(false);
		expect(duplicatePush).toBe(false);
		expect(store.snapshot().revision).toBe(0);
		expect(store.applyStatus(1, interviewers("first-change"))).toBe(true);
	});

	it("drops a delayed resync that is older than a newer realtime snapshot", () => {
		// Arrange
		const store = createMonitorStore(snapshot(4));
		const generation = store.beginResync();

		// Act: the socket pushes revision 7 while the HTTP request is in flight.
		expect(store.applyStatus(7, interviewers("socket"))).toBe(true);
		const accepted = store.applyResync(generation, snapshot(6, "http"));

		// Assert
		expect(accepted).toBe(false);
		expect(store.snapshot().revision).toBe(7);
		expect(store.snapshot().interviewersByRoom).toEqual(interviewers("socket"));
	});

	it("rejects a resync from a superseded request generation", () => {
		// Arrange: two resyncs start; only the latest one may apply.
		const store = createMonitorStore(snapshot(4));
		const first = store.beginResync();
		const second = store.beginResync();

		// Act + Assert
		expect(store.applyResync(first, snapshot(9, "stale-http"))).toBe(false);
		expect(store.snapshot().revision).toBe(4);
		expect(store.applyResync(second, snapshot(9, "current-http"))).toBe(true);
		expect(store.snapshot().revision).toBe(9);
	});

	it("applies a current resync that is newer than the last realtime snapshot", () => {
		// Arrange
		const store = createMonitorStore(snapshot(4));
		const generation = store.beginResync();

		// Act
		expect(store.applyStatus(6, interviewers("socket"))).toBe(true);
		const accepted = store.applyResync(generation, snapshot(8, "http"));

		// Assert
		expect(accepted).toBe(true);
		expect(store.snapshot().revision).toBe(8);
		expect(store.snapshot().interviewersByRoom).toEqual(interviewers("http"));
	});

	it("refuses malformed resync payloads without touching state", () => {
		// Arrange
		const store = createMonitorStore(snapshot(4));
		const generation = store.beginResync();

		// Act + Assert
		expect(store.applyResync(generation, { revision: "5" })).toBe(false);
		expect(store.applyResync(generation, { revision: 5 })).toBe(false);
		expect(store.applyResync(generation, null)).toBe(false);
		expect(store.snapshot().revision).toBe(4);
	});
});

describe("DELETE-all and reset ordering", () => {
	it("prevents an optimistic clear from bypassing the last applied revision", () => {
		// Arrange: r5 is the last applied snapshot.
		const store = createMonitorStore(snapshot(5));
		const empty: Record<string, Interviewer[]> = {};

		// Act: a local clear reusing r5 (or an older r4) is an ordering no-op.
		const equalClear = store.applyStatus(5, empty);
		const olderClear = store.applyStatus(4, empty);

		// Assert: the roster survives the bypass attempt.
		expect(equalClear).toBe(false);
		expect(olderClear).toBe(false);
		expect(store.snapshot().revision).toBe(5);
		expect(store.snapshot().interviewersByRoom).toEqual(interviewers("alpha"));
	});

	it("clears only through the newer revision committed by DELETE-all", () => {
		// Arrange
		const store = createMonitorStore(snapshot(5));
		const generation = store.beginResync();

		// Act: the resync reads the revision committed by DELETE-all.
		const accepted = store.applyResync(generation, {
			revision: 6,
			interviewersByRoom: {},
		});

		// Assert
		expect(accepted).toBe(true);
		expect(store.snapshot()).toEqual({
			revision: 6,
			interviewersByRoom: {},
		});
	});

	it("routes DELETE-all success through resync instead of local setLiveData", () => {
		// Arrange
		const source = readFileSync(ROOM_ROUTE_SOURCE, "utf8");
		const resetBranch = source.match(
			/const handleResetConfirmed = async \(\) => \{([\s\S]*?)\n\t\};/,
		);

		// Assert
		expect(resetBranch).not.toBeNull();
		const body = resetBranch?.[1] ?? "";
		expect(body).toContain("await resync()");
		expect(body).not.toContain("setLiveData");
		expect(source).not.toContain("setLiveData({");
	});
});

describe("monitor connection indicator", () => {
	it("renders distinct connecting, reconnecting, offline, and stale states", () => {
		// Act + Assert
		expect(monitorIndicator("connecting", false).state).toBe("connecting");
		expect(monitorIndicator("open", false).state).toBe("live");
		expect(monitorIndicator("reconnecting", true).state).toBe("reconnecting");
		expect(monitorIndicator("offline", false).state).toBe("offline");
		expect(monitorIndicator("offline", true).state).toBe("stale");
	});

	it("never presents an offline page as live", () => {
		// Act
		const offline = monitorIndicator("offline", false);
		const stale = monitorIndicator("offline", true);

		// Assert
		expect(offline.label).not.toBe("Live");
		expect(stale.label).not.toBe("Live");
		expect(offline.dotClass).not.toBe("bg-emerald-500");
	});

	it("wires the realtime connection callback into the indicator", () => {
		// Arrange
		const source = readFileSync(ROOM_ROUTE_SOURCE, "utf8");
		const statusBranch = source.match(
			/if \(message\.type === "status"\) \{([\s\S]*?)\n\s*\}/,
		);

		// Assert
		expect(source).toContain("onState: setConnection");
		expect(source).toContain("monitorIndicator(connection, liveData !== null)");
		expect(statusBranch).not.toBeNull();
		expect(statusBranch?.[1] ?? "").toMatch(/message\.revision <=/);
		expect(source).not.toContain(
			"setLiveData({ interviewersByRoom: message.interviewersByRoom })",
		);
	});
});

describe("monitoring loader snapshot", () => {
	beforeEach(() => {
		vi.mocked(fetchRevisionedSnapshot).mockReset();
	});

	it("returns revision and interviewersByRoom from one revisioned snapshot", async () => {
		// Arrange
		const expected = snapshot(12);
		vi.mocked(fetchRevisionedSnapshot).mockResolvedValue(expected);

		// Act
		const result = await loader();

		// Assert
		expect(result).toEqual(expected);
		expect(fetchRevisionedSnapshot).toHaveBeenCalledTimes(1);
	});
});
