import { useSyncExternalStore } from "react";

/**
 * 输入框里的「引用 pill」：Feed 点「和 Rally 讨论这条」时把内容放进来，
 * 由用户补上自己的问题再发送，而不是替他直接发出去。
 * 只保留一条，重复点击同一来源即替换。
 */
export interface ComposerQuote {
	id: string;
	title: string;
	text: string;
}

let current: ComposerQuote | null = null;
const listeners = new Set<() => void>();

export function setComposerQuote(next: ComposerQuote | null): void {
	if (current?.id === next?.id && current?.text === next?.text) return;
	current = next;
	for (const listener of listeners) listener();
}

export function getComposerQuote(): ComposerQuote | null {
	return current;
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function useComposerQuote(): ComposerQuote | null {
	return useSyncExternalStore(subscribe, getComposerQuote, getComposerQuote);
}
