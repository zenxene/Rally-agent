// Slot scheduler: approval + dependencies + capacity, no locks (docs 04 §3).
// It only decides when a run starts; all task facts are written through TaskStore.

import type { QueueReason, Task, TaskRun } from "../../shared/task.ts";
import type { EventLog } from "./event-log.ts";
import type { TaskStore } from "./task-store.ts";
import { isScheduleTimeAllowed } from "./schedule-timing.ts";

export interface SchedulerOptions {
	store: TaskStore;
	events: EventLog;
	limit?: number;
	now?(): number;
	canRun?(): boolean;
	/** Slots already occupied by streaming workers (docs 04 §3.2). */
	activeIds(): string[];
	/** Idle sessions with undelivered input; the scheduler owns admission and ordering. */
	pendingIds(): string[];
	wake(taskId: string): void;
	start(task: Task, run: TaskRun): Promise<void>;
	/** Wake the main agent once when a dependency fails (docs 01 §4.8). */
	onDependencyFailed(task: Task, upstreamId: string): void;
}

export class Scheduler {
	readonly limit: number;
	private readonly options: SchedulerOptions;
	private readonly reserved = new Map<string, TaskRun>();
	private ticking = false;
	private rerun = false;
	private readonly queued = new Map<string, QueueReason>();
	private readonly dependencyNotified = new Set<string>();
	private lastCapacity = "";
	private disposed = false;

	constructor(options: SchedulerOptions) {
		this.options = options;
		this.limit = options.limit ?? 2;
	}

	/** Re-evaluate every open task. Safe to call from anywhere; overlapping calls collapse. */
	tick(): void {
		if (this.disposed || this.options.canRun?.() === false) return;
		if (this.ticking) {
			this.rerun = true;
			return;
		}
		this.ticking = true;
		try {
			this.run();
		} finally {
			this.ticking = false;
		}
		if (this.rerun) {
			this.rerun = false;
			this.tick();
		}
	}

	dispose(): void {
		this.disposed = true;
	}

	private run(): void {
		const { store, events } = this.options;
		const open = store
			.list()
			.filter((task) => !task.ended && task.archivedAt === undefined && task.approval.state === "approved")
			.sort((a, b) => priority(a) - priority(b) || queuedAt(a) - queuedAt(b));
		const openIds = new Set(open.map((task) => task.id));
		for (const id of [...this.queued.keys()]) if (!openIds.has(id)) this.queued.delete(id);

		const active = new Set([...this.options.activeIds(), ...Array.from(this.reserved)
			.filter(([, run]) => !run.endedAt).map(([id]) => id)]);
		const pending = new Set(this.options.pendingIds());
		for (const task of open) {
			if (this.options.canRun?.() === false) return;
			const lastRun = task.runs[task.runs.length - 1];
			const stoppedAt = lastRun?.endReason === "interrupted" || lastRun?.endReason === "blocked" ? lastRun.endedAt : undefined;
			// Interrupted and archived blocked runs need an explicit continuation.
			if (stoppedAt !== undefined && store.operations.list(task.id).some(op => op.signature && (op.state === "running" || op.state === "unknown"))) continue;
			if (stoppedAt !== undefined && !task.inputs.some((input) => input.kind === "resume" && !input.deliveredAt && input.at >= stoppedAt)) continue;
			if (lastRun?.inactivityPausedAt !== undefined && !lastRun.endedAt) {
				if (active.has(task.id)) continue;
				const inputs = task.inputs.filter(input => !input.deliveredAt);
				if (task.attention && !inputs.some(input => isUserInput(input.kind))) continue;
				if (lastRun.lastReport?.state === "blocked" && !inputs.length) continue;
				if (active.size >= this.limit + (priority(task) === 0 ? 1 : 0)) { this.setQueue(task, "capacity"); continue; }
				this.setQueue(task, null);
				this.reserved.set(task.id, lastRun);
				active.add(task.id);
				void this.options.start(task, lastRun).finally(() => {
					if (this.reserved.get(task.id) === lastRun) this.reserved.delete(task.id);
					this.tick();
				});
				continue;
			}
			if (task.runs.some((run) => !run.endedAt)) {
				if (!pending.has(task.id)) { this.setQueue(task, null); continue; }
				if (!active.has(task.id) && active.size >= this.limit + (priority(task) === 0 ? 1 : 0)) { this.setQueue(task, "capacity"); continue; }
				this.setQueue(task, null); active.add(task.id); this.options.wake(task.id);
				continue;
			}
			if (!task.runs.length && task.schedule?.timing && !isScheduleTimeAllowed(task.schedule.timing, this.options.now?.() ?? Date.now())) {
				this.setQueue(task, "schedule_window");
				continue;
			}
			const dependency = this.dependencyReason(task);
			if (dependency) {
				this.setQueue(task, dependency.reason, dependency.holder);
				if (
					dependency.reason === "dependency_failed" &&
					dependency.holder &&
					!this.dependencyNotified.has(task.id)
				) {
					this.dependencyNotified.add(task.id);
					this.options.onDependencyFailed(task, dependency.holder);
				}
				continue;
			}
			this.dependencyNotified.delete(task.id);
			if (active.size >= this.limit + (priority(task) === 0 ? 1 : 0)) {
				this.setQueue(task, "capacity");
				continue;
			}
			this.setQueue(task, null);
			const trigger: TaskRun["trigger"] = task.runs.length === 0 ? "dispatch" : "resume";
			const run = store.startRun(task.id, trigger, "task-agent");
			this.reserved.set(task.id, run);
			active.add(task.id);
			events.append("capacity", { active: active.size, limit: this.limit, waiting: this.waitingCount() });
			void this.options.start(task, run).finally(() => {
				if (this.reserved.get(task.id) === run) this.reserved.delete(task.id);
				this.tick();
			});
		}
		this.capacityEvent(active.size);
	}

	/** Facts that block a first run; a resume skips dependency checks (docs 01 §4.6). */
	private dependencyReason(task: Task): { reason: QueueReason; holder?: string } | null {
		if (task.runs.length > 0) return null;
		const { store } = this.options;
		let failedId: string | undefined;
		let waitingId: string | undefined;
		for (const id of task.dependsOn) {
			const upstream = store.get(id);
			if (!upstream) {
				failedId ??= id;
				continue;
			}
			if (upstream.ended) {
				if (upstream.ended.outcome !== "done") failedId ??= id;
			} else {
				waitingId ??= id;
			}
		}
		if (failedId) return { reason: "dependency_failed", holder: failedId };
		if (waitingId) return { reason: "dependency", holder: waitingId };
		return null;
	}

	private setQueue(task: Task, reason: QueueReason | null, holder?: string): void {
		const before = this.queued.get(task.id);
		this.options.store.setQueue(task.id, reason, holder);
		if (!reason) {
			this.queued.delete(task.id);
			return;
		}
		this.queued.set(task.id, reason);
		if (before !== reason) {
			this.options.events.append("waiting", { taskId: task.id, reason, holder });
		}
	}

	private waitingCount(): number {
		let count = 0;
		for (const reason of this.queued.values()) if (reason === "capacity") count++;
		return count;
	}

	private capacityEvent(active: number): void {
		const waiting = this.waitingCount();
		const key = `${active}/${this.limit}/${waiting}`;
		if (key === this.lastCapacity) return;
		this.lastCapacity = key;
		this.options.events.append("capacity", { active, limit: this.limit, waiting });
	}
}

/** User continuation > system wake > new work. Inputs before the first run cannot borrow a slot. */
function priority(task: Task): number {
	if (!task.runs.length) return 2;
	return task.inputs.some(input => !input.deliveredAt && isUserInput(input.kind)) ? 0 : 1;
}

function isUserInput(kind: string): boolean { return ["steer", "answer", "resume"].includes(kind); }

/** Re-entering the queue is ordered by the input that requested this wake, not task age. */
function queuedAt(task: Task): number {
	const rank = priority(task);
	if (rank === 2) return task.approval.at ?? task.createdAt;
	return task.inputs.find(input => !input.deliveredAt && (rank !== 0 || isUserInput(input.kind)))?.at ?? task.createdAt;
}
