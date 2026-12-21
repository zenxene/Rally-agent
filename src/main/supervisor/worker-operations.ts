// Host-owned invocation checkpoints. A missing entry is "not started". Only stable IDs,
// tool name, state and a digest (never the arguments, output or exception) go into the log.
import { createHash } from "node:crypto";
import type { Task, TaskRun } from "../../shared/task.ts";
import type { EventLog } from "./event-log.ts";

/** Raised only by a host adapter that observed no mutation was attempted. */
export class ToolNotExecuted extends Error {
	constructor(cause: unknown) { super(cause instanceof Error ? cause.message : String(cause), {cause}); }
}
export interface WorkerOperation {
	runId: string; id: string; tool: string; state: "running" | "succeeded" | "failed" | "unknown";
	signature?: string; jobId?: string;
}
const observational = new Set(["read", "ls", "grep", "find", "task_read", "job_output", "service_status", "qqmail_search", "qqmail_read", "tool_search"]);
// codemode can dispatch other tools; each child is wrapped at its own actual execute boundary.
function readOnly(tool: string, args: unknown): boolean {
	if (tool === "ssh_write_stdin") {
		const input = args as {chars?: string; credential?: {id?: string}};
		return !input.chars && !input.credential?.id?.trim();
	}
	return observational.has(tool) || tool === "codemode" || (tool === "file_delete" && (args as { dryRun?: boolean })?.dryRun !== false);
}
function signature(tool: string, args: unknown): string {
	return createHash("sha256").update(tool).update("\0").update(JSON.stringify(args ?? null, (_k, v: unknown) =>
		v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v)).digest("hex");
}

export class WorkerOperations {
	private readonly active = new Set<string>();
	// Only unresolved mutations belong in a Router snapshot; completed receipts stay in byTask.
	private readonly pending = new Map<string, Map<string, WorkerOperation>>();
	private readonly byTask = new Map<string, Map<string, WorkerOperation>>();
	private readonly events: EventLog;
	constructor(events: EventLog) { this.events = events; }
	restore(taskId: string, op: WorkerOperation): void {
		const ops = this.byTask.get(taskId) ?? new Map<string, WorkerOperation>();
		const key = JSON.stringify([op.runId, op.id]);
		ops.set(key, op); this.byTask.set(taskId, ops);
		const pending = this.pending.get(taskId);
		if (op.signature && (op.state === "running" || op.state === "unknown")) {
			if (pending) pending.set(key, op); else this.pending.set(taskId, new Map([[key, op]]));
		} else if (pending?.delete(key) && !pending.size) this.pending.delete(taskId);
	}
	forget(taskId: string): void { this.byTask.delete(taskId); this.pending.delete(taskId); }
	handoffState() {
		return [...this.pending].flatMap(([taskId, ops]) => [...ops.values()].map(({id,runId,state}) => ({id,taskId,runId,state})));
	}
	list(taskId: string): WorkerOperation[] { return Array.from(this.byTask.get(taskId)?.values() ?? []); }
	/** A "running" record with no live execution means the receipt was never committed. */
	unresolved(task: Task): WorkerOperation[] {
		return this.list(task.id).filter(op => op.signature && (op.state === "unknown" || (op.state === "running" && !this.active.has(JSON.stringify([op.runId, op.id])) && this.jobState(task, op) !== "running")));
	}
	settleJob(task: Task, jobId: string): void {
		for (const op of this.list(task.id)) if (op.jobId === jobId && op.state === "running") {
			const state = this.jobState(task, op);
			if (state && state !== op.state) this.record(task, {...op,state});
		}
	}
	private record(task: Task, op: WorkerOperation): void {
		this.events.append("worker_operation", {taskId: task.id, op});
		this.restore(task.id, op);
	}
	private jobState(task: Task, op: WorkerOperation): WorkerOperation["state"] | undefined {
		const shell = op.tool === "bash" || op.tool === "powershell";
		if (!op.jobId && !shell) return undefined;
		const job = task.jobs?.find(j => j.runId === op.runId && (op.jobId ? j.id === op.jobId : j.shell === op.tool && j.toolCallId === op.id));
		if (!job) return undefined;
		if (job.status === "running") return "running";
		// Confirmed nonzero exit means the invocation failed, not that its effects were undone.
		if (job.status === "exited" && job.exitCode !== undefined && !job.error) return job.exitCode === 0 ? "succeeded" : "failed";
		return "unknown";
	}
	private proof(task: Task, op: WorkerOperation): WorkerOperation["state"] | undefined {
		const job = this.jobState(task, op);
		if (job) return job;
		// Only positive correlated evidence, never infer a successful deletion from a missing file.
		if (task.gates?.some(g => g.runId === op.runId && g.toolCallId === op.id && g.tool === op.tool && g.decision?.value === "deny")) return "failed";
		if (op.tool === "qqmail_send") {
			for (const { data } of this.events.scan({key: "op-proof:" + task.id + ":" + op.runId + ":" + op.id, kinds: ["audit_appended"], reverse: true}))
				if (data.taskId === task.id && data.runId === op.runId && data.toolCallId === op.id && data.action === op.tool && data.result === "submitted") return "succeeded";
		}
		if (op.tool === "write" || op.tool === "edit") {
			for (const { data } of this.events.scan({key: "op-proof:" + task.id + ":" + op.runId + ":" + op.id, kinds: ["access_recorded"], reverse: true})) {
				const a = data.access as {runId?: string; toolCallId?: string; kind?: string; tool?: string};
				if (data.taskId === task.id && a?.runId === op.runId && a.toolCallId === op.runId + ":" + op.id && a.tool === op.tool && a.kind === "fs_write") return "succeeded";
			}
		}
		return undefined;
	}
	/** Called only with no old execution running (startup, or after abort has settled). */
	reconcile(task: Task): WorkerOperation[] {
		for (const op of this.list(task.id)) if ((op.state === "running" || op.state === "unknown") && !this.active.has(JSON.stringify([op.runId, op.id]))) {
			const state = this.proof(task, op) ?? (op.signature ? "unknown" : "failed");
			if (state !== op.state) this.record(task, { ...op, state });
		}
		return this.list(task.id).filter(op => op.signature && (op.state === "unknown" || op.state === "running"));
	}
	async execute<T>(task: Task, run: TaskRun, id: string, tool: string, args: unknown, effect: () => Promise<T>, failed: (value: T) => boolean, hostObservation = false): Promise<T> {
		const prior = this.list(task.id);
		// Observations can reach their source and still fail. That is not proof a
		// tool never ran, nor is it an unknown mutation that needs reconciliation.
		const key = hostObservation || readOnly(tool, args) ? undefined : signature(tool, args);
		if (key && this.unresolved(task).length) throw Error("RESULT_UNKNOWN: 请先核实上一次操作，不能继续执行副作用");
		if (key && run.verifyOnly)
			throw Error("RECOVERY_VERIFY_ONLY: 已有操作回执，自动恢复只允许核对与汇报；新的写操作需要明确续接");
		if (prior.some(op => op.runId === run.id && op.id === id) || (key && prior.some(op =>
			op.signature === key && (op.state === "succeeded" || op.state === "failed") && (op.runId === run.id ? run.stallRetries || run.recoveryFence : task.runs.some(r => r.id === op.runId && (r.endReason === "interrupted" || r.recoveryFence))))))
			throw Error("OPERATION_ALREADY_RECORDED: 已有该操作的执行记录；不要重放，请核实已有结果");
		const op: WorkerOperation = { runId: run.id, id, tool, state: "running", ...(key ? {signature:key} : {}) };
		this.record(task, op); // Synchronous append must succeed before invoking ANY adapter.
		const token = JSON.stringify([run.id, id]);
		this.active.add(token);
		let value: T;
		try { value = await effect(); }
		catch (error) {
			this.record(task, { ...op, state: (error instanceof ToolNotExecuted ? "failed" : this.proof(task, op)) ?? (key ? "unknown" : "failed") }); throw error;
		} finally { this.active.delete(token); }
		const details = (value as {details?: {jobId?: unknown; background?: boolean; sessionId?: unknown; localExitKnown?: boolean}} | undefined)?.details;
		const jobId = (tool === "bash" || tool === "powershell") && details?.background ? details.jobId :
			tool === "ssh_exec" || tool === "ssh_write_stdin" ? details?.sessionId : undefined;
		if (key && typeof jobId === "string" && task.jobs?.some(j => j.id === jobId && j.runId === run.id)) {
			op.jobId = jobId; this.record(task, {...op,state:this.jobState(task, op)!}); return value;
		}
		// A local process reached a known exit code; this does not imply rollback.
		const knownFailure = tool === "git" && details?.localExitKnown === true;
		this.record(task, { ...op, state: failed(value) ? this.proof(task, op) ?? (key && !knownFailure ? "unknown" : "failed") : "succeeded" });
		return value;
	}
}
