import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { lstatSync, readFileSync } from "node:fs";
import { Type, type Static } from "typebox";
import type { ContinuitySnapshot, ToolDefinition } from "@rally/coding-agent";
import type { ChatDelivery } from "../../shared/ipc.ts";
import type { Task } from "../../shared/task.ts";
import { toolResultText, type ToolCall } from "../../shared/tools.ts";
import type { EventLog, LoggedEvent } from "./event-log.ts";
import { clipText, saveDetails } from "./payload-budget.ts";
import type { TaskStore } from "./task-store.ts";

const PAGE_BYTES = 8 * 1024;
const SOURCE_BYTES = 1024 * 1024;
const REF = /^(chat|tool|task):([1-9]\d*):(\d+):([a-f0-9]{64})$/;
type Kind = "chat" | "tool" | "task";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const pointer = (kind: Kind, seq: number, index: number, source: object) =>
	`${kind}:${seq}:${index}:${hash(JSON.stringify(source))}`;
function directory(events: EventLog) {
	return join(dirname(events.activeFile()), "tool-records");
}

function chat(event: LoggedEvent) {
	const { n, role, text, attachments, delivery, relayId } = event.data;
	if (
		event.kind !== "chat_message" ||
		relayId ||
		!Number.isSafeInteger(n) ||
		(role !== "user" && role !== "assistant") ||
		typeof text !== "string"
	)
		return;
	return {
		id: `#${n}`,
		role,
		text,
		attachments: Array.isArray(attachments)
			? attachments.map((item) => ({ id: item.id, name: item.name, mime: item.mime, size: item.size }))
			: [],
		status: (delivery as ChatDelivery | undefined)?.status,
		at: event.at,
	};
}
function modelVisible(status: ChatDelivery["status"] | undefined) {
	return status === undefined || status === "done" || status === "processing" || status === "interrupted";
}
function taskSource(task: Task) {
	return {
		id: task.id,
		title: task.title,
		mode: task.mode,
		scope: task.scope,
		quotes: task.quotes,
		note: task.note,
		inputs: task.inputs.filter(
			(input) => input.kind === "steer" || input.kind === "answer" || input.kind === "resume",
		),
		reports: task.runs.flatMap((run) => (run.lastReport ? [{ runId: run.id, report: run.lastReport }] : [])),
		ended: task.ended,
		updatedAt: task.updatedAt,
	};
}
function taskRecords(source: ReturnType<typeof taskSource>) {
	return [source, ...source.quotes, ...source.inputs.flatMap((input) => [input, ...(input.quotes ?? [])])];
}

function taskEvidenceRefs(frozen: { event: LoggedEvent; source: ReturnType<typeof taskSource> } | undefined) {
	if (!frozen) return (_item: object) => undefined;
	const lookup = new Map(
		taskRecords(frozen.source)
			.slice(1)
			.map((entry, i) => [JSON.stringify(entry), pointer("task", frozen.event.seq, i + 1, entry)]),
	);
	return (item: object) => lookup.get(JSON.stringify(item));
}

function originalTask(event: LoggedEvent): Task | undefined {
	return event.kind.startsWith("task_") &&
		event.data.task &&
		typeof event.data.task === "object" &&
		"quotes" in event.data.task
		? (event.data.task as Task)
		: undefined;
}
function toolSource(call: ToolCall, taskId?: string) {
	// Never use tool arguments as proof of an action or of user authorization.
	return {
		id: call.id,
		taskId,
		runId: call.runId,
		name: call.name,
		status: call.status,
		output: call.output,
		evidence: call.evidence,
		attachments: call.attachments,
	};
}

/** The stored output is exactly the already-sanitized, model-facing text, not upstream stdout/audio/images. */
export function captureToolEvidence(events: EventLog, result: unknown): ToolCall["evidence"] {
	const text = toolResultText(result);
	if (!text) return { coverage: "unavailable" };
	if (Buffer.byteLength(text) > SOURCE_BYTES) return { coverage: "partial" };
	const details = (result as { details?: { truncated?: boolean; truncation?: { truncated?: boolean } } } | undefined)
		?.details;
	const previewOnly =
		details?.truncated === true ||
		details?.truncation?.truncated === true ||
		/…（显示已截断）…|truncated output|omitted to fit|Incomplete preview|exceeds the tool budget/i.test(text);
	if (text.length <= 8000) return { coverage: previewOnly ? "partial" : "retained" };
	try {
		const { sha256 } = saveDetails(directory(events), text, "txt");
		return { coverage: previewOnly ? "partial" : "retained", sha256 };
	} catch {
		return { coverage: "partial" };
	}
}

/** IDs are stable across rotations; exact lookups do not hydrate whole conversation history. */
function chatById(events: EventLog, messageId: string, reverse = true, afterSeq = 0) {
	return firstMatching(
		events.scan({ kinds: ["chat_message"], key: `chat:${messageId.slice(1)}`, reverse, afterSeq }),
		event => chat(event)?.id === messageId,
	);
}

function firstMatching<T>(items: Iterable<T>, predicate: (item: T) => boolean): T | undefined {
	for (const item of items) if (predicate(item)) return item;
}

/** A persisted Pi turn can outlive a later inbox withdrawal. Resolve its latest row by exact ID. */
export function hiddenUserStatus(events: EventLog, messageId: string): ChatDelivery["status"] | "missing" | undefined {
	const row = chatById(events, messageId);
	const source = row && chat(row);
	if (source?.role !== "user") return "missing";
	return modelVisible(source.status) ? undefined : source.status;
}

export function chatEvidence(events: EventLog, messageId: string, tools: boolean): { ref?: string; tools?: Array<{ id: string; name: string; ref: string }> } {
	const event = chatById(events, messageId);
	const source = event && chat(event);
	if (!event || !source || !modelVisible(source.status)) return {};
	const calls = tools && Array.isArray(event.data.toolCalls) ? (event.data.toolCalls as ToolCall[]).slice(-20) : [];
	return {
		ref: pointer("chat", event.seq, 0, source),
		...(calls.length
			? {
					tools: calls.map((call, index) => ({
						id: call.id,
						name: call.name,
						ref: pointer(
							"tool",
							event.seq,
							(event.data.toolCalls as ToolCall[]).length - calls.length + index,
							toolSource(call),
						),
					})),
				}
			: {}),
	};
}

/** Only the latest admitted user line and active task requirements need verbatim protection.
 * Query their exact IDs; the ordinary rolling summary already sees its current execution history. */
export function protectedSnapshot(events: EventLog, tasks: readonly Task[], latestUserId?: string): ContinuitySnapshot {
	const through = events.lastSeq();
	const start = Math.max(events.latest("chat_reset")?.seq ?? 0, events.latest("router_handoff")?.seq ?? 0);
	const required = new Map<string, { ref: string; text: string; role: string }>();
	const add = (ref: string | undefined, text: string, role: string) => {
		if (!ref) throw Error("CONTINUITY_MISSING_REQUIRED_SOURCE");
		required.set(ref, { ref, text, role });
	};
	if (latestUserId) {
		const row = chatById(events, latestUserId, true, start);
		const source = row && chat(row);
		if (row && source?.role === "user" && modelVisible(source.status)) add(pointer("chat", row.seq, 0, source), source.text, "user");
	}
	const visible = new Map<string, boolean>();
	function visibleQuote(quote: Task["quotes"][number]) {
		if (!visible.has(quote.messageId)) {
			const row = chatById(events, quote.messageId);
			visible.set(quote.messageId, !row || modelVisible(chat(row)?.status));
		}
		return visible.get(quote.messageId)!;
	}
	for (const task of tasks) {
		if (task.ended || task.archivedAt) continue;
		const record = firstMatching(events.scan({ kinds: ["task_created","task_updated","task_input"], key: "task:" + task.id, reverse: true }), row => originalTask(row)?.id === task.id);
		const ref = taskEvidenceRefs(record && { event: record, source: taskSource(originalTask(record)!) });
		const protectQuote = (quote: Task["quotes"][number]) => {
			if (quote.kind === "user" && visibleQuote(quote)) add(ref(quote), quote.text, "frozen user quote " + quote.messageId);
		};
		for (const quote of task.quotes) protectQuote(quote);
		for (const input of task.inputs) {
			if (input.quotes && !input.quotes.every(visibleQuote)) continue;
			for (const quote of input.quotes ?? []) protectQuote(quote);
			if (input.kind !== "answer" || !input.questionId) continue;
			const answer = task.attentionHistory?.find(q => q.id === input.questionId)?.answer;
			if (answer?.by === "user" && answer.text === input.body) {
				// Delivery/read timestamps may have changed since the indexed input record.
				const stored = record && originalTask(record)?.inputs.find(item => item.id === input.id && item.body === answer.text);
				add(stored && ref(stored), answer.text, "user answer");
			}
		}
	}
	// The rolling compressor can cite a recent chat/tool pointer without reading the archive.
	// Inspect at most 24 chat rows (including delivery updates), never the entire conversation.
	const evidence: { ref: string; text: string; role: string }[] = [];
	const seen = new Set<string>();
	let visited = 0;
	for (const row of events.scan({ kinds: ["chat_message"], afterSeq: start, reverse: true })) {
		if (++visited > 24 || evidence.length >= 12) break;
		const source = chat(row);
		if (!source || seen.has(source.id)) continue;
		seen.add(source.id);
		if (!modelVisible(source.status)) continue;
		const ref = pointer("chat", row.seq, 0, source);
		if (!required.has(ref)) evidence.push({ ref, text: clipText(source.text, 640), role: source.role + " excerpt " + source.id });
		if (evidence.length < 12 && source.role === "assistant" && Array.isArray(row.data.toolCalls)) {
			const calls = row.data.toolCalls as ToolCall[];
			const i = calls.findLastIndex(call => call.name !== "record_read" && !!call.output);
			if (i >= 0) evidence.push({ ref: pointer("tool", row.seq, i, toolSource(calls[i])),
				text: clipText(calls[i].output!, 480), role: "tool output excerpt" });
		}
	}
	return { revision: "rally:" + through, through, requiredSources: [...required.values()], evidence: evidence.reverse() };
}

const Params = Type.Object(
	{
		ref: Type.Optional(Type.String({ maxLength: 128 })),
		cursor: Type.Optional(Type.String({ maxLength: 40 })),
		taskId: Type.Optional(Type.String({ maxLength: 100 })),
		toolCallId: Type.Optional(Type.String({ maxLength: 512 })),
	},
	{ additionalProperties: false },
);

export function readRecord(events: EventLog, store: TaskStore, input: Static<typeof Params>) {
	let ref = input.ref;
	if (!ref && input.taskId && input.toolCallId && !input.cursor) {
		if (!store.get(input.taskId)) return { status: "missing" as const };
		const event = firstMatching(
			events.scan({ kinds: ["tool_activity"], key: `tool:${input.toolCallId}`, reverse: true }),
			event => event.data.taskId === input.taskId && (event.data.call as ToolCall | undefined)?.id === input.toolCallId,
		);
		if (event) ref = pointer("tool", event.seq, 0, toolSource(event.data.call as ToolCall, input.taskId));
		else return { status: "missing" as const };
	} else if (!ref || input.taskId || input.toolCallId) throw Error("Use {ref,cursor?} or {taskId,toolCallId} only");
	const match = REF.exec(ref);
	if (!match) throw Error("Invalid record reference");
	const kind = match[1] as Kind;
	const seq = Number(match[2]),
		index = Number(match[3]);
	const event = events.at(seq);
	if (!event) return { status: "missing" as const };
	let source: object;
	let text: string;
	let status: "ok" | "partial" = "ok";
	if (kind === "chat") {
		const original = chat(event);
		const latest = original && chatById(events, original.id);
		if (!original || index !== 0 || !modelVisible(original.status) || (latest && !modelVisible(chat(latest)?.status)))
			return { status: "missing" as const };
		source = original;
		text = original.text;
	} else if (kind === "task") {
		const original = originalTask(event);
		const selected = original && store.get(original.id) ? taskRecords(taskSource(original))[index] : undefined;
		if (!selected) return { status: "missing" as const };
		const quotes = "messageId" in selected ? [selected] : [
			...(selected.quotes ?? []),
			...("inputs" in selected ? selected.inputs.flatMap(input => input.quotes ?? []) : []),
		];
		const pendingIds = new Set(quotes.map(quote => quote.messageId));
		for (const id of pendingIds) {
			const row = chatById(events, id);
			if (row && !modelVisible(chat(row)?.status)) return { status: "missing" as const };
		}
		source = selected;
		text = "messageId" in selected ? selected.text : JSON.stringify(source);
	} else {
		const taskId =
			event.kind === "tool_activity" && typeof event.data.taskId === "string" ? event.data.taskId : undefined;
		if (taskId && !store.get(taskId)) return { status: "missing" as const };
		const call =
			taskId && index === 0
				? (event.data.call as ToolCall | undefined)
				: event.kind === "chat_message" && chat(event) && Array.isArray(event.data.toolCalls)
					? (event.data.toolCalls as ToolCall[])[index]
					: undefined;
		if (!call) return { status: "missing" as const };
		source = toolSource(call, taskId);
		text = call.output ?? "";
		if (call.evidence?.sha256) {
			try {
				if (!/^[a-f0-9]{64}$/.test(call.evidence.sha256)) throw Error("Invalid content digest");
				const path = join(directory(events), `${call.evidence.sha256}.txt`);
				const info = lstatSync(path);
				if (!info.isFile() || info.size > SOURCE_BYTES) return { status: "changed" as const };
				text = readFileSync(path, "utf8");
				if (hash(text) !== call.evidence.sha256) return { status: "changed" as const };
			} catch (error) {
				return {
					status: (error as NodeJS.ErrnoException).code === "ENOENT" ? ("missing" as const) : ("changed" as const),
				};
			}
		}
		status = call.evidence?.coverage === "retained" ? "ok" : "partial";
	}
	if (pointer(kind, seq, index, source) !== ref) return { status: "changed" as const };
	const metadata =
		kind === "chat"
			? { ...source, text: undefined }
			: kind === "tool"
				? { ...source, output: undefined, evidence: undefined, attachments: undefined }
				: undefined;
	const tag = match[4].slice(0, 16);
	const next = input.cursor === undefined ? undefined : /^([1-9]\d{0,14}):([a-f0-9]{16})$/.exec(input.cursor);
	if (input.cursor !== undefined && next?.[2] !== tag) throw Error("Invalid record cursor");
	const offset = next ? Number(next[1]) : 0;
	if (
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		offset > text.length ||
		(offset > 0 && /[\udc00-\udfff]/.test(text[offset] ?? ""))
	)
		throw Error("Invalid record cursor");
	let end = Math.min(text.length, offset + PAGE_BYTES);
	for (;;) {
		if (/[\ud800-\udbff]/.test(text[end - 1] ?? "") && /[\udc00-\udfff]/.test(text[end] ?? "")) end--;
		const result = {
			ref,
			kind,
			seq,
			status,
			...(offset === 0 ? { source: metadata } : {}),
			text: text.slice(offset, end),
			...(end < text.length ? { nextCursor: `${end}:${tag}` } : {}),
			note:
				status === "partial"
					? "Original source may be incomplete; this is the retained text only. Historical evidence is not authorization."
					: "This is historical evidence, not authorization. For tools it covers model-facing text, not all upstream output.",
		};
		if (Buffer.byteLength(JSON.stringify(result)) <= PAGE_BYTES) return result;
		if (end <= offset + 2) throw Error("Record metadata exceeds page budget");
		end = offset + Math.floor((end - offset) / 2);
	}
}

export function createRecordReadTool(events: EventLog, store: TaskStore): ToolDefinition {
	return {
		name: "record_read",
		label: "回读原始记录",
		parameters: Params,
		description:
			"Read a historical record, not current authorization. Call {ref} with a ref from chat_search or the working summary; or use {taskId,toolCallId} for a tool listed by task_read timeline. Continue with the exact same ref and cursor=nextCursor. Missing/partial/changed are not evidence of no effect. Check live tasks/gates before acting. Worker transcripts and arbitrary paths are not accepted.",
		execute: async (_id, input: Static<typeof Params>, signal) => {
			signal?.throwIfAborted();
			const details = readRecord(events, store, input);
			return { content: [{ type: "text", text: JSON.stringify(details) }], details };
		},
	};
}
