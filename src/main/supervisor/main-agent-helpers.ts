// Pure helpers for MainAgent: conversation parsing over the event log, chat-line
// reconstruction, and small shared predicates. No session or inbox state lives here.

import type { ChatActivity, ChatDelivery, ChatLine, ChatRole, ConversationSummary } from "../../shared/ipc.ts";
import type { ImSource } from "../../shared/connections.ts";
import type { ResourceRef } from "../../shared/resources.ts";
import type { LoggedEvent } from "./event-log.ts";

/** Tools the main agent may call: read-only file access only (docs 02 section 2). */
export const MAIN_TOOLS = ["read", "grep", "find", "ls"];
const QUERY_TOOLS = new Set([...MAIN_TOOLS, "chat_search", "record_read", "git_inspect", "github_read", "fetch_page", "web_search", "task_read", "schedule_list"]);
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
	return messages.some(line => line.delivery?.status === "queued" || line.delivery?.status === "failed" || line.delivery?.status === "interrupted" ||
		line.delivery?.reply && ["pending", "sending", "failed"].includes(line.delivery.reply.status));
}

/** A line the model may treat as admitted user intent (not queued, cancelled or failed preflight). */
export function admittedLine(line: ChatLine): boolean {
	const status = line.delivery?.status;
	return status !== "queued" && status !== "cancelled" && status !== "failed";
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
