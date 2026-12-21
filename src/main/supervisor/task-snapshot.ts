import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { atomicWrite } from "../memory-store.ts";
import type { EventLog, LoggedEvent } from "./event-log.ts";

interface SnapshotPayload {version: 1 | 2; snapshotSeq: number; prefixHash: string; records: LoggedEvent[]}
interface SnapshotFile extends SnapshotPayload { checksum: string }

/** Derived task control state only. Raw assistant/tool/access transcripts live in the event log. */
export class TaskSnapshot {
	readonly loadedSeq: number;
	warning?: string;
	private readonly records = new Map<string, LoggedEvent>();
	private readonly changes = new Map<string, { files: Set<string>; seq: number; at: number }>();
	private appliedSeq = 0;
	private savedSeq = 0;
	private queued = false;
	private disposed = false;
	private upgrading = false;
	private readonly timer: NodeJS.Timeout;
	private readonly unsubscribe: () => void;

	private readonly file: string;
	private readonly events: EventLog;
	private readonly warn?: (message: string) => void;
	constructor(file: string, events: EventLog, warn?: (message: string) => void) {
		this.file=file; this.events=events; this.warn=warn;
		this.restore(); this.loadedSeq = this.savedSeq;
		this.unsubscribe = events.onAppend(() => {
			if (events.lastSeq() - this.savedSeq < 200 || this.queued || this.disposed) return;
			this.queued = true;
			queueMicrotask(() => { this.queued = false; if (!this.disposed) this.flush(); });
		});
		this.timer = setInterval(() => this.flush(), 30_000); this.timer.unref();
	}

	/** Compatibility materializer for callers explicitly requesting all recovered task records. */
	replay(): readonly LoggedEvent[] { return [...this.recover()]; }
	*recover(): IterableIterator<LoggedEvent> {
		// Bring a cold/legacy checkpoint into the same bounded projection before task
		// recovery. It needs no second historical read on the next checkpoint flush.
		this.applyTail();
		for(const record of this.projection()) yield structuredClone(record);
	}

	flush(): boolean {
		if (this.disposed) return false;
		if (!this.upgrading && this.events.lastSeq() === this.savedSeq) return true;
		try {
			this.events.assertWritable();
			this.applyTail();
			const payload: SnapshotPayload = {version:2,snapshotSeq:this.appliedSeq,prefixHash:this.events.prefixHash(this.appliedSeq)!,
				records:this.projection()};
			atomicWrite(this.file, JSON.stringify({...payload,checksum:checksum(payload)}) + "\n", () => this.events.assertWritable());
			this.savedSeq = this.appliedSeq; this.upgrading = false; this.warning = undefined; return true;
		} catch(error) { this.report(`任务快照保存失败，事件日志仍为恢复依据：${String(error)}`); return false; }
	}

	dispose(save = true): void {
		if (this.disposed) return;
		this.unsubscribe(); clearInterval(this.timer);
		try { if (save) this.flush(); } finally { this.disposed = true; }
	}

	private applyTail(): void {
		for (const event of this.events.scan({afterSeq:this.appliedSeq})) {
			this.apply(event);
			this.appliedSeq = event.seq;
		}
	}
	private projection(): LoggedEvent[] {
		const records = [...this.records.values()];
		for (const [taskId, state] of this.changes) records.push({seq:state.seq, at:state.at,kind:"task_files_changed",
			data:{taskId,updatedAt:state.at,files:[...state.files]}});
		return records.sort((a,b)=>a.seq-b.seq);
	}
	private apply(event: LoggedEvent): void {
		const {kind,data,seq,at} = event;
		const task = data.task as {id?:string;runs?:unknown[]} | undefined;
		const id = typeof data.taskId === "string" ? data.taskId : task?.id;
		if (!id) return;
		const key = JSON.stringify(["task",id]);
		if (this.records.get(key)?.kind === "task_deleted") return;
		if(kind === "task_deleted") {
			this.changes.delete(id);
			for(const [opKey,record] of this.records) if(record.kind === "worker_operation" && record.data.taskId === id) this.records.delete(opKey);
			this.records.set(key,event);
		} else if(kind === "task_files_changed" && Array.isArray(data.files) || kind === "access_recorded" && data.access) {
			const state = this.changes.get(id) ?? {files:new Set<string>(),seq,at};
			state.seq = seq;
			if(kind === "task_files_changed") {
				state.at = Number(data.updatedAt) || at;
				for(const path of data.files as unknown[]) if(typeof path === "string") state.files.add(path);
			} else {
				const a = data.access as {kind?:string;coverage?:string;target?:string;at:number};
				state.at = a.at;
				if ((a.kind === "fs_write" || a.kind === "fs_delete") && a.coverage !== "command_scope" && typeof a.target === "string") state.files.add(a.target);
			}
			this.changes.set(id,state);
		} else if (kind === "worker_operation" && data.op) {
			const op = data.op as {runId:string;id:string};
			this.records.set(JSON.stringify(["op",id,op.runId,op.id]),event);
		} else if (task?.id && Array.isArray(task.runs)) this.records.set(key,event);
	}

	private restore(): void {
		if (!existsSync(this.file)) return;
		try {
			const saved = JSON.parse(readFileSync(this.file,"utf8")) as SnapshotFile;
			const {version,snapshotSeq,prefixHash,records} = saved;
			if (![1,2].includes(version) || !Number.isSafeInteger(snapshotSeq) || snapshotSeq < 0 || snapshotSeq > this.events.lastSeq() ||
				prefixHash !== this.events.prefixHash(snapshotSeq) || !Array.isArray(records) ||
				saved.checksum !== checksum({version,snapshotSeq,prefixHash,records})) throw Error("version, sequence, history or checksum mismatch");
			let previous = 0;
			for(const r of records) {
				if(!r || !Number.isSafeInteger(r.seq) || r.seq <= previous || r.seq>snapshotSeq || !r.data)
					throw Error("invalid projection record");
				this.apply(r); previous = r.seq;
			}
			this.appliedSeq = this.savedSeq = snapshotSeq;
			this.upgrading = version < 2;
		} catch(error) {
			this.records.clear(); this.changes.clear();
			this.report(`任务快照不可用，已回退完整事件重放：${String(error)}`);
		}
	}
	private report(message:string): void {
		if(this.warning===message) return;
		this.warning=message; this.warn?.(message);
	}
}
function checksum(payload:SnapshotPayload):string {return createHash("sha256").update(JSON.stringify(payload)).digest("hex");}
