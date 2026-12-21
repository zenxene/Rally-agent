// Append-only event log: the single source of truth for the supervisor (docs 04 section 1 / 6).
// One writer (the main process) assigns a monotonic seq before every append; renderers only read.

import { appendFileSync, closeSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { assertArchiveUnchanged, chatId, describeArchive, type Archive, type EventRow, indexRaw, INITIAL_HASH, loadSeal, mayHaveKey, relayMembership,
	readArchiveRows, readIndexedEvent, rowFor, sealArchive } from "./event-archive.ts";

/** Event kinds the supervisor can append (docs 01 §7). Payloads stay loose; task snapshots ride along. */
export type EventKind =
	| "inactivity_changed"
	| "schedule_changed"
	| "chat_message"
	| "chat_queue_paused"
	| "chat_reset"
	| "router_handoff"
	| "router_usage"
	| "chat_compacted"
	| "segment_rotated"
	| "process_stopped"
	| "approval_mode"
	| "model_select"
	| "task_created"
	| "task_approved"
	| "task_updated"
	| "task_archived"
	| "task_deleted"
	| "task_scope_overlap"
	| "task_queued"
	| "task_dequeued"
	| "run_started"
	| "run_ended"
	| "run_stall_retry"
	| "worker_operation"
	| "task_input"
	| "input_delivered"
	| "input_read"
	| "task_report"
	| "task_ended"
	| "task_files_changed"
	| "attention_opened"
	| "attention_escalated"
	| "attention_answered"
	| "gate_requested"
	| "gate_escalated"
	| "gate_decided"
	| "gate_timeout"
	| "external_action"
	| "relay_enqueued"
	| "relay_delivered"
	| "relay_started"
	| "relay_checkpoint"
	| "relay_failed"
	| "relay_discarded"
	| "notice_enqueued"
	| "capacity"
	| "waiting"
	| "stop"
	| "job_started"
	| "job_backgrounded"
	| "job_exited"
	| "service_started"
	| "service_updated"
	| "service_exited"
	| "service_stopped"
	| "access_recorded"
	| "audit_appended"
	| "memory_changed"
	| "coach_run"
	| "idea_raised"
	| "user_seen"
	| "usage_updated"
	| "tool_activity"
	| "assistant_message";

/** A persisted event. `data` stays loosely typed until the task schema lands in M1-B. */
export interface LoggedEvent {
	seq: number;
	at: number;
	kind: EventKind;
	data: Record<string, unknown>;
}

export interface EventScan {
	kinds?: readonly EventKind[];
	/** Exclusive lower bound; inclusive upper bound. */
	afterSeq?: number;
	toSeq?: number;
	reverse?: boolean;
	key?: string;
	sinceAt?: number;
	untilAt?: number;
}
const HOT_ROWS = 1024;
const HOT_BYTES = 2 * 1024 * 1024;

export class EventLog {
	private seq = 0;
	private file: string;
	private bytes = 0;
	private segment = 1;
	private readonly firstFile: string;
	private readonly prefix: string;
	private readonly maxSegmentBytes: number;
	private poisoned = false;
	private closed = false;
	private readonly beforeWrite?: () => void;
	private readonly archives: Archive[] = [];
	private cached?: { archive: Archive; rows: EventRow[] };
	private active: EventRow[] = [];
	private activeFirst = 1;
	private activePrevious = INITIAL_HASH;
	private readonly hot = new Map<number, { event: LoggedEvent; bytes: number }>();
	private hotBytes = 0;
	private readonly pending = new Set<number>();
	private readonly relays = new Set<string>();
	private maxRelay = 0;
	private maxChat = 0;
	private readonly listeners = new Set<() => void>();
	/** Recovery diagnostics: raw malformed/torn bytes are never discarded. */
	readonly warnings: string[] = [];
	/** Diagnostics only: an unmodified sealed source is not scanned to start this process. */
	readonly recovery = { sourceSegmentsScanned: 0, indexedArchives: 0 };

	constructor(file: string, maxSegmentBytes = 20 * 1024 * 1024, beforeWrite?: () => void) {
		if (!Number.isSafeInteger(maxSegmentBytes) || maxSegmentBytes < 1) throw new Error("EVENT_SEGMENT_SIZE_INVALID");
		this.beforeWrite = beforeWrite;
		this.assertWritable();
		this.file = file; this.firstFile = file; this.maxSegmentBytes = maxSegmentBytes;
		this.prefix = basename(file).replace(/(?:-0001)?\.jsonl$/, "");
		mkdirSync(dirname(file), { recursive: true });
		this.load();
	}

	/** Synchronous append gives each record one global sequence, including across sealed files. */
	append(kind: EventKind, data: Record<string, unknown>): LoggedEvent {
		this.assertWritable();
		if (this.bytes > 0 && (!existsSync(this.file) || statSync(this.file).size !== this.bytes)) throw Error("EVENT_LOG_CHANGED: 当前事件文件被删除或改动");
		const event: LoggedEvent = { seq: this.seq + 1, at: Date.now(), kind, data: structuredClone(data) };
		const content = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
		if (this.bytes > 0 && (this.bytes + content.length > this.maxSegmentBytes || this.active.length >= 20_000)) this.rotate();
		const fd = openSync(this.file, existsSync(this.file) ? "r+" : "wx+", 0o600);
		try {
			if (fstatSync(fd).size !== this.bytes) throw Error("EVENT_LOG_CHANGED: 事件文件已被其他写者改动");
			try {
				let written = 0;
				while (written < content.length) {
					const count = writeSync(fd, content, written, content.length - written, this.bytes + written);
					if (!count) throw Error("EVENT_WRITE_INCOMPLETE");
					written += count;
				}
			} catch (error) {
				try { ftruncateSync(fd, this.bytes); } catch { this.poisoned = true; }
				throw error;
			}
		} finally { closeSync(fd); }
		const row = rowFor(event, this.bytes, content.length - 1, this.active.at(-1)?.hash ?? this.activePrevious);
		this.active.push(row);
		this.indexRow(row);
		this.bytes += content.length;
		this.seq = event.seq;
		this.remember(event, row.bytes);
		for (const listener of this.listeners) {
			try { listener(); } catch (error) { console.error("Event observer failed", error); }
		}
		return event;
	}

	/** Explicit compatibility/full export paths. Online readers should page/iterate scan(). */
	all(): readonly LoggedEvent[] { return [...this.scan()]; }
	ofKind(kind: EventKind): readonly LoggedEvent[] { return [...this.scan({ kinds: [kind] })]; }
	after(seq: number): readonly LoggedEvent[] { return [...this.scan({ afterSeq: seq })]; }
	latest(kind: EventKind): LoggedEvent | undefined { for (const event of this.scan({kinds:[kind],reverse:true})) return event; }
	at(seq: number): LoggedEvent | undefined { for (const event of this.scan({afterSeq:seq - 1, toSeq:seq})) return event; }

	private *selected(options: EventScan, acceptsChat?: (min:number,max:number) => boolean) {
		const { afterSeq = 0, toSeq = this.seq, reverse = false, key, sinceAt = -Infinity, untilAt = Infinity } = options;
		const kinds = options.kinds ? new Set(options.kinds) : undefined;
		const newest = Math.min(toSeq, this.seq);
		const keyChat = key && /^chat:\d+$/.test(key) ? Number(key.slice(5)) : undefined;
		if (newest <= afterSeq) return;
		const count = this.archives.length;
		for (let n = reverse ? count : 0; n >= 0 && n <= count; n += reverse ? -1 : 1) {
			const archive = n === count ? undefined : this.archives[n];
			const start = archive?.header.first ?? this.activeFirst;
			const size = archive?.header.count ?? this.active.length;
			const file = archive?.file ?? this.file, previous = archive?.header.previous ?? this.activePrevious;
			const first = Math.max(0, afterSeq + 1 - start);
			const last = Math.min(size - 1, newest - start);
			if (last < first || archive && (archive.header.maxAt < sinceAt || archive.header.minAt > untilAt || kinds && !archive.header.kinds.some(kind => kinds.has(kind)) ||
				keyChat !== undefined && (keyChat < archive.header.minChat || keyChat > archive.header.maxChat) ||
				key && !mayHaveKey(archive,key) || acceptsChat && !acceptsChat(archive.header.minChat,archive.header.maxChat))) continue;
			const rows = archive ? this.rows(archive) : this.active;
			for (let i = reverse ? last : first; i >= first && i <= last; i += reverse ? -1 : 1) {
				const row = rows[i];
				if (row.at < sinceAt || row.at > untilAt || (kinds && !kinds.has(row.kind)) || (key && !row.keys?.includes(key))) continue;
				yield { row, seq: start + i, file, previous: i ? rows[i - 1].hash : previous };
			}
		}
	}
	*scanRows(options: EventScan = {}): IterableIterator<{ seq: number; kind: EventKind; keys: readonly string[] }> {
		for (const { row, seq } of this.selected(options)) yield { seq, kind: row.kind, keys: row.keys ? [...row.keys] : [] };
	}
	*scan(options: EventScan = {}): IterableIterator<LoggedEvent> {
		let fd: number | undefined, opened: string | undefined;
		try {
			for (const { row, seq, file, previous } of this.selected(options)) {
				const hot = this.hot.get(seq);
				if (hot) { yield structuredClone(hot.event); continue; }
				if (opened !== file || fd === undefined) {
					if (fd !== undefined) closeSync(fd);
					fd = undefined; fd = openSync(file, "r"); opened = file;
				}
				yield readIndexedEvent(fd, row, seq, previous);
			}
		} finally { if (fd !== undefined) closeSync(fd); }
	}

	lastChatId(toSeq = this.seq): number {
		if (toSeq >= this.seq) return this.maxChat;
		let max = 0, floor = 0;
		for (const { header } of this.archives) {
			const end = header.first + header.count - 1;
			if (end > toSeq) break;
			max = Math.max(max, header.maxChat); floor = end;
		}
		for (const { row } of this.selected({kinds:["chat_message"], afterSeq: floor, toSeq})) max = Math.max(max, chatId(row) ?? 0);
		return max;
	}

	*chatIds({ min = 1, max = this.maxChat, reverse = false, role, since, until, toSeq, limit, afterSeq }: {
		min?: number; max?: number; reverse?: boolean; role?: string; since?: number; until?: number; toSeq?: number; limit?: number; afterSeq?: number;
	} = {}): IterableIterator<number> {
		const ids = new Set<number>();
		if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) return;
		let boundary: number | undefined;
		const intersects = (lo:number, hi:number) => lo <= max && hi >= min &&
			(boundary === undefined || (reverse ? hi > boundary : lo < boundary));
		for (const { row } of this.selected({ kinds:["chat_message"], key: role && "chat:role:" + role, toSeq, reverse, afterSeq },intersects)) {
			const n = chatId(row);
			if (n === undefined || n < min || n > max || since !== undefined && (row.chatAt ?? 0) < since ||
				until !== undefined && (row.chatAt ?? 0) > until || (boundary !== undefined && (reverse ? n <= boundary : n >= boundary))) continue;
			ids.add(n);
			if (limit && ids.size >= limit) {
				if (ids.size > limit) ids.delete(boundary!);
				boundary = reverse ? Math.min(...ids) : Math.max(...ids);
			}
		}
		yield* [...ids].sort((a,b) => reverse ? b-a : a-b);
	}
	*relayPendingIds(): IterableIterator<string> { yield* this.relays; }
	lastRelayId(): number { return this.maxRelay; }
	*chatPendingIds(toSeq = this.seq): IterableIterator<number> {
		if (toSeq >= this.seq) { yield* this.pending; return; }
		const pending = new Set<number>();
		let floor = 0;
		for (const archive of this.archives) {
			const {header} = archive;
			const end = header.first + header.count - 1;
			if (end > toSeq) break;
			let delta = loadSeal(archive.file,header.first,header.previous)?.header.chatPending;
			if (!delta) {
				const rows=this.rows(archive);
				delta=describeArchive(archive.file,header.first,header.previous,rows,header.warnings).header.chatPending;
			}
			for(const [id, state] of delta) { if(state) pending.add(id); else pending.delete(id); }
			floor = end;
		}
		for(const {row} of this.selected({kinds:["chat_message"],afterSeq:floor,toSeq})) {
			const id = chatId(row);
			if (id !== undefined) {
				if (row.keys?.includes("chat:pending")) pending.add(id); else pending.delete(id);
			}
		}
		yield* pending;
	}
	activeFile(): string { return this.file; }
	lastSeq(): number { return this.seq; }
	prefixHash(seq: number): string | undefined {
		if (seq === 0) return INITIAL_HASH;
		if (!Number.isSafeInteger(seq) || seq < 0 || seq > this.seq) return undefined;
		if (seq >= this.activeFirst) return this.active[seq - this.activeFirst]?.hash;
		for (const archive of this.archives) {
			const end = archive.header.first + archive.header.count - 1;
			if (seq > end) continue;
			assertArchiveUnchanged(archive);
			return seq === end ? archive.header.end : this.rows(archive)[seq - archive.header.first]?.hash;
		}
		return undefined;
	}
	onAppend(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
	assertWritable(): void {
		if (this.closed) throw Error("EVENT_LOG_CLOSED: 状态写入已关闭");
		if (this.poisoned) throw Error("EVENT_LOG_RECOVERY_REQUIRED: 写入回滚失败，请重启后检查事件流");
		this.beforeWrite?.();
	}
	close(): void { this.closed = true; this.listeners.clear(); }
	private segmentFile(n: number): string {
		return n === 1 ? this.firstFile : join(dirname(this.firstFile), `${this.prefix}-${String(n).padStart(4,"0")}.jsonl`);
	}

	private indexRow(row: EventRow) {
		const result=relayMembership(row);
		if(result) {
			const [id,pending]=result;
			this.maxRelay=Math.max(this.maxRelay,Number(id.slice(2))||0);
			if(pending) this.relays.add(id); else this.relays.delete(id);
		}
		const id = chatId(row);
		if (id === undefined) return;
		this.maxChat = Math.max(this.maxChat, id);
		if (row.keys?.includes("chat:pending")) this.pending.add(id); else this.pending.delete(id);
	}
	private remember(event: LoggedEvent, bytes: number) {
		if (bytes > HOT_BYTES) return;
		this.hot.set(event.seq,{event: structuredClone(event), bytes}); this.hotBytes += bytes;
		while (this.hot.size > HOT_ROWS || this.hotBytes > HOT_BYTES) {
			const first = this.hot.keys().next().value!;
			this.hotBytes -= this.hot.get(first)!.bytes; this.hot.delete(first);
		}
	}
	private rows(archive: Archive): EventRow[] {
		assertArchiveUnchanged(archive);
		if (this.cached?.archive === archive) return this.cached.rows;
		let rows: EventRow[];
		try { rows = readArchiveRows(archive); }
		catch {
			const raw = indexRaw(archive.file, archive.header.first, archive.header.previous);
			const rebuilt = describeArchive(archive.file, archive.header.first, archive.header.previous, raw.rows, raw.warnings);
			const {chatPending: _chat,relayPending: _relay,...current}=rebuilt.header;
			const {chatPending: _oldChat,relayPending: _oldRelay,...saved}=archive.header;
			if (JSON.stringify(current) !== JSON.stringify(saved)) throw Error("EVENT_ARCHIVE_REBUILD_MISMATCH");
			this.saveSeal(rebuilt, raw.rows); rows = raw.rows;
		}
		this.cached = { archive, rows };
		return rows;
	}
	private saveSeal(archive: Archive, rows: EventRow[]): void {
		try { sealArchive(archive, rows, () => this.assertWritable()); }
		catch { /* Optional cache; source sequence and bytes remain authoritative. */ }
	}
	private acceptArchive(archive: Archive): void {
		const h = archive.header;
		// Keep only segment summaries in memory. Per-row offsets and historical queue
		// transitions stay on disk; only the projection of currently pending IDs remains hot.
		this.archives.push({file:archive.file,header:{...h,chatPending:[],relayPending:[]}});
		for (const [id, pending] of h.chatPending) { if (pending) this.pending.add(id); else this.pending.delete(id); }
		this.maxChat = Math.max(this.maxChat, h.maxChat);
		this.maxRelay = Math.max(this.maxRelay, h.maxRelay);
		for(const [id,state] of h.relayPending) { if(state) this.relays.add(id); else this.relays.delete(id); }
		this.seq = h.first + h.count - 1;
		this.activeFirst = this.seq + 1;
		this.activePrevious = h.end;
	}
	private rotate(): void {
		const next = this.segmentFile(this.segment + 1);
		// A sidecar published before a crash is harmless; the newest segment is always read from raw.
		// Exclusive creation of the next source file is the sole, recoverable seal boundary.
		const archive = describeArchive(this.file, this.activeFirst, this.activePrevious, this.active,
			this.warnings.filter(warning => warning.startsWith(this.file + ":")));
		this.saveSeal(archive,this.active);
		const fd = openSync(next,"wx",0o600); closeSync(fd);
		this.acceptArchive(archive);
		this.active = [];
		this.file = next; this.segment++; this.bytes = 0;
	}

	private load(): void {
		const segments = readdirSync(dirname(this.firstFile)).flatMap(name => {
			if (name === basename(this.firstFile)) return [1];
			if (!name.startsWith(`${this.prefix}-`) || !name.endsWith(".jsonl")) return [];
			const number = name.slice(this.prefix.length + 1,-6);
			if (!/^\d{4,}$/.test(number)) return [];
			const n = Number(number);
			if (!Number.isSafeInteger(n) || n < 2 || basename(this.segmentFile(n)) !== name) throw Error("EVENT_SEGMENT_INVALID: " + name);
			return [n];
		}).sort((a,b)=>a-b);
		for (let index = 0; index < segments.length; index++) {
			const n = segments[index], last = index + 1 === segments.length;
			if (n !== index + 1) throw Error("EVENT_SEGMENT_MISSING: " + this.segmentFile(index + 1));
			const file = this.segmentFile(n);
			if (!last) {
				const seal = loadSeal(file, this.activeFirst, this.activePrevious);
				if (seal) {
					this.recovery.indexedArchives++;
					this.acceptArchive(seal); this.warnings.push(...seal.header.warnings); continue;
				}
			}
			this.recovery.sourceSegmentsScanned++;
			const raw = indexRaw(file, this.activeFirst, this.activePrevious, last ? (event, bytes) => this.remember(event, bytes) : undefined);
			this.warnings.push(...raw.warnings);
			if (!last) {
				const archive = describeArchive(file, this.activeFirst,this.activePrevious,raw.rows,raw.warnings);
				this.saveSeal(archive,raw.rows); this.acceptArchive(archive); continue;
			}
			this.active = raw.rows; this.file = file; this.segment = n;
			this.seq = this.activeFirst + raw.rows.length - 1;
			for (const row of raw.rows) this.indexRow(row);
			// Existing incomplete raw bytes remain intact. Only the active append target can be repaired.
			this.bytes = raw.bytes;
			if (raw.bytes && !raw.finalNewline) {
				appendFileSync(file, "\n", "utf8");
				this.bytes++;
			}
		}
	}
}
