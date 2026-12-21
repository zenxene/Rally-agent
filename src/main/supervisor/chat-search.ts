import type { ToolDefinition } from "@rally/coding-agent";
import { Type, type Static } from "typebox";
import type { ChatLine } from "../../shared/ipc.ts";

const messageId = Type.String({ pattern: "^#[1-9][0-9]*$" });
export const ChatSearchSchema = Type.Object(
	{
		query: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
		id: Type.Optional(
			Type.String({
				...messageId,
				description: 'Exact lookup: pass only {id:"#123"}. Do not add query, aroundId, times or cursor.',
			}),
		),
		aroundId: Type.Optional(
			Type.String({ ...messageId, description: "Neighbourhood lookup; do not combine with id." }),
		),
		before: Type.Optional(Type.Integer({ minimum: 0 })),
		after: Type.Optional(Type.Integer({ minimum: 0 })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
		cursor: Type.Optional(Type.String({ maxLength: 4096 })),
	},
	{ additionalProperties: false },
);
export type ChatSearchParams = Static<typeof ChatSearchSchema>;

export interface ChatSearchSource {
	last(): number;
	find(id: number): ChatLine | undefined;
	lines(options: { min?: number; max?: number; reverse?: boolean; limit?: number }): Iterable<ChatLine>;
}
const numberOf = (line: ChatLine) => Number(line.id.slice(1));
const readable = (line: ChatLine | undefined): line is ChatLine =>
	!!line &&
	(line.role === "user" || line.role === "assistant") &&
	!line.streaming &&
	!line.relayId &&
	line.delivery?.status !== "queued" &&
	line.delivery?.status !== "cancelled" &&
	line.delivery?.status !== "failed";

export function searchChat(history: readonly ChatLine[] | ChatSearchSource, params: ChatSearchParams) {
	const { query, id, aroundId, before, after, cursor } = params;
	const limit = params.limit ?? 20;
	if (
		!Number.isInteger(limit) ||
		limit < 1 ||
		limit > 100 ||
		[before, after].some((value) => value !== undefined && (!Number.isSafeInteger(value) || value < 0)) ||
		(before !== undefined && after !== undefined && before <= after) ||
		[id, aroundId].some((value) => value !== undefined && !/^#[1-9]\d*$/.test(value)) ||
		(query !== undefined && (typeof query !== "string" || !query.trim() || query.length > 1000)) ||
		(id !== undefined && [query, aroundId, before, after, cursor].some((value) => value !== undefined))
	)
		throw new Error(
			'CHAT_SEARCH_INVALID: 按 ID 读取只传 {id:"#123"}；关键词用 {query:"关键词"}；邻近消息用 {aroundId:"#123"}。三种用途不要混用 id；时间须为毫秒，limit 为 1–100。派发背景直接用 context 轮数，无需先检索',
		);
	const source: ChatSearchSource =
		"lines" in history
			? history
			: {
					last: () => history.reduce((max, line) => Math.max(max, numberOf(line)), 0),
					find: (n) => history.find((line) => numberOf(line) === n),
					lines: ({ min = 0, max = Infinity, reverse, limit }) =>
						history
							.filter((line) => numberOf(line) >= min && numberOf(line) <= max)
							.sort((a, b) => (reverse ? -1 : 1) * (numberOf(a) - numberOf(b)))
							.slice(0, limit),
				};
	if (id) {
		const line = source.find(Number(id.slice(1)));
		return { messages: readable(line) ? [pick(line, true)] : [] };
	}
	const anchor = aroundId ? source.find(Number(aroundId.slice(1))) : undefined;
	if (aroundId && !readable(anchor)) throw new Error("CHAT_MESSAGE_NOT_FOUND: 定位消息不存在或不是用户/主助手消息");
	const signature = JSON.stringify([query ?? null, aroundId ?? null, before ?? null, after ?? null, limit]);
	let last: number | undefined;
	let ceiling = source.last();
	if (cursor !== undefined) {
		try {
			if (typeof cursor !== "string" || cursor.length > 4096) throw new Error();
			const decoded: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
			if (
				!decoded ||
				typeof decoded !== "object" ||
				!("signature" in decoded) ||
				decoded.signature !== signature ||
				!("last" in decoded) ||
				typeof decoded.last !== "number" ||
				!Number.isSafeInteger(decoded.last) ||
				decoded.last < 1 ||
				!("ceiling" in decoded) ||
				typeof decoded.ceiling !== "number" ||
				!Number.isSafeInteger(decoded.ceiling) ||
				decoded.ceiling < decoded.last
			)
				throw new Error();
			last = decoded.last;
			ceiling = decoded.ceiling;
		} catch {
			throw new Error("CHAT_CURSOR_INVALID: 分页游标无效，或查询条件已经改变");
		}
	}
	const keyword = query?.toLocaleLowerCase();
	const matches = (line: ChatLine) =>
		readable(line) &&
		(before === undefined || line.at < before) &&
		(after === undefined || line.at > after) &&
		(keyword === undefined || line.text.toLocaleLowerCase().includes(keyword));
	const page: ChatLine[] = [];
	if (anchor) {
		const target = numberOf(anchor);
		const newer: ChatLine[] = [];
		let truncated = false;
		let scanned = 0;
		// A heavily filtered neighbourhood must not read an entire archive looking for more hits.
		for (const line of source.lines({ min: target, max: ceiling, limit: 1001 })) {
			if (scanned++ >= 1000) {
				truncated = true;
				break;
			}
			if (matches(line)) newer.push(line);
			if (newer.length >= Math.ceil(limit / 2)) break;
		}
		page.push(...newer.reverse());
		scanned = 0;
		for (const line of source.lines({ max: Math.min(target - 1, ceiling), reverse: true, limit: 1001 })) {
			if (page.length - newer.length >= Math.floor(limit / 2)) break;
			if (scanned++ >= 1000) {
				truncated = true;
				break;
			}
			if (matches(line)) page.push(line);
		}
		return {
			messages: page.filter((line) => last === undefined || numberOf(line) < last).map((line) => pick(line, false)),
			...(truncated ? { truncated: true } : {}),
		};
	}
	let examined = 0,
		scanned = 0;
	for (const line of source.lines({
		max: Math.min(ceiling, last === undefined ? ceiling : last - 1),
		reverse: true,
		limit: 2001,
	})) {
		if (page.length >= limit || scanned >= 2000) {
			// Cursor represents the last inspected ID, even when filtering returned no rows.
			const next = Buffer.from(JSON.stringify({ signature, ceiling, last: examined })).toString("base64url");
			return { messages: page.map((item) => pick(item, false)), next };
		}
		if (matches(line)) page.push(line);
		examined = numberOf(line);
		scanned++;
	}
	return { messages: page.map((item) => pick(item, false)) };
}

function pick(line: ChatLine, full: boolean) {
	return {
		id: line.id,
		role: line.role as "user" | "assistant",
		at: line.at,
		text: full ? line.text : [...line.text].slice(0, 200).join(""),
	};
}

export function createChatSearchTool(
	search: (params: ChatSearchParams) => ReturnType<typeof searchChat>,
): ToolDefinition {
	return {
		name: "chat_search",
		label: "搜索主对话",
		parameters: ChatSearchSchema,
		description:
			'Search main-chat history when you need an older fact or original user authorization; earlier conversations stay searchable after a new conversation or restart. Choose one mode: {id:"#123"} reads one full message and must be used alone; {query:"keyword",limit:20} searches; {aroundId:"#123",limit:10} reads neighbours. Never combine id with query, aroundId, times or cursor. Search is literal and case-insensitive; before/after are exclusive Unix-millisecond bounds. Results are newest first, with 200-character previews, limit 1–100. Continue with cursor=next and identical filters, even if a filtered page has no hits. A neighbourhood with truncated=true only examined the nearest bounded range; use keyword paging or exact ID for more. Queued and withdrawn user messages are excluded. Only current-conversation user messages with quotable=true can authorize actions. Earlier-conversation hits are reference only; ask for current authorization. Exact-id results include ref for record_read and may list recorded main tool refs. Follow nextCursor for another exact-text page. Very large messages may additionally return a marked preview and detailsFile. Worker background needs no search: use task_dispatch context:0–30 and memory:0/1.',
		execute: async (_id, params: ChatSearchParams, signal) => {
			signal?.throwIfAborted();
			const details = search(params);
			return { content: [{ type: "text", text: JSON.stringify(details) }], details };
		},
	};
}
