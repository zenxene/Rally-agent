import type { ChatDelivery, ChatLine } from "./ipc.ts";

export const CHAT_HOT_LIMIT = 160;

/** Unresolved inbox rows stay visible and recoverable even outside the usual recent window. */
export function pendingChatDelivery(delivery: ChatDelivery | undefined): boolean {
	return (
		!!delivery &&
		(["queued", "processing", "failed", "interrupted"].includes(delivery.status) ||
			(!!delivery.reply && ["pending", "sending", "failed", "unknown"].includes(delivery.reply.status)))
	);
}

/** Archived system/relay notices do not displace the last actual conversation. */
export const CHAT_ROLE_MINIMUM = { user: 8, assistant: 16 } as const;

export function chatHotWindow(lines: readonly ChatLine[], active?: ChatLine): ChatLine[] {
	const cutoff = Math.max(0, lines.length - CHAT_HOT_LIMIT);
	if (!cutoff) return [...lines];
	const tail = lines.slice(cutoff);
	const missing = {
		user: CHAT_ROLE_MINIMUM.user - tail.filter((line) => line.role === "user").length,
		assistant: CHAT_ROLE_MINIMUM.assistant - tail.filter((line) => line.role === "assistant").length,
	};
	const pinned: ChatLine[] = [];
	for (let i = cutoff - 1; i >= 0; i--) {
		const line = lines[i];
		const preserve = (line.role === "user" || line.role === "assistant") && missing[line.role]-- > 0;
		if (preserve || line.streaming || line === active || pendingChatDelivery(line.delivery)) pinned.push(line);
	}
	return [...pinned.reverse(), ...tail];
}
