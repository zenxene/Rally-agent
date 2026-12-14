// Main-agent session: Pi session under ~/.rally/agent/main with read-only tools, mirrored into the
// Rally chat via the event log. Only the main process touches this class (docs 01 section 4).
// Split by responsibility: main-agent-helpers (pure parsing), main-agent-inbox (queue/delivery),
// main-agent-events (session-event projection), main-agent-context (model-context injection).
// This file keeps session lifecycle, model selection, relay and the public surface.

import {
	type AgentSession,
	SessionManager,
	type ToolDefinition,
} from "@rally/coding-agent";
import type { ChatActivity, ChatHeaderState, ChatEvent, ChatLine, ChatRole, ChatState, ConversationSummary, RallyPaths } from "../../shared/ipc.ts";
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
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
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
import { CONVERSATION_ID_PATTERN, LEGACY_CONVERSATION_ID, MAIN_TOOLS, NEW_CONVERSATION_COMPACTIONS, clone, countCompactions, hasPendingInbox, historyLines, imKey, listConversationSummaries, parseConversations, quoteLine, recentQuoteIds, relayIds } from "./main-agent-helpers.ts";
import { MainInbox } from "./main-agent-inbox.ts";
import { MainSessionEvents } from "./main-agent-events.ts";
import { installContextHooks } from "./main-agent-context.ts";

export interface MainAgentOptions {
	resources?(): ResourceStore;
	toolProviders?: ToolProviderStore;
	models: ModelStore;
	customTools?: ToolDefinition[];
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
	onSettled?(aborted: boolean): void;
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
	private pausing?: Promise<void>;
	private conversation?: ChatState["conversation"];
	private disposed = false;
	private disposal?: Promise<void>;
	private readonly messages: ChatLine[] = [];
	private nextLine = 1;
	private busy = false;
	private compactions = 0;
	private header: ChatHeaderState = { activity: null, showCompact: false, showNewConversation: false };
	private localSubmissions = 0;
	private readonly receivedSubmissions = new Set<string>();
	private inboxTimer?: NodeJS.Timeout;
	private readonly receivedIm = new Set<string>();
	private model: string | null = null;
	private thinkingLevel: string | null = null;
	private thinkingLevels: string[] = [];
	private notice: string | null = null;

	private readonly paths: RallyPaths;
	private readonly events: EventLog;
	private readonly emit: (event: ChatEvent) => void;
	private readonly customTools: ToolDefinition[];
	private readonly models: ModelStore;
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
	private readonly onSettled?: (aborted: boolean) => void;
	private readonly onRelayRead?: (ids: string[]) => void;
	private readonly onAvailable?: () => void;
	private readonly beforeInput?: () => Promise<void>;
	private readonly beforeUserTurn?: () => Promise<void>;
	private readonly beforeUserInput?: () => Promise<void>;
	private readonly canRun: () => boolean;
	private readonly inactivity?: () => ChatState["inactivity"];
	private readonly queuedRelays = new Set<string>();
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
			refreshHeader: () => this.refreshHeader(), noteCompaction: () => { this.compactions++; },
			addLine: (role, text) => this.addLine(role, text), addSystemLine: (text) => this.addSystemLine(text),
			logLine: (line) => this.logLine(line), allocLineId: () => `#${this.nextLine++}`,
			activeInput: () => this.inbox.activeInput, inboxPaused: () => this.inbox.paused,
			setPaused: (paused) => this.inbox.setPaused(paused),
			inputError: () => this.inbox.inputError, setInputError: (error) => { this.inbox.inputError = error; },
			onSettled: this.onSettled, available: () => this.available(), clearQueuedRelays: () => this.queuedRelays.clear(),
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
		const result = searchChat(this.history().filter(line => line.delivery?.status !== "queued" && line.delivery?.status !== "cancelled"), params);
		return { ...result, messages: result.messages.map(message => ({ ...message,
			quotable: this.quote({ id: message.id }) !== null,
			...(Buffer.byteLength(message.text, "utf8") > 16 * 1024 ? {
				text: clipText(message.text, 3000), truncated: true,
				detailsFile: saveDetails(join(this.paths.stateDir, "chat-details"), message.text, "txt"),
			} : {}),
		})) };
	}

	/**
	 * Retained history for search and memory upkeep. A new conversation clears the UI/model context,
	 * not this record. Latest events replace earlier delivery/tool updates under the same message ID.
	 */
	history(since = -Infinity, until = Infinity): ChatLine[] { return historyLines(this.events.all(), this.messages, since, until); }

	recentContext(count: number): TaskContext[] { return recentChatContext(this.messages, count, this.sessionEvents.contextBefore); }

	recentQuoteIds(): string[] { return recentQuoteIds(this.messages); }

	/** Freeze a user message (and optionally the confirmed proposal before it) into a Quote. */
	quote(ref: QuoteRef): Quote | null { return quoteLine(this.messages, ref); }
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
		if (mode === "notice" && recovered.length) this.onRelayRead?.(recovered.map((item) => item.id));
		if (!fresh.length && (!recovered.length || mode === "notice")) return;
		for (const item of fresh) this.queuedRelays.add(item.id);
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
		if (relayId && this.messages.some((line) => line.relayId === relayId)) return;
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
		if (!text.trim() || this.receivedIm.has(imKey(source))) return null;
		const line = this.enqueue(text, [], source);
		await this.wakeInbox(line);
		return null;
	}

	/** Await one reply for callers that need it; connectors use receiveFromIm. */
	async sendFromIm(text: string, source: ImSource): Promise<string | null> {
		if (this.disposed) throw Error("Rally 正在关闭，消息未接收");
		if (!text.trim() || this.receivedIm.has(imKey(source))) return null;
		const line = this.enqueue(text, [], source);
		const result = this.inbox.waitReply(line.id);
		await this.wakeInbox(line);
		return result;
	}

	async send(text: string, attachmentIds: string[] = [], actor = "desktop", requestId?: string): Promise<void> {
		if (this.disposed) throw Error("Rally 正在关闭，消息未接收");
		if (!text.trim() && !attachmentIds.length) return;
		const submissionId = requestId ? `${actor}:${requestId}` : undefined;
		if (submissionId && this.receivedSubmissions.has(submissionId)) return;
		const resources = this.resources?.();
		if (attachmentIds.length && !resources) throw Error("附件资源库不可用");
		const attachments = resources ? resolveAttachments(resources, attachmentIds, actor) : [];
		const line = this.enqueue(text, attachments, undefined, submissionId);
		await this.wakeInbox(line);
	}

	private enqueue(text: string, attachments: ResourceRef[], source?: ImSource, submissionId?: string): ChatLine {
		const line: ChatLine = { id: `#${this.nextLine++}`, role: "user", text, at: Date.now(), streaming: false,
			delivery: { status: "queued" }, source, submissionId, ...(attachments.length ? { attachments } : {}) };
		if (attachments.length) this.resources?.().retain(`message:${line.id}`, attachments.map(ref => ref.id));
		// The message and its queued state are one append: no crash gap between acceptance and intake.
		this.logLine(line);
		this.messages.push(line);
		if (source) this.receivedIm.add(imKey(source));
		if (submissionId) this.receivedSubmissions.add(submissionId);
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
			this.inbox.setDelivery(line, { status: "failed", error: String(error) });
			this.inbox.failWaiter(line.id, "消息已保存，但处理失败，请在 Rally 中重试。");
		}
	}

	async updateInbox(input: unknown): Promise<void> { return this.inbox.update(input); }

	async abort(): Promise<void> {
		this.inbox.setPaused(true);
		this.inbox.inputError = "已停止处理；如需继续，请重试这条消息。";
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

	/** Close inference, compaction, cache warming and transports without clearing history. */
	pause(): Promise<void> {
		if (this.pausing) return this.pausing;
		const current = this.session;
		const closing = current ? closeRoleSession(current) : undefined;
		this.pausing = (async () => {
			const results = await Promise.allSettled([closing, this.starting, this.replacing, this.inbox.turn]);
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
		clearInterval(this.inboxTimer);
		this.inbox.resolveAllWaiters();
		this.unsubscribe?.();
		this.unsubscribe = null;
		const session = this.session;
		this.session = null;
		this.disposal = Promise.allSettled([
			this.pausing,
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
			const runtime = await this.models.whenReady();
			if (this.disposed) return;
			const selection = this.models.selection();
			const fresh = target?.kind === "new";
			const id = target ? (target.id === LEGACY_CONVERSATION_ID ? undefined : target.id) : this.conversation?.id;
			const dir = id ? join(this.paths.sessionsMainDir, id) : this.paths.sessionsMainDir;
			if (target?.kind === "switch") mkdirSync(dir, { recursive: true });
			const sessionManager = fresh ? SessionManager.create(this.paths.mainCwd, dir) : SessionManager.continueRecent(this.paths.mainCwd, dir);
			if (!fresh) repairDeleteGateContext(sessionManager, join(this.paths.stateDir, "gate-manifests"));
			const compactions = fresh ? 0 : countCompactions(sessionManager);
			if (!fresh) this.sessionEvents.rotateSession(sessionManager);
			const { session, modelFallbackMessage } = await createRoleSession({
				canRun: () => !this.disposed && this.canRun(),
				cwd: this.paths.mainCwd,
				agentDir: this.paths.agentDir,
				modelRuntime: runtime ?? undefined,
				model: selection?.model,
				thinkingLevel: selection?.thinkingLevel,
				sessionManager,
				rolePrompt: MAIN_SYSTEM_PROMPT,
				tools: MAIN_TOOLS,
				customTools: this.customTools,
				...(this.resources ? { extensions: [resourceTools({ store: this.resources, owner: "main", cwd: () => this.workspace?.().defaultWorkspace ?? this.paths.mainCwd,
					roots: () => [this.workspace?.().defaultWorkspace ?? this.paths.mainCwd], active: () => !this.disposed && this.canRun(),
					publish: (id, refs) => this.publish(id, refs) })], extensionTools: ["resource_publish"] } : {}),
			});
			candidate = session;
			if (this.disposed) { await closeRoleSession(session); return; }
			const previous = this.session;
			if (target) {
				// A message may have arrived while the replacement session was loading.
				if (hasPendingInbox(this.messages)) {
					throw Error(`新消息已进入收件箱，请先处理或撤回后再${fresh ? "新建" : "切换"}会话。`);
				}
				if (target.kind === "new") {
					const event = this.events.append("chat_reset", { conversationId: target.id });
					this.conversation = { id: target.id, at: event.at };
				} else {
					const event = this.events.append("chat_reset", {
						conversationId: target.id === LEGACY_CONVERSATION_ID ? null : target.id,
						switched: true,
					});
					// `at` stays the conversation's own start, so its questions/history boundary survive the switch.
					this.conversation = target.id === LEGACY_CONVERSATION_ID ? undefined : { id: target.id, at: target.startedAt || event.at };
				}
				this.unsubscribe?.();
				this.messages.length = 0;
				if (target.kind === "switch") {
					this.messages.push(...target.lines);
					// A line left "processing" by a crash in that conversation is failed, not resumed.
					this.inbox.recover();
				}
				this.sessionEvents.contextBefore = undefined;
				this.sessionEvents.resetStreaming();
				this.sessionEvents.toolLines.clear();
				this.queuedRelays.clear();
				if (fresh) this.inbox.setPaused(false);
			}
			this.session = session;
			this.compactions = compactions;
			candidate = undefined;
			installContextHooks(session, {
				stateDir: this.paths.stateDir, queuedRelays: this.queuedRelays, onRelayRead: this.onRelayRead,
				scheduleState: this.scheduleState, identity: this.identity, capabilities: this.capabilities,
				taskState: this.taskState, memory: this.memory, workspace: this.workspace,
			});
			this.unsubscribe = session.subscribe((event) => this.sessionEvents.handle(event));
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
		const line: ChatLine = { id: `#${this.nextLine++}`, role, text, at: Date.now(), streaming, relayId, source, ...(attachments?.length ? { attachments } : {}) };
		if (attachments?.length) this.resources?.().retain(`message:${line.id}`, attachments.map(ref => ref.id));
		this.messages.push(line);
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

	private logLine(line: ChatLine): void {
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
		const showNewConversation = this.compactions >= NEW_CONVERSATION_COMPACTIONS;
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

	private replay(): void {
		for (const event of this.events.all()) {
			if (event.kind === "chat_queue_paused") this.inbox.restorePaused(event.data.paused === true);
		}
		const { conversations, currentId } = parseConversations(this.events.all());
		// Dedupe keys and the global line counter span every conversation, not just the live one.
		for (const conversation of conversations.values()) {
			for (const line of conversation.lines.values()) {
				if (line.source?.platform === "feishu" || line.source?.platform === "qq") this.receivedIm.add(imKey(line.source));
				if (line.submissionId) this.receivedSubmissions.add(line.submissionId);
				this.nextLine = Math.max(this.nextLine, Number(line.id.slice(1)) + 1);
			}
		}
		const current = conversations.get(currentId);
		if (current && CONVERSATION_ID_PATTERN.test(currentId)) this.conversation = { id: currentId, at: current.startedAt };
		if (current) this.messages.push(...[...current.lines.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))));
	}
}
