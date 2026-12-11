import type { MetaFunction } from "react-router";
import { useLoaderData } from "react-router";
import { fetchRevisionedSnapshot } from "~/lib/server/util.server";
import type { Interviewer } from "~/lib/db/schema";
import { cn } from "~/lib/utils";
import { intervalToDuration } from "date-fns";
import { House, RefreshCw, UserRound } from "lucide-react";
import {
 	AlertDialog,
 	AlertDialogAction,
 	AlertDialogCancel,
 	AlertDialogContent,
 	AlertDialogDescription,
 	AlertDialogFooter,
 	AlertDialogHeader,
 	AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ConnectionState } from "~/lib/realtime";
import { subscribeToRoom } from "~/lib/realtime";
import { NavLinks } from "~/components/nav-links";

const LEGEND = [
	{
		dot: "bg-red-500",
		color: "text-red-600",
		label: "merah",
		text: "lagi nge-interview",
	},
	{
		dot: "bg-emerald-500",
		color: "text-green-600",
		label: "hijau",
		text: "available",
	},
	{
		dot: "bg-yellow-500",
		color: "text-yellow-600",
		label: "kuning",
		text: "lagi break",
	},
];

export type RoomSnapshot = {
	revision: number;
	interviewersByRoom: Record<string, Interviewer[]>;
};

export type MonitorIndicatorState =
	| "connecting"
	| "live"
	| "reconnecting"
	| "offline"
	| "stale";

export type MonitorIndicator = {
	state: MonitorIndicatorState;
	label: string;
	dotClass: string;
};

// A revision is a finite non-negative integer. Anything else ("7", NaN,
// Infinity, negatives, fractions) is malformed and must never advance state.
export function parseRevision(value: unknown): number | null {
	if (
		typeof value === "number" &&
		Number.isFinite(value) &&
		Number.isInteger(value) &&
		value >= 0
	) {
		return value;
	}
	return null;
}

function isInterviewersByRoom(
	value: unknown,
): value is Record<string, Interviewer[]> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	return Object.values(value).every((rows) => Array.isArray(rows));
}

// Normalizes a pushed or fetched snapshot. Realtime frames are already deeply
// validated by the message guards; this boundary still rejects malformed
// revisions and non-grouped payloads coming back from the HTTP resync.
export function readSnapshot(value: unknown): RoomSnapshot | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return null;
	}
	const record = value as Record<string, unknown>;
	const revision = parseRevision(record.revision);
	if (revision === null) return null;
	if (!isInterviewersByRoom(record.interviewersByRoom)) return null;
	return { revision, interviewersByRoom: record.interviewersByRoom };
}

export type MonitorStore = {
	snapshot(): RoomSnapshot;
	applyStatus(revision: unknown, interviewersByRoom: unknown): boolean;
	beginResync(): number;
	applyResync(generation: number, value: unknown): boolean;
};

// Single ordering gate for every state change: pushed frames, loader
// revalidation, and HTTP resync responses all pass through here. The initial
// loader revision is the baseline, so a first revision-0 resync is treated as
// an equal duplicate (the loader already has that data) rather than an update.
export function createMonitorStore(initial: RoomSnapshot): MonitorStore {
	let current = initial;
	let generation = 0;

	function apply(value: unknown): boolean {
		const next = readSnapshot(value);
		if (next === null || next.revision <= current.revision) return false;
		current = next;
		return true;
	}

	return {
		snapshot: () => current,
		applyStatus(revision, interviewersByRoom) {
			return apply({ revision, interviewersByRoom });
		},
		beginResync() {
			generation += 1;
			return generation;
		},
		applyResync(candidate, value) {
			if (candidate !== generation) return false;
			return apply(value);
		},
	};
}

export function monitorIndicator(
	connection: ConnectionState,
	hasLiveSnapshot: boolean,
): MonitorIndicator {
	switch (connection) {
		case "connecting":
			return {
				state: "connecting",
				label: "Menghubungkan…",
				dotClass: "bg-slate-400",
			};
		case "open":
			return { state: "live", label: "Live", dotClass: "bg-emerald-500" };
		case "reconnecting":
			return {
				state: "reconnecting",
				label: "Menyambung ulang…",
				dotClass: "bg-yellow-500",
			};
		case "offline":
			return hasLiveSnapshot
				? {
						state: "stale",
						label: "Offline — menampilkan data terakhir",
						dotClass: "bg-red-500",
					}
				: { state: "offline", label: "Offline", dotClass: "bg-red-500" };
	}
}

export const meta: MetaFunction = () => {
	return [
		{ title: "Room Status" },
		{ name: "description", content: "Room Status" },
	];
};

export async function loader() {
	// Revision and roster come from one committed read, so the first client
	// render and every later resync speak the same revisioned contract.
	return fetchRevisionedSnapshot();
}

export default function Index() {
	const data = useLoaderData<typeof loader>();
	const [store] = useState(() =>
		createMonitorStore({
			revision: data.revision,
			interviewersByRoom: data.interviewersByRoom,
		}),
	);
	const [liveData, setLiveData] = useState<RoomSnapshot | null>(null);
	const [connection, setConnection] = useState<ConnectionState>("connecting");
	const [isResetting, setIsResetting] = useState(false);
	const [isResetDialogOpen, setIsResetDialogOpen] = useState(false);
	const [resetError, setResetError] = useState<string | null>(null);
	const abortRef = useRef<AbortController | null>(null);

	// Every write goes through the ordering gate; nothing sets liveData directly.
	const applyStatus = useCallback(
		(revision: unknown, interviewersByRoom: unknown): boolean => {
			if (!store.applyStatus(revision, interviewersByRoom)) return false;
			setLiveData(store.snapshot());
			return true;
		},
		[store],
	);

	// Each resync gets a request generation plus its own AbortController. A
	// response is applied only while its generation is still current and its
	// revision is newer than the last realtime snapshot already applied.
	const resync = useCallback(
		async (signal?: AbortSignal) => {
			if (signal?.aborted) return;

			const generation = store.beginResync();
			const controller = new AbortController();
			const abort = () => controller.abort();
			signal?.addEventListener("abort", abort);

			abortRef.current?.abort();
			abortRef.current = controller;

			try {
				const response = await fetch("/api/room", {
					signal: controller.signal,
				});
				if (!response.ok) return;

				const body: unknown = await response.json();
				if (controller.signal.aborted) return;
				if (!store.applyResync(generation, body)) return;

				setLiveData(store.snapshot());
			} catch {
				// Keep the last known snapshot on transient network errors.
			} finally {
				signal?.removeEventListener("abort", abort);
				if (abortRef.current === controller) abortRef.current = null;
			}
		},
		[store],
	);

	// A loader revalidation is authoritative for its revision but still ordered.
	useEffect(() => {
		applyStatus(data.revision, data.interviewersByRoom);
	}, [applyStatus, data.revision, data.interviewersByRoom]);

	useEffect(() => {
		const unsubscribe = subscribeToRoom(
			(message) => {
				if (message.type === "status") {
					if (message.revision <= store.snapshot().revision) return;
					applyStatus(message.revision, message.interviewersByRoom);
				}
			},
			{
				onOpen: (signal) => resync(signal),
				onState: setConnection,
			},
		);

		return () => {
			abortRef.current?.abort();
			abortRef.current = null;
			unsubscribe();
		};
	}, [applyStatus, resync, store.snapshot]);

	const handleResetRequest = () => {
		setResetError(null);
		setIsResetDialogOpen(true);
	};

	const handleResetConfirmed = async () => {
		setIsResetting(true);
		try {
			const response = await fetch("/api/room", { method: "DELETE" });
			if (!response.ok) throw new Error("Reset failed");
			setIsResetDialogOpen(false);

			// DELETE-all commits a newer revision but responds 204 without a body.
			// Re-read the authoritative snapshot instead of clearing local state
			// optimistically, so the mutation cannot bypass revision ordering.
			await resync();
		} catch {
			setResetError("Gagal menghapus entry interview. Coba lagi.");
			setIsResetDialogOpen(true);
		} finally {
			setIsResetting(false);
		}
	};

	const indicator = monitorIndicator(connection, liveData !== null);

	return (
		<div className="min-h-screen pt-16">
			<NavLinks
				className="fixed top-4 left-4 z-20"
				items={[
					{ to: "/", label: "Home", icon: House },
					{ to: "/register", label: "Register", icon: UserRound },
				]}
			/>
			<header className="mx-auto flex max-w-screen-lg flex-col items-center gap-3 px-6 text-center">
				<h1 className="font-sans text-5xl font-bold tracking-tight text-slate-800">
					Status Ruangan
				</h1>
				<p className="text-lg text-slate-600">
					Pantau status tiap ruangan dan interviewer secara real-time.
				</p>
				<output
					aria-live="polite"
					data-state={indicator.state}
					className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1 text-sm font-medium text-slate-700 shadow-sm"
				>
					<span
						className={`inline-block size-2.5 rounded-full ${indicator.dotClass}`}
						aria-hidden="true"
					/>
					{indicator.label}
				</output>
				<ul className="mt-2 flex flex-wrap items-center justify-center gap-x-6 gap-y-2">
					{LEGEND.map(({ dot, color, label, text }) => (
						<li key={label} className="flex items-center gap-2 text-slate-700">
							<span
								className={`inline-block size-3 rounded-full ${dot}`}
								aria-hidden="true"
							/>
							<span>
								<b className={color}>{label}</b> = {text}
							</span>
						</li>
					))}
				</ul>
			</header>
			<div className="grid grid-cols-1 md:grid-cols-2 gap-4 mx-auto max-w-screen-lg mt-10 px-8">
				{Object.entries(
					liveData?.interviewersByRoom ?? data.interviewersByRoom,
				).map(([room, interviewers]) => (
					<div key={room} className="border p-4 rounded-[1rem] bg-white">
						<h2 className="text-2xl font-bold text-slate-700 uppercase text-center">
							{room}
						</h2>
						<hr className="my-2 h-[1px] bg-slate-600" />
						<div className="flex flex-col gap-2">
							{interviewers.map((interviewer) => (
								<InterviewerCard
									key={interviewer.id}
									interviewer={interviewer}
								/>
							))}
						</div>
					</div>
				))}
 			</div>
 			<button
 				type="button"
 				onClick={handleResetRequest}
 				disabled={isResetting}
 				aria-label="Hapus semua entry interview"
 				className="fixed bottom-6 right-6 z-10 inline-flex size-12 items-center justify-center rounded-xl bg-red-500 text-white shadow-lg transition hover:bg-red-600 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
 			>
 				<RefreshCw className={isResetting ? "size-5 animate-spin" : "size-5"} aria-hidden="true" />
 			</button>
 			<AlertDialog open={isResetDialogOpen} onOpenChange={setIsResetDialogOpen}>
 				<AlertDialogContent>
 					<AlertDialogHeader>
 						<AlertDialogTitle className="text-3xl text-center text-bold tracking-tight pb-1">
							Sapu Bersih Monitoring?
						</AlertDialogTitle>
 						<AlertDialogDescription className="text-center">
 							Tindakan ini akan menghapus seluruh data interview di database
							<hr className="mt-5" />
 						</AlertDialogDescription>
 						{resetError !== null && (
 							<p className="text-sm font-medium text-red-600">{resetError}</p>
 						)}
 					</AlertDialogHeader>
 					<AlertDialogFooter className="justify-center!">
 						<AlertDialogCancel disabled={isResetting}>Batal</AlertDialogCancel>
 						<AlertDialogAction
 							onClick={handleResetConfirmed}
 							disabled={isResetting}
 							className="bg-red-500 text-white hover:bg-red-600"
 						>
 							{isResetting ? "Menghapus..." : "Hapus semua"}
 						</AlertDialogAction>
 					</AlertDialogFooter>
 				</AlertDialogContent>
 			</AlertDialog>
 		</div>
 	);
}

type InterviewerCardProps = {
	interviewer: Interviewer;
};

function InterviewerCard(props: InterviewerCardProps) {
	const isInterviewing = props.interviewer.status === "interviewing";
	const isBreak = props.interviewer.status === "break";
	const startedAt = props.interviewer.interview_started_at;

	const [duration, setDuration] = useState(() =>
		isInterviewing && startedAt !== null
			? intervalToDuration({ start: new Date(startedAt), end: new Date() })
			: null,
	);

	useEffect(() => {
		const interval = setInterval(() => {
			if (!isInterviewing || startedAt === null) {
				setDuration(null);
				return;
			}

			setDuration(
				intervalToDuration({ start: new Date(startedAt), end: new Date() }),
			);
		}, 1000);
		return () => clearInterval(interval);
	}, [isInterviewing, startedAt]);

	const color: string = isBreak
		? "bg-yellow-500"
		: isInterviewing
			? "bg-red-500"
			: "bg-emerald-500";
	return (
		<div
			key={props.interviewer.id as string}
			className="flex items-center gap-2"
		>
			<div className="flex items-center justify-center pr-2">
				<span className="relative flex size-3">
					<span className={`absolute inline-flex h-full w-full rounded-full ${cn(color, isInterviewing ? "animate-ping" : "")} opacity-75`} />
					<span className={`relative inline-flex size-3 rounded-full ${color}`} />
				</span>
			</div>
			<div>
				<p className="font-semibold text-slate-600 whitespace-nowrap">
					{props.interviewer.name}
				</p>
				<p className="text-sm text-slate-500">
					{isBreak ? "[ISTIRAHAT]" : props.interviewer.interviewee ?? "[AVAILABLE]"}
				</p>
			</div>
			{duration !== null && (
				<div className="ml-auto text-slate-700 font-medium">
					{(duration.minutes ?? 0).toString().padStart(2, "0")}:
					{(duration.seconds ?? 0).toString().padStart(2, "0")}
				</div>
			)}
		</div>
	);
}
