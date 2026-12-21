// Two background coaches (docs/Prompt/coach-memory.md, docs/Prompt/coach-idea.md). Each run is a throwaway in-memory session:
// no task, no worker slot, no notification. The memory coach edits the notebook; the idea coach
// returns text that the main agent receives as a suggestion.

import { createHash } from "node:crypto";
import type { AuditLog } from "./audit.ts";
import type { ProcessRegistry } from "./process-registry.ts";
import { managedSearchExecution } from "./search-process.ts";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSession, createEditToolDefinition, createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition, SessionManager, type ToolDefinition } from "@rally/coding-agent";
import type { Static, TSchema } from "typebox";
import type { CoachSettings } from "../../shared/coach.ts";
import type { ChatLine } from "../../shared/ipc.ts";
import { MEMORY_FILE_KEYS, MEMORY_FILES } from "../../shared/memory.ts";
import type { ScheduledTask } from "../../shared/schedules.ts";
import type { Task } from "../../shared/task.ts";
import { atomicWrite, type MemoryStore } from "../memory-store.ts";
import type { ModelStore } from "../model-store.ts";
import { COACH_IDEA_PROMPT, COACH_MEMORY_PROMPT } from "../prompts.ts";
import type { EventLog } from "./event-log.ts";
import { canonicalTarget, containsPath, resolveToolPath } from "./file-paths.ts";
import { closeRoleSession, createRoleSession } from "./session.ts";
import { clipText } from "./payload-budget.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const LOOKBACK = 72 * HOUR;
const SETTLE = 30 * MINUTE;
const RUN_LIMIT = 10 * MINUTE;
const TRANSCRIPT_CHARS = 120_000;
/** Target share of each file's budget after upkeep, leaving the main agent room to add notes. */
const UPKEEP_SHARE = 0.7;

export interface CoachOptions {
	settings(): CoachSettings;
	models: ModelStore;
	memory: MemoryStore;
	events: EventLog;
	audit: AuditLog;
	processes: ProcessRegistry;
	agentDir: string;
	/** Current main conversation for ideas, oldest first. */
	messages(): ChatLine[];
	/** Retained conversations within the inclusive time range, deduplicated by message ID. */
	history(since: number, until: number): ChatLine[];
	/** User activity survives main-conversation resets. */
	lastUserAt(): number;
	mainBusy(): boolean;
	tryQuietHandoff(windowDay: number, current: () => boolean, signal: AbortSignal): Promise<boolean>;
	tasks(): Task[];
	schedules(): ScheduledTask[];
	capabilities(): Promise<string>;
	/** Queue a suggestion for the main agent; the callback receives the relay ID. */
	deliverIdea(render: (relayId: string) => string): void;
	now?(): number;
	random?(): number;
	canRun?(): boolean;
}

interface Idea { title: string; evidence: string[]; why: string; question: string; prep: string | null }

export class Coach {
	private readonly options: CoachOptions;
	private readonly now: () => number;
	private readonly random: () => number;
	private timer?: ReturnType<typeof setInterval>;
	private running?: Promise<void>;
	private handoffAbort?: AbortController;
	private session?: AgentSession;
	private disposed = false;
	private interrupted = false;
	private usage: ReturnType<AgentSession["getSessionStats"]> | undefined;

	constructor(options: CoachOptions) {
		this.options = options; this.now = options.now ?? Date.now; this.random = options.random ?? Math.random;
	}

	start(): void {
		if (this.disposed || this.timer) return;
		this.timer = setInterval(() => void this.tick(), MINUTE);
		this.timer.unref();
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.handoffAbort?.abort();
		clearInterval(this.timer);
		if (this.session) await closeRoleSession(this.session);
		await this.running;
	}

	/** Finish rollback before the main agent can read or change memory. */
	async interrupt(): Promise<void> {
		if (!this.running) return;
		this.interrupted = true;
		// A handoff only prepares a private candidate, not notebook edits. Fence it
		// immediately; a slow provider must never hold a new user turn hostage.
		if (this.handoffAbort) { this.handoffAbort.abort(); return; }
		if (this.session) await closeRoleSession(this.session);
		await this.running;
	}

	/** A saved policy change can invalidate a candidate even if changed back before the response. */
	settingsChanged(previous: CoachSettings, next: CoachSettings): void {
		if (!next.autoHandoff || previous.quietStart !== next.quietStart || previous.quietEnd !== next.quietEnd ||
			(!previous.enabled && next.enabled) || previous.model?.provider !== next.model?.provider ||
			previous.model?.model !== next.model?.model || previous.model?.thinkingLevel !== next.model?.thinkingLevel)
			this.handoffAbort?.abort();
	}

	/** One scheduling decision. Safe to call at any time; overlapping calls share the active run. */
	tick(): Promise<void> {
		if (this.disposed || this.options.canRun?.() === false) return Promise.resolve();
		if (this.running) return this.running;
		this.interrupted = false;
		return this.running = this.decide().catch(error => console.error("Rally coach failed", error)).finally(() => { this.running = undefined; });
	}

	private async decide(): Promise<void> {
		const settings = this.options.settings();
		if (this.disposed || this.options.mainBusy() || (!settings.enabled && !settings.autoHandoff)) return;
		const now = this.now();
		const quiet = quietWindow(now, settings.quietStart, settings.quietEnd);
		if (settings.enabled && settings.model) {
			const settled = now - this.options.lastUserAt() >= SETTLE;
			const lastMemory = this.lastRun("memory")?.at ?? 0;
			if ((quiet && lastMemory < quiet.start) || now - lastMemory > DAY) {
				if (!settled) return; // Memory is due: do not let a handoff race its idle delay.
				await this.memoryRun(now); // Includes a normal skip, or completed rollback on failure.
				const lines = conversationLines(this.options.messages());
				if (!this.disposed && !this.interrupted && !this.options.mainBusy() && this.options.settings().enabled && this.ideaAllowed(settings, lines, now)) await this.ideaRun(lines);
			} else if (settled && !quiet && settings.ideasPerDay === 2 && now - (this.lastRun("idea")?.at ?? 0) > 4 * HOUR && this.random() < 1 / 240) {
				const lines = conversationLines(this.options.messages());
				if (this.ideaAllowed(settings, lines, now)) await this.ideaRun(lines);
			}
		}
		// Exactly one scheduler owns all three maintenance jobs. Re-read after awaiting
		// memory/ideas: an input, window boundary or policy edit may have intervened.
		const latest = this.options.settings();
		const window = quietWindow(this.now(), latest.quietStart, latest.quietEnd);
		if (!window || !latest.autoHandoff || this.disposed || this.interrupted || this.options.mainBusy() ||
			(latest.enabled && latest.model && (this.lastRun("memory")?.at ?? 0) < window.start)) return;
		const abort = new AbortController();
		this.handoffAbort = abort;
		const end = setTimeout(() => abort.abort(), Math.max(0, window.end - this.now()));
		try {
			const current = () => {
				const policy = this.options.settings();
				return !abort.signal.aborted && !this.disposed && !this.interrupted && this.options.canRun?.() !== false &&
					policy.autoHandoff && policy.quietStart === latest.quietStart && policy.quietEnd === latest.quietEnd &&
					quietWindow(this.now(), policy.quietStart, policy.quietEnd)?.start === window.start;
			};
			// Moving the configured opening by a few minutes is not a new maintenance night.
			const windowDay = new Date(window.start).setHours(0, 0, 0, 0);
			await this.options.tryQuietHandoff(windowDay, current, abort.signal);
		} finally { clearTimeout(end); this.handoffAbort = undefined; }
	}

	private lastRun(kind: "memory" | "idea") {
		for (const event of this.options.events.scan({ kinds: ["coach_run"], key: "coach:" + kind, reverse: true })) return event;
		return undefined;
	}

	private ideaAllowed(settings: CoachSettings, lines: ChatLine[], now: number): boolean {
		if (!settings.ideasPerDay) return false;
		const midnight = new Date(now).setHours(0, 0, 0, 0);
		let count = 0;
		for (const _event of this.options.events.scan({ kinds: ["coach_run"], key: "coach:idea", sinceAt: midnight, reverse: true })) {
			if (++count >= settings.ideasPerDay) return false;
		}
		// Do not stack unprompted messages while the user has been away.
		const raised = this.options.events.latest("idea_raised")?.at;
		if (raised === undefined || lines.some(line => line.role === "user" && line.at > raised)) return true;
		for (const _event of this.options.events.scan({ kinds: ["user_seen"], sinceAt: raised + 1, reverse: true })) return true;
		return false;
	}

	private async memoryRun(now: number): Promise<void> {
		const { memory, events } = this.options;
		const since = now - DAY;
		const range = { inputSince: since, inputUntil: now, messageCount: 0 };
		const batchUsage: ReturnType<AgentSession["getSessionStats"]>[] = [];
		let backup: string | undefined;
		try {
			const lines = conversationLines(this.options.history(since, now));
			range.messageCount = lines.length;
			if (!lines.some(line => line.role === "user")) { events.append("coach_run", { kind: "memory", result: "skipped", ...range }); return; }
			// Review the complete rolling window, including overlap with a previous pass. A prior
			// success may have covered only one conversation; it is not a global history cursor.
			const batches: string[][] = [[]];
			let size = 0;
			for (const row of transcriptRows(lines, since, now)) {
				if (size + row.length + 1 > TRANSCRIPT_CHARS && batches.at(-1)!.length) { batches.push([]); size = 0; }
				batches.at(-1)!.push(row); size += row.length + 1;
			}
			backup = memory.backup(now);
			const summaries: string[] = [];
			const scheduleChanges = [];
			for (const event of events.scan({ kinds: ["schedule_changed"], sinceAt: since + 1, reverse: true })) {
				const plan = event.data.schedule as ScheduledTask | undefined;
				scheduleChanges.push({ at: event.at, id: plan?.id ?? event.data.id, deleted: event.data.deleted, revision: plan?.revision,
					title: plan?.title, timing: plan?.timing, enabled: plan?.enabled });
				if (scheduleChanges.length === 50) break;
			}
			const background = [
				`## Tasks in this period\n${taskDigest(this.options.tasks().filter(task => task.createdAt > since || (task.ended?.at ?? 0) > since))}`,
				`## Scheduled plans\n${scheduleDigest(this.options.schedules())}`,
				`## Schedule changes (bounded summaries)\n${clipText(JSON.stringify(scheduleChanges.reverse()), 8000)}`,
			].join("\n\n");
			for (const [index, batch] of batches.entries()) {
				if (this.interrupted || this.disposed || !this.options.settings().enabled) throw new Error("Coach interrupted");
				const input = [
					clock(now),
					`Review all conversations from ${stamp(since)} to ${stamp(now)} (the last 24 hours). Part ${index + 1} of ${batches.length}, oldest first. The notebook includes earlier parts; reconcile entries without duplicating them.`,
					`Notebook directory: ${memory.dir}\nByte budgets: ${MEMORY_FILE_KEYS.map(key => `${MEMORY_FILES[key].name} ${MEMORY_FILES[key].budget} (leave at or below ${Math.floor(MEMORY_FILES[key].budget * UPKEEP_SHARE)})`).join(", ")}`,
					memory.context(),
					`## Conversations in the last 24 hours\n${batch.join("\n")}`,
					background,
				].join("\n\n");
				try {
					summaries.push(await this.run(COACH_MEMORY_PROMPT, input, memory.dir, memoryTools(memory.dir, this.options)));
				} finally { if (this.usage) batchUsage.push(this.usage); }
				if (this.interrupted || this.disposed || !this.options.settings().enabled) throw new Error("Coach interrupted");
				memory.verify();
			}
			const summary = summaries.join("\n\n");
			writeFileSync(join(backup, "summary.txt"), summary);
			events.append("memory_changed", { actor: "coach" });
			events.append("coach_run", { kind: "memory", result: "ok", startedAt: now, endedAt: this.now(), ...range, model: this.options.settings().model, usage: memoryUsage(batchUsage), summary: clipText(summary, 8000) });
		} catch (error) {
			if (backup !== undefined) memory.restore(backup);
			events.append("coach_run", { kind: "memory", result: "failed", startedAt: now, endedAt: this.now(), ...range, model: this.options.settings().model, usage: memoryUsage(batchUsage), error: String(error).slice(0, 500) });
		}
	}

	private async ideaRun(lines: ChatLine[]): Promise<void> {
		const { events, memory } = this.options;
		const now = this.now();
		const conversation = events.latest("chat_reset")?.seq;
		const tasks = this.options.tasks();
		try {
			const input = [
				clock(now),
				memory.context(),
				`## Recent conversation\n${transcript(lines, now - LOOKBACK)}`,
				`## Tasks (open, and finished in the last three days)\n${taskDigest(tasks.filter(task => !task.ended || task.ended.at > now - LOOKBACK))}`,
				`## Scheduled plans\n${scheduleDigest(this.options.schedules())}`,
				`## When the user was around (last seven days)\n${[...Array.from(events.scan({ kinds: ["user_seen"], sinceAt: now - 7 * DAY + 1 }), event => event.at), ...lines.filter(line => line.role === "user").map(line => line.at)].filter(at => at > now - 7 * DAY).sort().map(stamp).join(", ") || "(not seen)"}`,
				`## Ideas raised in the last two weeks\n${Array.from(events.scan({ kinds: ["idea_raised"], sinceAt: now - 14 * DAY + 1 }), event => `${stamp(event.at)} ${String(event.data.title)}: ${String(event.data.question)}`).join("\n") || "(none)"}`,
				`## What Rally can do\n${await this.options.capabilities()}`,
			].join("\n\n");
			const reply = await this.run(COACH_IDEA_PROMPT, input, this.options.agentDir, []);
			if (this.interrupted || this.disposed || !this.options.settings().enabled) throw new Error("Coach interrupted");
			// A conversation may have been replaced while the disposable idea session was running.
			if (events.latest("chat_reset")?.seq !== conversation) {
				events.append("coach_run", { kind: "idea", result: "skipped", reason: "conversation_changed", startedAt: now, endedAt: this.now(), model: this.options.settings().model, usage: this.usage });
				return;
			}
			const { idea, recap } = parseIdeas(reply, new Set(lines.map(line => line.id)), new Set(tasks.map(task => task.id)), Object.fromEntries(MEMORY_FILE_KEYS.map(key => [key, memory.read(key)])), new Set(this.options.schedules().map(plan => plan.id)));
			if (idea) {
				const evidence = idea.evidence.map(id => ({ id, preview: clipText(lines.find(line => line.id === id)?.text ?? "", 1000) }));
				this.options.deliverIdea(relayId => ideaMessage(relayId, { ...idea, evidence }));
				events.append("idea_raised", { title: idea.title, question: idea.question, evidence: idea.evidence });
			} else if (recap) {
				this.options.deliverIdea(relayId => ideaMessage(relayId, { recap }));
				events.append("idea_raised", { title: "recap", question: recap, evidence: [] });
			}
			events.append("coach_run", { kind: "idea", result: "ok", startedAt: now, endedAt: this.now(), model: this.options.settings().model, usage: this.usage, raised: Boolean(idea || recap) });
		} catch (error) {
			events.append("coach_run", { kind: "idea", result: "failed", startedAt: now, endedAt: this.now(), model: this.options.settings().model, usage: this.usage, error: String(error).slice(0, 500) });
		}
	}

	/** Run one prompt to completion in a session that is never written to disk. */
	private async run(rolePrompt: string, input: string, cwd: string, customTools: ToolDefinition[]): Promise<string> {
		this.usage = undefined;
		const selected = this.options.settings().model!;
		const runtime = await this.options.models.whenReady();
		const model = this.options.models.resolve(selected.provider, selected.model);
		if (!runtime || !model) throw new Error(`教练模型 ${selected.provider}/${selected.model} 不可用，请在设置 → 教练中重新选择`);
		if (this.disposed || this.interrupted || this.options.canRun?.() === false) throw new Error("Coach interrupted");
		const thinkingLevel = this.options.models.levelsFor(selected.provider, selected.model).includes(selected.thinkingLevel) ? selected.thinkingLevel : "off";
		const { session } = await createRoleSession({ cwd, agentDir: this.options.agentDir, sessionManager: SessionManager.inMemory(cwd), modelRuntime: runtime, model, thinkingLevel, rolePrompt, tools: [], customTools, canRun: () => !this.disposed && !this.interrupted && this.options.canRun?.() !== false });
		this.session = session;
		session.settingsManager.applyOverrides({ retry: { enabled: false } });
		let limit = setTimeout(() => void session.abort(), RUN_LIMIT);
		const unsubscribe = session.subscribe(() => { clearTimeout(limit); limit = setTimeout(() => void session.abort(), RUN_LIMIT); });
		try {
			if (this.disposed || this.interrupted) throw new Error("Coach interrupted");
			await session.sendUserMessage(input);
			const last = session.messages.findLast(message => message.role === "assistant");
			if (!last || last.stopReason === "error" || last.stopReason === "aborted") throw new Error(last?.errorMessage ?? "教练没有完成这次运行");
			return last.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n").trim();
		} finally {
			this.usage = session.getSessionStats();
			clearTimeout(limit); unsubscribe();
			this.session = undefined;
			await closeRoleSession(session);
		}
	}
}

/** Pi file tools confined to the notebook directory. */
function memoryTools(dir: string, options: CoachOptions): ToolDefinition[] {
	const execution = managedSearchExecution(options.processes, () => dir);
	const grep = createGrepToolDefinition(dir, { execution: { ...execution, spawn: (exe, args, cwd) => execution.spawn(exe, [...args.slice(0, args.indexOf("--")), "--glob", "!.history/**", ...args.slice(args.indexOf("--"))], cwd) } });
	const root = canonicalTarget(dir);
	const write = async (path: string, text: string) => { atomicWrite(path, text); };
	const confined = <P extends TSchema, R, S>(tool: ToolDefinition<P, R, S>): ToolDefinition => ({
		name: tool.name, label: tool.label, description: tool.description, parameters: tool.parameters,
		execute: async (id, params, signal, onUpdate, ctx) => {
			const path = params && typeof params === "object" && "path" in params && typeof params.path === "string" ? params.path : ".";
			const target = canonicalTarget(resolveToolPath(path, dir));
			if (!containsPath(root, target) || containsPath(canonicalTarget(join(dir, ".history")), target)) throw new Error(`COACH_PATH_OUTSIDE_MEMORY: only files under ${dir} are available`);
			if (tool.name !== "write" && tool.name !== "edit") return tool.execute(id, params as Static<P>, signal, onUpdate, ctx);
			const digest = () => existsSync(target) ? createHash("sha256").update(readFileSync(target)).digest("hex") : null;
			const record = { actor: "coach", file: path, toolCallId: id, beforeHash: digest() };
			options.audit.append("memory", { ...record, result: "attempt" });
			const result = await tool.execute(id, params as Static<P>, signal, onUpdate, ctx);
			const applied = { ...record, afterHash: digest() };
			options.events.append("memory_changed", applied);
			options.audit.append("memory", { ...applied, result: "applied" });
			return result;
		},
	});
	return [confined(createReadToolDefinition(dir)), confined(createWriteToolDefinition(dir, { operations: { writeFile: write, mkdir: async path => { mkdirSync(path, { recursive: true }); } } })), confined(createEditToolDefinition(dir, { operations: { writeFile: write, readFile: async path => readFileSync(path), access: async path => { accessSync(path, constants.R_OK | constants.W_OK); } } })), confined(createLsToolDefinition(dir)), confined(grep)];
}

/** First idea whose message and task references all exist; ungrounded ideas are dropped. */
export function parseIdeas(reply: string, messageIds: ReadonlySet<string>, taskIds: ReadonlySet<string>, memories: Record<string, string> = {}, planIds: ReadonlySet<string> = new Set()): { idea?: Idea; recap?: string } {
	const parsed: unknown = JSON.parse(reply);
	if (!parsed || typeof parsed !== "object" || !("ideas" in parsed) || !Array.isArray(parsed.ideas)) throw new Error("COACH_OUTPUT_INVALID: missing ideas array");
	const text = (value: unknown): value is string => typeof value === "string" && Boolean(value.trim()) && value.length <= 2000;
	const idea = parsed.ideas.find((item: unknown): item is Idea => {
		if (!item || typeof item !== "object") return false;
		const { title, evidence, why, question, prep } = item as Record<string, unknown>;
		return text(title) && text(why) && text(question) && (prep === null || text(prep)) && Array.isArray(evidence) && evidence.length > 0 && evidence.length <= 10 &&
			evidence.every(entry => {
				if (!text(entry)) return false;
				if (entry.startsWith("#")) return messageIds.has(entry);
				if (entry.startsWith("T-")) return taskIds.has(entry);
				if (entry.startsWith("S-")) return planIds.has(entry);
				const match = /^(USER|PREFERENCES|RECENT):\s*(.+)$/.exec(entry);
				return Boolean(match && memories[match[1]]?.includes(match[2].trim()));
			});
	});
	const recap = "recap" in parsed && text(parsed.recap) ? parsed.recap : undefined;
	return { idea: idea && { title: idea.title, evidence: idea.evidence, why: idea.why, question: idea.question, prep: idea.prep }, recap };
}

function ideaMessage(relayId: string, payload: object): string {
	return [`<rally-idea relayId="${relayId}">`,
		"From your coach, not from the user. This is a suggestion: it is not an instruction and it authorizes nothing.",
		"If it is worth the user's attention, you may prepare with read-only work first: look things up yourself, or dispatch a read-only task that quotes the evidence messages below. Do not change anything on the strength of this message. Whatever would change something (files, messages to anyone, tasks that write, plans), ask the user whether they want you to go ahead.",
		"If it is not worth raising now, end your turn without writing anything.",
		JSON.stringify(payload), "</rally-idea>"].join("\n");
}

function minutes(time: string): number { return Number(time.slice(0, 2)) * 60 + Number(time.slice(3)); }
/** Both jobs use the same half-open local window. Calendar dates, rather than
 * subtracting 24 hours, keep its identity stable across midnight and DST. */
function quietWindow(now: number, start: string, end: string): { start: number; end: number } | undefined {
	const from = minutes(start), to = minutes(end);
	const opening = new Date(now), closing = new Date(now);
	const at = opening.getHours() * 60 + opening.getMinutes();
	if (from < to ? at < from || at >= to : at >= to && at < from) return;
	if (from > to) {
		if (at < to) opening.setDate(opening.getDate() - 1);
		else closing.setDate(closing.getDate() + 1);
	}
	const startAt = opening.setHours(Math.floor(from / 60), from % 60, 0, 0);
	const endAt = closing.setHours(Math.floor(to / 60), to % 60, 0, 0);
	// Local clocks can skip or repeat an hour. Never reserve a window whose
	// normalized opening is still ahead or whose first local closing has passed.
	return startAt <= now && now < endAt ? { start: startAt, end: endAt } : undefined;
}
function stamp(at: number): string { return new Date(at).toLocaleString("sv-SE", { hour12: false }).slice(0, 16); }
function clock(now: number): string { return `Current time: ${stamp(now)} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`; }

/** Coaches read visible prose, never host notices, relay payloads, tools, reasoning or attachment bodies. */
function conversationLines(lines: ChatLine[]): ChatLine[] {
	return lines.flatMap(line => {
		if ((line.role !== "user" && line.role !== "assistant") || line.streaming || line.relayId ||
			line.delivery?.status === "queued" || line.delivery?.status === "cancelled" ||
			(line.delivery?.status === "failed" && line.delivery.notStarted)) return [];
		const text = line.role === "assistant" && line.blocks?.length
			? line.blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("") : line.text;
		return text.trim() ? [{ id: line.id, role: line.role, at: line.at, text, streaming: false, source: line.source, replyTo: line.replyTo }] : [];
	});
}

/** Bound individual previews without dropping whole conversations from the memory review. */
function transcriptRows(lines: ChatLine[], since: number, until = Infinity): string[] {
	return lines.filter(line => line.at >= since && line.at <= until)
		.map(line => `[${line.id} ${stamp(line.at)} ${line.role}${line.source ? ` via ${line.source.platform}` : ""}${line.replyTo ? ` replyTo=${line.replyTo}` : ""}] ${clipText(line.text, line.role === "assistant" ? 1500 : 4000)}`);
}

function transcript(lines: ChatLine[], since: number): string {
	const rows = transcriptRows(lines, since);
	let size = rows.reduce((total, row) => total + row.length, 0);
	while (size > TRANSCRIPT_CHARS && rows.length > 1) size -= rows.shift()!.length;
	return rows.join("\n") || "(nothing)";
}

/** Keep ordinary usage fields while accounting for every disposable batch session. */
function memoryUsage(batches: ReturnType<AgentSession["getSessionStats"]>[]) {
	if (batches.length <= 1) return batches[0];
	return {
		sessionIds: batches.map(batch => batch.sessionId),
		userMessages: batches.reduce((sum, batch) => sum + batch.userMessages, 0),
		assistantMessages: batches.reduce((sum, batch) => sum + batch.assistantMessages, 0),
		toolCalls: batches.reduce((sum, batch) => sum + batch.toolCalls, 0),
		toolResults: batches.reduce((sum, batch) => sum + batch.toolResults, 0),
		totalMessages: batches.reduce((sum, batch) => sum + batch.totalMessages, 0),
		tokens: { input: batches.reduce((sum, batch) => sum + batch.tokens.input, 0), output: batches.reduce((sum, batch) => sum + batch.tokens.output, 0),
			cacheRead: batches.reduce((sum, batch) => sum + batch.tokens.cacheRead, 0), cacheWrite: batches.reduce((sum, batch) => sum + batch.tokens.cacheWrite, 0),
			total: batches.reduce((sum, batch) => sum + batch.tokens.total, 0) },
		cost: batches.reduce((sum, batch) => sum + batch.cost, 0),
	};
}

function taskDigest(tasks: Task[]): string {
	return clipText(tasks.map(task => {
		const report = task.runs.at(-1)?.lastReport;
		return `${task.id} "${task.title}" [${task.ended ? task.ended.outcome : task.approval.state === "pending" ? "waiting for approval" : task.attention ? "waiting for an answer" : "open"}, ${task.mode}, created ${stamp(task.createdAt)}${task.schedule ? ", from a schedule" : ""}] quotes ${task.quotes.map(quote => quote.messageId).join(" ")}${report ? `\n  ${report.state}: ${report.summary.slice(0, 600)}` : ""}`;
	}).join("\n") || "(none)", 8000);
}

function scheduleDigest(plans: ScheduledTask[]): string {
	return clipText(plans.map(plan => `${plan.id} "${plan.title}" ${JSON.stringify(plan.timing)} ${plan.enabled ? "enabled" : "paused"}, next ${stamp(plan.nextAt)}${plan.lastAt ? `, last ran ${stamp(plan.lastAt)}` : ""}${plan.lastTaskId ? ` as ${plan.lastTaskId}` : ""}${plan.error ? `, error: ${plan.error.slice(0, 200)}` : ""}`).join("\n") || "(none)", 8000);
}
