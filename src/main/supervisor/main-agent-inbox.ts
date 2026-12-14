// Main-agent inbox: queued user/IM messages, their delivery state, the one-at-a-time
// drain into the live session, and pending IM replies. MainAgent owns the session and
// message list; this class owns only queue state and reaches the host through the
// narrow MainInboxHost interface (callbacks read live host state at call time).

import type { AgentSession } from "@rally/coding-agent";
import type { ChatDelivery, ChatEvent, ChatLine, ChatState } from "../../shared/ipc.ts";
import type { ImSource } from "../../shared/connections.ts";
import type { EventLog } from "./event-log.ts";
import type { ResourceStore } from "../resource-store.ts";
import { attachmentMessage } from "./attachments.ts";
import { INACTIVITY_MESSAGE } from "./inactivity.ts";
import { clone } from "./main-agent-helpers.ts";

export interface MainInboxHost {
	messages: ChatLine[];
	events: EventLog;
	emit: (event: ChatEvent) => void;
	state(): ChatState;
	logLine(line: ChatLine): void;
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
	private replying = false;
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
		const line = this.host.messages.find(item => item.id === input.id && item.role === "user");
		if (!line?.delivery) throw Error("找不到收件箱消息");
		if (input.action === "cancel") {
			if (line.delivery.reply && ["pending", "failed"].includes(line.delivery.reply.status) && line.delivery.status === "done") {
				this.setDelivery(line, { ...line.delivery, reply: { ...line.delivery.reply, status: "cancelled", error: undefined } });
				return;
			}
			if (!["queued", "failed"].includes(line.delivery.status)) throw Error("消息已开始处理，无法撤回；可停止当前回复");
			this.setDelivery(line, { status: "cancelled" });
			this.imWaiters.get(line.id)?.(null);
			this.imWaiters.delete(line.id);
			this.host.available();
			this.host.onAvailable?.();
			return;
		}
		if (input.action !== "retry") throw Error("无效的收件箱操作");
		if (!this.host.canRun()) throw Error(INACTIVITY_MESSAGE);
		if (line.delivery.status === "done" && line.delivery.reply?.status === "failed") {
			this.setDelivery(line, { ...line.delivery, reply: { ...line.delivery.reply, status: "pending", error: undefined } });
		} else {
			if (line.delivery.status !== "failed") throw Error("只能重试失败的消息");
			this.setDelivery(line, { status: "queued", retried: true });
		}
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
				const retry = line.delivery?.retried ? "\n\n<rally-retry>Host notice: the user explicitly retried this interrupted message. Some work may already be complete. Check conversation history and task_read before taking action; continue existing tasks and do not repeat completed actions.</rally-retry>" : "";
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
				if (!this.host.disposed() && !this.host.pausing() && this.host.canRun()) {
					this.setDelivery(line, { status: "failed", error: error instanceof Error ? error.message : String(error),
						...(line.source ? { reply: { status: "pending" as const, text: "这条消息处理未完成，已保留在 Rally 收件箱。请检查已有进展后重试，后续消息暂时排队。" } } : {}) });
					this.setPaused(true);
					this.imWaiters.get(line.id)?.("消息处理失败，请在 Rally 查看并重试。");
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
			for (const line of this.host.messages) {
				const reply = line.delivery?.reply;
				if (this.host.disposed() || !this.host.canRun()) break;
				if (reply?.status !== "pending" || !line.source || !this.host.canReply?.(line.source)) continue;
				this.setDelivery(line, { ...line.delivery!, reply: { ...reply, status: "sending" } });
				try {
					await this.host.reply(line.source, reply.text);
					if (!this.host.disposed()) this.setDelivery(line, { ...line.delivery!, reply: { ...reply, status: "sent" } });
				} catch (error) {
					if (!this.host.disposed()) this.setDelivery(line, { ...line.delivery!, reply: { ...reply, status: "failed", error: String(error) } });
				}
			}
		} finally { this.replying = false; }
	}

	recover(): void {
		for (const line of this.host.messages) {
			if (line.delivery?.status === "processing") {
				this.setDelivery(line, { status: "failed", error: "上次处理被中断，可能已有部分操作完成。请检查进展后重试。" });
				this.setPaused(true);
			} else if (line.delivery?.reply?.status === "sending") {
				this.setDelivery(line, { ...line.delivery, reply: { ...line.delivery.reply, status: "failed", error: "上次发送结果不明，请先检查原聊天；重发可能重复。" } });
			}
		}
	}
}
