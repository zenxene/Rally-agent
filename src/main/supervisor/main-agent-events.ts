// Session-event projection for MainAgent: Pi AgentSessionEvents become chat lines,
// tool-call records, header activity and streaming state. MainAgent owns the session,
// header/busy state and message list; this class owns only the projection state
// (streaming line, tool lines, loop outcome, context anchor) and reaches the host
// through the narrow MainSessionEventsHost interface.

import type { AgentSession, AgentSessionEvent, SessionManager } from "@rally/coding-agent";
import type { ChatActivity, ChatEvent, ChatHeaderState, ChatLine, ChatRole } from "../../shared/ipc.ts";
import { toolInput, toolOutput } from "../../shared/tools.ts";
import { assistantContent } from "../../shared/conversation.ts";
import type { EventLog } from "./event-log.ts";
import { clipText } from "./payload-budget.ts";
import { captureToolEvidence } from "./record-evidence.ts";
import { clone, toolActivity } from "./main-agent-helpers.ts";
import { existsSync, statSync } from "node:fs";

export interface MainSessionEventsHost {
	messages: ChatLine[];
	events: EventLog;
	emit: (event: ChatEvent) => void;
	segmentBytes: number;
	segmentCompactions: number;
	session(): AgentSession | null;
	header(): ChatHeaderState;
	setHeader(header: ChatHeaderState): void;
	setNotice(notice: string): void;
	isBusy(): boolean;
	setBusy(busy: boolean): void;
	setActivity(activity: ChatActivity | null): void;
	refreshHeader(): void;
	/** Journal compaction usage (router handoff accounting) after compaction/settle. */
	updateUsage(manager: SessionManager): void;
	trimConversation(): void;
	addLine(role: ChatRole, text: string): ChatLine;
	addSystemLine(text: string): void;
	logLine(line: ChatLine): void;
	allocLineId(): string;
	activeInput(): ChatLine | undefined;
	inboxPaused(): boolean;
	setPaused(paused: boolean): void;
	inputError(): string | undefined;
	setInputError(error: string | undefined): void;
	onSettled?(aborted: boolean, failedRelayIds?: readonly string[]): void;
	available(): void;
	/** Relay ids attempted this turn without acknowledgement; clears relay accounting. */
	takeAttemptedRelays(): string[];
	/** Acknowledge relays carried by a successfully stopped/tool-using reply. */
	ackSelectedRelays(): void;
}

export class MainSessionEvents {
	readonly toolLines = new Map<string, ChatLine>();
	loopFailed = false;
	contextBefore?: string;
	private streaming: { line: ChatLine } | null = null;
	private readonly host: MainSessionEventsHost;

	constructor(host: MainSessionEventsHost) { this.host = host; }

	/** A replaced conversation drops any in-flight streaming line without finalizing it. */
	resetStreaming(): void { this.streaming = null; }

	handle(event: AgentSessionEvent): void {
		switch (event.type) {
			case "compaction_start":
				this.host.setActivity("compacting");
				return;
			case "compaction_end":
				if (event.errorMessage) {
					const notice = `上下文压缩失败：${clipText(event.errorMessage, 1000)}`;
					this.host.setNotice(notice);
					this.host.addSystemLine(notice);
				}
				const settledSession = this.host.session();
				if (event.result && !event.aborted && settledSession) {
					this.host.updateUsage(settledSession.sessionManager);
					this.rotateSession(settledSession.sessionManager);
				}
				this.host.refreshHeader();
				this.host.setActivity(this.host.isBusy() && event.reason !== "manual" ? "thinking" : null);
				return;
			case "agent_start":
				this.loopFailed = false;
				this.host.setHeader({ ...this.host.header(), loopResult: undefined });
				this.host.setBusy(true);
				this.host.setActivity("thinking");
				return;
			case "agent_end":
				if (event.willRetry) return;
				this.finishStreaming();
				return;
			case "agent_settled":
				this.host.setHeader({ ...this.host.header(), loopResult: { outcome: event.aborted ? "aborted" : this.loopFailed ? "error" : "completed", at: Date.now() } });
				this.host.emit({ type: "header", header: this.host.header() });
				if (event.aborted && this.host.activeInput() && this.host.inputError() === undefined) this.host.setInputError("处理被中断，请核对已有进展。");
				this.contextBefore = undefined;
				const liveSession = this.host.session();
				if (liveSession) { this.host.updateUsage(liveSession.sessionManager); this.rotateSession(liveSession.sessionManager); }
				const failedRelayIds = this.host.takeAttemptedRelays();
				for (const line of new Set(this.toolLines.values())) {
					for (const call of line.toolCalls ?? []) if (call.status === "running") { call.status = "interrupted"; call.endedAt = Date.now(); }
					this.host.logLine(line); this.host.emit({ type: "message", message: clone(line) });
				}
				this.toolLines.clear();
				this.host.refreshHeader();
				this.host.setBusy(false);
				this.host.onSettled?.(event.aborted, failedRelayIds.length ? failedRelayIds : undefined);
				queueMicrotask(() => this.host.available());
				return;
			case "tool_execution_start": {
				const last = this.host.messages.at(-1);
				const source = this.host.messages.findLast((message) => message.role === "assistant" && message.blocks?.some((block) => block.type === "tool" && block.toolCallId === event.toolCallId));
				const line = source ?? (last?.role === "assistant" ? last : this.host.addLine("assistant", ""));
				line.toolCalls ??= [];
				line.toolCalls.push({ id: event.toolCallId, name: event.toolName, input: toolInput(event.args), status: "running", startedAt: Date.now() });
				this.toolLines.set(event.toolCallId, line);
				this.host.setActivity(toolActivity(event.toolName));
				this.host.logLine(line); this.host.emit({ type: "message", message: clone(line) });
				return;
			}
			case "tool_execution_end": {
				const line = this.toolLines.get(event.toolCallId);
				const call = line?.toolCalls?.find((item) => item.id === event.toolCallId);
				if (line && call) {
					Object.assign(call, { status: event.isError ? "error" : "ok", endedAt: Date.now(), output: toolOutput(event.result), evidence: event.toolName === "record_read" ? undefined : captureToolEvidence(this.host.events, event.result) });
					this.host.logLine(line); this.host.emit({ type: "message", message: clone(line) });
				}
				this.toolLines.delete(event.toolCallId);
				const remaining = [...this.toolLines].at(-1);
				const name = remaining?.[1].toolCalls?.find(call => call.id === remaining[0])?.name;
				if (this.host.header().activity !== "compacting") this.host.setActivity(name ? toolActivity(name) : "thinking");
				return;
			}
			case "message_start":
				if (event.message.role === "user") {
					// Anchor to input admitted by Pi; newer queued UI messages are not this request.
					const content = event.message.content;
					const text = typeof content === "string" ? content : content.filter(part => part.type === "text").map(part => part.text).join("\n");
					this.contextBefore = /^\[User message (#[1-9]\d*)\]/.exec(text)?.[1] ?? this.host.messages.findLast(line => line.role === "user")?.id;
				}
				if (event.message.role === "assistant") {
					if (!this.toolLines.size && this.host.header().activity !== "compacting") this.host.setActivity("thinking");
					this.startStreaming();
				}
				return;
			case "message_update":
				if (event.message.role === "assistant") {
					if (!this.toolLines.size && this.host.header().activity !== "compacting" && event.assistantMessageEvent.type === "text_delta" && event.assistantMessageEvent.delta.trim()) this.host.setActivity("replying");
					this.updateStreaming(event.message);
				}
				return;
			case "message_end":
				if (event.message.role !== "assistant") return;
				this.updateStreaming(event.message);
				this.finishStreaming();
				if (this.host.activeInput() && !this.host.inboxPaused() && event.message.stopReason !== "error" && event.message.stopReason !== "aborted") this.host.setInputError(undefined);
				this.loopFailed = event.message.stopReason === "error";
				if (["stop", "toolUse"].includes(event.message.stopReason)) this.host.ackSelectedRelays();
				if (event.message.stopReason === "error") {
					const error = event.message.errorMessage || "模型未能完成这条消息。";
					if (error.includes("CONTEXT_BUDGET_EXCEEDED")) this.host.setPaused(true);
					if (this.host.activeInput()) this.host.setInputError(error);
					this.host.addSystemLine(`模型调用失败：${error}`);
				} else if (event.message.stopReason === "aborted" && this.host.activeInput() && this.host.inputError() === undefined) {
					this.host.setInputError("处理被中断，请核对已有进展。");
				}
		}
	}

	rotateSession(manager: SessionManager): void {
		const file = manager.getSessionFile();
		if (!file || !existsSync(file)) return;
		try {
			const base = manager.getHeader()?.segmentCompactionId;
			const branch = manager.getBranch();
			const compactions = branch.slice(base ? branch.findIndex(entry => entry.id === base) + 1 : 0).filter(entry => entry.type === "compaction");
			if (statSync(file).size < this.host.segmentBytes && compactions.length < this.host.segmentCompactions) return;
			const next = manager.rotateCompactedSession();
			if (next) this.host.events.append("segment_rotated", { previousFile: file, file: next, compactionId: manager.getHeader()?.segmentCompactionId });
		} catch (error) { this.host.addSystemLine(`会话分段失败，继续使用当前会话：${String(error)}`); }
	}

	private startStreaming(): void {
		this.finishStreaming();
		this.streaming = { line: { id: this.host.allocLineId(), role: "assistant", text: "", at: Date.now(), streaming: true, replyTo: this.host.activeInput()?.id } };
	}

	private updateStreaming(message: unknown): void {
		const streaming = this.streaming;
		// A late delta after the message was finalized: ignore rather than resurrect it.
		if (!streaming) return;
		Object.assign(streaming.line, assistantContent(message));
		if (!streaming.line.text.trim() && !streaming.line.blocks?.length) return;
		if (!this.host.messages.includes(streaming.line)) {
			this.host.messages.push(streaming.line);
			this.host.trimConversation();
		}
		this.host.emit({ type: "message", message: clone(streaming.line) });
	}

	finishStreaming(): void {
		const streaming = this.streaming;
		if (!streaming) return;
		this.streaming = null;
		const line = streaming.line;
		if (!this.host.messages.includes(line)) return;
		line.streaming = false;
		this.host.logLine(line);
		this.host.emit({ type: "message", message: clone(line) });
	}
}
