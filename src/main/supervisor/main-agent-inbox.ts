// Main-agent inbox: queued user/IM messages, their delivery state, the one-at-a-time
// drain into the live session, and pending IM replies. MainAgent owns the session and
// message list; this class owns only queue state and reaches the host through the
// narrow MainInboxHost interface (callbacks read live host state at call time).

import type { AgentSession } from "@rally/coding-agent";
import type { ChatDelivery, ChatEvent, ChatLine, ChatState } from "../../shared/ipc.ts";
import type { ImSource } from "../../shared/connections.ts";
import type { EventLog } from "./event-log.ts";
import type { ResourceStore } from "../resource-store.ts";
import { pendingChatDelivery } from "../../shared/chat-paging.ts";
import { ImReplyNotSent } from "../im-reply.ts";
import { attachmentMessage } from "./attachments.ts";
import { INACTIVITY_MESSAGE } from "./inactivity.ts";
import { clone } from "./main-agent-helpers.ts";

const REPLY_TIMEOUT_MS = 30_000;
const REPLY_UNKNOWN = "无法确认回复是否送达；请核对原聊天。Rally 不会重发这条回复。";
const TURN_INTERRUPTED = "无法确认原任务是否已执行，请核对已有进展。跳过后可发送新指令，Rally 不会重跑原任务。";

export interface MainInboxHost {
	messages: ChatLine[];
	events: EventLog;
	emit: (event: ChatEvent) => void;
	state(): ChatState;
	logLine(line: ChatLine): void;
	/** Latest persisted version of a current-conversation line, even outside the hot window. */
	chatLine(id: number): ChatLine | undefined;
	trimConversation(): void;
	disposed(): boolean;
	pausing(): boolean;
	replacing(): boolean;
	localSubmissions(): number;
	session(): AgentSession | null;
	model(): string | null;
	isBusy(): boolean;
	canRun(): boolean;
	start(): Promise<void>;
	available(): void;
	onAvailable?(): void;
	beforeInput?(): Promise<void>;
	beforeUserTurn?(): Promise<void>;
	resources?(): ResourceStore;
	canReply?(source: ImSource): boolean;
	reply?(source: ImSource, text: string): Promise<void>;
}

export class MainInbox {
	paused = false;
	turn?: Promise<void>;
	activeInput?: ChatLine;
	inputError?: string;
	preparing = false;
	replying = false;
	private readonly imWaiters = new Map<string, (text: string | null) => void>();

	private readonly host: MainInboxHost;

	constructor(host: MainInboxHost) { this.host = host; }

	/** Replay restores the persisted pause flag without emitting a snapshot. */
	restorePaused(paused: boolean): void { this.paused = paused; }

	/** Await the reply to one IM message (sendFromIm); resolved by drain/cancel/dispose. */
	waitReply(id: string): Promise<string | null> {
		return new Promise<string | null>(resolve => this.imWaiters.set(id, resolve));
	}

	failWaiter(id: string, text: string): void {
		this.imWaiters.get(id)?.(text);
		this.imWaiters.delete(id);
	}

	resolveAllWaiters(): void {
		for (const resolve of this.imWaiters.values()) resolve(null);
		this.imWaiters.clear();
	}

	async update(input: unknown): Promise<void> {
		if (!input || typeof input !== "object" || !("action" in input) || this.host.disposed()) throw Error("无效的收件箱操作");
		if (input.action === "resume") {
			if (!this.host.canRun()) throw Error(INACTIVITY_MESSAGE);
			this.setPaused(false);
			await this.host.start();
			this.host.available();
			this.host.onAvailable?.();
			return;
		}
		if (!("id" in input) || typeof input.id !== "string") throw Error("缺少消息编号");
		const id = /^#[1-9]\d*$/.test(input.id) ? Number(input.id.slice(1)) : 0;
		const line = id > 0 ? this.host.chatLine(id) : undefined;
		if (line?.role !== "user" || !line.delivery || !pendingChatDelivery(line.delivery)) throw Error("找不到收件箱消息");
		const reply = line.delivery.reply;
		if (input.action === "cancel") {
			if (reply?.status === "pending" || (reply?.status === "failed" && reply.notSent)) {
				this.setDelivery(line, { ...line.delivery, reply: { text: reply.text, status: "cancelled" } });
				return;
			}
			if (!["queued", "failed", "interrupted"].includes(line.delivery.status)) throw Error("消息已开始处理，无法撤回；可停止当前回复");
			this.setDelivery(line, { ...line.delivery, status: "cancelled" });
			this.imWaiters.get(line.id)?.(null);
			this.imWaiters.delete(line.id);
			this.host.available();
			this.host.onAvailable?.();
			return;
		}
		if (input.action !== "retry") throw Error("无效的收件箱操作");
		if (!this.host.canRun()) throw Error(INACTIVITY_MESSAGE);
		if (reply?.status === "unknown" || reply?.status === "sending") throw Error(REPLY_UNKNOWN);
		if (reply?.status === "failed" && reply.notSent) {
			this.setDelivery(line, { ...line.delivery, reply: { status: "pending", text: reply.text } });
			await this.flushReplies();
			return;
		}
		if (line.delivery.status === "interrupted") throw Error(TURN_INTERRUPTED);
		if (reply || line.delivery.status !== "failed" || !line.delivery.notStarted) throw Error("只能重试确认未开始的消息");
		this.setDelivery(line, { status: "queued", retried: true });
		this.setPaused(false);
		await this.host.start();
		this.host.available();
	}

	setPaused(paused: boolean): void {
		if (this.paused === paused) return;
		this.host.events.append("chat_queue_paused", { paused });
		this.paused = paused;
		this.host.emit({ type: "snapshot", state: this.host.state() });
	}

	setDelivery(line: ChatLine, delivery: ChatDelivery): void {
		if (line.delivery?.retried) delivery.retried = true;
		this.host.logLine({ ...line, delivery });
		line.delivery = delivery;
		this.host.trimConversation();
		this.host.emit({ type: "message", message: clone(line) });
	}

	drain(): void {
		if (this.host.disposed() || this.host.pausing() || this.host.replacing() || this.turn || this.paused || this.host.localSubmissions() ||
			!this.host.canRun() || this.host.isBusy() || !this.host.session()?.isIdle || !this.host.model()) return;
		const line = this.host.messages.find(item => item.delivery?.status === "queued");
		if (!line) return;
		const session = this.host.session();
		if (!session) return;
		this.activeInput = line;
		this.inputError = undefined;
		this.turn = Promise.resolve().then(async () => {
			try {
				await this.host.beforeInput?.();
				if (this.host.disposed() || this.host.pausing() || this.paused || !this.host.canRun() || line.delivery?.status !== "queued") return;
				if (!line.source) {
					this.preparing = true;
					try { await this.host.beforeUserTurn?.(); }
					finally { this.preparing = false; }
				}
				const retry = line.delivery?.retried ? "\n\n<rally-retry>Host notice: the user retried this message after a local preflight failure. The original turn did not enter the model.</rally-retry>" : "";
				const content = await attachmentMessage(this.host.resources?.(), `[User message ${line.id}]\n${line.text}${retry}`, line.attachments ?? [], session.model);
				if (this.host.disposed() || this.host.pausing() || this.paused || !this.host.canRun() || line.delivery?.status !== "queued") return;
				this.setDelivery(line, { status: "processing" });
				await session.sendUserMessage(content);
				if (this.host.disposed() || this.host.pausing() || !this.host.canRun()) return;
				if (this.inputError) throw Error(this.inputError);
				const reply = this.host.messages.findLast(item => item.role === "assistant" && item.replyTo === line.id && !item.streaming && item.text.trim())?.text.trim()
					|| "这轮没有生成文字回复，请在 Rally 查看对话和任务。";
				const awaited = this.imWaiters.has(line.id);
				this.setDelivery(line, { status: "done", ...(line.source && !awaited ? { reply: { status: "pending" as const, text: reply } } : {}) });
				this.imWaiters.get(line.id)?.(reply);
			} catch (error) {
				if (!this.host.disposed() && !this.host.pausing() && this.host.canRun() &&
					(line.delivery?.status === "queued" || line.delivery?.status === "processing")) {
					const started = line.delivery?.status === "processing";
					const errorText = error instanceof Error ? error.message : String(error);
					this.setPaused(true);
					this.setDelivery(line, {
						...(started ? { status: "interrupted" as const, error: `${TURN_INTERRUPTED} ${errorText}` } : { status: "failed" as const, notStarted: true as const, error: errorText }),
						...(line.source && started && !this.imWaiters.has(line.id)
							? { reply: { status: "pending" as const, text: "这条消息处理未完成。请在 Rally 核对已有进展后再发新指令，后续消息暂时排队。" } } : {}),
					});
					this.imWaiters.get(line.id)?.("消息处理失败，请在 Rally 核对已有进展。");
				}
			} finally {
				this.imWaiters.get(line.id)?.(null);
				this.imWaiters.delete(line.id);
			}
		}).catch(error => {
			// A broken log must not turn an unchanged queued item into a tight retry loop.
			this.paused = true;
			console.error("Inbox persistence failed", error);
		}).finally(() => {
			this.turn = undefined;
			this.activeInput = undefined;
			if (!this.host.disposed() && !this.host.pausing()) { this.host.available(); this.host.onAvailable?.(); }
		});
	}

	async flushReplies(): Promise<void> {
		if (this.replying || !this.host.reply || this.host.disposed() || !this.host.canRun()) return;
		this.replying = true;
		try {
			for (const line of [...this.host.messages]) {
				const reply = line.delivery?.reply;
				if (this.host.disposed() || !this.host.canRun()) break;
				if (reply?.status !== "pending" || !line.source || !this.host.canReply?.(line.source)) continue;
				// Persist the attempt before handing it to the connector. If recording the outcome
				// fails, leave "sending" on disk: it must never appear safe to replay.
				this.setDelivery(line, { ...line.delivery!, reply: { text: reply.text, status: "sending" } });
				let outcome: NonNullable<ChatDelivery["reply"]>;
				let timer: NodeJS.Timeout | undefined;
				try {
					await Promise.race([this.host.reply(line.source, reply.text), new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(Error("IM reply deadline exceeded")), REPLY_TIMEOUT_MS);
						timer.unref();
					})]);
					outcome = { text: reply.text, status: "sent" };
				} catch (error) {
					outcome = error instanceof ImReplyNotSent
						? { text: reply.text, status: "failed", notSent: true, error: error.message }
						: { text: reply.text, status: "unknown", error: REPLY_UNKNOWN };
				} finally { clearTimeout(timer); }
				if (!this.host.disposed()) this.setDelivery(line, { ...line.delivery!, reply: outcome });
			}
		} finally { this.replying = false; }
	}

	/** Uncertain turns/replies are never replayed: they surface as interrupted/unknown. */
	recover(): void {
		for (const line of [...this.host.messages]) {
			const delivery = line.delivery;
			if (!delivery) continue;
			const uncertainTurn = delivery.status === "processing" || (delivery.status === "failed" && !delivery.notStarted);
			const reply = delivery.reply;
			const uncertainReply = reply?.status === "sending" || (reply?.status === "failed" && !reply.notSent);
			if (uncertainTurn || uncertainReply) {
				if (uncertainTurn) this.setPaused(true);
				this.setDelivery(line, {
					...delivery,
					...(uncertainTurn ? { status: "interrupted" as const, error: TURN_INTERRUPTED } : {}),
					...(uncertainReply && reply ? { reply: { text: reply.text, status: "unknown" as const, error: REPLY_UNKNOWN } } : {}),
				});
			}
		}
	}
}
