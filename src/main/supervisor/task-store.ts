// Task store: facts in, display state out (docs 01 section 2 / 3). No locks; write scope is only a signal.

import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type {
	QueueReason,
	Quote,
	ReportState,
	Task,
	TaskAttention,
	TaskBoard,
	TaskInput,
	TaskInputKind,
	TaskMode,
	TaskOutcome,
	TaskRun,
	TaskAccess,
	TaskUsage,
} from "../../shared/task.ts";
import { canArchiveTask, questionViews, taskSummary, taskView } from "../../shared/task.ts";
import type { ToolCall } from "../../shared/tools.ts";
import type { AssistantMessageView } from "../../shared/conversation.ts";
import type { ResourceRef } from "../../shared/resources.ts";
import type { TaskGate } from "../../shared/gate.ts";
import type { JobRecord } from "../../shared/jobs.ts";
import type { ServiceRecord } from "../../shared/services.ts";
import type { EventKind, EventLog, LoggedEvent } from "./event-log.ts";
import type { AuditLog } from "./audit.ts";

import { captureToolEvidence } from "./record-evidence.ts";
import { WorkerOperations, type WorkerOperation } from "./worker-operations.ts";

export interface CreateTaskInput {
	schedule?: Task["schedule"];
	title: string;
	quotes: Quote[];
	context?: Task["context"];
	note?: string;
	cwd: string;
	scope: string[];
	mode: TaskMode;
	roleId?: string;
	dependsOn: string[];
	autoApprove: boolean;
	dispatchKey?: string;
}

export interface ScopeWarning {
	withTaskId: string;
	paths: string[];
}

export function verificationSummary(ops: readonly WorkerOperation[]): string {
	return "操作结果未知，已暂停，不会自动重放。请核对收件箱、订单或文件等实际结果：" + ops.slice(0, 6).map(op => op.tool + " (" + op.id + ")").join("、");
}

export class TaskStore {
	readonly operations: WorkerOperations;
	private readonly tasks = new Map<string, Task>();
	private readonly workspaceDir: string | (() => string);
	private readonly events: EventLog;
	private readonly audit?: AuditLog;
	private readonly onChange: (task: Task, kind: string) => void;
	private nextTask = 1045;
	private nextAttention = 1;
	/** Only unsaved live output belongs in RAM; completed transcript bodies stay in the journal. */
	private readonly drafts = new Map<string, AssistantMessageView>();
	private readonly changedFileSets = new Map<string, Set<string>>();
	private readonly deleting = new Set<string>();
	private readonly deleted = new Set<string>();
	private deletedJobSequence = 0;
	private deletedServiceSequence = 0;

	constructor(events: EventLog, workspaceDir: string | (() => string), onChange: (task: Task, kind: string) => void, audit?: AuditLog, recovery?: Iterable<LoggedEvent>) {
		this.events = events;
		this.operations = new WorkerOperations(events);
		this.audit = audit;
		this.workspaceDir = workspaceDir;
		this.onChange = onChange;
		this.replay(recovery ?? events.scan());
		for (const task of this.tasks.values()) this.changedFileSets.set(task.id, new Set(task.changedFiles ?? []));
	}

	/** Persisted tasks, newest first. */
	list(): Task[] {
		return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
	}

	/** Freeze upstream deliverables so deleting the producer cannot break a completed consumer. */
	inheritResources(taskId: string, attachments: ResourceRef[]): void {
		const task = this.require(taskId);
		const known = new Set(task.inputs.flatMap(input => input.attachments?.map(ref => ref.id) ?? []));
		const fresh = [...new Map(attachments.filter(ref => !known.has(ref.id)).map(ref => [ref.id, ref])).values()];
		if (fresh.length) this.addInput(task, "upstream", { attachments: structuredClone(fresh), body: "Upstream published deliverables are attached." });
	}

	get(id: string): Task | undefined {
		return this.tasks.get(id);
	}
	detailsDirectory(): string { return join(dirname(this.events.activeFile()), "task-details"); }
	isDeleted(id: string): boolean { return this.deleted.has(id); }
	deletedResourceSequence(kind: "job" | "service"): number { return kind === "job" ? this.deletedJobSequence : this.deletedServiceSequence; }

	/** Reserve the task while its live resources close; resuming/restoring is then rejected. */
	beginDelete(taskId: string): Task {
		this.events.assertWritable();
		this.assertNotDeleting(taskId);
		const task = this.require(taskId);
		const stopped = task.runs.every(run => run.endedAt !== undefined) && canArchiveTask(taskView(task).status);
		if (task.archivedAt === undefined || (!task.ended && !stopped)) {
			throw new TaskError("NOT_ARCHIVED", "只能彻底删除已经停止执行并归档的任务");
		}
		if (this.list().some(other => !other.ended && other.dependsOn.includes(taskId))) throw new TaskError("TASK_REFERENCED", "仍有未结束任务依赖此任务，请先处理下游任务");
		this.deleting.add(taskId);
		return task;
	}
	abortDelete(taskId: string): void { this.deleting.delete(taskId); }
	finishDelete(taskId: string): void {
		if (!this.deleting.has(taskId)) throw new TaskError("DELETE_NOT_STARTED", "删除操作尚未开始");
		const task = this.require(taskId);
		const jobSequence = Math.max(this.deletedJobSequence, ...(task.jobs ?? []).map(job => Number(job.id.slice(2)) || 0));
		const serviceSequence = Math.max(this.deletedServiceSequence, ...(task.services ?? []).map(service => Number(service.id.slice(2)) || 0));
		this.events.append("task_deleted", { taskId, actor: "user", nextAttention: this.nextAttention, jobSequence, serviceSequence });
		this.deletedJobSequence = jobSequence; this.deletedServiceSequence = serviceSequence;
		this.erase(taskId);
		this.onChange(task, "task_deleted");
	}
	private erase(taskId: string): void {
		this.deleted.add(taskId); this.deleting.delete(taskId);
		this.operations.forget(taskId); this.tasks.delete(taskId); this.drafts.delete(taskId); this.changedFileSets.delete(taskId);
	}
	private assertNotDeleting(taskId: string): void {
		if (this.deleting.has(taskId)) throw new TaskError("TASK_DELETING", "任务正在删除，请稍后操作");
	}

	/** Migrate payload storage without changing or re-announcing approval decisions. */
	updateGatePayloads(taskId: string, gates: TaskGate[]): void {
		const task = this.require(taskId);
		task.gates = gates;
		this.commit(task, "task_updated", { reason: "gate_payload_compacted" });
	}

	recordGate(taskId: string, gate: TaskGate, kind: "gate_requested" | "gate_escalated" | "gate_decided"): void {
		const task = this.require(taskId);
		const gates = task.gates ??= [];
		const index = gates.findIndex((item) => item.id === gate.id);
		if (index === -1) gates.push(structuredClone(gate));
		else gates[index] = structuredClone(gate);
		this.commit(task, kind, { gateId: gate.id });
	}

	recordExternalAction(taskId: string, tool: string): void {
		const task = this.require(taskId);
		task.lastExternalAction = { tool, at: Date.now() };
		this.commit(task, "external_action");
	}

	board(active: number, limit: number, now = Date.now(), includeDetails = true): TaskBoard {
		const open = this.list().filter((task) => !task.ended && task.archivedAt === undefined);
		const archived = this.list().filter(task => task.archivedAt !== undefined);
		const ended = this.list()
			.filter((task) => task.ended && task.archivedAt === undefined)
			.sort((a, b) => b.updatedAt - a.updatedAt || Number(b.id.slice(2)) - Number(a.id.slice(2)))
			.slice(0, 20);
		return {
			tasks: [...open, ...ended, ...archived].map((task) =>
				includeDetails ? this.view(task, now) : taskSummary(taskView(task, now))),
			questions: this.list().flatMap(questionViews),
			active, limit, autoApprove: false,
		};
	}

	archive(taskId: string, archived: boolean): void {
		this.events.assertWritable();
		this.assertNotDeleting(taskId);
		const task = this.require(taskId);
		if ((task.archivedAt !== undefined) === archived) return;
		if (archived) {
			if (!canArchiveTask(taskView(task).status)) throw new TaskError("NOT_ENDED", "请先在主对话中结束任务，再归档");
			if (!task.ended && task.jobs?.some(job => job.status === "running")) throw new TaskError("TASK_RUNNING", "任务仍有作业运行，请停止后再归档");
			// A blocked worker keeps its run open for follow-up input. Filing it away
			// closes that idle run so restoration cannot silently restart it.
			const run = task.runs.find(item => item.endedAt === undefined);
			if (!task.ended && run) this.endRun(task, run, "blocked");
		}
		const updatedAt = Date.now();
		const archivedAt = archived ? updatedAt : undefined;
		this.events.append("task_archived", { task: { ...task, archivedAt, updatedAt }, archived, actor: "user" });
		task.archivedAt = archivedAt; task.updatedAt = updatedAt;
		this.onChange(task, "task_archived");
	}

	/** Page in first-seen order, but read the final version of each logical item.
	 * Only compact index rows are examined for total/offset; fetch bodies for the selected page. */
	private detailRows(taskId: string, kind: "tool_activity" | "assistant_message" | "access_recorded", reverse: boolean) {
		this.require(taskId);
		const prefix = (kind === "tool_activity" ? "task-tool:" : kind === "assistant_message" ? "task-message:" : "task-access:") + taskId + ":";
		const records = new Map<string, number>();
		for (const row of this.events.scanRows({ key: "task:" + taskId, kinds: [kind] })) {
			const key = row.keys.find(item => item.startsWith(prefix));
			if (key) records.set(key, row.seq);
		}
		const seqs = [...records.values()];
		return reverse ? seqs.reverse() : seqs;
	}

	private original(seq: number): LoggedEvent {
		const event = this.events.at(seq);
		if (!event) throw new TaskError("TASK_DETAIL_MISSING", "无法读取任务原文：" + seq);
		return event;
	}

	/** Read at most one screen, newest logical entries first. An older item's late
	 * final update must neither move it nor make a cursor skip/duplicate a neighbour. */
	private recentDetails(taskId: string, kind: "assistant_message" | "tool_activity", limit: number, before?: number) {
		const prefix = (kind === "tool_activity" ? "task-tool:" : "task-message:") + taskId + ":";
		const rows: { first: number; last: number }[] = [];
		for (const row of this.events.scanRows({key: "task:" + taskId, kinds: [kind], reverse: true, toSeq: before === undefined ? undefined : before - 1})) {
			const key = row.keys.find(item => item.startsWith(prefix));
			if (!key) continue;
			const first = this.events.scanRows({key, kinds: [kind]}).next().value;
			if (first?.seq !== row.seq) continue;
			const last = this.events.scanRows({key, kinds: [kind], reverse: true}).next().value;
			if (!last) throw new TaskError("TASK_DETAIL_MISSING", "任务记录已更改");
			rows.push({first: first.seq, last: last.seq});
			if (rows.length > limit) break;
		}
		const page = rows.slice(0, limit).reverse();
		return { events: page.map(row => this.original(row.last)), before: rows.length > limit ? page[0].first : undefined };
	}

	view(task: Task, now = Date.now(), beforeMessageSeq?: number) {
		const page = this.recentDetails(task.id, "assistant_message", 32, beforeMessageSeq);
		const transcript = page.events.map(event => event.data.message as AssistantMessageView);
		const draft = this.drafts.get(task.id);
		if (draft && beforeMessageSeq === undefined) {
			const prior = transcript.findIndex(item => item.id === draft.id);
			if (prior >= 0) transcript[prior] = draft; else transcript.push(draft);
		}
		return { ...taskView(task, now), toolCalls: this.recentDetails(task.id, "tool_activity", 20).events.map(event => this.displayTool(task, event.data.call as ToolCall)),
			assistantMessages: transcript.map(message => this.displayMessage(task, message, message === draft)),
			olderMessagesBefore: page.before };
	}

	private displayMessage(task: Task, message: AssistantMessageView, live: boolean) {
		const toolCalls = message.blocks.flatMap(block => {
			const call = block.type === "tool" && this.tool(task.id, block.toolCallId);
			return call ? [call] : [];
		});
		return { ...message, blocks: message.blocks.map(block => ({...block})), toolCalls,
			attachments: [...new Map(toolCalls.flatMap(call => call.attachments ?? []).map(ref => [ref.id, ref])).values()],
			streaming: live && message.streaming && !task.ended && !task.runs.find(run => run.id === message.runId)?.endedAt };
	}

	/** Backwards-compatible explicit full transcript; normal view() loads just the current page. */
	assistantMessages(taskId: string): AssistantMessageView[] {
		const task = this.require(taskId);
		const messages = this.detailRows(taskId, "assistant_message", false).map(seq => this.original(seq).data.message as AssistantMessageView);
		const draft = this.drafts.get(taskId);
		if (draft) { const prior = messages.findIndex(m => m.id === draft.id); if (prior < 0) messages.push(draft); else messages[prior] = draft; }
		return messages.map(message => this.displayMessage(task, message, message === draft));
	}

	lastMessageSequence(taskId: string, runId: string): number {
		const prefix = "task-message:" + taskId + ":" + runId + ":assistant:";
		let max = 0;
		for (const row of this.events.scanRows({key: "task:" + taskId, kinds: ["assistant_message"]})) {
			const key = row.keys.find(item => item.startsWith(prefix));
			if (key) max = Math.max(max, Number(key.slice(prefix.length)) || 0);
		}
		return max;
	}

	recordAssistant(taskId: string, message: AssistantMessageView, persist: boolean): void {
		const task = this.require(taskId);
		if (persist) {
			this.events.append("assistant_message", { taskId, message });
			if (this.drafts.get(taskId)?.id === message.id) this.drafts.delete(taskId);
		} else this.drafts.set(taskId, structuredClone(message));
		this.onChange(task, "assistant_message");
	}

	private displayTool(task: Task, call: ToolCall): ToolCall {
		return { ...call, status: call.status === "running" && (task.ended || task.runs.find(run => run.id === call.runId)?.endedAt || task.runs.every(run => run.endedAt)) ? "interrupted" : call.status };
	}

	tool(taskId: string, id: string): ToolCall | undefined {
		const task = this.require(taskId);
		for (const event of this.events.scan({key: "task-tool:" + taskId + ":" + id, kinds: ["tool_activity"], reverse: true}))
			return this.displayTool(task, event.data.call as ToolCall);
		return undefined;
	}

	/** Recover attachment owners even when the producing tool is no longer hot. */
	attachedTools(taskId: string): ToolCall[] { return this.keyedTools(taskId, "task-tools-attached:" + taskId).filter(call => call.attachments?.length); }

	unclosedTools(taskId: string, runId: string): ToolCall[] {
		return this.keyedTools(taskId, "task-tools-running:" + taskId + ":" + runId).filter(call => call.runId === runId && call.endedAt === undefined && (call.status === "running" || call.status === "interrupted"));
	}

	/** Recovery needs only owner IDs, not the old call input/output or attachment metadata. */
	attachedToolRefIds(taskId: string): string[] {
		const ids = new Set<string>();
		for (const item of this.keyedToolRows(taskId, "task-tools-attached:" + taskId))
			for (const key of item.keys) if (key.startsWith("resource-ref:")) ids.add(key.slice("resource-ref:".length));
		return [...ids];
	}

	private keyedTools(taskId: string, key: string): ToolCall[] {
		const task = this.require(taskId);
		return Array.from(this.keyedToolRows(taskId, key), row => this.displayTool(task, this.original(row.seq).data.call as ToolCall));
	}

	private *keyedToolRows(taskId: string, key: string) {
		const candidates = new Set<string>(), prefix = "task-tool:" + taskId + ":";
		for (const row of this.events.scanRows({key, kinds: ["tool_activity"]})) {
			const logicalKey = row.keys.find(item => item.startsWith(prefix));
			if (logicalKey) candidates.add(logicalKey);
		}
		for (const logicalKey of candidates) {
			const item = this.events.scanRows({key: logicalKey, kinds: ["tool_activity"], reverse: true}).next().value;
			if (item?.keys.includes(key)) yield item;
		}
	}

	toolPage(taskId: string, offset: number, limit: number) {
		const task = this.require(taskId), seqs = this.detailRows(taskId, "tool_activity", true);
		return { offset, total: seqs.length, nextOffset: offset + limit < seqs.length ? offset + limit : null,
			items: seqs.slice(offset, offset + limit).map(seq => this.displayTool(task, this.original(seq).data.call as ToolCall)) };
	}

	timeline(taskId: string): ToolCall[] { return this.toolPage(taskId, 0, Number.MAX_SAFE_INTEGER).items.reverse(); }

	captureToolEvidence(result: unknown): ToolCall["evidence"] { return captureToolEvidence(this.events, result); }

	recordTool(taskId: string, call: ToolCall): void {
		const task = this.require(taskId);
		this.events.append("tool_activity", { taskId, call });
		this.onChange(task, "tool_activity");
	}

	accessPage(taskId: string, offset: number, limit: number) {
		const seqs = this.detailRows(taskId, "access_recorded", false);
		return { offset, total: seqs.length, nextOffset: offset + limit < seqs.length ? offset + limit : null,
			items: seqs.slice(offset, offset + limit).map(seq => this.original(seq).data.access as TaskAccess) };
	}

	*createdFiles(taskId: string): Iterable<string> {
		this.require(taskId);
		for (const event of this.events.scan({key: "task-access-created:" + taskId, kinds: ["access_recorded"]})) {
			const access = event.data.access as TaskAccess;
			if (access.kind === "fs_write" && access.created) yield access.target;
		}
	}

	access(taskId: string): TaskAccess[] { return this.accessPage(taskId, 0, Number.MAX_SAFE_INTEGER).items; }

	recordAccess(taskId: string, access: TaskAccess): void {
		const task = this.require(taskId);
		const key = "task-access:" + taskId + ":" + accessKey(access);
		if (!this.events.scanRows({key, kinds: ["access_recorded"]}).next().done) return;
		this.events.append("access_recorded", { taskId, access });
		// access_recorded is already durable and replay reconstructs changedFiles from it.
		// Do not write an ever-growing full task for every file in a recursive deletion.
		if ((access.kind === "fs_write" || access.kind === "fs_delete") && access.coverage !== "command_scope") {
			const files = task.changedFiles ??= [];
			const known = this.changedFileSets.get(taskId) ?? new Set(files);
			if (!known.has(access.target)) { files.push(access.target); known.add(access.target); }
			this.changedFileSets.set(taskId, known);
		}
		task.updatedAt = access.at;
		this.onChange(task, "access_recorded");
	}

	warnOverlaps(taskId: string, phase: "update" | "resume" | "start"): ScopeWarning[] {
		const warnings = this.overlapWarnings(this.require(taskId));
		for (const warning of warnings) this.events.append("task_scope_overlap", { taskId, ...warning, phase });
		return warnings;
	}

	create(input: CreateTaskInput): { task: Task; warnings: ScopeWarning[] } {
		for (const id of input.dependsOn) this.assertNotDeleting(id);
		const now = Date.now();
		const id = `T-${this.nextTask++}`;
		const outputDir = taskOutputDir(typeof this.workspaceDir === "function" ? this.workspaceDir() : this.workspaceDir, id, input.title);
		const task: Task = {
			id,
			schedule: input.schedule,
			dispatchKey: input.dispatchKey,
			roleId: input.roleId,
			title: input.title,
			quotes: input.quotes,
			context: input.context && structuredClone(input.context),
			note: input.note,
			cwd: input.cwd,
			scope: input.scope,
			mode: input.mode,
			outputDir,
			dependsOn: input.dependsOn,
			createdAt: now,
			updatedAt: now,
			approval: input.autoApprove
				? { state: "approved", by: "auto", at: now, basis: ["auto"] }
				: { state: "pending" },
			runs: [],
			inputs: [],
			usage: { inputTokens: 0, outputTokens: 0, toolCalls: 0 },
		};
		this.tasks.set(id, task);
		this.events.append("task_created", { task, scope: input.scope });
		this.onChange(task, "task_created");
		if (input.autoApprove) this.events.append("task_approved", { task, by: "auto" });
		const warnings = this.overlapWarnings(task);
		for (const warning of warnings) {
			this.events.append("task_scope_overlap", { taskId: id, withTaskId: warning.withTaskId, paths: warning.paths });
		}
		return { task, warnings };
	}

	approve(taskId: string, by: "button" | "main", basis: string[]): Task {
		const task = this.require(taskId);
		if (task.ended) throw new TaskError("ALREADY_ENDED", "任务已结束");
		if (task.approval.state !== "pending") return this.snapshot(task);
		this.audit?.append("approve", { taskId, actor: by, basis });
		task.approval = { state: "approved", by, basis, at: Date.now() };
		this.commit(task, "task_approved", { by, basis });
		return this.snapshot(task);
	}

	cancel(taskId: string, by: "main" | "system", reason?: string): Task {
		const task = this.require(taskId);
		if (task.ended) return this.snapshot(task);
		this.audit?.append("cancel", { taskId, actor: by, basis: [], reason });
		task.approval = { ...task.approval, state: "cancelled" };
		this.end(task, "cancelled", by, reason);
		return this.snapshot(task);
	}

	update(taskId: string, patch: Partial<Pick<Task, "title" | "note" | "context" | "cwd" | "mode" | "scope" | "dependsOn">>): Task {
		for (const id of patch.dependsOn ?? []) this.assertNotDeleting(id);
		const task = this.require(taskId);
		if (task.ended) throw new TaskError("ALREADY_ENDED", "任务已结束");
		if (task.runs.length > 0) throw new TaskError("ALREADY_STARTED", "任务已开始，请用 task_steer");
		Object.assign(task, structuredClone(patch));
		this.commit(task, "task_updated", { changed: Object.keys(patch) });
		return this.snapshot(task);
	}

	/** Resume an ended/interrupted task; the current global approval mode applies again. */
	resume(taskId: string, input: { note?: string; quotes?: Quote[]; context?: Task["context"]; mode?: TaskMode; scope?: string[]; autoApprove?: boolean }): Task {
		this.assertNotDeleting(taskId);
		const task = this.require(taskId);
		const last = task.runs.at(-1);
		if (last?.endedAt !== undefined) {
			const unknown = this.operations.reconcile(task);
			if (unknown.length) throw new TaskError("RESULT_UNKNOWN", verificationSummary(unknown) + "。核实后如需新的操作，请用新的明确授权创建任务。");
		}
		if (!task.ended && last?.endReason !== "interrupted" && last?.lastReport?.state !== "blocked") throw new TaskError("NOT_ENDED", "任务尚未结束，请用 task_steer");
		if (last && !last.endedAt) this.endRun(task, last, "blocked");
		task.ended = undefined;
		task.archivedAt = undefined;
		this.archiveAttention(task, "run_ended");
		if (input.mode) task.mode = input.mode;
		if (input.scope) task.scope = input.scope;
		if (input.context !== undefined) task.context = structuredClone(input.context);
		task.approval = input.autoApprove
			? { state: "approved", by: "auto", basis: (input.quotes ?? []).map((quote) => quote.messageId), at: Date.now() }
			: { state: "pending" };
		this.addInput(task, "resume", { note: input.note, quotes: input.quotes });
		return this.snapshot(task);
	}

	steer(taskId: string, quotes: Quote[], body?: string, note?: string): Task {
		const task = this.require(taskId);
		if (task.archivedAt !== undefined) throw new TaskError("TASK_ARCHIVED", "任务已归档，请用 task_resume 续接");
		if (task.ended) throw new TaskError("ALREADY_ENDED", "任务已结束，请用 task_resume");
		const lastRun = task.runs.at(-1);
		if (lastRun?.endedAt !== undefined && ["interrupted", "blocked"].includes(taskView(task).status)) throw new TaskError("RUN_ENDED", "本轮执行已停止，请用 task_resume 续接");
		this.addInput(task, "steer", { quotes, body, note });
		return this.snapshot(task);
	}

	/** System nudge when a worker ends a turn without reporting (docs 01 §2.3). */
	nudge(taskId: string, body: string): TaskInput | null {
		const task = this.tasks.get(taskId);
		if (!task || task.ended) return null;
		return this.addInput(task, "nudge", { body });
	}

	recordService(service: ServiceRecord, kind: "service_started" | "service_updated" | "service_exited" | "service_stopped"): void {
		const task = this.require(service.taskId);
		const services = [...(task.services ?? [])];
		const index = services.findIndex(item => item.id === service.id);
		if (index < 0) services.push(structuredClone(service)); else services[index] = structuredClone(service);
		const updatedAt = Date.now();
		this.events.append(kind, { task: { ...task, services, updatedAt }, serviceId: service.id, runId: service.runId });
		task.services = services; task.updatedAt = updatedAt;
		this.onChange(task, kind);
	}

	recordJob(job: JobRecord, kind: "job_started" | "job_backgrounded" | "job_exited"): void {
		const task = this.require(job.taskId);
		const jobs = [...(task.jobs ?? [])];
		const index = jobs.findIndex(item => item.id === job.id);
		if (index < 0) jobs.push(structuredClone(job)); else jobs[index] = structuredClone(job);
		const updatedAt = Date.now();
		this.events.append(kind, { task: { ...task, jobs, updatedAt }, jobId: job.id, runId: job.runId });
		task.jobs = jobs; task.updatedAt = updatedAt;
		if (kind === "job_exited") this.operations.settleJob(task, job.id);
		this.onChange(task, kind);
	}

	jobDone(job: JobRecord, body: string): TaskInput | null {
		const task = this.tasks.get(job.taskId);
		if (!task || task.ended || !task.runs.some(run => run.id === job.runId && !run.endedAt)) return null;
		if (task.inputs.some(input => input.kind === "job_done" && input.jobId === job.id)) return null;
		const input: TaskInput = { id: `I-${task.inputs.length + 1}`, kind: "job_done", jobId: job.id, body, at: Date.now() };
		const inputs = [...task.inputs, input];
		this.events.append("task_input", { task: { ...task, inputs, updatedAt: input.at }, inputId: input.id, kind: "job_done" });
		task.inputs = inputs; task.updatedAt = input.at;
		this.onChange(task, "task_input");
		return input;
	}

	recordRead(taskId: string, inputId: string): void {
		const task = this.tasks.get(taskId);
		const input = task?.inputs.find((item) => item.id === inputId);
		if (!task || !input || input.readAt) return;
		input.readAt = Date.now();
		this.commit(task, "input_read", { inputId });
	}

	markDelivered(taskId: string, inputId: string): void {
		const task = this.tasks.get(taskId);
		const input = task?.inputs.find((item) => item.id === inputId);
		if (!task || !input) return;
		input.deliveredAt = Date.now();
		this.commit(task, "input_delivered", { inputId });
	}

	escalateAttention(taskId: string, questionId: string): void {
		const task = this.require(taskId);
		const attention = this.pendingAttention(task, questionId);
		if (attention.escalatedAt !== undefined) return;
		attention.escalatedAt = Date.now();
		this.commit(task, "attention_escalated", { questionId });
	}

	/** Only questions actually delivered in the settled main turn are eligible. */
	fallbackQuestions(ids: string[]): void {
		for (const task of this.tasks.values()) {
			const attention = task.attention;
			if (!attention || !ids.includes(attention.id) || task.ended || attention.answer || attention.closed || attention.escalatedAt !== undefined) continue;
			if (!task.runs.some((run) => run.id === attention.runId && !run.endedAt)) continue;
			this.escalateAttention(task.id, attention.id);
		}
	}

	answerAttention(taskId: string, questionId: string, text: string, by: "main" | "user", basis: string[]): Task {
		const task = this.require(taskId);
		const attention = this.pendingAttention(task, questionId);
		if (by === "user" && attention.escalatedAt === undefined)
			throw new TaskError("ANSWER_INVALID", "只能回答已转交给用户的问题");
		if (by === "main" && basis.length === 0) throw new TaskError("QUOTES_REQUIRED", "代答必须引用用户原话");
		this.audit?.append("answer", { taskId, questionId, actor: by, basis, text });
		attention.answer = { by, basis: [...basis], text, at: Date.now() };
		this.archiveAttention(task);
		this.addInput(task, "answer", { body: text, questionId });
		this.commit(task, "attention_answered", { questionId });
		return this.snapshot(task);
	}

	private pendingAttention(task: Task, questionId: string): TaskAttention {
		const attention = task.attention;
		if (task.ended || !attention || attention.id !== questionId || attention.answer || attention.closed ||
			!task.runs.some((run) => run.id === attention.runId && !run.endedAt))
			throw new TaskError("QUESTION_STALE", "问题已被回答、替换或失效");
		return attention;
	}

	private archiveAttention(task: Task, reason?: NonNullable<TaskAttention["closed"]>["reason"]): void {
		if (!task.attention) return;
		if (reason && !task.attention.answer) task.attention.closed = { reason, at: Date.now() };
		(task.attentionHistory ??= []).push(structuredClone(task.attention));
		task.attention = undefined;
	}

	startRun(taskId: string, trigger: TaskRun["trigger"], model: string): TaskRun {
		const task = this.require(taskId);
		if (task.runs.length) {
			const uncertain = this.operations.reconcile(task);
			if (uncertain.length) throw new TaskError("RESULT_UNKNOWN", verificationSummary(uncertain));
		}
		const run: TaskRun = {
			id: `${task.id}-R${task.runs.length + 1}`,
			n: task.runs.length + 1,
			trigger,
			model,
			startedAt: Date.now(),
		};
		task.runs.push(run);
		task.queue = undefined;
		this.commit(task, "run_started", { runId: run.id, n: run.n, trigger });
		return run;
	}

	setRunModel(taskId: string, runId: string, model: string): void {
		const task = this.require(taskId);
		const run = task.runs.find((item) => item.id === runId);
		if (!run) throw new TaskError("RUN_NOT_FOUND", "运行不存在");
		run.model = model;
		this.commit(task, "task_updated", { runId, model });
	}

	/** Record a worker report. Terminal states end the task immediately (docs 01 §4.5). */
	report(
		taskId: string,
		runId: string,
		state: ReportState,
		summary: string,
		question?: string | null,
		options?: string[],
		attachments?: ResourceRef[],
	): { task: Task; attention?: TaskAttention; attentionOpened: boolean; ended: boolean } {
		if (summary.length > 6000 || (question?.length ?? 0) > 2000 ||
			(options !== undefined && (options.length < 2 || options.length > 4 || options.some(option => option.length > 40)))) {
			throw new TaskError("REPORT_TOO_LARGE", "summary 最多 6000 字符，question 最多 2000 字符，options 为 2–4 项且每项最多 40 字符。将详细日志或材料写入产出文件，在汇报中给出路径。");
		}
		const task = this.require(taskId);
		const run = task.runs.find((item) => item.id === runId);
		if (!run) throw new TaskError("RUN_NOT_FOUND", "运行不存在");
		if (task.ended || run.endedAt) throw new TaskError("ALREADY_ENDED", "任务或运行已结束，不能再汇报");
		run.lastReport = { state, summary, at: Date.now(), ...(attachments?.length ? { attachments: structuredClone(attachments) } : {}) };
		let attention: TaskAttention | undefined;
		let attentionOpened = false;
		if (state === "progress" || state === "blocked") {
			if (question === null) this.archiveAttention(task, "cleared");
			if (question?.trim()) {
				const previous = task.attention ?? task.attentionHistory?.findLast((item) => item.answer && item.runId === runId && item.question === question &&
					(options === undefined || JSON.stringify(item.options) === JSON.stringify(options)));
				const same = previous?.runId === runId && previous.question === question &&
					(options === undefined || JSON.stringify(previous.options) === JSON.stringify(options));
				if (same) attention = previous;
				else {
					this.archiveAttention(task, "replaced");
					attention = {
						id: `Q-${this.nextAttention++}`,
						question,
						options: options ? [...options] : undefined,
						runId,
						askedAt: Date.now(),
					};
					task.attention = attention;
					attentionOpened = true;
				}
			}
		}
		this.commit(task, "task_report", { runId, state, summary, question, attentionId: attention?.id, attentionOpened });
		if (attentionOpened) this.events.append("attention_opened", { task, attention });
		if (state === "ready" || state === "failed" || state === "dropped") {
			this.archiveAttention(task, "task_ended");
			this.endRun(task, run, state);
			this.end(task, state === "ready" ? "done" : state, "worker", summary);
		}
		return { task: this.snapshot(task), attention, attentionOpened, ended: Boolean(task.ended) };
	}

	endRunInterrupted(taskId: string, reason: "interrupted" | "stalled" | "cancelled"): void {
		const task = this.tasks.get(taskId);
		const run = task?.runs.find((item) => !item.endedAt);
		if (!task || !run) return;
		this.endRun(task, run, reason);
	}

	/** Stop only this run. The task stays open, so its schedule cannot dispatch another occurrence. */
	pauseForVerification(task: Task, run: TaskRun, reason: string): void {
		if (task.ended || run.endedAt !== undefined) return;
		run.lastReport = { state: "blocked", at: Date.now(), summary: reason };
		run.recoveryFence = true;
		this.endRun(task, run, "interrupted");
		this.onChange(task, "run_ended");
	}

	/** Never wake an inactivity-paused task with a lost receipt. */
	recoverWorker(task: Task, run: TaskRun): void {
		const unresolved = this.operations.reconcile(task);
		if (unresolved.length) this.pauseForVerification(task, run, verificationSummary(unresolved));
		else if (run.inactivityPausedAt === undefined) this.endRunInterrupted(task.id, "interrupted");
	}

	setInactivityPause(taskId: string, at: number | undefined): void {
		const task = this.require(taskId);
		const run = task.runs.find(item => !item.endedAt);
		if (!run || task.ended || run.inactivityPausedAt === at) return;
		run.inactivityPausedAt = at;
		if (at !== undefined) run.recoveryFence = true;
		this.commit(task, "task_updated", { runId: run.id, inactivityPausedAt: at });
	}

	recordStallRetry(taskId: string, runId: string): boolean {
		const task = this.require(taskId); const run = task.runs.find(item => item.id === runId);
		if (!run || task.ended || run.endedAt || run.stallRetries) return false;
		run.stallRetries = 1; this.commit(task, "run_stall_retry", { runId }); return true;
	}

	failStalled(taskId: string, runId: string, summary: string): void {
		const task = this.require(taskId); const run = task.runs.find(item => item.id === runId);
		if (!run || task.ended || run.endedAt) return;
		run.lastReport = { state: "failed", summary, at: Date.now() };
		this.commit(task, "task_report", { runId, state: "failed", summary, source: "watchdog" });
		this.endRun(task, run, "stalled"); this.end(task, "failed", "system", summary);
	}

	cancelRunning(taskId: string, by: "main" | "system", authorization: { actor: "main" | "user" | "system"; basis: string[] } = { actor: by, basis: [] }): Task {
		const task = this.require(taskId);
		if (task.ended) return this.snapshot(task);
		this.audit?.append("cancel", { taskId, actor: authorization.actor, basis: authorization.basis });
		this.archiveAttention(task, "task_ended");
		const run = task.runs.find((item) => !item.endedAt);
		if (run) this.endRun(task, run, "cancelled");
		this.end(task, "cancelled", by);
		return this.snapshot(task);
	}

	setQueue(taskId: string, reason: QueueReason | null, holder?: string): void {
		const task = this.tasks.get(taskId);
		if (!task || task.ended) return;
		if (!reason) {
			if (!task.queue) return;
			task.queue = undefined;
			this.commit(task, "task_dequeued", {});
			return;
		}
		if (task.queue?.reason === reason && task.queue.holder === holder) return;
		task.queue = { reason, holder };
		this.commit(task, "task_queued", { reason, holder });
	}

	recordChangedFiles(taskId: string, files: string[]): void {
		const task = this.tasks.get(taskId);
		if (!task || files.length === 0) return;
		const merged = this.changedFileSets.get(taskId) ?? new Set(task.changedFiles ?? []);
		const added = [...new Set(files)].filter(file => !merged.has(file));
		if (!added.length) return;
		const updatedAt = Date.now();
		this.events.append("task_files_changed", { taskId, files: added, updatedAt });
		for (const file of added) merged.add(file);
		this.changedFileSets.set(taskId, merged);
		task.changedFiles = [...merged];
		task.updatedAt = updatedAt;
		this.onChange(task, "task_files_changed");
	}

	recordUsage(taskId: string, usage: TaskUsage): void {
		const task = this.tasks.get(taskId);
		if (!task) return;
		task.usage.inputTokens += usage.inputTokens;
		task.usage.outputTokens += usage.outputTokens;
		task.usage.toolCalls += usage.toolCalls;
		for (const key of ["cacheReadTokens", "cacheWriteTokens", "costUsd"] as const) {
			if (usage[key] !== undefined) task.usage[key] = (task.usage[key] ?? 0) + usage[key];
		}
		if (usage.costIncomplete) task.usage.costIncomplete = true;
		// The final reply/tool often arrives after task_ended: persist and publish every delta.
		this.commit(task, "usage_updated");
	}

	/** Find tasks whose declared scope overlaps another running task. */
	overlapWarnings(task: Task, running = this.runningTasks()): ScopeWarning[] {
		if (task.scope.length === 0) return [];
		const warnings: ScopeWarning[] = [];
		for (const other of running) {
			if (other.id === task.id) continue;
			const paths = overlappingPaths(task.scope, other.scope);
			if (paths.length > 0) warnings.push({ withTaskId: other.id, paths });
		}
		return warnings;
	}

	private runningTasks(): Task[] {
		return [...this.tasks.values()].filter((task) => !task.ended && task.runs.some((run) => !run.endedAt));
	}

	private addInput(
		task: Task,
		kind: TaskInputKind,
		payload: { note?: string; body?: string; quotes?: Quote[]; attachments?: ResourceRef[]; questionId?: string; jobId?: string },
	): TaskInput {
		const input: TaskInput = {
			id: `I-${task.inputs.length + 1}`,
			kind,
			quotes: payload.quotes,
			attachments: payload.attachments,
			note: payload.note,
			body: payload.body,
			questionId: payload.questionId,
			jobId: payload.jobId,
			at: Date.now(),
		};
		task.inputs.push(input);
		this.commit(task, "task_input", { inputId: input.id, kind });
		return input;
	}

	private endRun(task: Task, run: TaskRun, reason: NonNullable<TaskRun["endReason"]>): void {
		if (task.attention?.runId === run.id) this.archiveAttention(task, "run_ended");
		run.endedAt = Date.now();
		run.endReason = reason;
		this.events.append("run_ended", { task, runId: run.id, endReason: reason });
	}

	private end(task: Task, outcome: TaskOutcome, by: "worker" | "main" | "system", reason?: string): void {
		this.archiveAttention(task, "task_ended");
		task.ended = { at: Date.now(), outcome, by, reason };
		task.queue = undefined;
		this.events.append("task_ended", { task, outcome, by, changedFiles: task.changedFiles ?? [] });
		this.onChange(task, "task_ended");
	}

	private commit(task: Task, kind: EventKind, data: Record<string, unknown> = {}): void {
		task.updatedAt = Date.now();
		this.events.append(kind, { task, ...data });
		this.onChange(task, kind);
	}

	private snapshot(task: Task): Task {
		return task;
	}

	private require(taskId: string): Task {
		const task = this.tasks.get(taskId);
		if (!task) throw new TaskError("TASK_NOT_FOUND", "任务不存在");
		return task;
	}

	private replay(records: Iterable<LoggedEvent>): void {
		const changedFiles = new Map<string, Set<string>>();
		const updated = new Map<string, number>();
		for (const event of records) {
			if (event.kind === "task_deleted" && typeof event.data.taskId === "string") {
				this.erase(event.data.taskId);
				const numeric = Number(event.data.taskId.slice(2));
				if (Number.isFinite(numeric)) this.nextTask = Math.max(this.nextTask, numeric + 1);
				if (typeof event.data.nextAttention === "number") this.nextAttention = Math.max(this.nextAttention, event.data.nextAttention);
				if (typeof event.data.jobSequence === "number") this.deletedJobSequence = Math.max(this.deletedJobSequence, event.data.jobSequence);
				if (typeof event.data.serviceSequence === "number") this.deletedServiceSequence = Math.max(this.deletedServiceSequence, event.data.serviceSequence);
				continue;
			}
			const taskId = typeof event.data.taskId === "string" ? event.data.taskId : (event.data.task as Task | undefined)?.id;
			if (taskId && this.deleted.has(taskId)) continue;
			if (event.kind === "worker_operation" && taskId && event.data.op) {
				this.operations.restore(taskId, event.data.op as WorkerOperation); continue;
			}
			if (event.kind === "task_files_changed" && taskId && Array.isArray(event.data.files)) {
				const files = changedFiles.get(taskId) ?? new Set<string>();
				for (const file of event.data.files) if (typeof file === "string") files.add(file);
				changedFiles.set(taskId, files);
				updated.set(taskId, Number(event.data.updatedAt) || event.at);
			}
			if (event.kind === "access_recorded" && typeof event.data.taskId === "string" && event.data.access) {
				const access = event.data.access as TaskAccess;
				updated.set(event.data.taskId, access.at);
				if ((access.kind === "fs_write" || access.kind === "fs_delete") && access.coverage !== "command_scope") {
					const files = changedFiles.get(event.data.taskId) ?? new Set<string>();
					files.add(access.target);
					changedFiles.set(event.data.taskId, files);
				}
				continue;
			}
			const candidate = event.data.task as Task | undefined;
			if (!candidate || typeof candidate.id !== "string" || !Array.isArray(candidate.runs)) continue;
			this.tasks.set(candidate.id, structuredClone(candidate));
			updated.set(candidate.id, candidate.updatedAt);
			const numeric = Number(candidate.id.slice(2));
			if (Number.isFinite(numeric)) this.nextTask = Math.max(this.nextTask, numeric + 1);
			for (const attention of [...(candidate.attentionHistory ?? []), ...(candidate.attention ? [candidate.attention] : [])]) {
				const n = Number(attention.id.slice(2));
				if (Number.isFinite(n)) this.nextAttention = Math.max(this.nextAttention, n + 1);
			}
		}
		for (const [taskId, files] of changedFiles) {
			const task = this.tasks.get(taskId);
			if (task) task.changedFiles = [...new Set([...(task.changedFiles ?? []), ...files])];
		}
		for (const [taskId, at] of updated) {
			const task = this.tasks.get(taskId);
			if (task) task.updatedAt = at;
		}
	}
}

export class TaskError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

function accessKey(access: TaskAccess): string {
	return JSON.stringify([access.toolCallId, access.kind, access.target, access.requestIndex]);
}

/** Normalize a path for display and comparison (04 §2.4). No realpath here: it may not exist yet. */
export function normalizePath(input: string, base: string): string {
	const absolute = isAbsolute(input) ? resolve(input) : resolve(base, input);
	return absolute.replace(/\//g, sep);
}

/** Segment-prefix overlap on lower-cased paths. */
export function pathsOverlap(a: string, b: string): boolean {
	const left = a.toLowerCase().replace(/[\\/]+$/, "");
	const right = b.toLowerCase().replace(/[\\/]+$/, "");
	return left === right || left.startsWith(`${right}${sep}`) || right.startsWith(`${left}${sep}`);
}

function overlappingPaths(left: string[], right: string[]): string[] {
	const hits: string[] = [];
	for (const a of left) {
		for (const b of right) if (pathsOverlap(a, b)) hits.push(a);
	}
	return [...new Set(hits)];
}

/** Resolve the declared scope entries against the task cwd. */
export function resolveScope(scope: string[] | undefined, cwd: string): string[] {
	return (scope ?? []).map((entry) => normalizePath(entry, cwd)).filter((entry) => entry.length > 0);
}

/** Output dir under the default workspace: outputs/<taskId>-<slug>/. */
export function taskOutputDir(workspaceDir: string, taskId: string, title: string): string {
	const slug =
		basename(title)
			.replace(/[^\p{L}\p{N}]+/gu, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 24) || "task";
	return resolve(workspaceDir, "outputs", `${taskId}-${slug}`);
}

export function ensureDir(dir: string): void {
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}
