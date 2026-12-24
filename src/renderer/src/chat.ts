// Renderer-side mirror of the main conversation. Main owns the truth; this only applies pushed updates.

import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatLine, ChatPage, ChatState, ConversationSummary } from "../../shared/ipc";
import { IpcChannel } from "../../shared/ipc";
import { applyChat } from "../../shared/cloud-state";
import { cloudRead } from "./cloud-cache";

const ARCHIVE_WINDOW = 240; // Six explicit backscroll pages; the host is the durable copy.
type ArchiveWindow = ChatPage & { through: number }; // Exclusive end proven by the page response, including sparse IDs.
const lineNumber = (line: ChatLine) => Number(line.id.slice(1));

export interface HistoryGap {
	archiveIds: ReadonlySet<string>;
	loadNewer(): Promise<void>;
}

const EMPTY: ChatState = {
	messages: [],
	header: { activity: null, showCompact: false, showNewConversation: false },
	busy: false,
	model: null,
	thinkingLevel: null,
	thinkingLevels: [],
	notice: null,
};

export interface ChatController {
	inboxPaused?: boolean;
	inactivity?: ChatState["inactivity"];
	messages: ChatLine[];
	moreHistory: boolean;
	loadHistory(): Promise<void>;
	clearHistory?: () => void;
	historyGap?: HistoryGap;
	pinnedIds: ReadonlySet<string>;
	header: ChatState["header"];
	conversation?: ChatState["conversation"];
	busy: boolean;
	model: string | null;
	thinkingLevel: string | null;
	thinkingLevels: string[];
	notice: string | null;
	send(text: string, attachments?: string[]): Promise<void>;
	abort(): void;
	reset(): Promise<boolean>;
	newConversation(): Promise<void>;
	listConversations(): Promise<ConversationSummary[]>;
	switchConversation(id: string): Promise<ChatState>;
}

export function useChat(): ChatController {
	const [state, setState] = useState<ChatState>(() => cloudRead<ChatState>(IpcChannel.chatState) ?? EMPTY);

	const [older, setOlder] = useState<ArchiveWindow>();
	useEffect(() => {
		let alive = true;
		let snapshotReceived = false;
		const unsubscribe = window.rally.chat.onEvent((event) => {
			if (event.type === "snapshot") snapshotReceived = true;
			if (!alive) return;
			setState((current) => applyChat(current, event));
			if (event.type === "message" || event.type === "snapshot") setOlder(page => {
				if (!page) return page;
				if (event.type === "snapshot" && (event.state.conversation?.id ?? "main") !== page.conversationId) return undefined;
				const changes = new Map((event.type === "message" ? [event.message] : event.state.messages).map(line => [line.id, line]));
				if (!page.messages.some(line => changes.has(line.id))) return page;
				return { ...page, messages: page.messages.map(line => changes.get(line.id) ?? line) };
			});
		});
		void window.rally.chat
			.getState()
			.then((snapshot) => {
				if (alive && !snapshotReceived) setState(snapshot);
			})
			.catch(() => {});
		return () => {
			alive = false;
			unsubscribe();
		};
	}, []);

	const logical = state.conversation?.id ?? "main";
	const request = useRef<object | null>(null);
	const currentLogical = useRef(logical);
	if (currentLogical.current !== logical) {
		currentLogical.current = logical;
		request.current = null;
	}
	const history = older?.conversationId === logical ? older : undefined;
	const before = history ? history.next : state.historyBefore;
	const gap = !!history && state.historyBefore !== undefined && history.through < state.historyBefore;
	const loadPage = async (newer: boolean) => {
		const last = history?.messages.at(-1);
		const cursor = newer ? last && lineNumber(last) : before;
		if (!cursor || request.current) return;
		const token = request.current = {};
		try {
			const page = await window.rally.chat.history({ conversationId: logical, ...(newer ? { after: cursor } : { before: cursor }) });
			if (request.current !== token || currentLogical.current !== logical || page.conversationId !== logical) return;
			setOlder(previous => {
				const old = previous?.conversationId === logical ? previous.messages : [];
				if (newer) {
					const joined = [...old, ...page.messages];
					const kept = joined.slice(-ARCHIVE_WINDOW);
					const end = lineNumber(kept.at(-1)!) + 1;
					return { conversationId: logical, messages: kept, next: kept.length < joined.length ? lineNumber(kept[0]) : before,
						through: page.next ? end : Math.max(end, state.historyBefore ?? 0) };
				}
				const joined = [...page.messages, ...old];
				const kept = joined.slice(0, ARCHIVE_WINDOW);
				return { ...page, messages: kept, through: kept.length < joined.length ? lineNumber(kept.at(-1)!) + 1 : history?.through ?? cursor };
			});
		} finally {
			if (request.current === token) request.current = null;
		}
	};
	const clearHistory = useCallback(() => { request.current = null; setOlder(undefined); }, []);
	const messages = history
		? [...new Map([...history.messages, ...state.messages].map((line) => [line.id, line])).values()].sort((a, b) => lineNumber(a) - lineNumber(b))
		: state.messages;

	const archivedIds = new Set(history?.messages.map(line => line.id));
	const pinnedIds = new Set(state.messages.filter(line =>
		state.historyBefore !== undefined && lineNumber(line) < state.historyBefore && !archivedIds.has(line.id),
	).map(line => line.id));

	// The backend records failures as system lines, so these only guard IPC transport errors.
	const send = useCallback((text: string, attachments?: string[]) => {
		return window.rally.chat.send(text, attachments);
	}, []);
	const abort = useCallback(() => {
		void window.rally.chat.abort().catch((error: unknown) => console.error("chat.abort failed", error));
	}, []);
	const reset = useCallback(() => {
		return window.rally.chat.reset();
	}, []);

	const listConversations = useCallback(() => window.rally.chat.listConversations(), []);
	const switchConversation = useCallback((id: string) => window.rally.chat.switchConversation(id), []);

	return {
		...state,
		messages,
		moreHistory: !!before,
		loadHistory: () => loadPage(false),
		historyGap: gap ? { archiveIds: archivedIds, loadNewer: () => loadPage(true) } : undefined,
		pinnedIds,
		clearHistory: history ? clearHistory : undefined,
		send,
		abort,
		reset,
		newConversation: window.rally.chat.newConversation,
		listConversations,
		switchConversation,
	};
}
