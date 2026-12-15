// Pure helpers for MainAgent: conversation parsing over the event log, chat-line
// reconstruction, and small shared predicates. No session or inbox state lives here.

import { SessionManager } from "@rally/coding-agent";
import type { ChatActivity, ChatDelivery, ChatLine, ChatRole, ConversationSummary } from "../../shared/ipc.ts";
import type { ImSource } from "../../shared/connections.ts";
import type { Quote, QuoteRef } from "../../shared/task.ts";
import type { ResourceRef } from "../../shared/resources.ts";
import type { LoggedEvent } from "./event-log.ts";
import { dirname, extname } from "node:path";

/** Tools the main agent may call: read-only file access only (docs 02 section 2). */
export const MAIN_TOOLS = ["read", "grep", "find", "ls"];
const QUERY_TOOLS = new Set([...MAIN_TOOLS, "chat_search", "git_inspect", "github_read", "fetch_page", "web_search", "task_read", "schedule_list"]);
export const NEW_CONVERSATION_COMPACTIONS = 4;
/** The conversation that predates per-conversation uuid dirs; its session files sit in sessions/main itself. */
export const LEGACY_CONVERSATION_ID = "legacy";
export const CONVERSATION_ID_PATTERN = /^[0-9a-f-]{36}$/;

/** One conversation rebuilt from the event log: its lines keyed by global "#n" counter. */
export interface ParsedConversation {
	id: string;
	startedAt: number;
	lines: Map<number, ChatLine>;
}

export function historyLines(events: readonly LoggedEvent[], messages: readonly ChatLine[], since = -Infinity, until = Infinity): ChatLine[] {
	const lines = new Map<number, ChatLine>();
	for (const event of events) {
		if (event.kind !== "chat_message") continue;
		const at = Number(event.data.at ?? event.at);
		if (at < since || at > until) continue;
		const line = chatLineFromEvent(event);
		if (line) lines.set(Number(line.id.slice(1)), line);
	}
	// Live lines carry delivery and attachment updates that the last append may not hold yet.
	for (const line of messages) if (line.at >= since && line.at <= until) lines.set(Number(line.id.slice(1)), line);
	return [...lines.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
}

export function recentQuoteIds(messages: readonly ChatLine[]): string[] {
	const ids: string[] = [];
	for (let index = messages.length - 1; index >= 0 && ids.length < 5; index--) {
		const line = messages[index];
		if (line.role === "user" && line.delivery?.status !== "queued" && line.delivery?.status !== "cancelled") ids.push(line.id);
	}
	return ids;
}

export function quoteLine(messages: readonly ChatLine[], ref: QuoteRef): Quote | null {
	const index = messages.findIndex((line) => line.id === ref.id);
	if (index === -1) return null;
	const line = messages[index];
	if (line.role !== "user" || line.delivery?.status === "queued" || line.delivery?.status === "cancelled") return null;
	let text = line.text;
	let kind: Quote["kind"] = "user";
	if (ref.withProposal) {
		const proposal = messages.slice(0, index).findLast(item => item.role !== "user" || !item.delivery || item.delivery.status === "done" || item.delivery.status === "processing");
		if (proposal?.role === "assistant" && proposal.text.trim()) {
			text = `${proposal.text}\n\n${line.text}`;
			kind = "proposal";
		} else return null;
	}
	return { messageId: line.id, kind, text, at: line.at, source: line.source, attachments: line.attachments?.map(ref => ({ ...ref })) };
}


export function listConversationSummaries(events: readonly LoggedEvent[]): ConversationSummary[] {
	const { conversations, currentId } = parseConversations(events);
	return [...conversations.values()]
		.map((conversation) => {
			const lines = [...conversation.lines.values()]
				.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))
				.filter((line) => line.delivery?.status !== "queued" && line.delivery?.status !== "cancelled");
			const firstUser = lines.find((line) => line.role === "user" && line.text.trim());
			const title = (firstUser?.text ?? lines[0]?.text ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
			return {
				id: conversation.id,
				title: title || "空会话",
				startedAt: conversation.startedAt || lines[0]?.at || 0,
				updatedAt: lines.at(-1)?.at ?? conversation.startedAt,
				messageCount: lines.length,
				isCurrent: conversation.id === currentId,
			};
		})
		// Anonymous pre-uuid resets have no session dir to switch back to.
		.filter((summary) => (summary.messageCount > 0 || summary.isCurrent) &&
			(summary.isCurrent || summary.id === LEGACY_CONVERSATION_ID || CONVERSATION_ID_PATTERN.test(summary.id)))
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.slice(0, 100);
}

/**
 * Split retained history into conversations. A chat_reset starts a segment:
 * a uuid id is that conversation (created, or switched back to), a reset
 * with `switched: true` and no id returns to the legacy conversation, and
 * any other id-less reset is an anonymous segment that cannot be reopened.
 * Lines belong to the segment active when they were appended; later updates
 * to a line replace it within its conversation.
 */
export function parseConversations(events: readonly LoggedEvent[]): { conversations: Map<string, ParsedConversation>; currentId: string } {
	const conversations = new Map<string, ParsedConversation>();
	const ensure = (id: string, startedAt: number): ParsedConversation => {
		let conversation = conversations.get(id);
		if (!conversation) {
			conversation = { id, startedAt, lines: new Map() };
			conversations.set(id, conversation);
		}
		return conversation;
	};
	let currentId = LEGACY_CONVERSATION_ID;
	ensure(currentId, 0);
	for (const event of events) {
		if (event.kind === "chat_reset") {
			const id = event.data.conversationId;
			if (typeof id === "string" && CONVERSATION_ID_PATTERN.test(id)) currentId = id;
			else if (event.data.switched === true) currentId = LEGACY_CONVERSATION_ID;
			else currentId = `reset-${event.seq}`;
			ensure(currentId, event.at);
			continue;
		}
		if (event.kind !== "chat_message") continue;
		const line = chatLineFromEvent(event);
		if (line) ensure(currentId, 0).lines.set(Number(line.id.slice(1)), line);
	}
	return { conversations, currentId };
}

export function hasPendingInbox(messages: readonly ChatLine[]): boolean {
	return messages.some(line => line.delivery?.status === "queued" || line.delivery?.status === "failed" ||
		line.delivery?.reply && ["pending", "sending", "failed"].includes(line.delivery.reply.status));
}

/** Earlier segments may retain copies of compaction entries. Count each once, stopping at the UI threshold. */
export function countCompactions(manager: SessionManager): number {
	const ids = new Set<string>();
	const visited = new Set<string>();
	while (ids.size < NEW_CONVERSATION_COMPACTIONS) {
		for (const entry of manager.getBranch()) if (entry.type === "compaction") ids.add(entry.id);
		if (ids.size >= NEW_CONVERSATION_COMPACTIONS) break;
		const header = manager.getHeader();
		const parent = header?.parentSession;
		if (!header?.segmentCompactionId || !parent || dirname(parent) !== manager.getSessionDir() || extname(parent) !== ".jsonl" || visited.has(parent)) break;
		visited.add(parent);
		try { manager = SessionManager.open(parent, manager.getSessionDir(), manager.getCwd()); }
		catch { break; }
	}
	return ids.size;
}

export function toolActivity(name: string): ChatActivity {
	if (QUERY_TOOLS.has(name)) return "querying";
	if (name === "task_dispatch" || name === "schedule_create") return "planning";
	if (name.startsWith("task_") || name.startsWith("schedule_")) return "orchestrating";
	return "tooling";
}

export function imKey(source: ImSource): string {
	return JSON.stringify([source.platform, source.appId, source.chatId, source.messageId]);
}

/** One persisted chat line, shared by replay and chat_search so both read the log the same way. */
export function chatLineFromEvent(event: LoggedEvent): ChatLine | null {
	const n = Number(event.data.n);
	if (!Number.isFinite(n)) return null;
	const toolCalls = (event.data.toolCalls as ChatLine["toolCalls"])?.map((call) => ({ ...call, status: call.status === "running" ? "interrupted" as const : call.status }));
	return {
		id: `#${n}`,
		role: event.data.role as ChatRole,
		text: String(event.data.text ?? ""),
		at: Number(event.data.at ?? event.at),
		streaming: false,
		toolCalls,
		blocks: event.data.blocks as ChatLine["blocks"],
		relayId: typeof event.data.relayId === "string" ? event.data.relayId : undefined,
		source: event.data.source as ImSource | undefined,
		attachments: event.data.attachments as ResourceRef[] | undefined,
		delivery: event.data.delivery as ChatDelivery | undefined,
		replyTo: typeof event.data.replyTo === "string" ? event.data.replyTo : undefined,
		submissionId: typeof event.data.submissionId === "string" ? event.data.submissionId : undefined,
	};
}

export function clone(line: ChatLine): ChatLine {
	return { ...line, delivery: line.delivery && structuredClone(line.delivery), attachments: line.attachments?.map(ref => ({ ...ref })), blocks: line.blocks?.map((block) => ({ ...block })), toolCalls: line.toolCalls?.map((call) => ({ ...call })) };
}

export function relayIds(details: unknown): string[] {
	if (!details || typeof details !== "object" || !("relayIds" in details) || !Array.isArray(details.relayIds)) return [];
	return details.relayIds.filter((id): id is string => typeof id === "string");
}
