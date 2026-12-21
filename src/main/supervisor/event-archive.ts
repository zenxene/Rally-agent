// Closed JSONL segments remain authoritative; sidecars are disposable lookup/checkpoint caches.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { EventKind, LoggedEvent } from "./event-log.ts";

export const INITIAL_HASH = digest("");
export interface EventRow {
	offset: number;
	bytes: number;
	kind: EventKind;
	at: number;
	chatAt?: number;
	hash: string;
	keys?: string[];
}
interface ArchiveHeader {
	version: 6;
	fingerprint: string;
	previous: string;
	end: string;
	first: number;
	count: number;
	kinds: EventKind[];
	warnings: string[];
	maxChat: number;
	minChat: number;
	keyMask: string;
	relayPending: [string, boolean][];
	maxRelay: number;
	chatPending: [number,boolean][];
	minAt: number;
	maxAt: number;
	rowsDigest: string;
}
export interface Archive {
	file: string;
	header: ArchiveHeader;
}
export function digest(text: string): string { return createHash("sha256").update(text).digest("hex"); }
export function eventHash(previous: string, event: LoggedEvent): string { return digest(previous + JSON.stringify(event)); }

function fingerprint(file: string): string {
	const s = statSync(file, { bigint: true });
	if (!s.isFile()) throw Error("EVENT_SEGMENT_NOT_FILE: " + file);
	return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}
function metadataFile(archive: string): string { return archive + ".index"; }
export function loadSeal(file: string, first: number, previous: string): Archive | undefined {
	const fd = (() => { try { return openSync(metadataFile(file), "r"); } catch { return undefined; } })();
	if (fd === undefined) return undefined;
	try {
		const chunks: Buffer[] = [];
		for (let offset = 0; offset < 8 * 1024 * 1024;) {
			const buf = Buffer.allocUnsafe(4096);
			const n = readSync(fd, buf, 0, buf.length, offset);
			if (!n) return undefined;
			const line = buf.subarray(0, n);
			const end = line.indexOf(10);
			chunks.push(end >= 0 ? line.subarray(0, end) : line);
			offset += n;
			if (end < 0) continue;
			const envelope = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { header: ArchiveHeader; checksum: string };
			const h = envelope.header;
			if (envelope.checksum !== digest(JSON.stringify(h)) || h.version !== 6 || h.first !== first ||
				h.previous !== previous || !Number.isSafeInteger(h.count) || h.count < 0 || !validHash(h.end) ||
				!validHash(h.rowsDigest) || h.fingerprint !== fingerprint(file) || !Array.isArray(h.kinds) ||
				!Number.isSafeInteger(h.maxChat) || !Number.isSafeInteger(h.minChat) || !Array.isArray(h.relayPending) ||
				typeof h.keyMask !== "string" || !Number.isSafeInteger(h.maxRelay) || !Array.isArray(h.warnings) || !Array.isArray(h.chatPending) ||
				!Number.isFinite(h.minAt) || !Number.isFinite(h.maxAt)) return undefined;
			return { file, header: h };
		}
	} catch { /* Rebuild from immutable source. */ } finally { closeSync(fd); }
	return undefined;
}
function validHash(value: unknown): value is string { return typeof value === "string" && /^[0-9a-f]{64}$/.test(value); }

export function describeArchive(file: string, first: number, previous: string, rows: readonly EventRow[], warnings: readonly string[]): Archive {
	const chatPending = new Map<number,boolean>(), relayPending = new Map<string,boolean>();
	const keyCount = rows.reduce((n,row)=>n + (row.keys?.length ?? 0),0);
	const mask = Buffer.alloc(Math.max(32,Math.min(keyCount * 2,8 * 1024)));
	let minAt = Number.MAX_VALUE, maxAt = -Number.MAX_VALUE, maxChat = 0, minChat = Number.MAX_SAFE_INTEGER, maxRelay = 0;
	for (const row of rows) {
		minAt = Math.min(minAt, row.at); maxAt = Math.max(maxAt, row.at);
		for (const key of row.keys ?? []) markKey(mask,key);
		const relay = relayMembership(row);
		if (relay) { relayPending.set(relay[0],relay[1]); maxRelay=Math.max(maxRelay,Number(relay[0].slice(2))||0); }
		const n = chatId(row);
		if (n === undefined) continue;
		maxChat = Math.max(maxChat, n); minChat = Math.min(minChat,n);
		chatPending.set(n, !!row.keys?.includes("chat:pending"));
	}
	const header: ArchiveHeader = { version: 6, fingerprint: fingerprint(file), previous, first, count: rows.length,
		end: rows.at(-1)?.hash ?? previous, kinds: [...new Set(rows.map(row => row.kind))], warnings: [...warnings],
		maxChat, minChat, keyMask: mask.toString("base64"), maxRelay, relayPending:[...relayPending], chatPending: [...chatPending], minAt, maxAt, rowsDigest: digest(JSON.stringify(rows)) };
	return { file, header };
}
export function sealArchive(archive: Archive, rows: readonly EventRow[], assertWriter: () => void): void {
	const { file, header } = archive;
	const tmp = metadataFile(file) + "." + randomUUID() + ".tmp";
	let fd: number | undefined;
	try {
		fd = openSync(tmp, "wx", 0o600);
		writeFileSync(fd, JSON.stringify({ header, checksum: digest(JSON.stringify(header)) }) + "\n" + JSON.stringify(rows), "utf8");
		fsyncSync(fd); closeSync(fd); fd = undefined;
		assertWriter();
		if (fingerprint(file) !== header.fingerprint) throw Error("EVENT_ARCHIVE_CHANGED");
		renameSync(tmp, metadataFile(file));
	} finally {
		if (fd !== undefined) closeSync(fd);
		try { unlinkSync(tmp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
}
export function readArchiveRows(archive: Archive): EventRow[] {
	assertArchiveUnchanged(archive);
	const raw = readFileSync(metadataFile(archive.file), "utf8");
	const rows = raw.slice(raw.indexOf("\n") + 1);
	if (digest(rows) !== archive.header.rowsDigest) throw Error("EVENT_ARCHIVE_INDEX_MISMATCH");
	const result = JSON.parse(rows) as EventRow[];
	if (!Array.isArray(result) || result.length !== archive.header.count) throw Error("EVENT_ARCHIVE_INDEX_INVALID");
	return result;
}
export function assertArchiveUnchanged(archive: Archive): void {
	if (fingerprint(archive.file) !== archive.header.fingerprint) throw Error("EVENT_ARCHIVE_CHANGED: " + archive.file);
}
export function chatId(row: EventRow): number | undefined {
	const key = row.kind === "chat_message" && row.keys?.find(k => /^chat:\d+$/.test(k));
	return key ? Number(key.slice(5)) : undefined;
}
/** Bloom membership: false positives are possible; a negative avoids opening a cold sidecar. */
function keyBits(mask: Buffer, key: string): [number,number] {
	let a = 2166136261, b = 5381;
	for (let i=0;i<key.length;i++) {
		const c=key.charCodeAt(i); a=Math.imul(a^c,16777619); b=(Math.imul(b,33)^c);
	}
	return [(a>>>0) % (mask.length*8),(b>>>0) % (mask.length*8)];
}
function markKey(mask: Buffer,key:string): void {
	for(const i of keyBits(mask,key)) mask[i>>>3] |= 1<<(i&7);
}
export function mayHaveKey(archive: Archive,key:string): boolean {
	const mask=Buffer.from(archive.header.keyMask,"base64");
	return !mask.length || keyBits(mask,key).every(i=>!!(mask[i>>>3] & (1<<(i&7))));
}
export function relayMembership(row: EventRow): [string,boolean] | undefined {
	if (!["relay_enqueued","notice_enqueued","relay_delivered","relay_discarded"].includes(row.kind)) return undefined;
	const id=row.keys?.find(key=>key.startsWith("relay:R-"))?.slice(6);
	return id ? [id,row.kind === "relay_enqueued" || row.kind === "notice_enqueued"] : undefined;
}
export function rowFor(event: LoggedEvent, offset: number, bytes: number, previous: string): EventRow {
	const d = event.data, keys = new Set<string>();
	const add = (prefix: string, id: unknown) => { if (typeof id === "string" && id) keys.add(prefix + id); };
	if(event.kind === "coach_run") add("coach:",d.kind);
	if (event.kind === "schedule_changed") {
		const schedule = d.schedule as {id?:string} | undefined;
		add("schedule:",d.deleted ? d.id : schedule?.id);
		if(d.deleted) keys.add("schedule:deleted");
	}
	const relaySources=(d.item as {sources?:unknown[]} | undefined)?.sources;
	if (Array.isArray(relaySources)) for (const source of relaySources) add("relay-source:",source);
	add("task:", d.taskId); add("task:", (d.task as {id?:string} | undefined)?.id);
	const taskId = typeof d.taskId === "string" ? d.taskId : undefined;
	const call = d.call as {id?:string; attachments?:{id?:string}[];runId?:string;status?:string;endedAt?:number} | undefined;
	add("tool:", call?.id);
	if (taskId && call?.id && event.kind === "tool_activity") {
		add("task-tool:" + taskId + ":",call.id);
		if (Array.isArray(call.attachments) && call.attachments.length) {
			add("task-tools-attached:",taskId);
			for(const ref of call.attachments) add("resource-ref:",ref?.id);
		}
		if(call.endedAt === undefined && ["running","interrupted"].includes(call.status ?? "") && call.runId) add("task-tools-running:" + taskId + ":",call.runId);
	}
	const detail = d.message as {id?:string} | undefined;
	if (taskId && event.kind === "assistant_message") add("task-message:" + taskId + ":",detail?.id);
	if (taskId && event.kind === "audit_appended" && typeof d.runId === "string" && typeof d.toolCallId === "string")
		add(`op-proof:${taskId}:${d.runId}:`,d.toolCallId);
	const access = d.access as {runId?:string;toolCallId?:string;kind?:string;target?:string;requestIndex?:number;created?:boolean} | undefined;
	if (taskId && access && event.kind === "access_recorded") {
		add("task-access:" + taskId + ":",JSON.stringify([access.toolCallId,access.kind,access.target,access.requestIndex]));
		if(access.kind === "fs_write" && access.created) add("task-access-created:",taskId);
		const prefix = access.runId && access.runId + ":";
		if (prefix && access.toolCallId?.startsWith(prefix)) add(`op-proof:${taskId}:${prefix}`,access.toolCallId.slice(prefix.length));
	}

	add("relay:", d.relayId);
	if (Array.isArray(d.relayIds)) for (const id of d.relayIds) add("relay:", id);
	if (event.kind === "chat_message") {
		if (Number.isSafeInteger(Number(d.n)) && Number(d.n) > 0) add("chat:", String(Number(d.n)));
		if (d.role === "user" || d.role === "assistant" || d.role === "system") add("chat:role:", d.role);
		add("submission:", d.submissionId);
		const source = d.source as {platform?:string; appId?:string; chatId?:string; messageId?:string} | undefined;
		if (source?.platform && source.appId && source.chatId && source.messageId)
			add("im:", JSON.stringify([source.platform, source.appId, source.chatId, source.messageId]));
		const delivery = d.delivery as {status?: string; reply?:{status?:string}} | undefined;
		if ((delivery?.status && !["done","cancelled"].includes(delivery.status)) ||
			(delivery?.reply?.status && !["sent","cancelled"].includes(delivery.reply.status))) keys.add("chat:pending");
		const calls = (Array.isArray(d.toolCalls) ? d.toolCalls : []) as {id?:string; attachments?:{id?:string}[]}[];
		for (const call of calls) add("tool:", call?.id);
		if (Array.isArray(d.attachments)) for(const ref of d.attachments) add("resource-ref:",ref?.id);
		for(const call of calls) if(Array.isArray(call?.attachments)) for(const ref of call.attachments) add("resource-ref:",ref?.id);
		if([...keys].some(key=>key.startsWith("resource-ref:"))) keys.add("chat:resources");
	}
	if (["task_report","task_queued","task_approved","gate_requested","gate_timeout","gate_decided","attention_opened","attention_answered","task_ended","run_ended"].includes(event.kind))
		keys.add("relay:source-candidate");
	return { offset, bytes, kind: event.kind, at: event.at, ...(event.kind === "chat_message" && {chatAt: Number(d.at ?? event.at)}), hash: eventHash(previous, event), ...(keys.size && { keys: [...keys] }) };
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
function parse(line: Buffer): unknown { return JSON.parse(utf8.decode(line)); }

function validEvent(value: unknown): value is LoggedEvent {
	if (!value || typeof value !== "object") return false;
	const event = value as Partial<LoggedEvent>;
	return Number.isSafeInteger(event.seq) && event.seq! > 0 && typeof event.at === "number" && Number.isFinite(event.at) &&
		typeof event.kind === "string" && !!event.kind && !!event.data && typeof event.data === "object" && !Array.isArray(event.data);
}

/** Bootstrap/rebuild read in chunks; only the largest individual record can exceed the buffer. */
export function indexRaw(file: string, first: number, previous: string, retain?: (event: LoggedEvent, size: number) => void) {
	const rows: EventRow[] = [], warnings: string[] = [];
	const fd = openSync(file, "r");
	const chunk = Buffer.allocUnsafe(64 * 1024);
	let fragments: Buffer[] = [], offset = 0, start = 0, line = 0, finalNewline = true;
	const finishLine = (part: Buffer, end: number) => {
		line++;
		const bytes = fragments.length ? Buffer.concat([...fragments, part]) : part;
		fragments = [];
		const at = start; start = end;
		if (!bytes.length || !bytes.some(b => b > 32)) return;
		let content: unknown;
		try { content = parse(bytes); }
		catch {
			// Legacy recovery already allowed a torn write to be separated by a newline.
			// Preserve those raw bytes. A skipped committed record forces sequence failure.
			warnings.push(`${file}:${line}: skipped malformed event record`);
			return;
		}
		if (!validEvent(content)) throw Error(`EVENT_RECORD_INVALID: ${file}:${line}`);
		const expected = first + rows.length;
		if (content.seq !== expected) throw Error(`EVENT_SEQUENCE_INVALID: ${file}:${line}, expected ${expected}, got ${content.seq}`);
		const row = rowFor(content, at, bytes.length, rows.at(-1)?.hash ?? previous);
		rows.push(row); retain?.(content, bytes.length);
	};
	try {
		for (;;) {
			const n = readSync(fd, chunk, 0, chunk.length, offset);
			if (!n) break;
			const data = chunk.subarray(0, n);
			finalNewline = data[n - 1] === 10;
			let begin = 0;
			for (let end = data.indexOf(10, begin); end >= 0; end = data.indexOf(10, begin)) {
				finishLine(data.subarray(begin, end), offset + end + 1); begin = end + 1;
			}
			if (begin < n) fragments.push(Buffer.from(data.subarray(begin)));
			offset += n;
		}
		if (!finalNewline) finishLine(Buffer.alloc(0), offset);
	} finally { closeSync(fd); }
	return { rows, warnings, bytes: offset, finalNewline };
}

export function readIndexedEvent(fd: number, row: EventRow, seq: number, previous: string): LoggedEvent {
	const content = Buffer.allocUnsafe(row.bytes);
	for (let offset = 0; offset < content.length;) {
		const n = readSync(fd, content, offset, content.length - offset, row.offset + offset);
		if (!n) throw Error("EVENT_ARCHIVE_SHORT_READ");
		offset += n;
	}
	const event = parse(content);
	if (!validEvent(event) || event.seq !== seq || event.kind !== row.kind || eventHash(previous, event) !== row.hash)
		throw Error("EVENT_ARCHIVE_RECORD_MISMATCH");
	return event;
}
