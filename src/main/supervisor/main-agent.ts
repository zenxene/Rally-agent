// Main-agent session: Pi session under ~/.rally/agent/main with read-only tools, mirrored into the
// Rally chat via the event log. Only the main process touches this class (docs 01 section 4).
// Split by responsibility: main-agent-helpers (pure parsing), main-agent-inbox (queue/delivery),
// main-agent-events (session-event projection), main-agent-context (model-context injection).
// This file keeps session lifecycle, model selection, relay and the public surface.

import {
	type AgentSession,
	type ContinuityCompactionHost,
	SessionManager,
	type ToolDefinition,
} from "@rally/coding-agent";
import type { ChatActivity, ChatHeaderState, ChatEvent, ChatLine, ChatPage, ChatRole, ChatState, ConversationSummary, RallyPaths } from "../../shared/ipc.ts";
import { CHAT_HOT_LIMIT, CHAT_ROLE_MINIMUM, chatHotWindow } from "../../shared/chat-paging.ts";
import type { ImSource } from "../../shared/connections.ts";
import type { SelectModelInput, ThinkingLevelName } from "../../shared/models.ts";
import type { Quote, QuoteRef, TaskContext } from "../../shared/task.ts";
import type { WorkspaceState } from "../../shared/workspace.ts";
import { MAIN_SYSTEM_PROMPT } from "../prompts.ts";
import type { ModelStore } from "../model-store.ts";
import type { EventLog } from "./event-log.ts";
import { closeRoleSession, createRoleSession } from "./session.ts";
import type { RelayMessage, RelayMode } from "./relay.ts";
import { searchChat, type ChatSearchParams } from "./chat-search.ts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { ResourceStore } from "../resource-store.ts";
import type { ResourceRef } from "../../shared/resources.ts";
import { attachmentMessage, resolveAttachments } from "./attachments.ts";
import { resourceTools } from "./resource-tools.ts";
import { createMainImageTool } from "./provider-tools.ts";
import type { ToolProviderStore } from "../tool-provider-store.ts";
import { INACTIVITY_MESSAGE } from "./inactivity.ts";
import { recentChatContext } from "./task-context.ts";
import { compactDeleteRelay, repairDeleteGateContext } from "./delete-gate.ts";
import { clipText, saveDetails } from "./payload-budget.ts";
import { CONVERSATION_ID_PATTERN, LEGACY_CONVERSATION_ID, MAIN_TOOLS, NEW_CONVERSATION_COMPACTIONS, admittedLine, chatLineFromEvent, clone, hasPendingInbox, imKey, listConversationSummaries, parseConversations, relayIds } from "./main-agent-helpers.ts";
import { MainInbox } from "./main-agent-inbox.ts";
import { MainSessionEvents } from "./main-agent-events.ts";
import { installContextHooks } from "./main-agent-context.ts";
import { chatEvidence } from "./record-evidence.ts";
import { buildRouterHandoff, renderRouterHandoff, type RouterHandoffRuntime, type HandoffCoach } from "./router-handoff-document.ts";

const FRESH_HANDOFF_INTENT = new Set(["task_dispatch", "task_update", "schedule_create", "schedule_update", "task_approve", "task_resume", "task_steer", "task_answer", "task_cancel"]);
const QUIET_HANDOFF_COMPACTIONS = 5;
const CHAT_PAGE_LIMIT = 40;

const emptyUsage = () => ({ leaf: null as string | null, compactions: 0 });
interface QuietHandoff { windowStart: number; stillEligible(): boolean }

export interface MainAgentOptions {
	resources?(): ResourceStore;
	toolProviders?: ToolProviderStore;
	models: ModelStore;
	customTools?: ToolDefinition[];
	continuity?: ContinuityCompactionHost;
	/** Private host maintenance; never a renderer IPC or model tool. */
	handoffCoach?: HandoffCoach;
	handoffRuntime?(): RouterHandoffRuntime;
	onRouterChanged?(): void;
	workspace?(): WorkspaceState;
	memory?(): string;
	identity?(): string;
	taskState?(): string;
	scheduleState?(): string;
	capabilities?(): Promise<string>;
	segmentBytes?: number;
	segmentCompactions?: number;
	beforeInput?(): Promise<void>;
	beforeUserTurn?(): Promise<void>;
	beforeUserInput?(): Promise<void>;
	canRun?(): boolean;
	inactivity?(): ChatState["inactivity"];
	onSettled?(aborted: boolean, failedRelayIds?: readonly string[]): void;
	onRelayRead?(ids: string[]): void;
	onAvailable?(): void;
	canReply?(source: ImSource): boolean;
	reply?(source: ImSource, text: string): Promise<void>;
}

export class MainAgent {
	private session: AgentSession | null = null;
	private unsubscribe: (() => void) | null = null;
	private starting: Promise<void> | null = null;
	private replacing?: Promise<void>;
	private handoffAttempt?: { abort: AbortController; done: Promise<void> };
	private execution?: { id: string; epoch: number; seedFile: string; snapshotId: string; digest: string };
	private routerIntentFloor?: { lastId: number; unadmitted: Set<string> };
	private switching = false;
	private readonly handoffRuntime?: MainAgentOptions["handoffRuntime"];
	private readonly onRouterChanged?: MainAgentOptions["onRouterChanged"];
	private pausing?: Promise<void>;
	private conversation?: ChatState["conversation"];
	private disposed = false;
	private disposal?: Promise<void>;
	private readonly messages: ChatLine[] = [];
	private nextLine = 1;
	private busy = false;
	private usage = emptyUsage();
	// A model attempt consumes this quiet window, even across a crash, epoch change or chat reset.
	private attemptedWindow?: number;
	private usageWriteFailed = false;
	private header: ChatHeaderState = { activity: null, showCompact: false, showNewConversation: false };
	private localSubmissions = 0;
	/** Seq of the latest chat_reset; indexed reads of the current conversation start after it. */
	private chatStartSeq = 0;
	/** Lines of a switched-back conversation from before chatStartSeq, keyed by numeric id. */
	private restoredLines = new Map<number, ChatLine>();
	private inboxTimer?: NodeJS.Timeout;
	private model: string | null = null;
	private thinkingLevel: string | null = null;
	private thinkingLevels: string[] = [];
	private notice: string | null = null;

	private readonly paths: RallyPaths;
	private readonly events: EventLog;
	private readonly emit: (event: ChatEvent) => void;
	private readonly customTools: ToolDefinition[];
	private readonly models: ModelStore;
	private readonly continuity?: ContinuityCompactionHost;
	private readonly handoffCoach?: HandoffCoach;
	private readonly resources?: () => ResourceStore;
	private imageAttempt?: { messageId: string; toolCallId: string; request: string; canCorrect: boolean };
	private readonly workspace?: () => WorkspaceState;
	private readonly memory?: () => string;
	private readonly identity?: () => string;
	private readonly taskState?: () => string;
	private readonly scheduleState?: () => string;
	private readonly capabilities?: () => Promise<string>;
	private readonly segmentBytes: number;
	private readonly segmentCompactions: number;
	private readonly onSettled?: MainAgentOptions["onSettled"];
	private readonly onRelayRead?: (ids: string[]) => void;
	private readonly onAvailable?: () => void;
	private readonly beforeInput?: () => Promise<void>;
	private readonly beforeUserTurn?: () => Promise<void>;
	private readonly beforeUserInput?: () => Promise<void>;
	private readonly canRun: () => boolean;
	private readonly inactivity?: () => ChatState["inactivity"];
	private readonly queuedRelays = new Set<string>();
	private selectedRelayIds: string[] = [];
	private readonly attemptedRelayIds = new Set<string>();
	private readonly canReply?: MainAgentOptions["canReply"];
	private readonly reply?: MainAgentOptions["reply"];
	private readonly sessionEvents: MainSessionEvents;
	private readonly inbox: MainInbox;

	constructor(paths: RallyPaths, events: EventLog, emit: (event: ChatEvent) => void, options: MainAgentOptions) {
		this.paths = paths;
		this.events = events;
		this.emit = emit;
		this.customTools = [...(options.customTools ?? [])];
		if (options.resources && options.toolProviders) this.customTools.push(createMainImageTool({
			providers: options.toolProviders, store: options.resources, owner: "main",
			active: () => !this.disposed && this.canRun(), publish: (id, refs) => this.publish(id, refs),
		}, (message, id, request) => this.claimImageRequest(message, id, request)));
		this.models = options.models;
		this.continuity = options.continuity;
		this.handoffCoach = options.handoffCoach;
		this.handoffRuntime = options.handoffRuntime;
		this.onRouterChanged = options.onRouterChanged;
		this.resources = options.resources;
		this.workspace = options.workspace;
		this.memory = options.memory;
		this.identity = options.identity;
		this.taskState = options.taskState;
		this.scheduleState = options.scheduleState;
		this.capabilities = options.capabilities;
		this.segmentBytes = options.segmentBytes ?? 20 * 1024 * 1024;
		this.segmentCompactions = options.segmentCompactions ?? 10;
		this.onSettled = options.onSettled;
		this.onRelayRead = options.onRelayRead;
		this.onAvailable = options.onAvailable;
		this.beforeInput = options.beforeInput;
		this.beforeUserTurn = options.beforeUserTurn;
		this.beforeUserInput = options.beforeUserInput;
		this.canRun = options.canRun ?? (() => true);
		this.inactivity = options.inactivity;
		this.canReply = options.canReply;
		this.reply = options.reply;
		this.inbox = new MainInbox({
			messages: this.messages, events, emit,
			state: () => this.state(), logLine: (line) => this.logLine(line),
			chatLine: (id) => this.chatLine(id, undefined, this.chatStartSeq), trimConversation: () => this.trimConversation(),
			disposed: () => this.disposed, pausing: () => Boolean(this.pausing), replacing: () => Boolean(this.replacing),
			localSubmissions: () => this.localSubmissions, session: () => this.session, model: () => this.model,
			isBusy: () => this.isBusy(), canRun: this.canRun, start: () => this.start(), available: () => this.available(),
			onAvailable: this.onAvailable, beforeInput: this.beforeInput, beforeUserTurn: this.beforeUserTurn,
			resources: this.resources, canReply: this.canReply, reply: this.reply,
		});
		this.sessionEvents = new MainSessionEvents({
			messages: this.messages, events, emit,
			segmentBytes: this.segmentBytes, segmentCompactions: this.segmentCompactions,
			session: () => this.session, header: () => this.header,
			setHeader: (header) => { this.header = header; }, setNotice: (notice) => { this.notice = notice; },
			isBusy: () => this.busy, setBusy: (busy) => this.setBusy(busy), setActivity: (activity) => this.setActivity(activity),
			refreshHeader: () => this.refreshHeader(), updateUsage: (manager) => this.updateUsage(manager),
			trimConversation: () => this.trimConversation(),
			addLine: (role, text) => this.addLine(role, text), addSystemLine: (text) => this.addSystemLine(text),
			logLine: (line) => this.logLine(line), allocLineId: () => this.allocateLineId(),
			activeInput: () => this.inbox.activeInput, inboxPaused: () => this.inbox.paused,
			setPaused: (paused) => this.inbox.setPaused(paused),
			inputError: () => this.inbox.inputError, setInputError: (error) => { this.inbox.inputError = error; },
			onSettled: this.onSettled, available: () => this.available(),
			takeAttemptedRelays: () => {
				const failed = [...this.attemptedRelayIds];
				this.queuedRelays.clear(); this.selectedRelayIds = []; this.attemptedRelayIds.clear();
				return failed;
			},
			ackSelectedRelays: () => {
				if (!this.selectedRelayIds.length) return;
				this.onRelayRead?.(this.selectedRelayIds);
				for (const id of this.selectedRelayIds) {
					this.queuedRelays.delete(id);
					this.attemptedRelayIds.delete(id);
				}
				this.selectedRelayIds = [];
			},
		});
		this.replay();
		this.inbox.recover();
	}

	isBusy(): boolean {
		return this.busy || Boolean(this.session?.isStreaming);
	}

	canReceiveRelay(): boolean {
		return !this.disposed && !this.replacing && !this.pausing && !this.inbox.activeInput?.source && !this.inbox.paused &&
			this.canRun() && Boolean(this.session && this.model) &&
			(this.inbox.preparing || this.isBusy() || !this.messages.some(line => line.delivery?.status === "queued"));
	}

	search(params: ChatSearchParams) {
		const result = searchChat({
			last: () => this.events.lastChatId(),
			find: id => this.chatLine(id),
			lines: options => this.chatLines(options),
		}, params);
		return { ...result, messages: result.messages.map(message => ({ ...message,
			quotable: this.quote({ id: message.id }) !== null,
			...(params.id ? chatEvidence(this.events, message.id, true) : {}),
			...(Buffer.byteLength(message.text, "utf8") > 16 * 1024 ? {
				text: clipText(message.text, 3000), truncated: true,
				detailsFile: saveDetails(join(this.paths.stateDir, "chat-details"), message.text, "txt"),
			} : {}),
		})) };
	}

	/** Read one original from its latest persisted version, with the current host copy if present. */
	private chatLine(id: number, toSeq?: number, afterSeq?:number): ChatLine | undefined {
		if (toSeq === undefined) {
			const live = this.messages.find(line => line.id === `#${id}`);
			if (live) return live;
			// A switched-back conversation's earlier lines predate chatStartSeq; their
			// latest copy is held in restoredLines (kept current by logLine).
			if (afterSeq === this.chatStartSeq && this.restoredLines.has(id)) return this.restoredLines.get(id);
		}
		for (const event of this.events.scan({ kinds:["chat_message"], key:`chat:${id}`, toSeq, afterSeq, reverse:true })) {
			return chatLineFromEvent(event) ?? undefined;
		}
	}

	private hasChatKey(key:string, afterSeq?:number): boolean {
		return !this.events.scanRows({kinds:["chat_message"],key,afterSeq,reverse:true}).next().done;
	}

	private *chatLines(options: {min?:number;max?:number;reverse?:boolean;since?:number;until?:number;limit?:number;afterSeq?:number}): IterableIterator<ChatLine> {
		// Restored (pre-reset) lines all carry lower ids than post-switch lines, so the
		// two blocks concatenate in id order; an updated restored line reappears in the
		// indexed block and is deduplicated by id.
		if (!this.restoredLines.size || options.afterSeq !== this.chatStartSeq) {
			yield* this.indexedChatLines(options);
			return;
		}
		const {min=1,max=this.events.lastChatId(),reverse} = options;
		let remaining = options.limit ?? Infinity;
		const restored = [...this.restoredLines.values()]
			.filter(line => { const n = Number(line.id.slice(1)); return n >= min && n <= max; })
			.sort((a,b) => reverse ? Number(b.id.slice(1)) - Number(a.id.slice(1)) : Number(a.id.slice(1)) - Number(b.id.slice(1)));
		const seen = new Set<number>();
		const blocks = reverse ? ["indexed", "restored"] : ["restored", "indexed"];
		for (const block of blocks) {
			if (remaining <= 0) return;
			const lines = block === "restored" ? restored : this.indexedChatLines({...options, limit: remaining});
			for (const line of lines) {
				const n = Number(line.id.slice(1));
				if (seen.has(n)) continue;
				seen.add(n);
				yield line;
				if (--remaining <= 0) return;
			}
		}
	}

	private *indexedChatLines(options: {min?:number;max?:number;reverse?:boolean;since?:number;until?:number;limit?:number;afterSeq?:number}): IterableIterator<ChatLine> {
		let {min=1,max=this.events.lastChatId()} = options;
		let remaining = options.limit ?? Infinity;
		while (min <= max && remaining > 0) {
			const count = Math.min(remaining,128);
			let scanned = 0;
			for (const id of this.events.chatIds({...options,min,max,limit:count})) {
				scanned++;
				if (options.reverse) max = id-1;
				else min = id+1;
				const line = this.chatLine(id, undefined, options.afterSeq);
				if (line) { yield line; remaining--; }
			}
			if (scanned < count) return;
		}
	}

	/** Retained originals across all logical conversations for a bounded-time memory pass. */
	history(since: number, until: number): ChatLine[] {
		return [...this.chatLines({since,until})].filter(line => line.at >= since && line.at <= until);
	}

	/** Current conversation only. Stable exclusive numeric ID cursor, pinned to the logical conversation. */
	historyPage(input: unknown): ChatPage {
		const { before, after, conversationId } = (input ?? {}) as {before?:unknown;after?:unknown;conversationId?:unknown};
		const reverse = before !== undefined;
		const cursor = reverse ? before : after;
		const logical = this.conversation?.id ?? "main";
		if (conversationId !== logical || (reverse && after !== undefined) || typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor <= 0)
			throw Error("CHAT_HISTORY_CURSOR_INVALID");
		const messages:ChatLine[] = [];
		let next: number | undefined;
		let bytes = 0;
		const range = reverse ? { max: cursor - 1 } : { min: cursor + 1 };
		for (const line of this.chatLines({...range,afterSeq:this.chatStartSeq,reverse,limit:CHAT_PAGE_LIMIT+1})) {
			const size = Buffer.byteLength(JSON.stringify(line));
			if (messages.length && (messages.length >= CHAT_PAGE_LIMIT || bytes + size > 512 * 1024)) {
				next = Number(messages.at(-1)!.id.slice(1));
				break;
			}
			messages.push(clone(line));
			bytes += size;
		}
		return {conversationId:logical, messages: reverse ? messages.reverse() : messages, next};
	}

	private chatWindowBefore(): number | undefined {
		const oldest = this.messages.at(-CHAT_HOT_LIMIT) ?? this.messages[0];
		if (!oldest) return undefined;
		const before = Number(oldest.id.slice(1));
		for (const id of this.restoredLines.keys()) if (id < before) return before;
		return this.events.chatIds({afterSeq:this.chatStartSeq,max:before-1,reverse:true,limit:1}).next().done ? undefined : before;
	}

	private trimConversation(): void {
		if (this.messages.length <= CHAT_HOT_LIMIT) return;
		this.messages.splice(0,this.messages.length,...chatHotWindow(this.messages,this.inbox.activeInput));
	}
	recentContext(count: number): TaskContext[] { return recentChatContext(this.messages, count, this.sessionEvents.contextBefore); }

	recentQuoteIds(): string[] {
		const ids: string[] = [];
		for (let index = this.messages.length - 1; index >= 0 && ids.length < 5; index--) {
			const line = this.messages[index];
			if (line.role === "user" && admittedLine(line)) ids.push(line.id);
		}
		return ids;
	}

	/** Freeze a user message (and optionally the confirmed proposal before it) into a Quote. */
	quote(ref: QuoteRef): Quote | null {
		const id = /^#[1-9]\d*$/.test(ref.id) ? Number(ref.id.slice(1)) : 0;
		if (!Number.isSafeInteger(id) || id < 1) return null;
		const line = this.chatLine(id,undefined,this.chatStartSeq);
		if (!line || line.role !== "user" || !admittedLine(line)) return null;
		let text = line.text;
		let kind: Quote["kind"] = "user";
		if (ref.withProposal) {
			let proposal:ChatLine | undefined;
			for (const item of this.chatLines({afterSeq:this.chatStartSeq,max:id-1,reverse:true})) {
				if (item.role === "user" && item.delivery && !["done","processing"].includes(item.delivery.status)) continue;
				proposal = item;
				break;
			}
			if (proposal?.role === "assistant" && proposal.text.trim()) {
				text = `${proposal.text}\n\n${line.text}`;
				kind = "proposal";
			} else return null;
		}
		return { messageId: line.id, kind, text, at: line.at, source: line.source, attachments: line.attachments?.map(ref => ({ ...ref })) };
	}

	/** Durable relay metadata deduplicates an ambiguous send after restart. */
	async sendRelay(items: RelayMessage[], mode: RelayMode): Promise<void> {
		if (this.inbox.preparing && mode !== "notice") mode = "nextTurn";
		await this.beforeInput?.();
		const session = this.session;
		if (!session || !this.canReceiveRelay()) throw new Error("主会话未就绪，中继保留待送");
		// A compacted-away record is not usable context: reinject that pending payload.
		const received = new Set(session.messages.flatMap((message) => message.role === "custom" && message.customType === "rally-relay" ? relayIds(message.details) : []));
		const pending = new Set(session.getPendingCustomMessages().flatMap((message) => message.customType === "rally-relay" ? relayIds(message.details) : []));
		const fresh = items.filter((item) => !received.has(item.id) && !this.queuedRelays.has(item.id) && !pending.has(item.id));
		const recovered = items.filter((item) => received.has(item.id));
		// Persistence in Pi is not an acknowledgement. Existing notices stay available
		// for an ordinary user turn without forcing a new model request.
		for (const item of [...fresh, ...recovered]) this.queuedRelays.add(item.id);
		if (!fresh.length && (!recovered.length || mode === "notice")) return;
		const ids = [...fresh, ...(mode === "notice" ? [] : recovered)].map((item) => item.id);
		const content = [...fresh.map((item) => compactDeleteRelay(item.text, join(this.paths.stateDir, "gate-manifests"))), ...(mode !== "notice" && recovered.length
			? [`<rally-resume relays="${recovered.map((item) => item.id).join(",")}">Process the relay facts already in history. Their delivery acknowledgement was interrupted; do not repeat completed actions.</rally-resume>`] : [])].join("\n\n");
		this.localSubmissions++;
		try {
			const payload = await attachmentMessage(this.resources?.(), content, items.flatMap(item => item.attachments ?? []), session.model);
			if (!this.canReceiveRelay() || session !== this.session) throw new Error(INACTIVITY_MESSAGE);
			await session.sendCustomMessage({ customType: "rally-relay", content: payload, display: false, details: { relayIds: ids } },
				mode === "notice" || mode === "nextTurn" ? { triggerTurn: false, deliverAs: "nextTurn" } : { triggerTurn: true, deliverAs: "steer" });
		} catch (error) {
			for (const item of fresh) this.queuedRelays.delete(item.id);
			throw error;
		} finally { this.localSubmissions--; this.available(); }
	}

	/** Surface a supervisor fact in the conversation (system line, docs 01 §6). */
	addSystemLine(text: string, relayId?: string, attachments?: ResourceRef[]): void {
		if (relayId && this.hasChatKey(`relay:${relayId}`, this.events.latest("chat_reset")?.seq)) return;
		this.addLine("system", text, false, relayId, undefined, attachments);
	}

	/** Lazily create the Pi session. Safe to call repeatedly. */
	async start(): Promise<void> {
		await this.pausing;
		if (this.disposed || this.session) return;
		if (!this.starting) {
			this.starting = this.create().finally(() => {
				this.starting = null;
			});
		}
		return this.starting;
	}

	/** Called after host startup/resume. A timer only checks local queue/connection state. */
	available(): void {
		if (this.disposed) return;
		this.inboxTimer ??= setInterval(() => this.available(), 15_000);
		this.inboxTimer.unref();
		this.inbox.drain();
		void this.inbox.flushReplies().catch(error => console.error("Inbox reply persistence failed", error));
	}

	state(): ChatState {
		return {
			inboxPaused: this.inbox.paused,
			inactivity: this.inactivity?.(),
			messages: this.messages.map(clone),
			historyBefore: this.chatWindowBefore(),
			header: { ...this.header },
			conversation: this.conversation && { ...this.conversation },
			busy: this.busy,
			model: this.model,
			thinkingLevel: this.thinkingLevel,
			thinkingLevels: [...this.thinkingLevels],
			notice: this.notice,
		};
	}

	/**
	 * Switch the main session model (and thinking level). Persisted by ModelStore so a restart
	 * restores the same choice. Only the main agent's model can be changed here (M1-C scope).
	 */
	async selectModel(input: SelectModelInput): Promise<ChatState> {
		await this.start();
		if (this.replacing) throw new Error("正在新建会话，请稍候。");
		const model = this.models.resolve(input.provider, input.model);
		if (!model) throw new Error(`找不到模型 ${input.provider}/${input.model}，请先在设置中保存该供应商`);
		if (input.thinkingLevel && !this.models.levelsFor(input.provider, input.model).includes(input.thinkingLevel)) throw new Error(`该模型不支持思考档位 ${input.thinkingLevel}`);
		const session = this.session;
		if (!session) throw new Error("主会话没有启动成功，无法切换模型");
		this.localSubmissions++;
		try {
			await session.setModel(model);
			if (input.thinkingLevel) session.setThinkingLevel(input.thinkingLevel);
			this.models.setActive({
				provider: input.provider,
				model: input.model,
				thinkingLevel: session.thinkingLevel as ThinkingLevelName,
			});
			this.refreshModelState();
			this.events.append("model_select", { provider: input.provider, model: input.model });
			return this.state();
		} catch (error) {
			this.fail(error);
			throw error;
		} finally { this.localSubmissions--; this.available(); }
	}

	/** Connector callbacks acknowledge durable acceptance, not the eventual model reply. */
	async receiveFromIm(text: string, source: ImSource): Promise<string | null> {
		if (this.disposed) throw Error("Rally 正在关闭，消息未接收");
		if (!text.trim() || this.hasChatKey(`im:${imKey(source)}`)) return null;
		const line = this.enqueue(text, [], source);
		await this.wakeInbox(line);
		return null;
	}

	/** Await one reply for callers that need it; connectors use receiveFromIm. */
	async sendFromIm(text: string, source: ImSource): Promise<string | null> {
		if (this.disposed) throw Error("Rally 正在关闭，消息未接收");
		if (!text.trim() || this.hasChatKey(`im:${imKey(source)}`)) return null;
		const line = this.enqueue(text, [], source);
		const result = this.inbox.waitReply(line.id);
		await this.wakeInbox(line);
		return result;
	}

	async send(text: string, attachmentIds: string[] = [], actor = "desktop", requestId?: string): Promise<void> {
		if (this.disposed) throw Error("Rally 正在关闭，消息未接收");
		if (!text.trim() && !attachmentIds.length) return;
		const submissionId = requestId ? `${actor}:${requestId}` : undefined;
		if (submissionId && this.hasChatKey(`submission:${submissionId}`)) return;
		const resources = this.resources?.();
		if (attachmentIds.length && !resources) throw Error("附件资源库不可用");
		const attachments = resources ? resolveAttachments(resources, attachmentIds, actor) : [];
		const line = this.enqueue(text, attachments, undefined, submissionId);
		await this.wakeInbox(line);
	}

	private enqueue(text: string, attachments: ResourceRef[], source?: ImSource, submissionId?: string): ChatLine {
		const line: ChatLine = { id: this.allocateLineId(), role: "user", text, at: Date.now(), streaming: false,
			delivery: { status: "queued" }, source, submissionId, ...(attachments.length ? { attachments } : {}) };
		if (attachments.length) this.resources?.().retain(`message:${line.id}`, attachments.map(ref => ref.id));
		// The message and its queued state are one append: no crash gap between acceptance and intake.
		this.logLine(line);
		this.messages.push(line);
		this.trimConversation();
		this.emit({ type: "message", message: clone(line) });
		return line;
	}

	private async wakeInbox(line: ChatLine): Promise<void> {
		try {
			await this.beforeUserInput?.();
			await this.beforeInput?.();
			await this.start();
			if (this.disposed) return;
			this.inbox.setPaused(false);
			this.available();
			this.onAvailable?.();
		} catch (error) {
			// The periodic queue check can admit this line while startup hooks await.
			if (this.disposed || line.delivery?.status !== "queued") return;
			this.inbox.setDelivery(line, { status: "failed", notStarted: true, error: String(error) });
			this.inbox.failWaiter(line.id, "消息已保存，但处理失败，请在 Rally 中重试。");
		}
	}

	async updateInbox(input: unknown): Promise<void> { return this.inbox.update(input); }

	async abort(): Promise<void> {
		this.handoffAttempt?.abort.abort();
		this.inbox.setPaused(true);
		this.inbox.inputError = "已停止处理；请核对已有进展。";
		const session = this.session;
		if (!session) return;
		try { await session.abort(); }
		catch (error) { this.fail(error); }
	}

	/**
	 * Compact model context in place. UI history and quote IDs remain intact.
	 */
	async reset(): Promise<boolean> {
		if (!this.canRun()) { this.addSystemLine(INACTIVITY_MESSAGE); return false; }
		await this.start();
		if (!this.session || !this.model) { this.addSystemLine("请先选择主 agent 模型再整理上下文。"); return false; }
		if (this.replacing || this.inbox.turn || this.localSubmissions || this.isBusy() || !this.session.isIdle) { this.addSystemLine("请等待当前回复结束后再整理上下文。"); return false; }
		this.setBusy(true);
		try {
			await this.session.compact("Preserve user goals, quoted message IDs, task IDs, decisions and unresolved questions. Never invent user quotes.");
			this.events.append("chat_compacted", {});
			this.addSystemLine("上下文已整理，对话历史与原话引用保留。");
			return true;
		} catch (error) {
			this.fail(error);
			return false;
		} finally {
			this.setBusy(false);
			this.available();
		}
	}

	/** Journal the successful compaction count alongside the Pi cursor. A crash between Pi's append and this checkpoint
	 * only needs the missing suffix; a rotation keeps the latest leaf ID in the new segment. */
	private writeUsage() {
		if (this.usageWriteFailed) return false;
		try {
			this.events.append("router_usage", { logicalId: this.conversation?.id ?? "main", epoch: this.execution?.epoch ?? 0, ...this.usage, attemptedWindow: this.attemptedWindow });
			return true;
		} catch (error) {
			// Keep the existing writer. Never spend a model call without a durable attempt reservation.
			this.usageWriteFailed = true;
			console.warn("Automatic Router handoff suspended: cannot persist usage", error);
			return false;
		}
	}

	private updateUsage(manager: SessionManager) {
		const leaf = manager.getLeafId();
		if (this.usage.leaf === leaf) return;
		const next = { ...this.usage, leaf };
		let id = leaf;
		while (id && id !== this.usage.leaf) {
			const entry = manager.getEntry(id);
			if (!entry) throw Error("ROUTER_USAGE_MISSING_ENTRY");
			if (entry.type === "compaction") next.compactions++;
			id = entry.parentId;
		}
		if (id !== this.usage.leaf) return this.recountUsage(manager); // cursor belonged to a different branch
		this.usage = next;
		this.writeUsage();
	}

	private recoverUsage(manager: SessionManager) {
		const saved = this.events.latest("router_usage")?.data;
		this.attemptedWindow = typeof saved?.attemptedWindow === "number" ? saved.attemptedWindow : undefined;
		this.usage = emptyUsage();
		if (saved && saved.logicalId === (this.conversation?.id ?? "main") && saved.epoch === (this.execution?.epoch ?? 0) &&
			Number.isSafeInteger(saved.compactions) && Number(saved.compactions) >= 0 &&
			(typeof saved.leaf === "string" && manager.getEntry(saved.leaf) || saved.leaf === null)) {
			this.usage = { leaf: saved.leaf as string | null, compactions: Number(saved.compactions) };
			this.updateUsage(manager);
			return;
		}
		this.recountUsage(manager);
	}

	private recountUsage(manager: SessionManager): void {
		// A one-time upgrade of the active Pi execution (or out-of-band branch change), not a Coach history scan.
		// Physical rotation preserved ID/timestamp pairs; copied tails count once.
		this.usage = emptyUsage();
		if (!manager.getHeader()?.segmentCompactionId) { this.updateUsage(manager); return; }
		const seen = new Set<string>(), files = new Set<string>();
		let segment = manager;
		for (;;) {
			for (const entry of segment.getBranch()) {
				if (entry.type === "compaction") seen.add(entry.id + ":" + entry.timestamp);
			}
			const h = segment.getHeader(), parent = h?.parentSession;
			if (!h?.segmentCompactionId || !parent || dirname(parent) !== manager.getSessionDir() || extname(parent) !== ".jsonl" || files.has(parent) || !existsSync(parent)) break;
			files.add(parent); segment = SessionManager.open(parent, manager.getSessionDir(), manager.getCwd());
		}
		this.usage.compactions = seen.size;
		this.usage.leaf = manager.getLeafId();
		this.writeUsage();
	}

	/** Called only by the shared Coach scheduler after memory maintenance. An idle poll alone
	 * must never start a model call, including after a restart or a daytime compaction. */
	async tryQuietHandoff(windowStart: number, stillEligible: () => boolean, signal?: AbortSignal): Promise<boolean> {
		if (this.usage.compactions < QUIET_HANDOFF_COMPACTIONS || this.attemptedWindow === windowStart ||
			this.usageWriteFailed || !this.session?.isIdle || this.handoffAttempt || this.inbox.paused ||
			hasPendingInbox(this.messages) || this.isBusy() || !this.canRun() || signal?.aborted || !stillEligible()) return false;
		try {
			await this.handoff(signal, { windowStart, stillEligible });
			return true;
		} catch (error) {
			if (!signal?.aborted) console.warn("Silent Router handoff deferred:", error instanceof Error ? error.message : error);
			return false;
		}
	}

	/**
	 * Only run between turns. Generation never stops the old Router or consumes
	 * its inbox. Any new event invalidates the snapshot. The single router_handoff append selects
	 * BOTH the execution directory and its private seed; uncommitted directories are not candidates
	 * for cold restore. No user message, Worker action, relay ACK or model inference is synthesized.
	 */
	async handoff(signal?: AbortSignal, quiet?: QuietHandoff): Promise<void> {
		await this.start();
		const old = this.session;
		if (!old?.model || !this.handoffCoach || !this.handoffRuntime || this.handoffAttempt)
			throw Error("ROUTER_HANDOFF_UNAVAILABLE");
		const base = this.execution, leaf = old.sessionManager.getLeafId();
		const initialSeq = this.events.lastSeq();
		const logicalId = this.conversation?.id ?? "main", baseEpoch = base?.epoch ?? 0;
		const selection = old.model, thinking = old.thinkingLevel;
		const runtime = this.handoffRuntime();
		const abort = new AbortController();
		const stop = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
		const ready = () => {
			stop.throwIfAborted();
			if (this.session !== old || this.execution !== base || old.sessionManager.getLeafId() !== leaf ||
				old.model !== selection || old.thinkingLevel !== thinking || this.disposed || this.pausing ||
				!this.canRun() || this.isBusy() || !old.isIdle || this.replacing || this.inbox.turn || this.localSubmissions ||
				this.inbox.replying || (quiet && (!quiet.stillEligible() || this.inbox.paused || hasPendingInbox(this.messages))))
				throw Error("ROUTER_HANDOFF_STALE_OR_BUSY");
		};
		ready();
		// A paired transcript alone isn't enough: an undelivered user input or an opaque extension
		// message could still be staged in Pi. Only host-owned relay notices can be restaged by ID.
		const pending = new Set<string>();
		for (const message of old.messages) {
			if (message.role === "assistant") for (const block of message.content) {
				if (block.type === "toolCall") pending.add(block.id);
			}
			if (message.role === "toolResult" && !pending.delete(message.toolCallId)) throw Error("ROUTER_HANDOFF_UNPAIRED_TOOL");
		}
		if (pending.size) throw Error("ROUTER_HANDOFF_UNPAIRED_TOOL");
		const knownRelays = new Set(runtime.relays.map(item => item.id));
		if ([...old.getPendingCustomMessages(), ...old.agent.peekQueuedMessages()].some(message => {
			if (message.role !== "custom" || message.customType !== "rally-relay" || !this.onRouterChanged) return true;
			const ids = relayIds(message.details);
			return !ids.length || ids.some(id => !knownRelays.has(id));
		})) throw Error("ROUTER_HANDOFF_INPUT_PENDING");
		if (quiet) {
			// Reserve only after the safety checks. A failed/crashed model call must wait for a
			// new window; a busy Router that never started inference may still try later tonight.
			if (this.usage.compactions < QUIET_HANDOFF_COMPACTIONS || this.attemptedWindow === quiet.windowStart)
				throw Error("ROUTER_HANDOFF_NOT_DUE");
			this.attemptedWindow = quiet.windowStart;
			if (!this.writeUsage()) throw Error("ROUTER_HANDOFF_NOT_DURABLE");
		}
		// The reservation itself advances the host revision; fence all subsequent changes.
		const asOfSeq = initialSeq + (quiet ? 1 : 0);
		const revision = this.continuity?.currentRevision?.();
		const current = () => {
			ready();
			if (this.events.lastSeq() !== asOfSeq || this.continuity?.currentRevision?.() !== revision)
				throw Error("ROUTER_HANDOFF_STALE");
		};
		current();
		const stopOnChange = this.events.onAppend(() => { if (!this.switching) abort.abort(Error("ROUTER_HANDOFF_STALE")); });
		const handoff = async () => {
			const executionId = randomUUID();
			const oldDir = this.conversation ? join(this.paths.sessionsMainDir, this.conversation.id) : this.paths.sessionsMainDir;
			const dir = join(oldDir, ".routers", executionId);
			let next: AgentSession | undefined, unwatch: (() => void) | undefined, file: string | undefined;
			try {
				// Pi already projects the current summary/index and uncompacted suffix. No archive scan.
				const document = await buildRouterHandoff({ coach: this.handoffCoach!, messages: old.messages, runtime, logicalId, baseEpoch, asOfSeq,
					budget: this.continuity?.budget ?? old.settingsManager.getContinuityCompactionBudget() ?? { summary: 4096, index: 1024 }, signal: stop });
				current();
				const view = renderRouterHandoff(document);
				const manager = SessionManager.create(this.paths.mainCwd, dir);
				file = manager.getSessionFile();
				if (!file) throw Error("ROUTER_HANDOFF_NO_FILE");
				manager.appendCustomMessageEntry("rally-router-handoff", view, false, document);
				const execution = { id: executionId, epoch: baseEpoch + 1, seedFile: basename(file), snapshotId: document.header.snapshotId,
					digest: seedDigest(document, view) };
				const prepared = await this.prepareSession(this.openExecution(oldDir, execution));
				next = prepared.session;
				if (!next.model || next.model.id !== selection.id || next.model.provider !== selection.provider ||
					next.thinkingLevel !== thinking) throw Error("ROUTER_HANDOFF_MODEL_CHANGED");
				await next.validateContinuityProjection(await prepared.preview(stop), next.model);
				current();
				if (JSON.stringify(this.handoffRuntime!()) !== JSON.stringify(runtime)) throw Error("ROUTER_HANDOFF_RUNTIME_CHANGED");
				unwatch = this.watch(next);
				this.switching = true;
				try {
					this.events.append("router_handoff", { logicalId, baseEpoch, epoch: execution.epoch, executionId,
						snapshotId: execution.snapshotId, seedFile: execution.seedFile, digest: execution.digest, asOfSeq,
						intentFloor: this.messages.filter(line => line.delivery?.status === "queued" ||
							line.delivery?.status === "failed" && line.delivery.notStarted).map(line => line.id) });
					// No await and no user callbacks between commit and revocation of the old lease.
					this.execution = execution;
					this.usage = emptyUsage();
					this.markRouterIntentFloor();
					this.session = next; next = undefined;
					const previousListener = this.unsubscribe;
					this.unsubscribe = unwatch; unwatch = undefined;
					previousListener?.();
					this.queuedRelays.clear(); this.selectedRelayIds = []; this.attemptedRelayIds.clear();
				} finally { this.switching = false; }
				// Do not call onSettled: that denotes an actual model turn and may resolve gates.
				try { this.onRouterChanged?.(); } catch (error) { console.error("Committed Router relay refresh failed", error); }
				try { this.refreshModelState(); } catch (error) { console.error("Committed Router UI refresh failed", error); }
			} finally {
				if (this.session !== old) await closeRoleSession(old).catch(error => console.error("Retired Router cleanup failed", error));
				if (next) await closeRoleSession(next);
				unwatch?.();
				if (file && this.execution?.id !== executionId) {
					// A killed preparer can leave an orphan; startup never selects that directory.
					try { unlinkSync(file); rmdirSync(dir); } catch { /* ignore incomplete private candidate */ }
				}
			}
		};
		const done = handoff();
		this.handoffAttempt = { done, abort };
		try { await done; }
		finally { this.handoffAttempt = undefined; stopOnChange(); }
	}

	private openExecution(logicalDir: string, execution: NonNullable<MainAgent["execution"]>) {
		const dir = join(logicalDir, ".routers", execution.id), seed = join(dir, execution.seedFile);
		if (!existsSync(seed) || !statSync(seed).size) throw Error("ROUTER_HANDOFF_COMMITTED_SEED_MISSING");
		const initial = SessionManager.open(seed, dir, this.paths.mainCwd);
		const entry = initial.getBranch().find(item => item.type === "custom_message" && item.customType === "rally-router-handoff");
		if (entry?.type !== "custom_message" || (entry.details as {header?: {snapshotId?: string}} | undefined)?.header?.snapshotId !== execution.snapshotId ||
			seedDigest(entry.details, entry.content) !== execution.digest)
			throw Error("ROUTER_HANDOFF_COMMITTED_SEED_INVALID");
		// Only segments in this UUID-private execution directory belong to the committed writer.
		const current = SessionManager.continueRecent(this.paths.mainCwd, dir);
		if (!current.getEntries().length) throw Error("ROUTER_HANDOFF_COMMITTED_SESSION_INVALID");
		return current;
	}

	async newConversation(): Promise<void> {
		await this.start();
		this.assertCanReplaceSession("新建会话");
		await this.replaceSession(this.create({ kind: "new", id: randomUUID() }));
	}

	/** Every main conversation in the event log, most recently active first. */
	listConversations(): ConversationSummary[] { return listConversationSummaries(this.events.all()); }

	/**
	 * Make a past conversation live again: its Pi session dir is reopened and its
	 * lines restored from the event log. Persisted as a chat_reset carrying
	 * `switched: true`, so replay (and reset-seq change detection elsewhere)
	 * treats it as the current conversation without losing its earlier segments.
	 */
	async switchConversation(id: string): Promise<ChatState> {
		await this.start();
		if (id === (this.conversation?.id ?? LEGACY_CONVERSATION_ID)) return this.state();
		if (id !== LEGACY_CONVERSATION_ID && !CONVERSATION_ID_PATTERN.test(id)) throw new Error("会话不存在或已删除。");
		const target = parseConversations(this.events.all()).conversations.get(id);
		if (!target) throw new Error("会话不存在或已删除。");
		this.assertCanReplaceSession("切换会话");
		const lines = [...target.lines.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
		await this.replaceSession(this.create({ kind: "switch", id, startedAt: target.startedAt, lines }));
		return this.state();
	}

	private assertCanReplaceSession(action: string): void {
		if (this.disposed || !this.session) throw new Error("主会话未就绪，请稍后再试。");
		if (this.replacing || this.inbox.turn || this.localSubmissions || this.isBusy() || !this.session.isIdle) {
			throw new Error(`请等待当前回复或整理结束后再${action}。`);
		}
		if (hasPendingInbox(this.messages)) {
			throw new Error(`请先处理或撤回收件箱中的待处理消息，再${action}。`);
		}
	}

	private async replaceSession(operation: Promise<void>): Promise<void> {
		this.replacing = operation;
		try { await operation; }
		finally {
			this.replacing = undefined;
			if (!this.disposed) { this.available(); this.onAvailable?.(); }
		}
	}

	/** A queued line is not historical authorization: it becomes a fresh intent when admitted later. */
	private markRouterIntentFloor(): void {
		this.routerIntentFloor = { lastId: this.nextLine - 1, unadmitted: new Set(this.messages
			.filter(line => line.delivery?.status === "queued" || line.delivery?.status === "failed" && line.delivery.notStarted)
			.map(line => line.id)) };
	}

	/** Never include bodies or connector identifiers in the handoff state. */
	handoffInbox() {
		return this.messages.flatMap(line => {
			const d = line.delivery;
			if (!d) return [];
			if (d.reply) return [{ id: line.id, state: "reply_" + d.reply.status }];
			return d.status === "done" ? [] : [{ id: line.id, state: d.status }];
		});
	}

	/** Close inference, compaction, cache warming and transports without clearing history. */
	pause(): Promise<void> {
		if (this.pausing) return this.pausing;
		this.handoffAttempt?.abort.abort();
		const current = this.session;
		const closing = current ? closeRoleSession(current) : undefined;
		this.pausing = (async () => {
			const results = await Promise.allSettled([closing, this.starting, this.replacing, this.inbox.turn, this.handoffAttempt?.done.catch(() => {})]);
			const session = this.session;
			if (session && session !== current) await closeRoleSession(session);
			this.unsubscribe?.();
			this.unsubscribe = null;
			this.session = null;
			this.queuedRelays.clear();
			this.sessionEvents.finishStreaming();
			this.inbox.recover();
			this.setBusy(false);
			const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
			if (errors.length) throw new AggregateError(errors, "Main session pause failed");
		})().finally(() => { this.pausing = undefined; });
		return this.pausing;
	}

	dispose(): Promise<void> {
		if (this.disposal) return this.disposal;
		this.disposed = true;
		this.handoffAttempt?.abort.abort();
		clearInterval(this.inboxTimer);
		this.inbox.resolveAllWaiters();
		this.unsubscribe?.();
		this.unsubscribe = null;
		const session = this.session;
		this.session = null;
		this.disposal = Promise.allSettled([
			this.pausing,
			this.handoffAttempt?.done.catch(() => {}),
			this.inbox.turn,
			this.starting,
			this.replacing,
			session ? closeRoleSession(session) : undefined,
		]).then((results) => {
			const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
			if (errors.length) throw new AggregateError(errors, "Main session shutdown failed");
		});
		return this.disposal;
	}

	/** No target resumes the current conversation; a target replaces it (fresh, or switched back to). */
	private async create(target?: { kind: "new"; id: string } | { kind: "switch"; id: string; startedAt: number; lines: ChatLine[] }): Promise<void> {
		let candidate: AgentSession | undefined;
		try {
			const fresh = target?.kind === "new";
			const id = target ? (target.id === LEGACY_CONVERSATION_ID ? undefined : target.id) : this.conversation?.id;
			const dir = id ? join(this.paths.sessionsMainDir, id) : this.paths.sessionsMainDir;
			if (target?.kind === "switch") mkdirSync(dir, { recursive: true });
			// The router execution belongs to the logical conversation: a switch reloads
			// that conversation's handoff chain, committed only with the chat_reset below.
			const router = target?.kind === "switch" ? this.loadRouterState(target.id === LEGACY_CONVERSATION_ID ? "main" : target.id)
				: target ? { execution: undefined, floor: undefined }
				: { execution: this.execution, floor: this.routerIntentFloor };
			const sessionManager = router.execution ? this.openExecution(dir, router.execution) :
				fresh ? SessionManager.create(this.paths.mainCwd, dir) : SessionManager.continueRecent(this.paths.mainCwd, dir);
			if (!fresh) repairDeleteGateContext(sessionManager, join(this.paths.stateDir, "gate-manifests"));
			if (!target) { this.recoverUsage(sessionManager); this.sessionEvents.rotateSession(sessionManager); }
			else if (!fresh) this.sessionEvents.rotateSession(sessionManager);
			const { session, modelFallbackMessage } = await this.prepareSession(sessionManager);
			candidate = session;
			if (this.disposed) { await closeRoleSession(session); return; }
			const previous = this.session;
			if (target) {
				// A message may have arrived while the replacement session was loading.
				if (hasPendingInbox(this.messages)) {
					throw Error(`新消息已进入收件箱，请先处理或撤回后再${fresh ? "新建" : "切换"}会话。`);
				}
				const event = target.kind === "new"
					? this.events.append("chat_reset", { conversationId: target.id })
					: this.events.append("chat_reset", {
						conversationId: target.id === LEGACY_CONVERSATION_ID ? null : target.id,
						switched: true,
					});
				// `at` stays the conversation's own start, so its questions/history boundary survive the switch.
				this.conversation = target.kind === "new" ? { id: target.id, at: event.at }
					: target.id === LEGACY_CONVERSATION_ID ? undefined : { id: target.id, at: target.startedAt || event.at };
				this.execution = router.execution;
				this.routerIntentFloor = router.floor;
				if (fresh) this.usage = emptyUsage();
				this.chatStartSeq = event.seq;
				this.restoredLines = target.kind === "switch"
					? new Map(target.lines.map(line => [Number(line.id.slice(1)), line])) : new Map();
				this.unsubscribe?.();
				this.messages.length = 0;
				if (target.kind === "switch") {
					this.messages.push(...chatHotWindow(target.lines));
					// An uncertain turn/reply in that conversation is interrupted/unknown, never resumed.
					this.inbox.recover();
				}
				this.sessionEvents.contextBefore = undefined;
				this.sessionEvents.resetStreaming();
				this.sessionEvents.toolLines.clear();
				this.queuedRelays.clear(); this.selectedRelayIds = []; this.attemptedRelayIds.clear();
				if (fresh) this.inbox.setPaused(false);
			}
			this.session = session;
			candidate = undefined;
			// Usage is journaled under the committed conversation/execution, so a
			// switch recovers it only now (startup/resume recovered it pre-prepare).
			if (target?.kind === "switch") this.recoverUsage(sessionManager);
			this.unsubscribe = this.watch(session);
			this.notice = modelFallbackMessage ?? null;
			this.busy = session.isStreaming;
			this.refreshModelState();
			if (previous) {
				await closeRoleSession(previous).catch(error => console.error("Previous main session cleanup failed", error));
				if (!this.disposed) this.onSettled?.(false);
			}
		} catch (error) {
			if (candidate) await closeRoleSession(candidate);
			if (target || this.disposed) throw error;
			this.session = null;
			this.model = null;
			this.thinkingLevel = null;
			this.thinkingLevels = [];
			this.notice = error instanceof Error ? error.message : String(error);
			this.addLine("system", `主会话启动失败：${this.notice}`);
			this.emit({ type: "snapshot", state: this.state() });
		}
	}

	/** A candidate is inert until its durable route commits. A retired session never regains rights. */
	private async prepareSession(sessionManager: SessionManager) {
		let owner: AgentSession | undefined;
		const owns = () => !!owner && this.session === owner && !this.switching && !this.disposed && !this.pausing && this.canRun();
		const runtime = await this.models.whenReady();
		const selection = this.models.selection();
		const result = await createRoleSession({
			canRun: owns, onSessionCreated: session => { owner = session; },
			cwd: this.paths.mainCwd, agentDir: this.paths.agentDir, modelRuntime: runtime ?? undefined,
			model: selection?.model, thinkingLevel: selection?.thinkingLevel, sessionManager,
			rolePrompt: MAIN_SYSTEM_PROMPT, tools: MAIN_TOOLS,
			customTools: this.customTools.map(tool => ({ ...tool, execute: (...args) => {
				if (!owns()) throw Error("ROUTER_NOT_CURRENT");
				// Recovered prose cannot create new work or issue a fresh approval/resume from an old quote.
				// Human UI decisions, running Workers, reconciliation, denial and escalation do not pass here.
				const input = args[1] as {decision?: unknown; quotes?: unknown} | undefined;
				if (this.routerIntentFloor && (FRESH_HANDOFF_INTENT.has(tool.name) ||
					(tool.name === "gate_decide" && input?.decision === "allow"))) {
					const refs: unknown = input?.quotes;
					const floor = this.routerIntentFloor;
					if (this.inbox.activeInput?.delivery?.status !== "processing" || !Array.isArray(refs) || !refs.some(ref => typeof ref?.id === "string" && ref.id === this.inbox.activeInput?.id &&
						(Number(ref.id.slice(1)) > floor.lastId || floor.unadmitted.has(ref.id)) && this.quote(ref)))
						throw Error("HANDOFF_HISTORICAL_INTENT: check existing work/approvals. This action needs the currently processing user request as its basis; escalate pending gates if needed.");
				}
				return tool.execute(...args);
			} })),
			...(this.resources ? { extensions: [resourceTools({ store: this.resources, owner: "main", cwd: () => this.workspace?.().defaultWorkspace ?? this.paths.mainCwd,
				roots: () => [this.workspace?.().defaultWorkspace ?? this.paths.mainCwd], active: owns,
				publish: (id, refs) => { if (!owns()) throw Error("ROUTER_NOT_CURRENT"); return this.publish(id, refs); } })], extensionTools: ["resource_publish"] } : {}),
		});
		const { session } = result;
		const context = installContextHooks(session, {
			stateDir: this.paths.stateDir, owns,
			queuedRelays: this.queuedRelays, attemptedRelayIds: this.attemptedRelayIds,
			setSelectedRelayIds: (ids) => { this.selectedRelayIds = ids; },
			scheduleState: this.scheduleState, identity: this.identity, capabilities: this.capabilities,
			taskState: this.taskState, memory: this.memory, workspace: this.workspace,
		});
		if (this.continuity) session.setContinuityCompaction({ ...this.continuity,
			budget: this.continuity.budget ?? session.settingsManager.getContinuityCompactionBudget(),
			previewContext: context.previewContext,
		});
		return { ...result, preview: context.preview };
	}

	private watch(session: AgentSession) {
		return session.subscribe(event => { if (!this.disposed && !this.switching && this.session === session) this.sessionEvents.handle(event); });
	}

	/** Re-apply the persisted model after providers were edited, so new URL/key take effect live. */
	async reapplyActiveModel(): Promise<void> {
		if (this.replacing) await this.replacing.catch(() => {});
		const session = this.session;
		if (!session) return;
		const active = this.models.activeSelection;
		if (!active) {
			if (this.model) this.addLine("system", "当前模型已不可用，请重新选择模型。");
			this.refreshModelState();
			return;
		}
		const model = this.models.resolve(active.provider, active.model);
		if (!model) {
			this.addLine("system", "当前模型已不可用，请在对话框底部的模型选择器中重新选择。");
			this.refreshModelState();
			return;
		}
		this.localSubmissions++;
		try {
			await session.setModel(model);
			await session.setThinkingLevel(active.thinkingLevel);
			this.refreshModelState();
		} catch (error) {
			this.fail(error);
		} finally { this.localSubmissions--; this.available(); }
	}

	/** Re-read model + thinking facts from the live session and push a snapshot. */
	private refreshModelState(): void {
		const session = this.session;
		const label = this.models.selection() && session?.model ? `${session.model.provider}/${session.model.id}` : null;
		// Pi falls back to a placeholder "unknown/unknown" model when no provider is configured.
		this.model = label && !label.startsWith("unknown/") ? label : null;
		this.thinkingLevel = this.model ? (session?.thinkingLevel ?? null) : null;
		this.thinkingLevels = this.model ? (session?.getAvailableThinkingLevels() ?? []) : [];
		this.refreshHeader();
		this.emit({ type: "snapshot", state: this.state() });
		this.onAvailable?.();
		this.available();
	}


	private addLine(role: ChatRole, text: string, streaming = false, relayId?: string, source?: ImSource, attachments?: ResourceRef[]): ChatLine {
		const line: ChatLine = { id: this.allocateLineId(), role, text, at: Date.now(), streaming, relayId, source, ...(attachments?.length ? { attachments } : {}) };
		if (attachments?.length) this.resources?.().retain(`message:${line.id}`, attachments.map(ref => ref.id));
		this.messages.push(line);
		this.trimConversation();
		if (!streaming) this.logLine(line);
		this.emit({ type: "message", message: clone(line) });
		return line;
	}

	private claimImageRequest(messageId: string, toolCallId: string, request: string): (parametersRejected: boolean) => void {
		const index = this.messages.findLastIndex(message => message.role === "user" && (this.inbox.activeInput ? message.id === this.inbox.activeInput.id : message.delivery?.status !== "queued" && message.delivery?.status !== "cancelled"));
		if (index < 0 || this.messages[index].id !== messageId) throw Error("主对话生图需要引用最近一条明确授权的用户消息");
		const preceding = this.messages.slice(index + 1).flatMap(line => line.toolCalls ?? []).filter(call => call.name === "image_gen" && call.id !== toolCallId);
		const previous = this.imageAttempt?.messageId === messageId ? this.imageAttempt : undefined;
		if (previous) {
			if (!previous.canCorrect || !preceding.some(call => call.id === previous.toolCallId && call.status === "error")) {
				throw Error("主对话每条请求只能生成一次单张图片；批量生成或设计请发布任务");
			}
			if (previous.request === request) throw Error("参数没有变化，请按提供商文档调整参数，或向用户索要文档");
		} else if (preceding.some(call => call.status !== "running")) {
			throw Error("这条请求已有生图尝试；若仍需生成图片，请让用户在新的消息里确认");
		}
		const attempt = { messageId, toolCallId, request, canCorrect: false };
		this.imageAttempt = attempt;
		return (parametersRejected) => { if (!previous && parametersRejected) attempt.canCorrect = true; };
	}

	private publish(toolCallId: string, attachments: ResourceRef[]): void {
		const line = this.sessionEvents.toolLines.get(toolCallId);
		if (!line) throw Error("找不到附件对应的工具调用");
		this.resources?.().retain(`message:${line.id}`, attachments.map(ref => ref.id));
		line.attachments = [...new Map([...(line.attachments ?? []), ...attachments].map(ref => [ref.id, ref])).values()];
		const call = line.toolCalls?.find(call => call.id === toolCallId);
		if (call) call.attachments = attachments;
		this.logLine(line); this.emit({ type: "message", message: clone(line) });
	}

	private allocateLineId(): string {
		this.nextLine = Math.max(this.nextLine, this.events.lastChatId() + 1);
		return `#${this.nextLine++}`;
	}

	private logLine(line: ChatLine): void {
		if (this.restoredLines.has(Number(line.id.slice(1)))) this.restoredLines.set(Number(line.id.slice(1)), line);
		this.events.append("chat_message", {
			n: Number(line.id.slice(1)),
			role: line.role,
			text: line.text,
			at: line.at,
			toolCalls: line.toolCalls,
			blocks: line.blocks,
			relayId: line.relayId,
			source: line.source,
			attachments: line.attachments,
			delivery: line.delivery,
			replyTo: line.replyTo,
			submissionId: line.submissionId,
		});
	}

	private refreshHeader(): void {
		const usage = this.model ? this.session?.getContextUsage() : undefined;
		const reserve = this.session?.settingsManager.getCompactionReserveTokens(this.session.model) ?? 0;
		const threshold = usage ? Math.max(0, 1 - reserve / usage.contextWindow) : 0;
		// Leave 30 percentage points before the configured trigger; warn proportionally
		// earlier for models with an unusually low threshold.
		const warning = Math.max(threshold / 2, threshold - 0.3);
		const showCompact = usage?.tokens != null && usage.tokens > 0 && usage.tokens >= warning * usage.contextWindow;
		const showNewConversation = this.usage.compactions >= NEW_CONVERSATION_COMPACTIONS;
		if (this.header.showCompact === showCompact && this.header.showNewConversation === showNewConversation) return;
		this.header = { ...this.header, showCompact, showNewConversation };
		this.emit({ type: "header", header: this.header });
	}

	private setActivity(activity: ChatActivity | null): void {
		if (this.header.activity === activity) return;
		this.header = { ...this.header, activity };
		this.emit({ type: "header", header: this.header });
	}

	private setBusy(busy: boolean): void {
		if (!busy) this.setActivity(null);
		if (this.busy === busy) return;
		this.busy = busy;
		this.emit({ type: "busy", busy });
	}

	private fail(error: unknown): void {
		this.sessionEvents.loopFailed = true;
		this.header = { ...this.header, loopResult: { outcome: "error", at: Date.now() } };
		this.emit({ type: "header", header: this.header });
		const message = error instanceof Error ? error.message : String(error);
		this.sessionEvents.finishStreaming();
		this.addLine("system", `出错了：${message}`);
		this.setBusy(false);
	}

	/**
	 * The committed router execution + intent floor for one logical conversation.
	 * Handoffs of other conversations (fork switching) are not this chain; a corrupt
	 * link in this conversation's chain is still fatal.
	 */
	private loadRouterState(logicalId: string, floorAfterSeq?: number): { execution: MainAgent["execution"]; floor: MainAgent["routerIntentFloor"] } {
		let execution: MainAgent["execution"];
		let floor: MainAgent["routerIntentFloor"];
		for (const event of this.events.scan({kinds:["router_handoff"]})) {
			if (event.data.logicalId !== logicalId) continue;
			const { executionId, epoch, baseEpoch, seedFile, snapshotId, asOfSeq, digest, intentFloor } = event.data;
			if (baseEpoch !== (execution?.epoch ?? 0) ||
				epoch !== Number(baseEpoch) + 1 || asOfSeq !== event.seq - 1 || typeof executionId !== "string" ||
				!/^[a-f0-9-]{36}$/.test(executionId) || typeof seedFile !== "string" || !/^[A-Za-z0-9_-]+\.jsonl$/.test(seedFile) ||
				typeof snapshotId !== "string" || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw Error("ROUTER_COMMIT_INVALID");
			execution = { id:executionId, epoch:Number(epoch), seedFile, snapshotId, digest };
			const lastId = this.events.lastChatId(event.seq - 1);
			const unadmitted = Array.isArray(intentFloor)
				? intentFloor.filter((id):id is string => typeof id === "string" && /^#[1-9]\d*$/.test(id) && Number(id.slice(1)) <= lastId)
				: [...this.events.chatPendingIds(event.seq-1)].flatMap(id => {
					const line = this.chatLine(id,event.seq-1,floorAfterSeq);
					return line?.delivery?.status === "queued" || line?.delivery?.status === "failed" && line.delivery.notStarted ? [line.id] : [];
				});
			floor = {lastId,unadmitted:new Set(unadmitted)};
		}
		return { execution, floor };
	}

	private replay(): void {
		const reset = this.events.latest("chat_reset");
		this.chatStartSeq = reset?.seq ?? 0;
		this.inbox.restorePaused(this.events.latest("chat_queue_paused")?.data.paused === true);
		this.nextLine = this.events.lastChatId() + 1;
		if (reset?.data.switched === true) {
			// Switched back before shutdown: earlier segments of this conversation are
			// still current, so restored lines predate chatStartSeq.
			const { conversations, currentId } = parseConversations(this.events.all());
			const current = conversations.get(currentId);
			if (current && CONVERSATION_ID_PATTERN.test(currentId)) this.conversation = { id: currentId, at: current.startedAt };
			if (current) this.restoredLines = new Map([...current.lines.values()].map(line => [Number(line.id.slice(1)), line]));
		} else {
			const logical = reset?.data.conversationId;
			if (typeof logical === "string" && CONVERSATION_ID_PATTERN.test(logical)) this.conversation = {id:logical, at:reset!.at};
		}
		const router = this.loadRouterState(this.conversation?.id ?? "main", reset?.data.switched === true ? undefined : this.chatStartSeq);
		this.execution = router.execution;
		this.routerIntentFloor = router.floor;

		const tail = new Set<number>();
		for (const id of this.events.chatIds({afterSeq:this.chatStartSeq,reverse:true,limit:CHAT_HOT_LIMIT})) tail.add(id);
		for (const [role,limit] of Object.entries(CHAT_ROLE_MINIMUM))
			for (const id of this.events.chatIds({afterSeq:this.chatStartSeq,reverse:true,role,limit})) tail.add(id);
		for (const id of this.events.chatPendingIds()) tail.add(id);
		const byId = new Map(this.restoredLines);
		for (const id of [...tail].sort((a,b) => a-b)) {
			const line = this.chatLine(id,undefined,this.chatStartSeq);
			if (line) byId.set(id, line);
		}
		const lines = [...byId.values()].sort((a,b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
		this.messages.push(...(this.restoredLines.size ? chatHotWindow(lines) : lines));
	}
}

function seedDigest(document: unknown, view: unknown): string {
	return createHash("sha256").update(JSON.stringify([document, view])).digest("hex");
}
