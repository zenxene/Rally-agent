import type { TaskDisplayStatus } from "./task.ts";

/**
 * Needs-you state semantics (Alma borrow): "who is waiting on me" is a
 * first-class grouping, not a filter. One mapping shared by the workstation
 * list, the presence capsule count, and notification policy, so every
 * entrance agrees on what needs the user.
 *
 * - needs_input: the task cannot proceed without the user (answer, gate
 *   confirmation, approval) or stopped in a state only the user can resolve
 *   (blocked, interrupted, failed) — matches the pre-existing attention set.
 * - working: running or queued; no user action possible or needed.
 * - done: finished cleanly enough to file away (done, cancelled, dropped).
 */
export type NeedsYouGroup = "needs_input" | "working" | "done";

export const NEEDS_YOU_GROUPS: { group: NeedsYouGroup; label: string }[] = [
	{ group: "needs_input", label: "等你处理" },
	{ group: "working", label: "进行中" },
	{ group: "done", label: "已结束" },
];

const GROUP_OF: Record<TaskDisplayStatus, NeedsYouGroup> = {
	needs_answer: "needs_input",
	needs_gate: "needs_input",
	pending_approval: "needs_input",
	blocked: "needs_input",
	interrupted: "needs_input",
	failed: "needs_input",
	running: "working",
	queued: "working",
	done: "done",
	cancelled: "done",
	dropped: "done",
};

export function needsYouGroup(status: TaskDisplayStatus): NeedsYouGroup {
	return GROUP_OF[status];
}

export function needsYou(status: TaskDisplayStatus): boolean {
	return GROUP_OF[status] === "needs_input";
}

/** Minimal shape the grouping needs; renderer Task and shared TaskView both fit. */
export interface NeedsYouTask {
	status: TaskDisplayStatus;
	createdAt: number;
	updatedAt?: number;
	attention?: { escalatedAt?: number; askedAt?: number } | null;
	gates?: { escalatedAt?: number; decision?: unknown }[] | null;
	ended?: { at: number } | boolean | null;
}

/** When the task started waiting on the user; falls back to last activity. */
export function waitingSince(task: NeedsYouTask): number {
	const stamps: number[] = [];
	if (task.attention?.escalatedAt !== undefined) stamps.push(task.attention.escalatedAt);
	else if (task.attention?.askedAt !== undefined) stamps.push(task.attention.askedAt);
	for (const gate of task.gates ?? []) {
		if (!gate.decision && gate.escalatedAt !== undefined) stamps.push(gate.escalatedAt);
	}
	if (stamps.length > 0) return Math.min(...stamps);
	return task.updatedAt ?? task.createdAt;
}

function endedAt(task: NeedsYouTask): number {
	return typeof task.ended === "object" && task.ended !== null ? task.ended.at : task.updatedAt ?? task.createdAt;
}

/**
 * Group and order tasks Needs-you first. Within needs_input the longest
 * waiting task is on top (it has been blocked on the user the longest);
 * working and done are most-recent first.
 */
export function groupNeedsYou<T extends NeedsYouTask>(tasks: readonly T[]): { group: NeedsYouGroup; label: string; tasks: T[] }[] {
	return NEEDS_YOU_GROUPS.map(({ group, label }) => {
		const members = tasks.filter((task) => GROUP_OF[task.status] === group);
		const sorted = [...members].sort((a, b) => {
			if (group === "needs_input") return waitingSince(a) - waitingSince(b) || a.createdAt - b.createdAt;
			if (group === "done") return endedAt(b) - endedAt(a) || b.createdAt - a.createdAt;
			return (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt) || b.createdAt - a.createdAt;
		});
		return { group, label, tasks: sorted };
	}).filter((section) => section.tasks.length > 0);
}

export function needsYouCount(tasks: readonly NeedsYouTask[]): number {
	return tasks.filter((task) => needsYou(task.status)).length;
}
