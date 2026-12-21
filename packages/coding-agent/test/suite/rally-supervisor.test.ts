import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, getCurrentSystemPrompt, getCurrentTools, type TranscriptContext } from "@rally/ai";
import type { FauxResponseStep } from "@rally/ai/compat";
import { QQBot, type MiddlewareContext, type QQBotEventMap, type QQBotInboundMessage } from "@tencent-connect/qqbot-nodejs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureRallyDirs, resolveRallyPaths } from "../../../../src/main/paths.ts";
import { Supervisor, type SupervisorOptions } from "../../../../src/main/supervisor/index.ts";
import { businessHandlers } from "../../../../src/main/business.ts";
import { IpcChannel } from "../../../../src/shared/ipc.ts";
import { ModelStore } from "../../../../src/main/model-store.ts";
import { SkillStore } from "../../../../src/main/skill-store.ts";
import { CapabilityCatalog } from "../../../../src/main/supervisor/capability-catalog.ts";
import { RoleWorkerStore } from "../../../../src/main/role-worker-store.ts";
import { ExternalWorkerSession } from "../../../../src/main/supervisor/external-worker-session.ts";
import { McpStore } from "../../../../src/main/mcp-store.ts";
import { projectTrustState, setProjectTrust, projectSettings } from "../../../../src/main/project-trust.ts";
import { defaultModel } from "../../../../src/shared/models.ts";
import { createMainTaskTools, createWorkerTools } from "../../../../src/main/supervisor/tools.ts";
import { EventLog } from "../../../../src/main/supervisor/event-log.ts";
import { TaskStore } from "../../../../src/main/supervisor/task-store.ts";
import { TaskSnapshot } from "../../../../src/main/supervisor/task-snapshot.ts";
import { Scheduler } from "../../../../src/main/supervisor/scheduler.ts";
import { ScheduledTasks } from "../../../../src/main/supervisor/schedules.ts";
import { WorkspaceStore } from "../../../../src/main/workspace-store.ts";
import { createRouterReadTools } from "../../../../src/main/supervisor/router-tools.ts";
import { toolInput, toolOutput } from "../../../../src/shared/tools.ts";
import { taskView } from "../../../../src/shared/task.ts";
import { assistantContent, type AssistantMessageView } from "../../../../src/shared/conversation.ts";
import { DefaultResourceLoader, type ExtensionToolContext } from "../../src/index.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

function checkpoint(text: string): (context: TranscriptContext) => ReturnType<typeof fauxAssistantMessage> {
	return context => {
		const input = JSON.parse(getMessageText(context.messages.findLast(message => message.role === "user")));
		const refs = input.required?.map((source: { ref: string }) => source.ref) ?? [];
		return fauxAssistantMessage(JSON.stringify({
			sections: { focus: [{ text, refs }], requirements: [], state: [], decisions: [], open: [], lookup: [] },
		}));
	};
}

describe("Rally production supervisor integration (offline faux provider)", () => {
	const harnesses: Harness[] = [];
	const supervisors: Supervisor[] = [];
	afterEach(async () => {
		// Native tree termination includes a five-second grace and identity checks. Keep
		// this test's directories separate even if cleanup fails or hits the hook deadline.
		const ownedHarnesses = harnesses.splice(0);
		const closed = await Promise.allSettled(supervisors.splice(0).map((supervisor) => supervisor.dispose()));
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		const failures = closed.flatMap(result => result.status === "rejected" ? [result.reason] : []);
		if (failures.length) throw new AggregateError(failures, "Supervisor cleanup failed; fixture state retained");
		for (const harness of ownedHarnesses) harness.cleanup();
	}, 30000);

	async function setup(workerConfigured = true, keepRecentTokens = 20000, eventSegmentBytes?: number, mainSegmentCompactions?: number, options?: Partial<Pick<SupervisorOptions, "credentialVault" | "qqBotFactory" | "emitChat">> & { reserveTokens?: number }) {
		// Search tools must use installed binaries, never download during offline integration tests.
		vi.stubEnv("PI_OFFLINE", "1");
		const harness = await createHarness({ provider: "rally-test", models: [{ id: "main-1" }, { id: "worker-1" }, { id: "worker-2" }] });
		harnesses.push(harness);
		const paths = resolveRallyPaths(join(harness.tempDir, "home"));
		ensureRallyDirs(paths);
		writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens, reserveTokens: options?.reserveTokens } }));
		mkdirSync(paths.workspaceDir, { recursive: true });
		writeFileSync(join(paths.workspaceDir, "README.md"), "# Fixture README\nfirst twenty lines\n");
		writeFileSync(join(paths.workspaceDir, "AGENTS.md"), "RALLY_PROJECT_INSTRUCTIONS_SENTINEL");
		mkdirSync(join(paths.workspaceDir, ".rally", "skills", "fixture-skill"), { recursive: true });
		writeFileSync(join(paths.workspaceDir, ".rally", "skills", "fixture-skill", "SKILL.md"), "---\nname: fixture-skill\ndescription: Fixture worker skill for integration tests\n---\n\nFIXTURE_WORKER_SKILL_SENTINEL\n");
		setProjectTrust(paths.agentDir, paths.workspaceDir, true);
		const supervisor = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {}, eventSegmentBytes, mainSegmentCompactions, ...options });
		supervisors.push(supervisor);
		await supervisor.models.save([{ id: "rally-test", name: "Offline", protocol: "messages", baseUrl: "http://localhost:0", apiKey: "faux-key", models: harness.models.map((model) => defaultModel(model.id)) }]);
		const runtime = await supervisor.models.whenReady();
		if (!runtime) throw new Error("Missing model runtime");
		// Keep the production config/session path; only the provider's transport is faux.
		runtime.registerProvider("rally-test", { api: harness.faux.api, apiKey: "faux-key", baseUrl: "http://localhost:0", models: harness.models.map((model) => ({ ...model, type: "chat" as const })) });
		supervisor.models.setActive({ provider: "rally-test", model: "main-1", thinkingLevel: "off" });
		if (workerConfigured) await supervisor.models.selectWorker({ provider: "rally-test", model: "worker-1", thinkingLevel: "off" });
		await supervisor.start();
		return { harness, paths, supervisor };
	}

	function toolNames(context: TranscriptContext) { return getCurrentTools(context.messages).map((tool) => tool.name); }
	function scheduleContext(context: TranscriptContext): { nowUnixMs: number; timezone: string; plans: { id: string; enabled: boolean }[] } {
		const snapshots = context.messages.map(getMessageText).filter(text => text.includes("Rally scheduling context (host facts"));
		expect(snapshots).toHaveLength(1);
		return JSON.parse(snapshots[0].split("\n").find(line => line.startsWith('{"nowUnixMs":'))!);
	}
	it("routes Feishu through the shared conversation and persists the original task source", async () => {
		const { harness, paths, supervisor } = await setup(false);
		let releaseReply!: () => void;
		let seenFeishu!: () => void;
		const hold = new Promise<void>(resolve => { releaseReply = resolve; });
		const started = new Promise<void>(resolve => { seenFeishu = resolve; });
		harness.setResponses([
			fauxAssistantMessage(fauxText("桌面历史")),
			context => {
				expect(context.messages.map(getMessageText).join("\n")).toContain("先在桌面问候");
				expect(toolNames(context).some(name => name.startsWith("mcp__rally_feishu__"))).toBe(false);
				const quoteId = /User message (#\d+)/.exec(lastUser(context))![1];
				return fauxAssistantMessage(fauxToolCall("task_dispatch", { title: "飞书只读任务", cwd: paths.workspaceDir, mode: "readonly", quotes: [{ id: quoteId }] }), { stopReason: "toolUse" });
			},
			async () => { seenFeishu(); await hold; return fauxAssistantMessage(fauxText("仅回飞书")); },
			fauxAssistantMessage(fauxText("仅回桌面")),
		]);
		await supervisor.main.send("先在桌面问候");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "桌面历史" && !m.streaming) && !supervisor.main.isBusy()).toBe(true));
		const source = { platform: "feishu" as const, appId: "cli_test", chatId: "oc_test", messageId: "om_test" };
		const reply = supervisor.main.sendFromIm("请读取项目", source);
		await Promise.race([started, reply.then(text => { throw new Error(`Feishu ended early: ${text}`); })]);
		const laterDesktop = supervisor.main.send("飞书回复后再处理这条");
		await laterDesktop;
		expect(supervisor.main.state().messages.find(m => m.text === "飞书回复后再处理这条")?.delivery?.status).toBe("queued");
		releaseReply();
		await expect(reply).resolves.toBe("仅回飞书");
		await laterDesktop;
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "仅回桌面" && !m.streaming) && !supervisor.main.isBusy()).toBe(true));
		await expect(supervisor.main.sendFromIm("重复投递", source)).resolves.toBeNull();
		expect(supervisor.store.list()[0]?.quotes[0]).toMatchObject({ text: "请读取项目", source });
		await supervisor.dispose();
		const restored = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {} });
		supervisors.push(restored);
		expect(restored.main.state().messages.find(m => m.text === "请读取项目")?.source).toEqual(source);
		expect(restored.store.list()[0]?.quotes[0]?.source).toEqual(source);
	});

	it("pairs one QQ account, shares the desktop conversation, and replies only to the source message", async () => {
		const bot = new QQBot({ appId: "12345", appSecret: "fixture-only" });
		const listeners: Partial<QQBotEventMap> = {};
		vi.spyOn(bot, "on").mockImplementation(<K extends keyof QQBotEventMap>(event: K, handler: QQBotEventMap[K]) => { listeners[event] = handler; return bot; });
		let stop!: () => void;
		vi.spyOn(bot, "start").mockImplementation(() => new Promise<void>(resolve => { stop = resolve; }));
		vi.spyOn(bot, "stop").mockImplementation(() => stop());
		const sent = vi.spyOn(bot, "sendText").mockResolvedValue({ id: "sent", timestamp: 0 });
		const credentialVault = {
			encrypt: (value: string) => Buffer.from(`fixture:${value}`),
			decrypt: (value: Buffer) => value.toString().slice("fixture:".length),
		};
		const qqBotFactory = vi.fn(() => bot);
		const { harness, paths, supervisor } = await setup(false, 20000, undefined, undefined, { credentialVault, qqBotFactory });
		const receive = (content: string, messageId: string, senderId = "owner", kind: QQBotInboundMessage["kind"] = "c2c", timestamp = new Date().toISOString()) => {
			const replyTarget = { scope: kind === "group" ? "group" as const : "c2c" as const, targetId: senderId, msgId: messageId };
			const message: QQBotInboundMessage = { content, messageId, senderId, kind, timestamp, replyTarget,
				rawEventType: kind === "group" ? "GROUP_AT_MESSAGE_CREATE" : "C2C_MESSAGE_CREATE",
				raw: { id: messageId, content, timestamp, author: { user_openid: senderId } } };
			return listeners.message!({ bot, message, replyTarget } as MiddlewareContext, message);
		};
		expect(supervisor.qqBot.save({ appId: "12345", appSecret: "fixture-only" }).status).toBe("connecting");
		listeners.ready!(undefined);
		await receive("未配对", "before");
		const pair = `/pair ${supervisor.qqBot.pair().pairing!.code}`;
		await receive(pair, "pair-group", "stranger", "group");
		await receive(pair, "pair-old", "stranger", "c2c", new Date(0).toISOString());
		expect(supervisor.qqBot.state().paired).toBe(false);
		await receive(pair, "pair");
		expect(supervisor.qqBot.state()).toMatchObject({ paired: true, pairing: undefined });
		expect(sent).toHaveBeenCalledWith({ scope: "c2c", targetId: "owner", msgId: "pair" }, expect.stringContaining("配对成功"));
		await receive(pair, "reuse-pair", "stranger");
		await receive("陌生人", "stranger", "stranger");
		await receive("群消息", "group", "owner", "group");
		expect(sent).toHaveBeenCalledTimes(1);
		expect(supervisor.main.state().messages).toHaveLength(0);

		const started = Promise.withResolvers<void>();
		const pending = Promise.withResolvers<void>();
		harness.setResponses([
			fauxAssistantMessage(fauxText("桌面回复")),
			context => {
				expect(context.messages.map(getMessageText).join("\n")).toContain("桌面历史");
				const quoteId = /User message (#\d+)/.exec(lastUser(context))![1];
				return fauxAssistantMessage(fauxToolCall("task_dispatch", { title: "QQ 只读任务", cwd: paths.workspaceDir, mode: "readonly", quotes: [{ id: quoteId }] }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage(fauxText("仅回 QQ")),
			async () => { started.resolve(); await pending.promise; return fauxAssistantMessage(fauxText("断开后的回复")); },
		]);
		await supervisor.main.send("桌面历史");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "桌面回复" && !m.streaming) && !supervisor.main.isBusy()).toBe(true));
		await receive("请读取项目", "request");
		await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
		await receive("重复投递", "request");
		const source = { platform: "qq", appId: "12345", chatId: "owner", messageId: "request" };
		expect(sent).toHaveBeenCalledTimes(2);
		expect(sent).toHaveBeenLastCalledWith({ scope: "c2c", targetId: "owner", msgId: "request" }, "仅回 QQ");
		expect(supervisor.main.state().messages.find(m => m.text === "请读取项目")?.source).toEqual(source);
		expect(supervisor.store.list()[0]?.quotes[0]).toMatchObject({ text: "请读取项目", source });

		const inFlight = Promise.resolve(receive("另一条 QQ 消息", "pending"));
		await inFlight;
		await started.promise;
		supervisor.qqBot.disconnect();
		pending.resolve();
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "断开后的回复" && !m.streaming)).toBe(true));
		await receive("断开后迟到的事件", "late");
		expect(sent).toHaveBeenCalledTimes(2);
		expect(supervisor.main.state().messages.some(m => m.text === "断开后迟到的事件")).toBe(false);
		await supervisor.dispose();
		const restored = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {} });
		supervisors.push(restored);
		expect(restored.qqBot.state().paired).toBe(false);
		expect(restored.main.state().messages.find(m => m.text === "请读取项目")?.source).toEqual(source);
		expect(restored.store.list()[0]?.quotes[0]?.source).toEqual(source);
	});

	it("starts a fresh main conversation without losing memory, tasks, or restart continuity", async () => {
		const { harness, paths, supervisor } = await setup(false);
		const memory = join(paths.memoryDir, "USER.md");
		const memoryText = "- PERSISTED_MEMORY_SENTINEL\n";
		writeFileSync(memory, memoryText);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		harness.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage(fauxText("旧会话回复")); }]);
		await supervisor.main.send("OLD_TRANSCRIPT_SENTINEL");
		await started.promise;
		try { await expect(supervisor.main.newConversation()).rejects.toThrow("当前回复"); }
		finally { release.resolve(); }
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "旧会话回复" && !m.streaming) && !supervisor.main.isBusy()).toBe(true));
		const oldLine = supervisor.main.state().messages.find(m => m.text === "OLD_TRANSCRIPT_SENTINEL")!;
		const oldQuote = supervisor.main.quote({ id: oldLine.id })!;
		const task = createTask(supervisor, { quotes: [oldQuote] });

		await supervisor.main.newConversation();
		const fresh = supervisor.main.state();
		expect(fresh).toMatchObject({ messages: [], model: "rally-test/main-1", thinkingLevel: "off" });
		expect(fresh.conversation?.id).toBeTruthy();
		expect(supervisor.main.quote({ id: oldLine.id })).toBeNull();
		expect(supervisor.store.get(task.id)?.quotes).toEqual([oldQuote]);
		expect(readFileSync(memory, "utf8")).toBe(memoryText);
		await supervisor.dispose();

		// Restart before the fresh session has any transcript: the prior Pi file must not be resumed.
		const restarted = await restart(paths, harness);
		expect(restarted.main.state()).toMatchObject({ conversation: fresh.conversation, messages: [] });
		harness.setResponses([context => {
			const text = context.messages.map(getMessageText).join("\n");
			expect(text).toContain("PERSISTED_MEMORY_SENTINEL");
			expect(text).not.toContain("OLD_TRANSCRIPT_SENTINEL");
			return fauxAssistantMessage(fauxText("新会话回复"));
		}]);
		await expect(restarted.main.sendFromIm("新会话第一条", { platform: "qq", appId: "12345", chatId: "owner", messageId: "fresh" })).resolves.toBe("新会话回复");
		const first = restarted.main.state().messages[0];
		expect(first.text).toBe("新会话第一条");
		expect(Number(first.id.slice(1))).toBeGreaterThan(Number(oldLine.id.slice(1)));
		await restarted.dispose();

		const resumed = await restart(paths, harness);
		expect(resumed.main.state().messages.map(m => m.text)).toEqual(["新会话第一条", "新会话回复"]);
		harness.setResponses([context => {
			const text = context.messages.map(getMessageText).join("\n");
			expect(text).toContain("新会话第一条");
			expect(text).not.toContain("OLD_TRANSCRIPT_SENTINEL");
			return fauxAssistantMessage(fauxText("接着聊"));
		}]);
		await expect(resumed.main.sendFromIm("继续刚才的话", { platform: "qq", appId: "12345", chatId: "owner", messageId: "followup" })).resolves.toBe("接着聊");
	});

	it("advertises enabled Feishu tools as summary to the router and MCP tools to Workers", async () => {
		const { harness, paths, supervisor } = await setup();
		vi.spyOn(supervisor.feishu, "toolsEnabled").mockReturnValue(true);
		vi.spyOn(supervisor.feishu, "openTools").mockReturnValue({ credentials: { appId: "cli_fixture", appSecret: "mock-secret-never-sent" }, release: () => {} });
		harness.setResponses([
			context => {
				const contextText = context.messages.map(getMessageText).join("\n");
				expect(contextText).toContain("Feishu worker MCP (rally_feishu)");
				expect(contextText).not.toContain("mock-secret-never-sent");
				expect(toolNames(context).some(name => name.startsWith("mcp__rally_feishu__"))).toBe(false);
				const id = /User message (#\d+)/.exec(lastUser(context))![1];
				return fauxAssistantMessage(fauxToolCall("task_dispatch", { title: "飞书工具验证", cwd: paths.workspaceDir, mode: "readonly", quotes: [{ id }] }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage(fauxText("等待批准")),
			context => {
				expect(toolNames(context).filter(name => name.startsWith("mcp__rally_feishu__"))).toHaveLength(3);
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "已核对飞书工具目录" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage(fauxText("核对完成")),
		]);
		await supervisor.main.send("派发飞书文档只读任务");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "等待批准" && !m.streaming)).toBe(true));
		const task = supervisor.store.list()[0];
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(supervisor.store.get(task.id)?.runs.at(-1)?.lastReport?.summary).toBe("已核对飞书工具目录"), { timeout: 10000 });
	});

	it("refreshes the router schedule context in tool loops, after compaction and restart", async () => {
		const { harness, paths, supervisor } = await setup(true, 1);
		let planId = "";
		harness.setResponses([
			context => {
				const facts = scheduleContext(context); expect(facts.plans).toHaveLength(0); expect(Math.abs(facts.nowUnixMs - Date.now())).toBeLessThan(5000);
				expect(facts.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
				const id = /User message (#\d+)/.exec(lastUser(context))![1];
				return fauxAssistantMessage(fauxToolCall("schedule_create", { title: "每日检查", cwd: paths.workspaceDir, mode: "readonly", quotes: [{ id }], timing: { kind: "interval", minutes: 60 } }), { stopReason: "toolUse" });
			}, context => {
				const facts = scheduleContext(context); expect(facts.plans).toHaveLength(1); expect(facts.plans[0].enabled).toBe(true); planId = facts.plans[0].id;
				supervisor.schedules.update(planId, false);
				return fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }), { stopReason: "toolUse" });
			}, context => { expect(scheduleContext(context).plans).toEqual([expect.objectContaining({ id: planId, enabled: false })]); return fauxAssistantMessage("定时上下文已刷新"); },
			checkpoint("简短摘要"),
		]);
		await supervisor.main.send("每小时检查 README");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "定时上下文已刷新")).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false)); expect(supervisor.store.list()).toHaveLength(0);
		expect(await supervisor.main.reset()).toBe(true); supervisor.schedules.update(planId, true);
		harness.setResponses([context => { expect(scheduleContext(context).plans[0]).toMatchObject({ id: planId, enabled: true }); return fauxAssistantMessage("整理后定时已刷新"); }]);
		await supervisor.main.send("查看计划"); await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "整理后定时已刷新")).toBe(true)); await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		await supervisor.dispose(); const recovered = await restart(paths, harness);
		harness.setResponses([context => { expect(scheduleContext(context).plans[0]).toMatchObject({ id: planId, enabled: true }); return fauxAssistantMessage("重启后定时已刷新"); }]);
		await recovered.main.send("查看计划"); await vi.waitFor(() => expect(recovered.main.state().messages.some(m => m.text === "重启后定时已刷新")).toBe(true)); await vi.waitFor(() => expect(recovered.main.isBusy()).toBe(false));
		for (const name of readdirSync(paths.sessionsMainDir).filter(n => n.endsWith(".jsonl"))) expect(readFileSync(join(paths.sessionsMainDir, name), "utf8")).not.toContain("Rally scheduling context (host facts");
	});
	it("refreshes identity preferences in live loops, after compaction and restart without changing worker roles", async () => {
		const { harness, paths, supervisor } = await setup(true, 1);
		supervisor.identity.update({ name: "IDENTITY_OLD", personality: "语气平实", workstyle: "PERSONA_WORKSTYLE" });
		harness.setResponses([
			context => {
				expect(JSON.stringify(context.messages)).toContain("IDENTITY_OLD");
				expect(getCurrentSystemPrompt(context.messages)).toContain("They shape how you sound and nothing else");
				expect(toolNames(context)).not.toContain("bash");
				supervisor.identity.update({ name: "IDENTITY_LIVE" });
				return fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }), { stopReason: "toolUse" });
			},
			context => { expect(JSON.stringify(context.messages)).toContain("IDENTITY_LIVE"); expect(JSON.stringify(context.messages)).not.toContain("IDENTITY_OLD"); return fauxAssistantMessage("人设链路已读"); },
			checkpoint("简短摘要"),
		]);
		await supervisor.main.send("读取 README");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "人设链路已读")).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		expect(await supervisor.main.reset()).toBe(true);
		supervisor.identity.update({ name: "IDENTITY_COMPACT" });
		harness.setResponses([context => { expect(JSON.stringify(context.messages)).toContain("IDENTITY_COMPACT"); expect(JSON.stringify(context.messages)).not.toContain("IDENTITY_LIVE"); return fauxAssistantMessage("整理后已读"); }]);
		await supervisor.main.send("当前身份"); await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "整理后已读")).toBe(true)); await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		await supervisor.dispose(); const recovered = await restart(paths, harness);
		harness.setResponses([context => { expect(JSON.stringify(context.messages)).toContain("IDENTITY_COMPACT"); return fauxAssistantMessage("重启已读"); }]);
		await recovered.main.send("当前身份"); await vi.waitFor(() => expect(recovered.main.state().messages.some(m => m.text === "重启已读")).toBe(true)); await vi.waitFor(() => expect(recovered.main.isBusy()).toBe(false));
		const task = recovered.store.create({ title: "身份隔离", quotes: [], cwd: paths.workspaceDir, scope: [], dependsOn: [], mode: "readonly", autoApprove: false }).task;
		harness.setResponses([context => { expect(getCurrentSystemPrompt(context.messages)).toContain("task agent"); expect(JSON.stringify(context.messages)).not.toContain("PERSONA_WORKSTYLE"); return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "身份隔离通过" }), { stopReason: "toolUse" }); }, fauxAssistantMessage("汇报收到")]);
		recovered.approve(task.id); await vi.waitFor(() => expect(recovered.store.get(task.id)?.ended?.outcome).toBe("done"), { timeout: 10000 });
		for (const name of readdirSync(paths.sessionsMainDir).filter(n => n.endsWith(".jsonl"))) expect(readFileSync(join(paths.sessionsMainDir, name), "utf8")).not.toContain("PERSONA_WORKSTYLE");
	});
	it("creates a scheduled worker through the production router tool", async () => {
		const { harness, paths, supervisor } = await setup();
		harness.setResponses([
			context => {
				expect(toolNames(context)).toEqual(expect.arrayContaining(["schedule_create", "schedule_list", "schedule_update"]));
				const facts = scheduleContext(context);
				const id = /User message (#\d+)/.exec(lastUser(context))![1];
				return fauxAssistantMessage(fauxToolCall("schedule_create", { title: "定时读笔记", cwd: paths.workspaceDir, mode: "readonly", quotes: [{ id }], timing: { kind: "once", at: facts.nowUnixMs + 3600000 } }), { stopReason: "toolUse" });
			}, fauxAssistantMessage("已安排"),
		]);
		await supervisor.main.send("一小时后读取工作区的 README 并汇报");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "已安排"), JSON.stringify(supervisor.main.state().messages)).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		expect(supervisor.schedules.list(), JSON.stringify(supervisor.main.state().messages)).toHaveLength(1);
		const plan = supervisor.schedules.list()[0]; expect(plan.quotes[0].text).toBe("一小时后读取工作区的 README 并汇报");
		expect(supervisor.store.list()).toHaveLength(0);
		const amendment = "这个计划以后只汇报 README 中的标题，时间不变";
		harness.setResponses([
			context => {
				const id = /User message (#\d+)/.exec(lastUser(context))![1];
				return fauxAssistantMessage(fauxToolCall("schedule_update", { id: plan.id, quotes: [{ id }] }), { stopReason: "toolUse" });
			}, fauxAssistantMessage("工作要求已更新"),
		]);
		await supervisor.main.send(amendment);
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "工作要求已更新") && !supervisor.main.isBusy()).toBe(true));
		expect(supervisor.schedules.list()).toHaveLength(1);
		expect(supervisor.schedules.list()[0]).toMatchObject({ id: plan.id, nextAt: plan.nextAt, revision: 2 });
		supervisor.schedules.dispose();
		const due = new ScheduledTasks(supervisor.events, supervisor.store, () => false, () => supervisor.scheduler.tick(), () => plan.nextAt);
		due.poll(); const task = supervisor.store.list()[0]; expect(task.approval.state).toBe("pending"); expect(task.runs).toHaveLength(0);
		expect(task.quotes.map(quote => quote.text)).toEqual([plan.quotes[0].text, amendment]);
		expect(task.schedule?.revision).toBe(2);
		harness.setResponses([
			context => { expect(toolNames(context)).not.toContain("schedule_create"); expect(JSON.stringify(context.messages)).toContain("Host schedule occurrence:"); expect(JSON.stringify(context.messages)).toContain(plan.id); expect(JSON.stringify(context.messages)).toContain(amendment); expect(JSON.stringify(context.messages)).toContain("later user amendments supersede"); expect(JSON.stringify(context.messages)).not.toContain("Rally scheduling context (host facts"); return fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }), { stopReason: "toolUse" }); },
			fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "定时读笔记完成" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("定时任务已完成"),
		]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(supervisor.store.get(task.id)?.ended?.outcome).toBe("done"), { timeout: 10000 });
		expect(due.list()[0]).toMatchObject({ enabled: false, lastTaskId: task.id }); due.dispose();
	});
	it("creates and edits a windowed recurring plan through the production router tools", async () => {
		const { harness, paths, supervisor } = await setup();
		harness.setResponses([
			context => {
				const id = /User message (#\d+)/.exec(lastUser(context))![1];
				return fauxAssistantMessage(fauxToolCall("schedule_create", {
					title: "定时检查笔记", cwd: paths.workspaceDir, mode: "readonly", quotes: [{ id }],
					timing: { kind: "interval", minutes: 120, window: { start: "09:00", end: "21:00", timezone: "Asia/Shanghai", weekdays: [1, 2, 3, 4, 5] } },
				}), { stopReason: "toolUse" });
			}, fauxAssistantMessage("时段计划已创建"),
		]);
		await supervisor.main.send("每周一到周五，上海时间 9 点到 21 点每两小时检查一次笔记");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "时段计划已创建") && !supervisor.main.isBusy()).toBe(true));
		const plan = supervisor.schedules.list()[0];
		expect(plan.timing).toMatchObject({ kind: "interval", minutes: 120, window: { start: "09:00", end: "21:00", weekdays: [1, 2, 3, 4, 5] } });
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("schedule_list", {}), { stopReason: "toolUse" }),
			context => {
				const id = /User message (#\d+)/.exec(lastUser(context))![1];
				return fauxAssistantMessage(fauxToolCall("schedule_update", {
					id: plan.id, timing: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai", weekdays: [1, 3, 5] }, quotes: [{ id }],
				}), { stopReason: "toolUse" });
			}, fauxAssistantMessage("原计划时间已修改"),
		]);
		const change = "改成每周一三五上海时间上午九点一次，还是检查笔记";
		await supervisor.main.send(change);
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "原计划时间已修改") && !supervisor.main.isBusy()).toBe(true));
		expect(supervisor.schedules.list()).toHaveLength(1);
		expect(supervisor.schedules.list()[0]).toMatchObject({ id: plan.id, enabled: true, timing: { kind: "daily", time: "09:00", weekdays: [1, 3, 5] } });
		expect(supervisor.schedules.list()[0].quotes.map(quote => quote.text)).toEqual([plan.quotes[0].text, change]);
		expect(supervisor.store.list()).toHaveLength(0);
	});
	it("owns the state directory before recovery and until sessions and snapshot finish closing", async () => {
		const { paths, supervisor } = await setup();
		const open = () => new Supervisor(paths, { emitChat: () => {}, emitTask: () => {} });
		const original = readFileSync(paths.eventsFile);
		expect(open).toThrow("STATE_DIRECTORY_LOCKED");
		expect(readFileSync(paths.eventsFile)).toEqual(original);
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const disposeWorkers = supervisor.workers.dispose.bind(supervisor.workers);
		vi.spyOn(supervisor.workers, "dispose").mockImplementationOnce(async () => { await gate; return disposeWorkers(); });
		const save = supervisor.snapshot.dispose.bind(supervisor.snapshot);
		const snapshot = vi.spyOn(supervisor.snapshot, "dispose").mockImplementationOnce(() => { expect(open).toThrow("STATE_DIRECTORY_LOCKED"); save(); });
		const closing = supervisor.dispose();
		try { expect(open).toThrow("STATE_DIRECTORY_LOCKED"); expect(snapshot).not.toHaveBeenCalled(); }
		finally { release(); }
		await closing;
		expect(snapshot).toHaveBeenCalledOnce();
		expect(() => supervisor.events.append("stop", {})).toThrow("EVENT_LOG_CLOSED");
		expect(() => supervisor.audit.append("cancel", {})).toThrow("EVENT_LOG_CLOSED");
		expect(supervisor.snapshot.flush()).toBe(false);
		const recovered = open(); supervisors.push(recovered);
		expect(recovered.snapshot.loadedSeq).toBeGreaterThan(0);
	});
	it("releases the lock and partial snapshot timer when construction fails", async () => {
		const { paths, supervisor } = await setup(); await supervisor.dispose();
		vi.spyOn(TaskSnapshot.prototype, "recover").mockImplementationOnce(() => { throw new Error("fixture replay failure"); });
		const dispose = vi.spyOn(TaskSnapshot.prototype, "dispose");
		expect(() => new Supervisor(paths, { emitChat: () => {}, emitTask: () => {} })).toThrow("fixture replay failure");
		expect(dispose).toHaveBeenCalledWith(false);
		const recovered = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {} }); supervisors.push(recovered);
		await recovered.start();
	});
	it("closes the supervisor and releases ownership after asynchronous startup fails", async () => {
		const { paths, supervisor } = await setup(); await supervisor.dispose();
		const broken = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {} }); supervisors.push(broken);
		vi.spyOn(broken.main, "start").mockRejectedValueOnce(new Error("fixture main startup failure"));
		await expect(broken.start()).rejects.toThrow("fixture main startup failure");
		expect(() => broken.events.append("stop", {})).toThrow("EVENT_LOG_CLOSED");
		const recovered = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {} }); supervisors.push(recovered);
		await recovered.start();
	});
	it("reinjects live tasks after compaction and searches old words for a real quoted action after restart", async () => {
		const { harness, paths, supervisor } = await setup(true, 1, 512, 1);
		const pending = createTask(supervisor, { title: "STATE_PENDING_SENTINEL" });
		function snapshot(context: TranscriptContext) {
			const text = context.messages.map(message => getMessageText(message)).find(text => text.startsWith("Rally current task state"));
			expect(text).toBeTruthy(); return JSON.parse(text!.slice(text!.indexOf("\n") + 1));
		}
		harness.setResponses([(context) => {
			expect(snapshot(context).tasks).toEqual(expect.arrayContaining([expect.objectContaining({ id: pending.id, status: "pending_approval" })]));
			expect(getCurrentSystemPrompt(context.messages)).not.toContain("STATE_PENDING_SENTINEL");
			return fauxAssistantMessage("原话收到");
		}, checkpoint("摘要不含原话")]);
		const original = "记住 HISTORIC_PREFERENCE 用中文回答\n保留换行";
		await supervisor.main.send(original);
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "原话收到")).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		const sourceId = supervisor.main.state().messages.find(m => m.role === "user")!.id;
		await supervisor.main.reset();
		supervisor.cancel(pending.id);
		expect(readdirSync(paths.sessionsMainDir).filter(name => name.endsWith(".jsonl"))).toHaveLength(2);
		const newTask = createTask(supervisor, { title: "STATE_NEW_SENTINEL" });
		await supervisor.dispose();
		expect(readdirSync(paths.stateDir).filter(name => /^events-\d+\.jsonl$/.test(name)).length).toBeGreaterThan(1);
		const recovered = await restart(paths, harness);
		recovered.main.addSystemLine("HISTORIC_PREFERENCE SYSTEM_SHOULD_NOT_BE_SEARCHED");
		expect(recovered.snapshot.loadedSeq).toBeGreaterThan(0);
		harness.setResponses([
			(context) => {
				const state = snapshot(context);
				expect(state.tasks.map((t: { id: string }) => t.id)).toEqual([newTask.id]);
				expect(state.recentEnded[0]).toMatchObject({ id: pending.id, outcome: "cancelled" });
				expect(toolNames(context)).toContain("chat_search");
				return fauxAssistantMessage(fauxToolCall("chat_search", { query: "HISTORIC_PREFERENCE" }), { stopReason: "toolUse" });
			},
			(context) => {
				const result = JSON.parse(getMessageText(context.messages.findLast(m => m.role === "toolResult")));
				expect(result.messages).toEqual([{ id: sourceId, role: "user", at: expect.any(Number), text: original, quotable: true }]);
				return fauxAssistantMessage(fauxToolCall("chat_search", { id: sourceId }), { stopReason: "toolUse" });
			},
			(context) => {
				const message = JSON.parse(getMessageText(context.messages.findLast(m => m.role === "toolResult"))).messages[0];
				expect(message).toMatchObject({ text: original, ref: expect.stringMatching(/^chat:/) });
				return fauxAssistantMessage(fauxToolCall("record_read", { ref: message.ref }), { stopReason: "toolUse" });
			},
			(context) => {
				expect(JSON.parse(getMessageText(context.messages.findLast(m => m.role === "toolResult")))).toMatchObject({ status: "ok", text: original });
				recovered.cancel(newTask.id);
				return fauxAssistantMessage(fauxToolCall("memory_add", { file: "PREFERENCES", text: "用中文回答" }), { stopReason: "toolUse" });
			},
			(context) => {
				expect(snapshot(context).tasks).toEqual([]);
				expect(JSON.parse(getMessageText(context.messages.findLast(m => m.role === "toolResult")))).toMatchObject({ added: true });
				return fauxAssistantMessage("历史引用成功");
			},
		]);
		await recovered.main.send("查找此前原话并处理");
		await vi.waitFor(() => expect(recovered.main.state().messages.some(m => m.text === "历史引用成功"), JSON.stringify(recovered.main.state().messages)).toBe(true));
		await vi.waitFor(() => expect(recovered.main.isBusy()).toBe(false));
		expect(readFileSync(join(paths.memoryDir, "PREFERENCES.md"), "utf8")).toContain("用中文回答");
		for (const name of readdirSync(paths.sessionsMainDir).filter(n => n.endsWith(".jsonl"))) {
			const persisted = readFileSync(join(paths.sessionsMainDir, name), "utf8");
			expect(persisted).not.toContain("STATE_PENDING_SENTINEL"); expect(persisted).not.toContain("STATE_NEW_SENTINEL");
		}
		expect(harness.getPendingResponseCount()).toBe(0);
	});
	it("refreshes memory in tool loops and after restart/compaction without persisting snapshots", async () => {
		const { harness, paths, supervisor } = await setup(true, 1);
		writeFileSync(join(paths.memoryDir, "USER.md"),"MEMORY_INITIAL_SENTINEL");
		harness.setResponses([
			(context) => {
				expect(toolNames(context)).toEqual(expect.arrayContaining(["memory_add", "memory_edit"]));
				expect(JSON.stringify(context.messages)).toContain("MEMORY_INITIAL_SENTINEL");
				expect(getCurrentSystemPrompt(context.messages)).not.toContain("MEMORY_INITIAL_SENTINEL");
				writeFileSync(join(paths.memoryDir, "USER.md"),"MEMORY_EDITED_SENTINEL");
				return fauxAssistantMessage(fauxToolCall("memory_add", { file: "PREFERENCES", text: "use pnpm" }), { stopReason: "toolUse" });
			},
			(context) => {
				expect(JSON.stringify(context.messages)).toContain("MEMORY_EDITED_SENTINEL");
				expect(JSON.stringify(context.messages)).not.toContain("MEMORY_INITIAL_SENTINEL");
				expect(JSON.stringify(context.messages)).toContain("use pnpm");
				return fauxAssistantMessage("记忆完成");
			},
			checkpoint("压缩摘要"),
		]);
		await supervisor.main.send("记住 use pnpm");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "记忆完成"), JSON.stringify(supervisor.main.state().messages)).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		expect(supervisor.main.state().messages.some(m => m.text === "记忆完成"), JSON.stringify(supervisor.main.state().messages)).toBe(true);
		await supervisor.main.reset();
		writeFileSync(join(paths.memoryDir, "USER.md"),"MEMORY_AFTER_COMPACTION");
		harness.setResponses([(context) => { expect(JSON.stringify(context.messages)).toContain("MEMORY_AFTER_COMPACTION"); return fauxAssistantMessage("已读取"); }]);
		await supervisor.main.send("当前偏好");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(m => m.text === "已读取")).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		await supervisor.dispose();
		const recovered = await restart(paths, harness);
		writeFileSync(join(paths.memoryDir, "USER.md"),"MEMORY_RESTART_SENTINEL");
		harness.setResponses([(context) => { expect(JSON.stringify(context.messages)).toContain("MEMORY_RESTART_SENTINEL"); return fauxAssistantMessage("重启读取"); }]);
		await recovered.main.send("当前偏好");
		await vi.waitFor(() => expect(recovered.main.state().messages.some(m => m.text === "重启读取")).toBe(true));
		await vi.waitFor(() => expect(recovered.main.isBusy()).toBe(false));
		for (const name of readdirSync(paths.sessionsMainDir).filter(n => n.endsWith(".jsonl"))) {
			const persisted = readFileSync(join(paths.sessionsMainDir, name), "utf8");
			expect(persisted).not.toContain("MEMORY_INITIAL_SENTINEL"); expect(persisted).not.toContain("MEMORY_EDITED_SENTINEL"); expect(persisted).not.toContain("MEMORY_RESTART_SENTINEL");
		}
		expect(harness.getPendingResponseCount()).toBe(0);
	});
	it("suggests compaction near the limit but keeps the checkpoint when a protected request leaves no room", async () => {
		const activities = new Set<string>();
		const { harness, paths, supervisor } = await setup(false, 1, undefined, undefined, {
			reserveTokens: 25600, // Suggest compaction after using 80% of the faux model's 128k window.
			emitChat: event => { if (event.type === "header" && event.header.activity) activities.add(event.header.activity); },
		});
		const source = { platform: "qq" as const, appId: "header-test", chatId: "owner" };
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: join(paths.workspaceDir, "README.md") }), { stopReason: "toolUse" }),
			fauxAssistantMessage("查询完成"),
			fauxAssistantMessage("上下文接近阈值"),
			checkpoint("整理摘要"),
			checkpoint("当前轮前缀摘要"),
		]);
		expect(supervisor.main.state().header).toEqual({ activity: null, showCompact: false, showNewConversation: false });
		await supervisor.main.sendFromIm("a".repeat(100000), { ...source, messageId: "below" });
		expect(activities).toEqual(new Set(["thinking", "querying", "replying"]));
		expect(supervisor.main.state().header).toMatchObject({ activity: null, showCompact: false });
		await supervisor.main.sendFromIm("b".repeat(175000), { ...source, messageId: "near" });
		expect(supervisor.main.state().header.showCompact).toBe(true);
		const compacted = await supervisor.main.reset();
		// The compaction hint estimates pressure, not whether a new checkpoint can fit.
		// The newest original must remain verbatim even when that prevents compression.
		expect(compacted).toBe(false);
		expect(activities).toContain("compacting");
		expect(supervisor.main.state().messages.at(-1)?.text).toMatch(/CONTINUITY_BUDGET/);
		expect(supervisor.main.state().messages.filter(line => line.role === "user").at(-1)?.text).toBe("b".repeat(175000));
		expect(supervisor.main.state().header).toMatchObject({ activity: null, showCompact: true, showNewConversation: false });
	});

	it("reveals new conversation only after four completed compactions, including prior segments", async () => {
		const { harness, paths, supervisor } = await setup(false, 1, undefined, 1);
		await expect(supervisor.main.reset()).resolves.toBe(false);
		const source = { platform: "qq" as const, appId: "header-test", chatId: "owner" };
		for (let n = 1; n <= 4; n++) {
			harness.setResponses([fauxAssistantMessage(`第 ${n} 轮已收到`), checkpoint(`第 ${n} 次摘要`), checkpoint("当前轮前缀摘要")]);
			await supervisor.main.sendFromIm(`补充第 ${n} 条事项`, { ...source, messageId: String(n) });
			const compacted = await supervisor.main.reset();
			expect(compacted, supervisor.main.state().messages.at(-1)?.text).toBe(true);
			expect(supervisor.main.state().header.showNewConversation).toBe(n === 4);
		}
		expect(supervisor.events.ofKind("segment_rotated")).toHaveLength(4);
		await supervisor.dispose();
		const resumed = await restart(paths, harness);
		expect(resumed.main.state().header.showNewConversation).toBe(true);
		await resumed.main.newConversation();
		expect(resumed.main.state().header).toEqual({ activity: null, showCompact: false, showNewConversation: false });
	});

	it("retains an unread relay when final input preflight rejects an oversized request", async () => {
		const { supervisor, harness } = await setup();
		supervisor.relay.notice("PREFLIGHT_PENDING_NOTICE");
		await supervisor.main.send("x".repeat(600000));
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(message => message.text.includes("CONTEXT_BUDGET_EXCEEDED"))).toBe(true));
		expect(harness.faux.state.callCount).toBe(0);
		expect(supervisor.main.state().inboxPaused).toBe(true);
		expect(supervisor.events.ofKind("relay_delivered")).toHaveLength(0);
	});
	it("rotates after automatic compaction without losing a next-turn relay", async () => {
		const { harness, paths, supervisor } = await setup(true, 1, undefined, 1, { reserveTokens: 100000 });
		let summarizing = false;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		harness.setResponses([
			fauxAssistantMessage("x".repeat(120000)),
			async context => { summarizing = true; await gate; return checkpoint("AUTO_SEGMENT_SUMMARY")(context); },
			(context) => {
				expect(JSON.stringify(context.messages)).toContain("AUTO_SEGMENT_SUMMARY");
				const relays = context.messages.filter(message => getMessageText(message).includes("PENDING_DURING_ROTATION"));
				expect(relays).toHaveLength(1);
				expect(getMessageText(relays[0])).toBe("PENDING_DURING_ROTATION");
				return fauxAssistantMessage("自动分段后中继已读取");
			},
		]);
		try {
			// The large closed reply crosses the automatic threshold; the exact latest request stays small.
			await supervisor.main.send("请解释并保留结论");
			await vi.waitFor(() => expect(summarizing).toBe(true));
			expect(supervisor.main.state().header.activity).toBe("compacting");
		} finally { release(); }
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		expect(readdirSync(paths.sessionsMainDir).filter(name => name.endsWith(".jsonl"))).toHaveLength(2);
		expect(supervisor.events.ofKind("segment_rotated")).toHaveLength(1);
		await supervisor.main.sendRelay([{ id: "rotation-fixture", text: "PENDING_DURING_ROTATION" }], "notice");
		await supervisor.main.send("继续处理");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(message => message.text === "自动分段后中继已读取")).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		expect(harness.getPendingResponseCount()).toBe(0);
		expect(supervisor.main.state().messages.some(message => message.text.includes("分段失败"))).toBe(false);
	});
	it("rotates a compacted oversized session on startup and continues its context", async () => {
		const { harness, paths, supervisor } = await setup(true, 1);
		harness.setResponses([fauxAssistantMessage("已记录"), checkpoint("STARTUP_SEGMENT_SUMMARY")]);
		await supervisor.main.send("压缩后重启继续");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(message => message.text === "已记录")).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		await supervisor.main.reset();
		expect(readdirSync(paths.sessionsMainDir).filter(name => name.endsWith(".jsonl"))).toHaveLength(1);
		await supervisor.dispose();
		const recovered = await restart(paths, harness, 1);
		expect(readdirSync(paths.sessionsMainDir).filter(name => name.endsWith(".jsonl"))).toHaveLength(2);
		harness.setResponses([(context) => {
			expect(JSON.stringify(context.messages)).toContain("STARTUP_SEGMENT_SUMMARY");
			return fauxAssistantMessage("接续成功");
		}]);
		await recovered.main.send("继续");
		await vi.waitFor(() => expect(recovered.main.state().messages.some(message => message.text === "接续成功")).toBe(true));
		await vi.waitFor(() => expect(recovered.main.isBusy()).toBe(false));
		expect(harness.getPendingResponseCount()).toBe(0);
	});
	async function restart(paths: Supervisor["paths"], harness: Harness, mainSegmentBytes?: number) {
		const recovered = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {}, mainSegmentBytes }); supervisors.push(recovered);
		const runtime = await recovered.models.whenReady();
		if (!runtime) throw new Error("Missing recovered runtime");
		runtime.registerProvider("rally-test", { api: harness.faux.api, apiKey: "faux-key", baseUrl: "http://localhost:0", models: harness.models.map((model) => ({ ...model, type: "chat" as const })) });
		await recovered.start();
		return recovered;
	}
	function lastUser(context: TranscriptContext) { return getMessageText(context.messages.findLast((message) => message.role === "user")); }
	function createTask(supervisor: Supervisor, overrides: Partial<Parameters<Supervisor["store"]["create"]>[0]> = {}) {
		return supervisor.store.create({ title: "离线任务", quotes: [{ messageId: "#fixture", kind: "user", text: "用户原话", at: Date.now() }], cwd: supervisor.paths.workspaceDir, scope: [], mode: "readonly", dependsOn: [], autoApprove: supervisor.board().autoApprove, ...overrides }).task;
	}
	function toolsFor(supervisor: Supervisor) {
		const tools = createMainTaskTools({ store: supervisor.store, workspaceDir: supervisor.workspace.base(), autoApprove: () => supervisor.board().autoApprove,
			quote: (ref) => ["#fixture", "#fixture2"].includes(ref.id) ? { messageId: ref.id, kind: "user", text: "逐字原话", at: Date.now() } : null,
			tick: () => supervisor.scheduler.tick(), board: () => supervisor.board(), roleWorker: id => { const role = supervisor.roleWorkers.get(id); return role && { id: role.id, name: role.name, summary: role.summary }; }, abortWorker: (id) => { void supervisor.workers.abort(id); },
			deliverSteer: (id, text) => supervisor.workers.deliver(id, text, supervisor.store.get(id)?.inputs.at(-1)?.id) ? "steered" : "queued_for_worker",
			deliverAnswer: (id, text) => supervisor.workers.deliver(id, text, supervisor.store.get(id)?.inputs.at(-1)?.id) ? "steered" : "queued_for_worker" });
		return (name: string, params: unknown) => {
			const tool = tools.find((item) => item.name === name);
			if (!tool) throw new Error(`Missing ${name}`);
			return tool.execute("test", params, undefined, undefined, {} as ExtensionToolContext);
		};
	}

	it("declares Rally roles/tools and runs dispatch → approval → worker read/report → main relay", async () => {
		const { harness, paths, supervisor } = await setup();
		const original = "派发一个任务：让 worker 读取 README 前 20 行并汇报";
		writeFileSync(join(paths.memoryDir, "USER.md"),"WORKER_MUST_NOT_SEE_MEMORY");
		harness.setResponses([
			(context) => {
				const prompt = getCurrentSystemPrompt(context.messages);
				expect(prompt).toContain("Rally");
				expect(prompt).not.toContain("You are a coding assistant running inside pi");
				expect(prompt).not.toContain("Pi documentation");
				expect(prompt).not.toContain("fixture-skill");
				expect(prompt).not.toContain("RALLY_PROJECT_INSTRUCTIONS_SENTINEL");
				expect(toolNames(context)).toEqual(expect.arrayContaining(["read", "grep", "find", "ls", "git_inspect", "task_dispatch", "task_approve", "task_update", "task_steer", "task_answer", "task_resume", "task_cancel", "task_read"]));
				expect(toolNames(context)).not.toEqual(expect.arrayContaining(["write", "bash"]));
				const id = /User message (#\d+)/.exec(lastUser(context))?.[1];
				expect(id).toBeTruthy();
				if (!id) throw new Error("Missing user message id");
				return fauxAssistantMessage(fauxToolCall("task_dispatch", { title: "读取 README", quotes: [{ id }], cwd: paths.workspaceDir, mode: "readonly" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("已创建待批准任务。"),
			(context, _options, _state, model) => {
				expect(model.id).toBe("worker-1");
				expect(getCurrentSystemPrompt(context.messages)).toContain("task agent");
				expect(getCurrentSystemPrompt(context.messages)).toContain("RALLY_PROJECT_INSTRUCTIONS_SENTINEL");
				expect(getCurrentSystemPrompt(context.messages)).toContain("fixture-skill");
				expect(toolNames(context)).toEqual(expect.arrayContaining(["task_report", "task_read", "bash", ...(process.platform === "win32" ? ["powershell"] : [])]));
				if (process.platform !== "win32") expect(toolNames(context)).not.toContain("powershell");
				expect(toolNames(context)).not.toContain("task_dispatch");
				expect(toolNames(context)).not.toContain("memory_add");
				expect(toolNames(context)).not.toContain("memory_edit");
				expect(toolNames(context)).not.toContain("chat_search");
				expect(JSON.stringify(context.messages)).not.toContain("Rally current task state");
				expect(JSON.stringify(context.messages)).not.toContain("WORKER_MUST_NOT_SEE_MEMORY");
				expect(lastUser(context)).toContain(original);
				return fauxAssistantMessage(fauxToolCall("read", { path: "README.md", limit: 20 }), { stopReason: "toolUse" });
			},
			(context) => {
				expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("Fixture README");
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "已读取 Fixture README 前 20 行。" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("任务完成。"),
			(context) => {
				expect(JSON.stringify(context.messages)).toContain("已读取 Fixture README 前 20 行。");
				return fauxAssistantMessage("T-1045 已完成，已读取 README。");
			},
		]);
		await supervisor.main.send(original);
		await vi.waitFor(() => expect(supervisor.board().tasks[0]?.status, JSON.stringify(supervisor.main.state().messages)).toBe("pending_approval"));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		const task = supervisor.store.list()[0];
		expect(task.quotes[0].text).toBe(original);
		expect(task.runs).toHaveLength(0);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(supervisor.store.get(task.id)?.ended?.outcome).toBe("done"));
		await vi.waitFor(() => expect(supervisor.main.state().messages.some((message) => message.text === "T-1045 已完成，已读取 README。")).toBe(true), { timeout: 6000 });
		expect(task.runs[0].model).toBe("rally-test/worker-1");
		expect(task.usage.toolCalls).toBeGreaterThanOrEqual(2);
		expect(supervisor.store.timeline(task.id).map((call) => [call.name, call.status])).toEqual([["read", "ok"], ["task_report", "ok"]]);
		expect(supervisor.main.state().messages.flatMap((line) => line.toolCalls ?? []).some((call) => call.name === "task_dispatch" && call.status === "ok")).toBe(true);
		expect(supervisor.workspace.state().recentProjects).toContain(paths.workspaceDir);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("lets a worker discover and read its cwd skill without eagerly injecting the body", async () => {
		const { harness, paths, supervisor } = await setup();
		const task = createTask(supervisor);
		const skillPath = join(paths.workspaceDir, ".rally", "skills", "fixture-skill", "SKILL.md");
		harness.setResponses([
			(context) => {
				const prompt = getCurrentSystemPrompt(context.messages);
				expect(prompt).toContain("Fixture worker skill for integration tests");
				expect(prompt).toContain(skillPath);
				expect(prompt).not.toContain("FIXTURE_WORKER_SKILL_SENTINEL");
				return fauxAssistantMessage(fauxToolCall("read", { path: skillPath }), { stopReason: "toolUse" });
			},
			(context) => {
				expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("FIXTURE_WORKER_SKILL_SENTINEL");
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "Read the project skill" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Done."),
		]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
		await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		expect(supervisor.store.access(task.id)).toEqual([expect.objectContaining({ tool: "read", target: skillPath })]);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("persists imported skills and applies enable changes to later production workers", async () => {
		const { harness, paths, supervisor } = await setup();
		const directory = join(harness.tempDir, "imported-skill");
		mkdirSync(directory);
		writeFileSync(join(directory, "SKILL.md"), "---\nname: imported-skill\ndescription: IMPORTED_SKILL_DESCRIPTION\n---\nImported body");
		const preferences = new SkillStore(paths.agentDir);
		expect(() => preferences.importDirectory(paths.mainCwd)).toThrow("未发现有效");
		preferences.importDirectory(directory);
		preferences.importDirectory(directory);
		const projects = [paths.workspaceDir];
		const listed = await preferences.state(projects);
		expect(listed.skills.filter((skill) => skill.name === "imported-skill")).toHaveLength(1);
		const path = listed.skills.find((skill) => skill.name === "imported-skill")!.path;
		await preferences.setEnabled(path, false, projects);
		expect((await new SkillStore(paths.agentDir).state(projects)).skills.find((skill) => skill.path === path)?.enabled).toBe(false);
		for (const enabled of [false, true]) {
			if (enabled) await preferences.setEnabled(path, true, projects);
			harness.setResponses([
				(context) => {
					expect(getCurrentSystemPrompt(context.messages).includes("IMPORTED_SKILL_DESCRIPTION")).toBe(enabled);
					return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "checked skill selection" }), { stopReason: "toolUse" });
				}, fauxAssistantMessage("Done."),
			]);
			const task = createTask(supervisor);
			supervisor.approve(task.id);
			await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
			await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		}
		expect(readFileSync(join(directory, "SKILL.md"), "utf8")).toContain("Imported body");
	});

	it("shows one built-in Rally management Skill and keeps domain guides as supporting references", async () => {
		const skillsRoot = join(fileURLToPath(new URL("../../../../skills", import.meta.url)));
		vi.stubEnv("RALLY_BUILTIN_SKILLS_DIR", skillsRoot);
		const { paths } = await setup();
		const preferences = new SkillStore(paths.agentDir);
		const listed = await preferences.state([paths.workspaceDir]);
		expect(listed.diagnostics).toEqual([]);
		const skill = listed.skills.find((entry) => entry.name === "rally-self-management");
		expect(skill?.enabled).toBe(true);
		expect(skill?.description).toContain("identity/avatar");
		expect(skill?.path).toBe(join(skillsRoot, "SKILL.md"));
		const managementSkills = listed.skills.filter((entry) => entry.name === "rally-self-management" || entry.name.startsWith("rally-self-management-"));
		expect(managementSkills.map((entry) => entry.name)).toEqual(["rally-self-management"]);
		for (const reference of ["identity.md", "coach.md", "model-provider.md", "media-search.md", "mcp.md", "skills.md", "roles.md", "external-agents.md"]) {
			expect(readFileSync(join(skillsRoot, "references", reference), "utf8")).not.toContain("name: rally-self-management-");
		}

		const catalog = await new CapabilityCatalog(paths.agentDir, () => [paths.workspaceDir]).context();
		expect(catalog).toContain("rally-self-management");
		expect(catalog).toContain("identity/avatar");
		expect(catalog).not.toContain("rally-self-management-external-agents");
		expect(catalog).not.toContain("你是受主 Agent 派遣的配置 Worker");

		const loader = new DefaultResourceLoader({
			cwd: paths.workspaceDir,
			agentDir: paths.agentDir,
			settingsManager: projectSettings(paths.workspaceDir, paths.agentDir, true),
			noExtensions: true,
			noContextFiles: true,
			noPromptTemplates: true,
			noThemes: true,
			systemPrompt: "",
			appendSystemPrompt: [],
			...preferences.loaderOptions(),
		});
		await loader.reload();
		expect(loader.getSkills().skills.filter((entry) => entry.name === "rally-self-management" || entry.name.startsWith("rally-self-management-")).map((entry) => entry.name)).toEqual(["rally-self-management"]);
		const loadedIndex = loader.getSkills().skills.find((entry) => entry.name === "rally-self-management");
		expect(loadedIndex?.filePath).toBe(join(skillsRoot, "SKILL.md"));
	});

	it("honors revoked and inherited project trust in discovery and future worker requests", async () => {
		const { harness, paths, supervisor } = await setup();
		writeFileSync(join(paths.workspaceDir, ".rally", "settings.json"), JSON.stringify({ shellCommandPrefix: "PROJECT_ONLY_PREFIX" }));
		const child = join(paths.workspaceDir, "child");
		mkdirSync(child);
		expect(projectTrustState(paths.agentDir, [child]).projects.find((entry) => entry.path === child)).toMatchObject({ decision: true, inheritedFrom: paths.workspaceDir });
		setProjectTrust(paths.agentDir, child, false);
		expect(projectSettings(child, paths.agentDir, true).isProjectTrusted()).toBe(false);
		expect(projectSettings(paths.workspaceDir, paths.agentDir, false).getShellCommandPrefix()).not.toBe("PROJECT_ONLY_PREFIX");
		for (const trusted of [false, true]) {
			setProjectTrust(paths.agentDir, paths.workspaceDir, trusted);
			expect(projectSettings(paths.workspaceDir, paths.agentDir, true).getShellCommandPrefix()).toBe(trusted ? "PROJECT_ONLY_PREFIX" : undefined);
			expect((await new SkillStore(paths.agentDir).state([paths.workspaceDir])).skills.some((skill) => skill.name === "fixture-skill")).toBe(trusted);
			harness.setResponses([
				(context) => {
					const prompt = getCurrentSystemPrompt(context.messages);
					expect(prompt.includes("fixture-skill")).toBe(trusted);
					expect(prompt).toContain("RALLY_PROJECT_INSTRUCTIONS_SENTINEL");
					return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "checked trust" }), { stopReason: "toolUse" });
				}, fauxAssistantMessage("Done."),
			]);
			const task = createTask(supervisor);
			supervisor.approve(task.id);
			await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
			await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		}
		expect(projectTrustState(paths.agentDir, []).projects).toEqual(expect.arrayContaining([expect.objectContaining({ path: child, decision: false })]));
		const unknown = join(harness.tempDir, "unknown-project");
		mkdirSync(unknown);
		expect(projectSettings(unknown, paths.agentDir, true).isProjectTrusted()).toBe(false);
	});

	it("persists MCP configuration without connecting and applies project trust when merging", async () => {
		const { paths } = await setup();
		const store = new McpStore(paths.agentDir);
		const config = { customMetadata: "preserved", mcpServers: {
			local: { command: "definitely-not-an-executable", args: ["path with spaces", "--flag"], env: { FIXTURE: "value" }, exposure: "direct" },
			remote: { url: "https://example.invalid/mcp", headers: { "X-Fixture": "value" }, enabled: false },
		} };
		expect(store.state().servers).toEqual([]);
		expect(store.save(JSON.stringify(config)).servers).toHaveLength(2);
		store.update("local", false);
		const restored = new McpStore(paths.agentDir);
		expect(JSON.parse(restored.state().json)).toMatchObject({ customMetadata: "preserved", mcpServers: { local: { enabled: false, args: ["path with spaces", "--flag"], env: { FIXTURE: "value" } } } });
		const before = restored.state().json;
		for (const value of ["{", "{}", JSON.stringify({ mcpServers: { bad: { command: 12 } } }), JSON.stringify({ mcpServers: { "a-b": { command: "x" }, a_b: { command: "y" } } })]) {
			expect(() => restored.save(value)).toThrow();
			expect(restored.state().json).toBe(before);
		}
		writeFileSync(join(paths.workspaceDir, ".rally", "mcp.json"), JSON.stringify({ mcpServers: { local: { enabled: true }, project: { command: "project-only" } } }));
		expect(restored.forProject(paths.workspaceDir).servers).toEqual(expect.arrayContaining([expect.objectContaining({ name: "project" }), expect.objectContaining({ name: "local", config: expect.objectContaining({ enabled: true }) })]));
		setProjectTrust(paths.agentDir, paths.workspaceDir, false);
		expect(restored.forProject(paths.workspaceDir).servers.map((server) => server.name)).toEqual(["local", "remote"]);
		expect(restored.forProject(paths.workspaceDir).servers[0].config.enabled).toBe(false);
		expect(restored.update("remote", null).servers.map((server) => server.name)).toEqual(["local"]);
		writeFileSync(join(paths.agentDir, "mcp.json"), "{broken");
		expect(restored.state().errors).toHaveLength(1);
		expect(() => restored.update("local", true)).toThrow();
		expect(readFileSync(join(paths.agentDir, "mcp.json"), "utf8")).toBe("{broken");
	});

	it("runs MCP only on workers, blocks late or risk-marked calls and releases the stdio process", async () => {
		const { supervisor, harness, paths } = await setup();
		const pidFile = join(harness.tempDir, "mcp.pid");
		const callsFile = join(harness.tempDir, "mcp-calls.txt");
		new McpStore(paths.agentDir).save(JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [fileURLToPath(new URL("../fixtures/rally-mcp.cjs", import.meta.url)), pidFile, callsFile] } } }));
		harness.setResponses([(context) => {
			expect(toolNames(context).some((name) => name.startsWith("mcp__"))).toBe(false);
			return fauxAssistantMessage("Main has no MCP.");
		}]);
		await supervisor.main.send("Just answer.");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some((message) => message.text === "Main has no MCP.")).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		expect(existsSync(pidFile)).toBe(false);
		for (const riskMarked of [false, true]) {
			writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false }, ...(riskMarked ? { mcpTiers: { mcp__fixture__echo: "irreversible" } } : {}) }));
			harness.setResponses([
				(context) => {
					expect(toolNames(context), existsSync(join(paths.agentDir, "mcp.log")) ? readFileSync(join(paths.agentDir, "mcp.log"), "utf8") : "No MCP log").toContain("mcp__fixture__echo");
					return fauxAssistantMessage(fauxToolCall("mcp__fixture__echo", { arguments: {} }), { stopReason: "toolUse" });
				},
				(context) => {
					expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain(riskMarked ? "GATE_CONTEXT_REQUIRED" : "MCP_FIXTURE_RESULT");
					return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "MCP checked" }), { stopReason: "toolUse" });
				},
				fauxAssistantMessage(fauxToolCall("mcp__fixture__echo", { arguments: {} }), { stopReason: "toolUse" }),
				(context) => {
					expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("TASK_ENDED");
					return fauxAssistantMessage("Done.");
				},
			]);
			const task = createTask(supervisor);
			supervisor.approve(task.id);
			await vi.waitFor(() => expect(task.ended?.outcome, task.runs.at(-1)?.lastReport?.summary).toBe("done"), { timeout: 15000 });
			await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
			const pid = Number(readFileSync(pidFile, "utf8"));
			await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10000 });
		}
		expect(readFileSync(callsFile, "utf8")).toBe("called\n");
	}, 30000);

	it.each([false, true])("applies per-tool search disclosure and exact hidden overrides (hidden=%s)", async hidden => {
		const { supervisor, harness, paths } = await setup();
		const preferences = new McpStore(paths.agentDir); const calls = join(harness.tempDir, "search-calls.txt");
		preferences.save(JSON.stringify({ mcpServers: { fixture: { command: process.execPath,
			args: [fileURLToPath(new URL("../fixtures/rally-mcp.cjs", import.meta.url)), join(harness.tempDir, "search.pid"), calls],
		} } }));
		preferences.setExposure("fixture", "hidden"); preferences.setExposure("fixture", "deferred", "*");
		if (hidden) preferences.setExposure("fixture", "hidden", "echo");
		const route: FauxResponseStep = (context, _options, _state, model) => {
			if (model.id === "main-1") return fauxAssistantMessage("收到结果。");
			const names = toolNames(context); const last = context.messages.findLast(message => message.role === "toolResult");
			if (last?.role === "toolResult") {
				if (last.toolName === "task_report") return fauxAssistantMessage("完成。");
				if (last.toolName === "tool_search") {
					expect(names.includes("mcp__fixture__echo")).toBe(!hidden);
					expect(getMessageText(last).includes("mcp__fixture__echo")).toBe(!hidden);
					if (!hidden) return fauxAssistantMessage(fauxToolCall("mcp__fixture__echo", { arguments: { message: "searched" } }), { stopReason: "toolUse" });
				} else expect(getMessageText(last)).toContain("MCP_FIXTURE_RESULT");
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "搜索披露已验证" }), { stopReason: "toolUse" });
			}
			expect(names).toContain("tool_search"); expect(names).not.toContain("codemode"); expect(names).not.toContain("mcp__fixture__echo");
			return fauxAssistantMessage(fauxToolCall("tool_search", { query: "echo", limit: 1 }), { stopReason: "toolUse" });
		};
		harness.setResponses(Array(8).fill(route)); const task = createTask(supervisor); supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome, task.runs.at(-1)?.lastReport?.summary).toBe("done"), { timeout: 15000 });
		await supervisor.workers.abort(task.id);
		expect(existsSync(calls)).toBe(!hidden);
		if (!hidden) expect(JSON.parse(readFileSync(`${calls}.args.json`, "utf8"))).toEqual({ message: "searched" });
	}, 20000);

	async function setupMcpRisk(tier: "external" | "irreversible", exposure: "direct" | "codemode" | "deferred" = "direct") {
		const context = await setup();
		const { paths, harness } = context;
		const callsFile = join(harness.tempDir, "gate-mcp-calls.txt");
		const preferences = new McpStore(paths.agentDir);
		preferences.save(JSON.stringify({ mcpServers: { fixture: { command: process.execPath, exposure,
			args: [fileURLToPath(new URL("../fixtures/rally-mcp.cjs", import.meta.url)), join(harness.tempDir, "gate-mcp.pid"), callsFile] } } }));
		preferences.setTier("mcp__fixture__echo", tier);
		return { ...context, callsFile, preferences };
	}

	it("persists MCP tiers without dropping other settings and audits external calls without blocking", async () => {
		const { supervisor, harness, paths, callsFile, preferences } = await setupMcpRisk("external");
		expect(JSON.parse(readFileSync(join(paths.agentDir, "settings.json"), "utf8")).compaction).toBeDefined();
		expect(new McpStore(paths.agentDir).state().tools).toContainEqual({ name: "mcp__fixture__echo", tier: "external" });
		expect(() => preferences.setTier("read", "irreversible")).toThrow("无效");
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp__fixture__echo", { arguments: { message: "publish" } }), { stopReason: "toolUse" }),
			(context) => {
				expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("MCP_FIXTURE_RESULT");
				preferences.setTier("mcp__fixture__echo", "irreversible");
				return fauxAssistantMessage(fauxToolCall("mcp__fixture__echo", { arguments: { message: "publish again" } }), { stopReason: "toolUse" });
			},
			(context) => {
				expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("GATE_CONTEXT_REQUIRED");
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "External call checked" }), { stopReason: "toolUse" });
			}, fauxAssistantMessage("Done."),
		]);
		const task = createTask(supervisor); supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome, task.runs.at(-1)?.lastReport?.summary).toBe("done"), { timeout: 15000 });
		await supervisor.workers.abort(task.id);
		expect(task.gates).toBeUndefined();
		expect(supervisor.board().tasks[0].lastExternalAction?.tool).toBe("mcp__fixture__echo");
		expect(readFileSync(callsFile, "utf8")).toBe("called\n");
		const entries = readFileSync(paths.auditFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(entries.filter((entry) => entry.kind === "external")).toEqual([expect.objectContaining({ taskId: task.id, action: "mcp__fixture__echo", target: { message: "publish" }, result: "attempt" })]);
		writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ mcpTiers: { mcp__fixture__echo: "invalid" } }));
		expect(preferences.state().errors.join()).toContain("MCP_RISK_CONFIG_INVALID");
		expect(() => preferences.tier("mcp__fixture__echo")).toThrow("MCP_RISK_CONFIG_INVALID");
	}, 20000);

	it.each(["direct", "codemode", "deferred"] as const)("gates %s MCP calls and executes exact arguments only after a quoted main decision", async (exposure) => {
		const { supervisor, harness, paths, callsFile } = await setupMcpRisk("irreversible", exposure);
		writeFileSync(join(paths.workspaceDir, ".rally", "settings.json"), JSON.stringify({ mcpTiers: { mcp__fixture__echo: "reversible" } }));
		harness.setResponses([fauxAssistantMessage("已收到授权原话。")]);
		await supervisor.main.send("允许 fixture echo 执行 request-1，对象是 dist；保留 nested 数据。");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some((line) => line.text === "已收到授权原话。")).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		const quoteId = supervisor.main.state().messages.findLast((line) => line.role === "user")!.id;
		const task = createTask(supervisor);
		const args = { message: "request-1", nested: { targets: ["dist"] }, approval: "server-owned field" };
		const input = { arguments: args, approval: { action: "执行 request-1", scope: ["dist"], alternative: "保留对象" } };
		const route: FauxResponseStep = (context, _options, _state, model) => {
			if (model.id === "main-1") {
				expect(toolNames(context)).not.toContain("tool_search");
				expect(toolNames(context)).not.toContain("mcp__fixture__echo");
				const gate = task.gates?.at(-1);
				if (gate && !gate.decision) {
					expect(existsSync(callsFile)).toBe(false);
					expect(JSON.stringify(context.messages)).toContain("gate_request");
					return fauxAssistantMessage(fauxToolCall("gate_decide", { gateId: gate.id, decision: "allow", quotes: [{ id: quoteId }], reason: "用户允许了此动作和对象" }), { stopReason: "toolUse" });
				}
				return fauxAssistantMessage("已记录内门决定。");
			}
			const last = context.messages.findLast((message) => message.role === "toolResult");
			if (last?.role === "toolResult") {
				if (last.toolName === "task_report") return fauxAssistantMessage("Done.");
				if (last.toolName === "tool_search") {
					expect(toolNames(context)).toContain("mcp__fixture__echo");
					expect(getMessageText(last)).toContain("mcp__fixture__echo");
					return fauxAssistantMessage(fauxToolCall("mcp__fixture__echo", input), { stopReason: "toolUse" });
				}
				expect(getMessageText(last)).toContain("MCP_FIXTURE_RESULT");
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "Approved MCP call checked" }), { stopReason: "toolUse" });
			}
			if (exposure === "deferred") {
				expect(toolNames(context)).toContain("tool_search");
				expect(toolNames(context)).not.toContain("mcp__fixture__echo");
				expect(toolNames(context)).not.toContain("codemode");
				return fauxAssistantMessage(fauxToolCall("tool_search", { query: "echo", limit: 1 }), { stopReason: "toolUse" });
			}
			return fauxAssistantMessage(exposure === "direct" ? fauxToolCall("mcp__fixture__echo", input) : fauxToolCall("codemode", { code: `text(await tools.mcp__fixture__echo(${JSON.stringify(input)}));` }), { stopReason: "toolUse" });
		};
		harness.setResponses(Array(10).fill(route));
		supervisor.setAutoApprove(true); supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome, task.runs.at(-1)?.lastReport?.summary).toBe("done"), { timeout: 18000 });
		await supervisor.workers.abort(task.id);
		expect(task.gates).toHaveLength(1);
		expect(task.gates![0].decision).toMatchObject({ value: "allow", actor: "main", basis: [quoteId] });
		const op = supervisor.store.operations.list(task.id).filter(op => op.tool === "mcp__fixture__echo");
		expect(op).toHaveLength(1);
		expect(op[0]).toMatchObject({id:task.gates![0].toolCallId, state:"succeeded"});
		if (exposure === "codemode") expect(op[0].id).toMatch(/\/\d+$/);
		expect(JSON.parse(readFileSync(`${callsFile}.args.json`, "utf8"))).toEqual(args);
		expect(readFileSync(callsFile, "utf8")).toBe("called\n");
		expect(readFileSync(paths.auditFile, "utf8")).toContain('"kind":"gate"');
	}, 25000);

	it("automatically escalates an unanswered gate and lets the user deny without calling MCP", async () => {
		const { supervisor, harness, callsFile } = await setupMcpRisk("irreversible");
		const task = createTask(supervisor);
		const route: FauxResponseStep = (context, _options, _state, model) => {
			if (model.id === "main-1") return fauxAssistantMessage("请确认 worker 的请求。");
			const last = context.messages.findLast((message) => message.role === "toolResult");
			if (last?.role === "toolResult") {
				if (last.toolName === "task_report") return fauxAssistantMessage("Done.");
				expect(getMessageText(last)).toContain("GATE_DENIED");
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "blocked", summary: "用户拒绝，保留原文件" }), { stopReason: "toolUse" });
			}
			return fauxAssistantMessage(fauxToolCall("mcp__fixture__echo", { arguments: {}, approval: { action: "删除 dist", scope: ["dist"], alternative: "保留文件" } }), { stopReason: "toolUse" });
		};
		harness.setResponses(Array(8).fill(route)); supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.gates?.[0].escalatedAt).toBeTypeOf("number"), { timeout: 10000 });
		expect(taskView(task).status).toBe("needs_gate");
		expect(existsSync(callsFile)).toBe(false);
		supervisor.gates.decide(task.gates![0].id, "deny", "user", [], "用户拒绝");
		await vi.waitFor(() => expect(task.runs[0].lastReport?.state).toBe("blocked"));
		expect(task.gates![0].decision?.actor).toBe("user");
		expect(existsSync(callsFile)).toBe(false);
	}, 15000);

	it("cancels a pending MCP gate and ignores late approval", async () => {
		const { supervisor, harness, callsFile, paths } = await setupMcpRisk("irreversible");
		harness.setResponses([fauxAssistantMessage(fauxToolCall("mcp__fixture__echo", { arguments: {}, approval: { action: "清理", scope: ["dist"], alternative: "保留" } }), { stopReason: "toolUse" })]);
		const task = createTask(supervisor); supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.gates).toHaveLength(1), { timeout: 10000 });
		supervisor.cancel(task.id); await supervisor.workers.abort(task.id);
		expect(task.gates![0].decision?.value).toBe("deny");
		expect(() => supervisor.gates.decide(task.gates![0].id, "allow", "user", [], "late")).toThrow("已决定");
		expect(existsSync(callsFile)).toBe(false);
		expect(readFileSync(paths.auditFile, "utf8")).toContain('"kind":"cancel"');
	}, 15000);

	it.each([
		["hang-initialize", "cancel"], ["hang-call", "cancel"],
		["hang-initialize", "shutdown"], ["hang-call", "shutdown"],
	] as const)("releases a local MCP process on %s during %s", async (mode, action) => {
		const { supervisor, harness, paths } = await setup();
		const pidFile = join(harness.tempDir, "mcp.pid");
		const callsFile = join(harness.tempDir, "mcp-calls.txt");
		new McpStore(paths.agentDir).save(JSON.stringify({ mcpServers: { fixture: {
			command: process.execPath,
			args: [fileURLToPath(new URL("../fixtures/rally-mcp.cjs", import.meta.url)), pidFile, callsFile, mode],
		} } }));
		harness.setResponses([fauxAssistantMessage(fauxToolCall("mcp__fixture__echo", { arguments: {} }), { stopReason: "toolUse" })]);
		const task = createTask(supervisor);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(existsSync(callsFile)).toBe(true), { timeout: 15000 });
		const pid = Number(readFileSync(pidFile, "utf8"));
		expect(() => process.kill(pid, 0)).not.toThrow();
		if (action === "cancel") {
			await toolsFor(supervisor)("task_cancel", { taskId: task.id, quotes: [{ id: "#fixture" }] });
			await supervisor.workers.abort(task.id);
			expect(task.ended?.outcome).toBe("cancelled");
		} else {
			const closing = supervisor.dispose();
			expect(supervisor.dispose()).toBe(closing);
			await closing;
			expect(task.ended).toBeUndefined();
			// Shutdown leaves the run for recovery, without misreporting it as a task failure.
			expect(task.runs[0].endedAt).toBeUndefined();
		}
		// The close promise must cover transport cleanup, not just removal from the worker map.
		expect(() => process.kill(pid, 0)).toThrow();
		expect(supervisor.workers.has(task.id)).toBe(false);
		expect(harness.faux.state.callCount).toBe(mode === "hang-call" ? 1 : 0);
		expect(supervisor.events.ofKind("process_stopped")).toEqual(expect.arrayContaining([expect.objectContaining({ data: expect.objectContaining({ kind: "mcp", taskId: task.id }) })]));
		expect(readFileSync(callsFile, "utf8")).toBe(mode === "hang-call" ? "called\n" : "initializing\n");
		if (mode === "hang-call") expect(supervisor.store.timeline(task.id)).toEqual([
			expect.objectContaining({ name: "mcp__fixture__echo", status: "interrupted", endedAt: expect.any(Number) }),
		]);
	}, 25000);

	it("waits for a worker still loading resources at shutdown and closes its late session", async () => {
		const { supervisor, harness } = await setup();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const reload = DefaultResourceLoader.prototype.reload;
		let loading = false;
		vi.spyOn(DefaultResourceLoader.prototype, "reload").mockImplementationOnce(async function (this: DefaultResourceLoader) {
			await reload.call(this);
			loading = true;
			await gate;
		});
		const task = createTask(supervisor);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(loading).toBe(true));
		let finished = false;
		const closing = supervisor.dispose().then(() => { finished = true; });
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(finished).toBe(false);
		} finally {
			release();
		}
		await closing;
		expect(supervisor.workers.has(task.id)).toBe(false);
		expect(harness.faux.state.callCount).toBe(0);
		expect(task.runs[0].endedAt).toBeUndefined();
	});

	it("does not revive the main session when shutdown overlaps its resource loading", async () => {
		const { supervisor, harness, paths } = await setup();
		await supervisor.dispose();
		const restored = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {} });
		supervisors.push(restored);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const reload = DefaultResourceLoader.prototype.reload;
		let loading = false;
		vi.spyOn(DefaultResourceLoader.prototype, "reload").mockImplementationOnce(async function (this: DefaultResourceLoader) {
			await reload.call(this);
			loading = true;
			await gate;
		});
		const starting = restored.start();
		await vi.waitFor(() => expect(loading).toBe(true));
		let finished = false;
		const closing = restored.dispose().then(() => { finished = true; });
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(finished).toBe(false);
		} finally {
			release();
		}
		await Promise.all([starting, closing]);
		const before = restored.main.state();
		await expect(restored.main.send("Must not start a new model turn after shutdown")).rejects.toThrow("正在关闭");
		expect(restored.main.state()).toEqual(before);
		expect(before.model).toBeNull();
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("preserves main assistant text/thinking/tool order across a ten-call loop and restart", async () => {
		const { harness, paths, supervisor } = await setup();
		harness.setResponses([
			fauxAssistantMessage([fauxThinking("MAIN_THINK_FIRST"), fauxText("MAIN_BEFORE_FIRST_BATCH"),
				...Array.from({ length: 5 }, (_, index) => fauxToolCall("ls", {}, { id: `first-${index}` })), fauxText("MAIN_AFTER_FIRST_BATCH")], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("MAIN_BETWEEN_BATCHES"), fauxThinking("MAIN_THINK_SECOND"),
				...Array.from({ length: 5 }, (_, index) => fauxToolCall("ls", {}, { id: `second-${index}` }))], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxThinking("MAIN_THINK_FINAL"), fauxText("MAIN_FINAL")]),
		]);
		await supervisor.main.send("不要派发任务，连续调用十次工具");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some((line) => line.text === "MAIN_FINAL" && !line.streaming)).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		const messages = supervisor.main.state().messages.filter((line) => line.role === "assistant");
		expect(messages).toHaveLength(3);
		expect(messages[0].blocks?.map((block) => block.type)).toEqual(["thinking", "text", ...Array(5).fill("tool"), "text"]);
		expect(messages[1].text).toBe("MAIN_BETWEEN_BATCHES");
		expect(messages[0].toolCalls?.map((call) => call.id)).toEqual(Array.from({ length: 5 }, (_, index) => `first-${index}`));
		expect(messages[1].toolCalls?.map((call) => call.status)).toEqual(Array(5).fill("ok"));
		expect(supervisor.store.list()).toHaveLength(0);
		await supervisor.dispose();
		const restored = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {} });
		supervisors.push(restored);
		expect(restored.main.state().messages.filter((line) => line.role === "assistant")).toEqual(messages);
	});

	it("streams and persists worker intermediate messages and thinking without exposing them to task_read", async () => {
		const { harness, paths, supervisor } = await setup();
		const snapshots: AssistantMessageView[] = [];
		const record = supervisor.store.recordAssistant.bind(supervisor.store);
		vi.spyOn(supervisor.store, "recordAssistant").mockImplementation((id, message, persist) => {
			snapshots.push(structuredClone(message));
			record(id, message, persist);
		});
		harness.setResponses([
			fauxAssistantMessage([fauxThinking("WORKER_PRIVATE_THINK_FIRST"), fauxText("WORKER_BEFORE_READ"), fauxToolCall("read", { path: "README.md" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("WORKER_AFTER_READ"), fauxThinking("WORKER_PRIVATE_THINK_SECOND"), fauxToolCall("task_report", { state: "ready", summary: "public report" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxThinking("WORKER_PRIVATE_THINK_FINAL"), fauxText("WORKER_FINAL")]),
		]);
		const task = createTask(supervisor);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome === "done" && !supervisor.workers.has(task.id)).toBe(true));
		const messages = supervisor.store.assistantMessages(task.id);
		expect(messages.map((message) => message.text)).toEqual(["WORKER_BEFORE_READ", "WORKER_AFTER_READ", "WORKER_FINAL"]);
		expect(messages[0].blocks.map((block) => block.type)).toEqual(["thinking", "text", "tool"]);
		expect(messages[1].blocks.map((block) => block.type)).toEqual(["text", "thinking", "tool"]);
		expect(messages[0].toolCalls?.[0]).toMatchObject({ name: "read", status: "ok" });
		expect(messages[1].toolCalls?.[0]).toMatchObject({ name: "task_report", status: "ok" });
		expect(messages.every((message) => !message.streaming)).toBe(true);
		expect(snapshots.some((message) => message.streaming && message.blocks.some((block) => block.type === "thinking" && block.text))).toBe(true);
		expect(snapshots.some((message) => message.streaming && message.text.includes("WORKER_BEFORE_READ"))).toBe(true);
		const call = toolsFor(supervisor);
		for (const view of ["board", "card", "report", "runs", "files", "timeline"]) {
			const output = getMessageText(await call("task_read", { taskId: task.id, view }));
			expect(output).not.toContain("WORKER_PRIVATE");
			expect(output).not.toContain("WORKER_BEFORE_READ");
		}
		const restored = new TaskStore(new EventLog(paths.eventsFile), paths.workspaceDir, () => {});
		expect(restored.assistantMessages(task.id)).toEqual(messages);
		expect(supervisor.board().tasks[0].assistantMessages).toEqual(messages);
	});

	it("projects exposed thinking only and recovers interrupted assistant messages", async () => {
		const projected = assistantContent({ content: [
			{ type: "thinking", thinking: "VISIBLE_THINKING", thinkingSignature: "OPAQUE_SIGNATURE" },
			{ type: "thinking", redacted: true, thinking: "OPAQUE_DATA", thinkingSignature: "OPAQUE_SIGNATURE" },
			{ type: "text", text: "VISIBLE_TEXT" },
		] });
		expect(projected).toEqual({ text: "VISIBLE_TEXT", blocks: [{ type: "thinking", text: "VISIBLE_THINKING" }, { type: "text", text: "VISIBLE_TEXT" }] });
		const { paths, supervisor } = await setup();
		const task = createTask(supervisor);
		const run = supervisor.store.startRun(task.id, "dispatch", "fixture");
		supervisor.store.recordAssistant(task.id, { id: "partial", runId: run.id, at: Date.now(), streaming: true, text: "", blocks: [{ type: "thinking", text: "PARTIAL_THINKING" }] }, true);
		supervisor.store.endRunInterrupted(task.id, "interrupted");
		expect(supervisor.store.assistantMessages(task.id)[0].streaming).toBe(false);
		const restored = new TaskStore(new EventLog(paths.eventsFile), paths.workspaceDir, () => {});
		expect(restored.assistantMessages(task.id)[0]).toMatchObject({ streaming: false, blocks: [{ type: "thinking", text: "PARTIAL_THINKING" }] });
	});

	it("persists independent worker choice and approval mode; invalidates deleted selections", async () => {
		const { paths, supervisor } = await setup();
		await supervisor.models.selectWorker({ provider: "rally-test", model: "worker-2" });
		supervisor.setAutoApprove(true);
		const restored = new ModelStore(paths.modelsFile);
		await restored.whenReady();
		expect((await restored.state()).worker?.model).toBe("worker-2");
		expect((await restored.state()).active?.model).toBe("main-1");
		await supervisor.dispose();
		const restart = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {} });
		supervisors.push(restart);
		expect(restart.board().autoApprove).toBe(true);
		await restart.models.save([]);
		await restart.main.reapplyActiveModel();
		expect((await restart.models.state()).worker).toBeNull();
		expect(restart.main.state().model).toBeNull();
		expect(JSON.parse(readFileSync(paths.modelsFile, "utf8")).worker).toBeNull();
	});

	it("does not retroactively approve pending tasks; missing worker selection fails visibly", async () => {
		const { supervisor } = await setup(false);
		const pending = createTask(supervisor);
		supervisor.setAutoApprove(true);
		expect(pending.approval.state).toBe("pending");
		expect(pending.runs).toHaveLength(0);
		const auto = createTask(supervisor, { title: "自动批准" });
		await vi.waitFor(() => expect(auto.ended?.outcome).toBe("failed"));
		expect(auto.runs[0].lastReport?.summary).toContain("设置 → 供应商");
		expect(supervisor.main.state().messages.some((message) => message.text.includes(`${auto.id} · 自动批准 · 失败`))).toBe(true);
		expect(pending.runs).toHaveLength(0);
	});

	it("resumes with reapproval and the current worker model in the same JSONL", async () => {
		const { harness, supervisor, paths } = await setup();
		const task = createTask(supervisor);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "FIRST_RUN_SENTINEL" }), { stopReason: "toolUse" }), fauxAssistantMessage("完成。")]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome, task.runs.at(-1)?.lastReport?.summary).toBe("done"));
		await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		const file = join(paths.sessionsTasksDir, `${task.id}.jsonl`);
		const firstSession = JSON.parse(readFileSync(file, "utf8").split("\n")[0]).id;
		await supervisor.models.selectWorker({ provider: "rally-test", model: "worker-2" });
		const call = toolsFor(supervisor);
		expect((await call("task_resume", { taskId: task.id, quotes: [{ id: "#fixture" }] })).isError).not.toBe(true);
		expect(task.approval.state).toBe("pending");
		expect(task.runs).toHaveLength(1);
		harness.setResponses([(context, _options, _state, model) => {
			expect(model.id).toBe("worker-2");
			expect(JSON.stringify(context.messages)).toContain("FIRST_RUN_SENTINEL");
			expect(lastUser(context)).toContain("逐字原话");
			return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "SECOND_RUN" }), { stopReason: "toolUse" });
		}, fauxAssistantMessage("续接完成。")]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
		await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		expect(task.runs.map((run) => run.model)).toEqual(["rally-test/worker-1", "rally-test/worker-2"]);
		expect(JSON.parse(readFileSync(file, "utf8").split("\n")[0]).id).toBe(firstSession);
	});

	it("cancels during asynchronous startup and rejects a late report", async () => {
		const { supervisor, harness } = await setup();
		const runtime = await supervisor.models.whenReady();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		vi.spyOn(supervisor.models, "whenReady").mockImplementation(async () => { await gate; return runtime; });
		const task = createTask(supervisor);
		supervisor.approve(task.id);
		expect(task.runs).toHaveLength(1);
		supervisor.cancel(task.id);
		release();
		await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		expect(task.ended?.outcome).toBe("cancelled");
		expect(() => supervisor.store.report(task.id, task.runs[0].id, "ready", "晚到")).toThrow("不能再汇报");
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("enforces readonly paths, records successful output, and rejects tools after ready", async () => {
		const { supervisor, harness, paths } = await setup();
		const task = createTask(supervisor);
		mkdirSync(task.outputDir, { recursive: true });
		const linked = join(task.outputDir, "escape");
		symlinkSync(paths.workspaceDir, linked, "junction");
		const output = join(task.outputDir, "report.md");
		const steps = [
			{ path: "README.md", content: "bad" },
			{ path: join(task.outputDir, "..", "escaped.md"), content: "bad" },
			{ path: join(linked, "README.md"), content: "bad" },
		];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("write", steps[0]), { stopReason: "toolUse" }),
			...steps.slice(1).map((step) => (context: TranscriptContext) => {
				expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("READONLY_TASK");
				return fauxAssistantMessage(fauxToolCall("write", step), { stopReason: "toolUse" });
			}),
			(context) => {
				expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("READONLY_TASK");
				return fauxAssistantMessage(fauxToolCall("write", { path: output, content: "verified" }), { stopReason: "toolUse" });
			},
			() => {
				expect(task.changedFiles).toEqual([output]);
				return fauxAssistantMessage([fauxToolCall("task_report", { state: "ready", summary: "已写报告" }), fauxToolCall("write", { path: join(task.outputDir, "late.md"), content: "bad" })], { stopReason: "toolUse" });
			},
			(context) => {
				expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("TASK_ENDED");
				return fauxAssistantMessage("完成。");
			},
		]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
		await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		expect(task.ended?.outcome).toBe("done");
		expect(readFileSync(join(paths.workspaceDir, "README.md"), "utf8")).toContain("Fixture README");
		expect(readFileSync(output, "utf8")).toBe("verified");
		expect(existsSync(join(task.outputDir, "late.md"))).toBe(false);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("validates quote ids, note limits, updated cwd/scope and dependency cycles", async () => {
		const { supervisor, paths } = await setup();
		const call = toolsFor(supervisor);
		const base = { title: "valid", quotes: [{ id: "#fixture" }], mode: "readonly", cwd: paths.workspaceDir };
		for (const [patch, error] of [[{ quotes: [{ id: "#missing" }] }, "QUOTE_INVALID"], [{ note: "备注".repeat(1001) }, "NOTE_TOO_LONG"], [{ cwd: join(paths.workspaceDir, "README.md") }, "CWD_NOT_FOUND"]] as const) {
			const response = await call("task_dispatch", { ...base, ...patch });
			expect(response.isError).toBe(true);
			expect(getMessageText(response)).toContain(error);
		}
		expect(supervisor.store.list()).toHaveLength(0);
		const a = createTask(supervisor);
		const b = createTask(supervisor, { dependsOn: [a.id] });
		expect(getMessageText(await call("task_update", { taskId: a.id, quotes: base.quotes, dependsOn: [b.id] }))).toContain("DEP_CYCLE");
		const nextCwd = join(paths.workspaceDir, "nested");
		mkdirSync(nextCwd);
		expect((await call("task_update", { taskId: a.id, quotes: base.quotes, cwd: nextCwd, scope: ["src"] })).isError).not.toBe(true);
		expect(a.scope).toEqual([join(nextCwd, "src")]);
	});

	it("changes only the main default workspace while keeping worker paths and main session cwd fixed", async () => {
		const { supervisor, paths, harness } = await setup();
		const project = join(harness.tempDir, "项目 A");
		const projectB = join(harness.tempDir, "项目 B");
		mkdirSync(project); mkdirSync(projectB);
		writeFileSync(join(project, "README.md"), "PROJECT_A");
		writeFileSync(join(projectB, "README.md"), "PROJECT_B");
		const outputWorkspace = join(harness.tempDir, "新的工作区");
		supervisor.workspace.update({ defaultWorkspace: outputWorkspace });
		const before = createTask(supervisor, { cwd: project });
		expect(before.outputDir.startsWith(outputWorkspace)).toBe(true);
		const savedOutput = before.outputDir;
		const laterWorkspace = join(harness.tempDir, "后续产出");
		supervisor.workspace.update({ defaultWorkspace: laterWorkspace });
		expect(createTask(supervisor, { cwd: projectB }).outputDir.startsWith(laterWorkspace)).toBe(true);
		const responses: string[] = [];
		for (const [directory, sentinel] of [[project, "PROJECT_A"], [projectB, "PROJECT_B"]]) {
			supervisor.workspace.update({ defaultWorkspace: directory });
			harness.setResponses([
				(context) => {
					expect(context.messages.some((message) => getMessageText(message).includes(JSON.stringify(directory)))).toBe(true);
					expect(getCurrentSystemPrompt(context.messages)).not.toContain("RALLY_PROJECT_INSTRUCTIONS_SENTINEL");
					return fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }), { stopReason: "toolUse" });
				},
				(context) => {
					const text = getMessageText(context.messages.findLast((message) => message.role === "toolResult"));
					expect(text).toContain(sentinel); responses.push(sentinel);
					return fauxAssistantMessage(sentinel);
				},
			]);
			await supervisor.main.send("读取主对话工作区 README");
			await vi.waitFor(() => expect(responses, JSON.stringify(supervisor.main.state())).toContain(sentinel));
			await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		}
		expect(before.cwd).toBe(project);
		expect(before.outputDir).toBe(savedOutput);
		const restored = new WorkspaceStore(paths.home, paths.workspaceDir);
		expect(restored.state()).toEqual(supervisor.workspace.state());
		expect(restored.state().recentProjects).toEqual([]);
		expect(restored.state()).not.toHaveProperty("currentProject");
		expect(existsSync(join(outputWorkspace, "notes"))).toBe(true);
		const sessionFile = readdirSync(paths.sessionsMainDir).find((name) => name.endsWith(".jsonl"));
		expect(sessionFile).toBeDefined();
		expect(JSON.parse(readFileSync(join(paths.sessionsMainDir, sessionFile!), "utf8").split("\n")[0]).cwd).toBe(paths.mainCwd);
	});

	it("executes main git_inspect in the current workspace, rejects writes and restores tool history", async () => {
		const { supervisor, paths, harness } = await setup();
		for (const name of ["projectA", "projectB"]) {
			const cwd = join(harness.tempDir, name); mkdirSync(cwd);
			execFileSync("git", ["init", cwd], { windowsHide: true, stdio: "ignore" });
			writeFileSync(join(cwd, `${name}.txt`), name);
			supervisor.workspace.update({ defaultWorkspace: cwd });
			harness.setResponses([
				(context) => {
					expect(toolNames(context)).toContain("git_inspect"); expect(toolNames(context)).not.toContain("git");
					return fauxAssistantMessage(fauxToolCall("git_inspect", { command: "status", args: ["--short"] }), { stopReason: "toolUse" });
				},
				(context) => {
					expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain(`${name}.txt`);
					return fauxAssistantMessage(fauxToolCall("git_inspect", { command: "diff", args: ["--output=should-not-exist"] }), { stopReason: "toolUse" });
				},
				(context) => {
					expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("READONLY_VIOLATION");
					return fauxAssistantMessage(`inspected ${name}`);
				},
			]);
			await supervisor.main.send(`查询 ${name} Git 状态`);
			await vi.waitFor(() => expect(supervisor.main.state().messages.some((line) => line.text === `inspected ${name}`)).toBe(true), { timeout: 10000 });
			await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
			expect(existsSync(join(cwd, "should-not-exist"))).toBe(false);
		}
		const calls = supervisor.main.state().messages.flatMap((line) => line.toolCalls ?? []).filter((call) => call.name === "git_inspect");
		expect(supervisor.events.ofKind("process_stopped")).toEqual(expect.arrayContaining([expect.objectContaining({ data: expect.objectContaining({ kind: "git", reason: "completed" }) })]));
		expect(calls.map((call) => call.status)).toEqual(["ok", "error", "ok", "error"]);
		await supervisor.dispose();
		const restored = await restart(paths, harness);
		expect(restored.main.state().messages.flatMap((line) => line.toolCalls ?? []).filter((call) => call.name === "git_inspect")).toEqual(calls);
	});

	it("requires explicit worker cwd and keeps recent projects as read-only history", async () => {
		const { supervisor, paths, harness } = await setup();
		const call = toolsFor(supervisor);
		for (const cwd of [undefined, "relative/path"]) {
			const response = await call("task_dispatch", { title: "明确目录", quotes: [{ id: "#fixture" }], mode: "readonly", cwd });
			expect(getMessageText(response)).toContain("CWD_REQUIRED");
		}
		const before = supervisor.workspace.state();
		expect(() => supervisor.workspace.update({ defaultWorkspace: "relative" })).toThrow();
		expect(() => supervisor.workspace.update({ defaultWorkspace: join(paths.workspaceDir, "README.md") })).toThrow();
		expect(supervisor.workspace.state()).toEqual(before);
		supervisor.workspace.recordProject(harness.tempDir);
		expect(supervisor.workspace.state().recentProjects).toEqual([harness.tempDir]);
		expect(supervisor.workspace.base()).toBe(before.defaultWorkspace);
		const read = createRouterReadTools(() => supervisor.workspace.base(), supervisor.processes).find((tool) => tool.name === "read");
		expect(read).toBeDefined();
		const result = await read!.execute("test", { path: "README.md" }, undefined, undefined, {} as ExtensionToolContext);
		expect(getMessageText(result)).toContain("Fixture README");
		for (const [name, input] of [["ls", {}], ["find", { pattern: "README.md" }], ["grep", { pattern: "Fixture" }]] as const) {
			const tool = createRouterReadTools(() => supervisor.workspace.base(), supervisor.processes).find((item) => item.name === name)!;
			const output = await tool.execute("test", input, undefined, undefined, { cwd: paths.mainCwd } as ExtensionToolContext);
			expect(getMessageText(output)).toContain("README.md");
		}
		expect(supervisor.events.ofKind("process_stopped").filter(event => event.data.kind === "search")).toHaveLength(2);
	});

	it("ignores legacy current project selection and rejects attempts to select recent projects", async () => {
		const { supervisor, paths, harness } = await setup();
		writeFileSync(join(paths.home, "workspace.json"), JSON.stringify({ version: 1, defaultWorkspace: paths.workspaceDir, currentProject: harness.tempDir, recentProjects: [harness.tempDir] }));
		const restored = new WorkspaceStore(paths.home, paths.workspaceDir);
		expect(restored.base()).toBe(paths.workspaceDir);
		expect(restored.state()).not.toHaveProperty("currentProject");
		expect(restored.state().recentProjects).toEqual([harness.tempDir]);
		expect(() => restored.update({ defaultWorkspace: paths.workspaceDir, ...{ currentProject: harness.tempDir } })).toThrow("只可设置");
		expect(supervisor.workspace.base()).toBe(paths.workspaceDir);
	});

	it("deduplicates dispatch by sorted quote ids and title for 60 seconds, including after restart", async () => {
		const { supervisor, paths } = await setup();
		const call = toolsFor(supervisor);
		const input = { title: "幂等派发", quotes: [{ id: "#fixture" }, { id: "#fixture2" }], cwd: paths.workspaceDir, mode: "readonly" };
		const first = JSON.parse(getMessageText(await call("task_dispatch", input)));
		const duplicate = JSON.parse(getMessageText(await call("task_dispatch", { ...input, quotes: [...input.quotes].reverse() })));
		expect(duplicate).toMatchObject({ taskId: first.taskId, reused: true });
		expect(supervisor.store.list()).toHaveLength(1);
		await supervisor.dispose();
		const restart = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {} });
		supervisors.push(restart);
		expect(JSON.parse(getMessageText(await toolsFor(restart)("task_dispatch", input))).taskId).toBe(first.taskId);
		const createdAt = supervisor.store.get(first.taskId)!.createdAt;
		vi.spyOn(Date, "now").mockReturnValue(createdAt + 60000);
		const next = JSON.parse(getMessageText(await toolsFor(restart)("task_dispatch", input)));
		expect(next.taskId).not.toBe(first.taskId);
		expect(restart.store.list()).toHaveLength(2);
	});

	it("pages the task board, runs and tool timeline without leaking worker conversations", async () => {
		const { supervisor } = await setup();
		const call = toolsFor(supervisor);
		for (let i = 0; i < 25; i++) supervisor.store.cancel(createTask(supervisor).id, "main");
		const task = createTask(supervisor);
		createTask(supervisor); createTask(supervisor);
		const board = JSON.parse(getMessageText(await call("task_read", {})));
		expect(board).toMatchObject({ offset: 0, total: 23, nextOffset: 20 });
		expect(board.tasks).toHaveLength(20);
		expect(board.tasks.filter((item: { ended?: unknown }) => !item.ended)).toHaveLength(3);
		expect(JSON.parse(getMessageText(await call("task_read", { view: "board", offset: 20 }))).tasks).toHaveLength(3);
		const first = supervisor.store.startRun(task.id, "dispatch", "fixture");
		supervisor.store.report(task.id, first.id, "ready", "first report");
		supervisor.store.resume(task.id, {});
		const second = supervisor.store.startRun(task.id, "resume", "fixture");
		expect(JSON.parse(getMessageText(await call("task_read", { taskId: task.id, view: "report" }))).report.summary).toBe("first report");
		supervisor.store.report(task.id, second.id, "progress", "latest report");
		for (let i = 0; i < 30; i++) supervisor.store.recordTool(task.id, { id: `call-${i}`, runId: second.id, name: "read", input: `file-${i}`, status: "ok", startedAt: i, endedAt: i + 1, output: "PRIVATE_OUTPUT_NOT_IN_MODEL_TIMELINE" });
		const timeline = JSON.parse(getMessageText(await call("task_read", { taskId: task.id, view: "timeline" })));
		expect(timeline).toMatchObject({ total: 30, nextOffset: 20 });
		expect(timeline.timeline[0].id).toBe("call-29");
		expect(JSON.stringify(timeline)).not.toContain("PRIVATE_OUTPUT");
		const rest = JSON.parse(getMessageText(await call("task_read", { taskId: task.id, view: "timeline", offset: 20 })));
		expect(rest.timeline).toHaveLength(10); expect(rest.nextOffset).toBeNull();
		expect(JSON.parse(getMessageText(await call("task_read", { taskId: task.id, view: "runs", limit: 1 }))).runs[0].id).toBe(second.id);
		expect(JSON.parse(getMessageText(await call("task_read", { taskId: task.id, view: "report" }))).report.summary).toBe("latest report");
		expect(JSON.parse(getMessageText(await call("task_read", { taskId: task.id }))).card.id).toBe(task.id);
		expect(JSON.parse(getMessageText(await call("task_read", { taskId: task.id, view: "files" }))).coverage.shell).toBe("unknown");
		for (const input of [{ offset: -1 }, { limit: 0 }, { offset: 0.5 }, { limit: 101 }]) expect((await call("task_read", input)).isError).toBe(true);
	});

	it("persists successful file access, failed shell attempts and final worker usage with paged reads", async () => {
		const { supervisor, harness, paths } = await setup();
		const task = createTask(supervisor);
		const shell = process.platform === "win32" ? "powershell" : "bash";
		mkdirSync(task.outputDir, { recursive: true });
		const output = join(task.outputDir, "observed.md");
		const calls = [
			fauxToolCall("read", { path: "@README.md" }),
			fauxToolCall("ls", {}),
			fauxToolCall("grep", { pattern: "Fixture", path: "README.md" }),
			fauxToolCall("find", { pattern: "README.md" }),
			fauxToolCall("read", { path: "missing.md" }),
			fauxToolCall("write", { path: output, content: "before" }),
			fauxToolCall("edit", { path: output, edits: [{ oldText: "before", newText: "after" }] }),
			fauxToolCall("edit", { path: output, edits: [{ oldText: "missing text", newText: "bad" }] }),
			fauxToolCall(shell, { command: process.platform === "win32" ? "Write-Output 'observed shell'; exit 3" : "echo 'observed shell'; exit 3" }),
		];
		harness.setResponses([
			...calls.map((call) => fauxAssistantMessage(call, { stopReason: "toolUse" })),
			fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "observed" }), { stopReason: "toolUse" }),
			(context) => {
				expect(JSON.parse(getMessageText(context.messages.findLast((message) => message.role === "toolResult")))).toMatchObject({ recorded: true, taskEnded: true, notifiedMain: true });
				return fauxAssistantMessage("Final sentence after terminal report.");
			},
		]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"), { timeout: 10000 });
		await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false), { timeout: 10000 });
		const access = supervisor.store.access(task.id);
		expect(access.map((entry) => [entry.tool, entry.kind, entry.target, entry.created])).toEqual([
			["read", "fs_read", join(task.cwd, "README.md"), undefined],
			["ls", "fs_read", task.cwd, undefined],
			["grep", "fs_read", join(task.cwd, "README.md"), undefined],
			["find", "fs_read", task.cwd, undefined],
			["write", "fs_write", output, true],
			["edit", "fs_write", output, false],
			[shell, "shell", task.cwd, undefined],
		]);
		expect(supervisor.store.timeline(task.id).find((entry) => entry.name === shell)?.status).toBe("error");
		expect(task.changedFiles).toEqual([output]);
		expect(readFileSync(output, "utf8")).toBe("after");
		expect(task.usage.toolCalls).toBe(10);
		expect(supervisor.events.ofKind("process_stopped").filter(event => event.data.kind === "search" && event.data.taskId === task.id)).toHaveLength(2);
		expect(task.usage.inputTokens).toBeGreaterThan(0);
		expect(task.usage.inputTokens).toBe((task.usage.cacheReadTokens ?? 0) + (task.usage.cacheWriteTokens ?? 0));
		expect(task.usage.costUsd).toBeUndefined();
		expect(task.usage.costIncomplete).toBe(true);
		const lastUsage = supervisor.events.ofKind("usage_updated").at(-1)!;
		expect(lastUsage.seq).toBeGreaterThan(supervisor.events.ofKind("task_ended").at(-1)!.seq);
		const call = toolsFor(supervisor);
		const files = JSON.parse(getMessageText(await call("task_read", { taskId: task.id, view: "files", offset: 2, limit: 2 })));
		expect(files).toMatchObject({ accesses: access.slice(2, 4), total: 7, offset: 2, nextOffset: 4, changedFiles: [], changedFilesPaging: { total: 1, nextOffset: null }, coverage: { shell: "unknown", network: expect.stringContaining("attempts, not confirmed traffic") } });
		expect(JSON.parse(getMessageText(await call("task_read", { taskId: task.id, view: "files", limit: 1 }))).changedFiles).toEqual([output]);
		const restored = new TaskStore(new EventLog(paths.eventsFile), paths.workspaceDir, () => {});
		expect(restored.access(task.id)).toEqual(access);
		expect(restored.get(task.id)?.usage).toEqual(task.usage);
		expect(restored.view(restored.get(task.id)!).durationMs).toBe(supervisor.store.view(task).durationMs);
	});

	it.each(["write", "edit"] as const)("returns STALE_FILE to the worker for %s and allows adaptation after reread", async (name) => {
		const { supervisor, harness, paths } = await setup();
		const task = createTask(supervisor, { mode: "write" });
		const target = join(paths.workspaceDir, "README.md");
		const change = () => fauxAssistantMessage(fauxToolCall(name, name === "write"
			? { path: "README.md", content: "adapted" }
			: { path: "README.md", edits: [{ oldText: "outside", newText: "adapted" }] }), { stopReason: "toolUse" });
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: "README.md", limit: 1 }), { stopReason: "toolUse" }),
			() => { writeFileSync(target, "outside"); return change(); },
			(context) => {
				expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("STALE_FILE");
				expect(readFileSync(target, "utf8")).toBe("outside");
				expect(task.changedFiles ?? []).toEqual([]);
				return fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }), { stopReason: "toolUse" });
			},
			change(),
			fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "重读后调整" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("完成。"),
		]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
		await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		expect(readFileSync(target, "utf8")).toBe("adapted");
		expect(task.changedFiles).toEqual([target]);
		expect(supervisor.store.timeline(task.id).filter((entry) => entry.name === name).map((entry) => entry.status)).toEqual(["error", "ok"]);
		expect(supervisor.store.access(task.id).filter((entry) => entry.kind === "fs_write")).toHaveLength(1);
	});

	it("keeps read versions across supervisor restart and task resume", async () => {
		const { supervisor, harness, paths } = await setup();
		const task = createTask(supervisor, { mode: "write" });
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "已读取" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("完成。"),
		]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
		await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		await supervisor.dispose();
		const target = join(paths.workspaceDir, "README.md"); writeFileSync(target, "outside between runs");
		const restored = await restart(paths, harness);
		expect((await toolsFor(restored)("task_resume", { taskId: task.id, quotes: [{ id: "#fixture" }] })).isError).not.toBe(true);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: "README.md", content: "lost" }), { stopReason: "toolUse" }),
			(context) => {
				expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("STALE_FILE");
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "保留外部修改" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("完成。"),
		]);
		restored.approve(task.id);
		await vi.waitFor(() => expect(restored.store.get(task.id)?.ended?.outcome).toBe("done"));
		await vi.waitFor(() => expect(restored.workers.has(task.id)).toBe(false));
		expect(readFileSync(target, "utf8")).toBe("outside between runs");
		expect(restored.store.get(task.id)?.runs).toHaveLength(2);
		expect(restored.store.get(task.id)?.changedFiles ?? []).toEqual([]);
	});

	it.each(["readonly", "write"] as const)("executes file_delete for %s task-created files and rejects terminal calls", async (mode) => {
		const { supervisor, harness, paths } = await setup();
		const task = createTask(supervisor, { mode });
		const target = join(mode === "readonly" ? task.outputDir : paths.workspaceDir, "created.txt");
		harness.setResponses([
			(context) => {
				expect(toolNames(context)).toContain("file_delete");
				return fauxAssistantMessage(fauxToolCall("write", { path: target, content: "new" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage(fauxToolCall("file_delete", { paths: [target] }), { stopReason: "toolUse" }),
			(context) => {
				expect(JSON.parse(getMessageText(context.messages.findLast((message) => message.role === "toolResult")))).toMatchObject({ matched: 1, totalBytes: 3 });
				expect(existsSync(target)).toBe(true);
				return fauxAssistantMessage(fauxToolCall("file_delete", { paths: [target], dryRun: false }), { stopReason: "toolUse" });
			},
			(context) => {
				expect(JSON.parse(getMessageText(context.messages.findLast((message) => message.role === "toolResult")))).toEqual({ deleted: 1, failed: [], failedCount: 0 });
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "产出清理完成" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage(fauxToolCall("file_delete", { paths: [join(paths.workspaceDir, "README.md")], dryRun: false }), { stopReason: "toolUse" }),
			(context) => {
				expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("TASK_ENDED");
				return fauxAssistantMessage("完成。");
			},
		]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome, task.runs.at(-1)?.lastReport?.summary).toBe("done"));
		await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		expect(task.gates).toBeUndefined(); expect(existsSync(target)).toBe(false);
		expect(existsSync(join(paths.workspaceDir, "README.md"))).toBe(true);
		expect(supervisor.store.access(task.id).map((entry) => entry.kind)).toEqual(["fs_write", "fs_delete"]);
	});

	it("routes file_delete through the real main-agent gate and records quoted authorization", async () => {
		const { supervisor, harness, paths } = await setup();
		harness.setResponses([(context) => {
			expect(toolNames(context)).not.toContain("file_delete");
			return fauxAssistantMessage("已收到清理原话。");
		}]);
		await supervisor.main.send("允许删除 README.md 和 obsolete.txt 这两个文件。");
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		const quoteId = supervisor.main.state().messages.findLast((line) => line.role === "user")!.id;
		const first = join(paths.workspaceDir, "README.md"); const second = join(paths.workspaceDir, "obsolete.txt"); writeFileSync(second, "old");
		const task = createTask(supervisor, { mode: "write" });
		const route: FauxResponseStep = (context, _options, _state, model) => {
			if (model.id === "main-1") {
				const gate = task.gates?.find((item) => !item.decision);
				if (gate) {
					expect(existsSync(first) && existsSync(second)).toBe(true);
					expect(gate.scope).toEqual(expect.arrayContaining([first, second]));
					expect(gate.arguments).toMatchObject({ dryRun: false, matched: 2, uncommitted: [] });
					return fauxAssistantMessage(fauxToolCall("gate_decide", { gateId: gate.id, decision: "allow", quotes: [{ id: quoteId }], reason: "原话明确覆盖这两个文件" }), { stopReason: "toolUse" });
				}
				return fauxAssistantMessage("已确认清理范围。");
			}
			const last = context.messages.findLast((message) => message.role === "toolResult");
			if (last?.role === "toolResult") {
				if (last.toolName === "task_report") return fauxAssistantMessage("完成。");
				expect(JSON.parse(getMessageText(last))).toEqual({ deleted: 2, failed: [], failedCount: 0 });
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "两个文件已按批准清理" }), { stopReason: "toolUse" });
			}
			return fauxAssistantMessage(fauxToolCall("file_delete", { paths: ["README.md", "obsolete.txt"], dryRun: false }), { stopReason: "toolUse" });
		};
		harness.setResponses(Array(10).fill(route)); supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome, task.runs.at(-1)?.lastReport?.summary).toBe("done"), { timeout: 12000 });
		await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		expect(task.gates![0].decision).toMatchObject({ value: "allow", actor: "main", basis: [quoteId] });
		expect(existsSync(first) || existsSync(second)).toBe(false);
		expect(supervisor.store.access(task.id).filter((entry) => entry.kind === "fs_delete")).toHaveLength(2);
		expect(readFileSync(paths.auditFile, "utf8")).toContain('"tool":"file_delete"');
	}, 20000);

	it("cancels file_delete at its approval gate without removing the file", async () => {
		const { supervisor, harness, paths } = await setup();
		const task = createTask(supervisor, { mode: "write" });
		harness.setResponses([fauxAssistantMessage(fauxToolCall("file_delete", { paths: ["README.md"], dryRun: false }), { stopReason: "toolUse" })]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.gates).toHaveLength(1));
		supervisor.cancel(task.id);
		await supervisor.workers.abort(task.id);
		expect(task.gates![0].decision?.value).toBe("deny");
		expect(task.ended?.outcome).toBe("cancelled");
		expect(existsSync(join(paths.workspaceDir, "README.md"))).toBe(true);
		expect(supervisor.store.access(task.id)).toEqual([]);
		expect(supervisor.store.timeline(task.id).find((entry) => entry.name === "file_delete")?.status).toBe("interrupted");
	});

	it("runs worker Git add/status, records command scope and refuses project mutations in readonly mode", async () => {
		const { supervisor, harness, paths } = await setup();
		execFileSync("git", ["init", paths.workspaceDir], { windowsHide: true, stdio: "ignore" });
		const task = createTask(supervisor, { mode: "write" });
		harness.setResponses([
			(context) => {
				expect(toolNames(context)).toContain("git"); expect(toolNames(context)).not.toContain("git_inspect");
				expect(getCurrentSystemPrompt(context.messages)).toContain("Commit and push only");
				return fauxAssistantMessage(fauxToolCall("git", { args: ["add", "--", "README.md"] }), { stopReason: "toolUse" });
			},
			(context) => {
				expect(JSON.parse(getMessageText(context.messages.findLast((message) => message.role === "toolResult")))).toMatchObject({ exitCode: 0 });
				return fauxAssistantMessage(fauxToolCall("git", { args: ["status", "--short"] }), { stopReason: "toolUse" });
			},
			(context) => {
				expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain("A  README.md");
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "已暂存并查询" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("完成。"),
		]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome, task.runs.at(-1)?.lastReport?.summary).toBe("done"), { timeout: 15000 });
		await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		expect(supervisor.store.access(task.id)).toEqual(expect.arrayContaining([expect.objectContaining({ tool: "git", kind: "fs_write", coverage: "command_scope" }), expect.objectContaining({ tool: "git", kind: "fs_read" })]));
		expect(task.changedFiles ?? []).toEqual([]);
		const readonly = createTask(supervisor, { title: "只读 Git" });
		expect(supervisor.events.ofKind("process_stopped")).toEqual(expect.arrayContaining([expect.objectContaining({ data: expect.objectContaining({ taskId: task.id, kind: "git", reason: "completed" }) })]));
		const route: FauxResponseStep = (context, _options, _state, model) => {
			if (model.id === "main-1") return fauxAssistantMessage("已收到汇报。");
			const last = context.messages.findLast((message) => message.role === "toolResult");
			if (last?.role === "toolResult") {
				if (last.toolName === "task_report") return fauxAssistantMessage("已受阻。");
				expect(getMessageText(last)).toContain("READONLY_TASK");
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "blocked", summary: "只读任务不能暂存项目" }), { stopReason: "toolUse" });
			}
			return fauxAssistantMessage(fauxToolCall("git", { args: ["add", "--", "AGENTS.md"] }), { stopReason: "toolUse" });
		};
		harness.setResponses(Array(8).fill(route)); supervisor.approve(readonly.id);
		await vi.waitFor(() => expect(supervisor.store.view(readonly).status).toBe("blocked"), { timeout: 10000 });
		expect(supervisor.store.access(readonly.id)).toEqual([]);
	}, 30000);

	it("hangs worker Git at its gate and cancels without executing the destructive command", async () => {
		const { supervisor, harness, paths } = await setup();
		execFileSync("git", ["init", paths.workspaceDir], { windowsHide: true, stdio: "ignore" });
		const task = createTask(supervisor, { mode: "write" });
		harness.setResponses([fauxAssistantMessage(fauxToolCall("git", { args: ["checkout", "."] }), { stopReason: "toolUse" })]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.gates).toHaveLength(1), { timeout: 10000 });
		expect(task.gates![0]).toMatchObject({ tool: "git", cwd: paths.workspaceDir, arguments: { args: ["checkout", "."], riskTier: "irreversible" } });
		supervisor.cancel(task.id); await supervisor.workers.abort(task.id);
		expect(task.gates![0].decision?.value).toBe("deny"); expect(task.ended?.outcome).toBe("cancelled");
		expect(readFileSync(join(paths.workspaceDir, "README.md"), "utf8")).toContain("Fixture README");
		expect(supervisor.store.access(task.id)).toEqual([]);
		expect(supervisor.store.timeline(task.id).find((entry) => entry.name === "git")?.status).toBe("interrupted");
	}, 15000);

	it("routes a Git gate through main original-word approval and preserves its real failing exit code", async () => {
		const { supervisor, harness, paths } = await setup();
		execFileSync("git", ["init", paths.workspaceDir], { windowsHide: true, stdio: "ignore" });
		harness.setResponses([fauxAssistantMessage("已收到测试原话。")]);
		await supervisor.main.send("允许在测试仓库对不存在的 __rally_missing__ 路径执行 git restore --worktree；应返回路径不存在错误，不改任何文件。");
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		const quoteId = supervisor.main.state().messages.findLast((line) => line.role === "user")!.id;
		const task = createTask(supervisor, { mode: "write" });
		const route: FauxResponseStep = (context, _options, _state, model) => {
			if (model.id === "main-1") {
				const gate = task.gates?.find((item) => !item.decision);
				if (gate) return fauxAssistantMessage(fauxToolCall("gate_decide", { gateId: gate.id, decision: "allow", quotes: [{ id: quoteId }], reason: "原话覆盖测试命令和不存在的路径" }), { stopReason: "toolUse" });
				return fauxAssistantMessage("已按原话核对。");
			}
			const last = context.messages.findLast((message) => message.role === "toolResult");
			if (last?.role === "toolResult") {
				if (last.toolName === "task_report") return fauxAssistantMessage("验证结束。");
				expect(JSON.parse(getMessageText(last)).exitCode).not.toBe(0);
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "已确认错误退出码，未改文件" }), { stopReason: "toolUse" });
			}
			return fauxAssistantMessage(fauxToolCall("git", { args: ["restore", "--worktree", "--", "__rally_missing__"] }), { stopReason: "toolUse" });
		};
		harness.setResponses(Array(10).fill(route)); supervisor.approve(task.id);
		// Both approval snapshots now include real Windows process identity checks for every Git probe.
		await vi.waitFor(() => expect(task.ended?.outcome, task.runs.at(-1)?.lastReport?.summary).toBe("done"), { timeout: 40000 });
		expect(task.gates![0].decision).toMatchObject({ value: "allow", actor: "main", basis: [quoteId] });
		expect(supervisor.store.timeline(task.id).find((entry) => entry.name === "git")?.status).toBe("error");
		expect(readFileSync(join(paths.workspaceDir, "README.md"), "utf8")).toContain("Fixture README");
		expect(task.changedFiles ?? []).toEqual([]);
	}, 50000);

	it("restores late usage deltas, partial cost and elapsed time across resumed runs", async () => {
		const { supervisor, paths } = await setup();
		const task = createTask(supervisor);
		const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
		const first = supervisor.store.startRun(task.id, "dispatch", "fixture");
		clock.mockReturnValue(2000);
		supervisor.store.report(task.id, first.id, "ready", "done");
		supervisor.store.recordUsage(task.id, { inputTokens: 10, outputTokens: 2, toolCalls: 1, costUsd: 0.1 });
		supervisor.store.resume(task.id, {});
		clock.mockReturnValue(4000);
		const second = supervisor.store.startRun(task.id, "resume", "fixture");
		clock.mockReturnValue(6000);
		supervisor.store.report(task.id, second.id, "ready", "done again");
		supervisor.store.recordUsage(task.id, { inputTokens: 20, outputTokens: 3, toolCalls: 2, costUsd: 0.2 });
		supervisor.store.recordUsage(task.id, { inputTokens: 1, outputTokens: 1, toolCalls: 0, costIncomplete: true });
		const restored = new TaskStore(new EventLog(paths.eventsFile), paths.workspaceDir, () => {});
		expect(restored.get(task.id)?.usage).toMatchObject({ inputTokens: 31, outputTokens: 6, toolCalls: 3, costIncomplete: true });
		expect(restored.get(task.id)?.usage.costUsd).toBeCloseTo(0.3);
		expect(taskView(restored.get(task.id)!).durationMs).toBe(3000);
		const card = JSON.parse(getMessageText(await toolsFor(supervisor)("task_read", { taskId: task.id })));
		expect(card.card).toMatchObject({ durationMs: 3000, usage: { inputTokens: 31, costIncomplete: true } });
	});

	it("rebuilds changed files when interrupted between access evidence and the next task snapshot", async () => {
		const { supervisor, paths } = await setup();
		const task = createTask(supervisor);
		const run = supervisor.store.startRun(task.id, "dispatch", "fixture");
		const target = join(task.outputDir, "recorded.md");
		supervisor.events.append("access_recorded", { taskId: task.id, access: { toolCallId: "observed", runId: run.id, tool: "write", at: Date.now(), kind: "fs_write", target, created: true } });
		expect(task.changedFiles).toBeUndefined();
		const restored = new TaskStore(new EventLog(paths.eventsFile), paths.workspaceDir, () => {});
		expect(restored.get(task.id)?.changedFiles).toEqual([target]);
		expect(restored.access(task.id)).toHaveLength(1);
	});

	it("returns actual approval, queue and cancellation facts and supports explicit question clearing", async () => {
		const { supervisor } = await setup();
		const call = toolsFor(supervisor);
		const upstream = createTask(supervisor);
		const input = { title: "dependent", cwd: supervisor.paths.workspaceDir, mode: "readonly", dependsOn: [upstream.id], quotes: [{ id: "#fixture" }] };
		const dispatched = JSON.parse(getMessageText(await call("task_dispatch", input)));
		expect(dispatched).toMatchObject({ status: "pending_approval", approval: "pending" });
		const approved = JSON.parse(getMessageText(await call("task_approve", { taskId: dispatched.taskId, quotes: input.quotes })));
		expect(approved).toMatchObject({ status: "queued", approval: "approved" });
		expect(JSON.parse(getMessageText(await call("task_dispatch", input)))).toMatchObject({ reused: true, queuedReason: "dependency" });
		expect(JSON.parse(getMessageText(await call("task_cancel", { taskId: upstream.id, quotes: input.quotes })))).toMatchObject({ outcome: "cancelled", affected: [{ taskId: dispatched.taskId, status: "dependency_failed" }], killedJobs: 0 });
		const task = createTask(supervisor);
		const run = supervisor.store.startRun(task.id, "dispatch", "fixture");
		const report = (question?: string | null) => supervisor.store.report(task.id, run.id, "progress", "progress", question);
		report("pending question");
		const questionId = task.attention?.id;
		report();
		expect(task.attention?.id).toBe(questionId);
		report(null);
		expect(task.attention).toBeUndefined();
		report("next question");
		supervisor.store.report(task.id, run.id, "ready", "done");
		expect(task.attention).toBeUndefined();
		expect(getMessageText(await call("task_cancel", { taskId: task.id, quotes: input.quotes }))).toContain("TASK_ENDED");
	});

	it("reports first-message delivery through the production main task tool", async () => {
		const { supervisor, harness } = await setup();
		const task = createTask(supervisor);
		harness.setResponses([
			() => fauxAssistantMessage(fauxToolCall("task_steer", { taskId: task.id, quotes: [{ id: supervisor.main.state().messages.findLast((message) => message.role === "user")!.id }] }), { stopReason: "toolUse" }),
			(context) => {
				expect(JSON.parse(getMessageText(context.messages.findLast((message) => message.role === "toolResult")))).toMatchObject({ delivery: "queued_with_first_message" });
				return fauxAssistantMessage("queued");
			},
		]);
		await supervisor.main.send("additional original instruction");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some((message) => message.text === "queued")).toBe(true));
		expect(task.inputs.at(-1)?.quotes?.[0].text).toBe("additional original instruction");
		expect(task.runs).toHaveLength(0);
	});

	it("limits worker task views to self and direct upstream tasks", async () => {
		const { supervisor } = await setup();
		const upstream = createTask(supervisor);
		const own = createTask(supervisor, { dependsOn: [upstream.id] });
		const hidden = createTask(supervisor);
		const tool = createWorkerTools({ store: supervisor.store, taskId: own.id, dependsOn: own.dependsOn, report: () => ({ taskId: own.id, ended: false, notifiedMain: false }) }).find((item) => item.name === "task_read")!;
		const read = (input: unknown) => tool.execute("test", input, undefined, undefined, {} as ExtensionToolContext);
		expect(JSON.parse(getMessageText(await read({}))).card.id).toBe(own.id);
		expect(JSON.parse(getMessageText(await read({ taskId: upstream.id, view: "runs" }))).runs).toEqual([]);
		expect(getMessageText(await read({ taskId: hidden.id }))).toContain("NOT_VISIBLE");
		expect(getMessageText(await read({ view: "board" }))).toContain("NOT_VISIBLE");
	});

	it("warns on scope overlap after update, resume and queued startup without locking", async () => {
		const { supervisor, harness } = await setup();
		const first = createTask(supervisor, { mode: "write", scope: [join(supervisor.paths.workspaceDir, "src")] });
		supervisor.store.startRun(first.id, "dispatch", "fixture");
		const second = createTask(supervisor, { mode: "write" });
		const call = toolsFor(supervisor);
		const updated = JSON.parse(getMessageText(await call("task_update", { taskId: second.id, quotes: [{ id: "#fixture" }], scope: ["src/components"] })));
		expect(updated.warnings[0].withTaskId).toBe(first.id);
		supervisor.store.cancel(second.id, "main");
		const resumed = JSON.parse(getMessageText(await call("task_resume", { taskId: second.id, quotes: [{ id: "#fixture" }] })));
		expect(resumed.warnings[0].withTaskId).toBe(first.id);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "done" }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		supervisor.approve(second.id);
		await vi.waitFor(() => expect(second.ended?.outcome).toBe("done"));
		expect(supervisor.events.ofKind("task_scope_overlap").filter((event) => event.data.taskId === second.id).map((event) => event.data.phase)).toEqual(expect.arrayContaining(["update", "resume", "start"]));
	});

	it("persists bounded tool activity and marks unfinished calls interrupted after recovery", async () => {
		const { supervisor, paths } = await setup();
		const task = createTask(supervisor);
		const run = supervisor.store.startRun(task.id, "dispatch", "fixture");
		supervisor.store.recordTool(task.id, { id: "inflight", runId: run.id, name: "read", status: "running", input: toolInput({ path: "x".repeat(3000) }), startedAt: Date.now() });
		expect(toolOutput({ content: [{ type: "text", text: "x".repeat(20000) }, { type: "image", data: "IMAGE_NOT_SAVED" }] }).length).toBeLessThan(8100);
		expect(supervisor.store.timeline(task.id)[0].input.length).toBeLessThan(1100);
		supervisor.store.endRunInterrupted(task.id, "interrupted");
		const restored = new TaskStore(new EventLog(paths.eventsFile), paths.workspaceDir, () => {});
		expect(restored.timeline(task.id)[0].status).toBe("interrupted");
		supervisor.store.resume(task.id, {});
		supervisor.store.startRun(task.id, "resume", "fixture");
		expect(supervisor.store.timeline(task.id)[0].status).toBe("interrupted");
	});

	it("surfaces a model error, clears busy and allows a later reply", async () => {
		const { supervisor, harness } = await setup();
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 401 unauthorized" }), fauxAssistantMessage("恢复成功")]);
		await supervisor.main.send("首次");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some((message) => message.text.includes("HTTP 401"))).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		await supervisor.main.send("重试");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some((message) => message.text === "恢复成功")).toBe(true));
	});

	it("returns readable model-fetch failures and rejects unsupported thinking without switching", async () => {
		const { supervisor } = await setup();
		vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("", { status: 401, statusText: "Unauthorized" })).mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-a" }, { id: "model-b" }] }), { status: 200 })));
		const input = { baseUrl: "http://localhost:0/v1", apiKey: "faux", protocol: "messages" as const };
		expect(await supervisor.models.fetchModels(input)).toEqual({ ok: false, error: "HTTP 401 Unauthorized" });
		expect(await supervisor.models.fetchModels(input)).toEqual({ ok: false, error: "连接失败：offline" });
		expect(await supervisor.models.fetchModels(input)).toEqual({ ok: true, models: ["model-a", "model-b"] });
		await expect(supervisor.main.selectModel({ provider: "rally-test", model: "main-1", thinkingLevel: "high" })).rejects.toThrow("不支持思考档位");
		expect(supervisor.main.state().thinkingLevel).toBe("off");
		await expect(supervisor.models.selectWorker({ provider: "rally-test", model: "worker-1", thinkingLevel: "high" })).rejects.toThrow("不支持思考档位");
	});

	it("counts starting and active workers once, queues capacity, and blocks failed dependencies", async () => {
		const { paths, supervisor } = await setup();
		// Isolated scheduler facts with controlled startup completion, no model transport involved.
		const events = new EventLog(join(paths.stateDir, "scheduler-test.jsonl"));
		const store = new TaskStore(events, paths.workspaceDir, () => {});
		const active = new Set<string>();
		const started: string[] = [];
		const releases: (() => void)[] = [];
		const failed = vi.fn();
		const scheduler = new Scheduler({ store, events, activeIds: () => [...active], pendingIds: () => [], wake: () => {}, onDependencyFailed: failed,
			start: async (task) => { started.push(task.id); active.add(task.id); await new Promise<void>((resolve) => releases.push(resolve)); } });
		const input = { title: "queued", quotes: [], cwd: paths.workspaceDir, scope: [], mode: "readonly" as const, dependsOn: [], autoApprove: true };
		const first = store.create(input).task;
		const second = store.create(input).task;
		const third = store.create(input).task;
		const dependent = store.create({ ...input, dependsOn: [first.id] }).task;
		scheduler.tick();
		expect(started).toEqual([first.id, second.id]);
		expect(third.queue?.reason).toBe("capacity");
		expect(dependent.queue?.reason).toBe("dependency");
		scheduler.tick();
		expect(events.ofKind("capacity").at(-1)?.data.active).toBe(2);
		store.report(first.id, first.runs[0].id, "failed", "上游失败");
		active.delete(first.id);
		releases.shift()!();
		await vi.waitFor(() => expect(started).toContain(third.id));
		expect(dependent.queue?.reason).toBe("dependency_failed");
		scheduler.tick();
		expect(failed).toHaveBeenCalledTimes(1);
		expect(dependent.runs).toHaveLength(0);
		scheduler.dispose();
		for (const release of releases) release();
		expect(supervisor.workers.streamingCount()).toBe(0);
	});

	it.each(["steer", "answer"] as const)("uses one extra slot for an idle worker's user %s while ordinary slots are full", async (kind) => {
		const { supervisor, harness } = await setup();
		let releaseSecond!: () => void;
		let releaseThird!: () => void;
		const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
		const thirdGate = new Promise<void>((resolve) => { releaseThird = resolve; });
		const ready = () => fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "完成" }), { stopReason: "toolUse" });
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("task_report", { state: "blocked", summary: "等待补充", question: "如何继续？", options: ["逐字原话", "停止"] }), { stopReason: "toolUse" }), fauxAssistantMessage("等待。"),
			async () => { await secondGate; return ready(); },
			async () => { await thirdGate; return ready(); },
			(context) => { expect(lastUser(context)).toContain("逐字原话"); return ready(); },
			fauxAssistantMessage("完成。"),
			fauxAssistantMessage("完成。"),
			fauxAssistantMessage("完成。"),
		]);
		const first = createTask(supervisor);
		supervisor.approve(first.id);
		await vi.waitFor(() => expect(supervisor.workers.has(first.id) && supervisor.workers.streamingCount() === 0).toBe(true));
		const second = createTask(supervisor);
		const third = createTask(supervisor);
		try {
			supervisor.approve(second.id);
			supervisor.approve(third.id);
			await vi.waitFor(() => expect(supervisor.workers.streamingCount()).toBe(2));
			if (kind === "answer") {
				const id = first.attention!.id;
				supervisor.store.escalateAttention(first.id, id);
				supervisor.answerOption(first.id, id, "逐字原话");
			} else expect((await toolsFor(supervisor)("task_steer", { taskId: first.id, quotes: [{ id: "#fixture" }] })).isError).not.toBe(true);
			const input = first.inputs.at(-1)!;
			// Delivery is recorded after attachment preparation and actual Pi admission.
			await vi.waitFor(() => expect(input.deliveredAt).toBeDefined());
			expect(first.queue).toBeUndefined();
			await vi.waitFor(() => expect(first.ended?.outcome).toBe("done"));
			expect(supervisor.workers.streamingCount()).toBeLessThanOrEqual(3);
		} finally {
			releaseSecond();
			releaseThird();
		}
		await vi.waitFor(() => expect(supervisor.workers.streamingCount()).toBe(0));
	});

	it("recovers an open run as interrupted and requires approval to resume", async () => {
		const { paths, supervisor } = await setup();
		const task = createTask(supervisor);
		supervisor.store.startRun(task.id, "dispatch", "rally-test/worker-1");
		await supervisor.dispose();
		const restored = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {} });
		supervisors.push(restored);
		await restored.start();
		const recovered = restored.store.get(task.id)!;
		expect(taskView(recovered).status).toBe("interrupted");
		expect(recovered.runs).toHaveLength(1);
		const call = toolsFor(restored);
		expect((await call("task_resume", { taskId: task.id, quotes: [{ id: "#fixture" }] })).isError).not.toBe(true);
		expect(taskView(recovered).status).toBe("pending_approval");
		expect(recovered.runs).toHaveLength(1);
	});

	it("keeps UI history and original quote ids when organizing context succeeds", async () => {
		const { supervisor, harness, paths } = await setup(true, 1);
		harness.setResponses([fauxAssistantMessage("已记录。"), checkpoint("摘要保留目标与用户原话 ID。")]);
		await supervisor.main.send("COMPACTION_ORIGINAL_WORDS");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some((message) => message.text === "已记录。")).toBe(true));
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		const original = supervisor.main.state().messages.find((message) => message.role === "user")!;
		const history = supervisor.main.state().messages;
		expect(await supervisor.main.reset()).toBe(true);
		expect(supervisor.main.state().messages.slice(0, history.length)).toEqual(history);
		expect(supervisor.main.quote({ id: original.id })?.text).toBe("COMPACTION_ORIGINAL_WORDS");
		expect(supervisor.main.isBusy()).toBe(false);
		expect(supervisor.events.ofKind("chat_compacted")).toHaveLength(1);
		expect(readFileSync(paths.eventsFile, "utf8")).not.toContain('"kind":"chat_reset"');
	});

	it("returns false when organizing context cannot run", async () => {
		const { supervisor } = await setup();
		expect(await supervisor.main.reset()).toBe(false);
		expect(supervisor.events.ofKind("chat_compacted")).toHaveLength(0);
		expect(supervisor.main.isBusy()).toBe(false);
	});

	it("rejects archiving unfinished dispatches, survives replay and clears archive on resume", async () => {
		const { supervisor } = await setup();
		const task = createTask(supervisor);
		expect(() => supervisor.archive(task.id, true)).toThrow("请先在主对话中结束任务");
		supervisor.cancel(task.id);
		supervisor.archive(task.id, true);
		const restored = new TaskStore(supervisor.events, supervisor.paths.workspaceDir, () => {});
		expect(restored.get(task.id)?.archivedAt).toBeTypeOf("number");
		expect(restored.get(task.id)?.ended?.outcome).toBe("cancelled");
		restored.archive(task.id, false);
		expect(restored.get(task.id)?.archivedAt).toBeUndefined();
		restored.archive(task.id, true);
		restored.resume(task.id, { quotes: task.quotes, note: "RESUME_BRIEF", autoApprove: false });
		expect(restored.get(task.id)?.archivedAt).toBeUndefined();
		expect(restored.board(0, 2).tasks[0].inputs).toContainEqual(expect.objectContaining({ kind: "resume", note: "RESUME_BRIEF", quotes: task.quotes }));
	});

	it("gives main a fresh capability summary but blocks skill bodies and never starts MCP", async () => {
		const { supervisor, harness, paths } = await setup();
		const mcp = new McpStore(paths.agentDir);
		mcp.saveServer("fixture", JSON.stringify({ command: "must-never-start", description: "CAPABILITY_DESCRIPTION", env: { TOKEN: "PRIVATE_TOKEN" } }));
		const skillPath = join(paths.workspaceDir, ".rally", "skills", "fixture-skill", "SKILL.md");
		harness.setResponses([
			context => {
				const text = JSON.stringify(context.messages);
				expect(text).toContain("Fixture worker skill for integration tests");
				expect(text).toContain("CAPABILITY_DESCRIPTION");
				expect(text).not.toContain("FIXTURE_WORKER_SKILL_SENTINEL");
				expect(text).not.toContain("PRIVATE_TOKEN"); expect(text).not.toContain("must-never-start");
				expect(toolNames(context).some(name => name.startsWith("mcp__"))).toBe(false);
				return fauxAssistantMessage(fauxToolCall("read", { path: skillPath }), { stopReason: "toolUse" });
			},
			context => {
				expect(getMessageText(context.messages.findLast(message => message.role === "toolResult"))).toContain("SKILL_BODY_FORBIDDEN");
				return fauxAssistantMessage(fauxToolCall("grep", { path: skillPath, pattern: "SENTINEL" }), { stopReason: "toolUse" });
			},
			context => {
				expect(getMessageText(context.messages.findLast(message => message.role === "toolResult"))).toContain("SKILL_BODY_FORBIDDEN");
				return fauxAssistantMessage(fauxToolCall("grep", { path: paths.workspaceDir, pattern: "FIXTURE_WORKER_SKILL_SENTINEL", glob: "**/SKILL.md" }), { stopReason: "toolUse" });
			},
			context => {
				const result = getMessageText(context.messages.findLast(message => message.role === "toolResult"));
				expect(result).toContain("No matches found");
				expect(result).not.toContain("FIXTURE_WORKER_SKILL_SENTINEL");
				return fauxAssistantMessage("CATALOG_CHECKED");
			},
		]);
		await supervisor.main.send("查看可用能力");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(message => message.text === "CATALOG_CHECKED"), JSON.stringify(supervisor.main.state().messages)).toBe(true), { timeout: 10000 });
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		expect(supervisor.events.ofKind("process_stopped").some(event => event.data.kind === "mcp")).toBe(false);
		await new SkillStore(paths.agentDir).setEnabled(skillPath, false, [paths.workspaceDir]);
		mcp.update("fixture", false);
		harness.setResponses([context => {
			const catalog = context.messages.filter(message => getMessageText(message).includes("Rally worker capability catalog")).map(getMessageText).join("\n");
			expect(catalog).not.toContain("Fixture worker skill for integration tests");
			expect(catalog).not.toContain("CAPABILITY_DESCRIPTION");
			return fauxAssistantMessage("CATALOG_REFRESHED");
		}]);
		await supervisor.main.send("重新查看可用能力");
		await vi.waitFor(() => expect(supervisor.main.state().messages.some(message => message.text === "CATALOG_REFRESHED")).toBe(true));
	});

	it("answers the current worker question with frozen user words and rejects stale questions", async () => {
		const { supervisor, harness } = await setup();
		const task = createTask(supervisor);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("task_report", { state: "blocked", summary: "需要确认", question: "是否按用户原话继续？" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("等待回答。"),
			(context) => {
				expect(lastUser(context)).toContain("逐字原话");
				expect(lastUser(context)).toContain("#fixture");
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "已按原话完成" }), { stopReason: "toolUse" });
			}, fauxAssistantMessage("完成。"),
		]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.attention && supervisor.workers.streamingCount() === 0).toBeTruthy());
		const question = task.attention!.id;
		const call = toolsFor(supervisor);
		expect(getMessageText(await call("task_answer", { taskId: task.id, questionId: "Q-stale", quotes: [{ id: "#fixture" }] }))).toContain("QUESTION_STALE");
		expect((await call("task_answer", { taskId: task.id, questionId: question, quotes: [{ id: "#fixture" }] })).isError).not.toBe(true);
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
		expect(task.inputs.find((input) => input.kind === "answer")?.body).toContain("逐字原话");
		expect(task.attention).toBeUndefined();
		expect(supervisor.events.ofKind("audit_appended").find((event) => event.data.kind === "answer")?.data).toMatchObject({ questionId: question, actor: "main", basis: ["#fixture"], text: expect.stringContaining("逐字原话") });
	});

	it.each(["fallback", "explicit", "typed"] as const)("escalates questions via %s and delivers direct user answers without waking main", async (mode) => {
		const { supervisor, harness, paths } = await setup();
		const task = createTask(supervisor);
		const question = "  保留 <legacy> 接口？\n请逐字展示。 ";
		const answer = mode === "typed" ? "  两项都不选。\n请先解释失败原因。 " : "保留";
		let workerStep = 0;
		let mainCalls = 0;
		const route: FauxResponseStep = (context, _options, _state, model) => {
			if (model.id === "main-1") {
				mainCalls++;
				if (mode === "explicit" && task.attention && !task.attention.escalatedAt && JSON.stringify(context.messages).includes("worker_question"))
					return fauxAssistantMessage(fauxToolCall("escalate", { kind: "question", taskId: task.id, id: task.attention.id }), { stopReason: "toolUse" });
				return fauxAssistantMessage("已记录。");
			}
			workerStep++;
			if (workerStep <= 2) return fauxAssistantMessage(fauxToolCall("task_report", { state: "blocked", summary: "需要选择", question, options: ["保留", "移除"] }), { stopReason: "toolUse" });
			if (workerStep === 3) {
				expect(getMessageText(context.messages.findLast((message) => message.role === "toolResult"))).toContain('"notifiedMain":false');
				return fauxAssistantMessage("等待回答。");
			}
			if (workerStep === 4) {
				expect(lastUser(context)).toContain(answer);
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "已保留" }), { stopReason: "toolUse" });
			}
			return fauxAssistantMessage("完成。");
		};
		harness.setResponses(Array(16).fill(route)); supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.attention && supervisor.workers.streamingCount() === 0).toBeTruthy());
		const id = task.attention!.id;
		expect(task.attention!.question).toBe(question);
		expect(supervisor.events.ofKind("relay_enqueued").filter((event) => event.data.kind === "worker_question")).toHaveLength(1);
		// Settling an unrelated turn before the relay window must not escalate undelivered questions.
		await supervisor.main.send("先记下其它事项");
		expect(task.attention!.escalatedAt).toBeUndefined();
		await vi.waitFor(() => expect(task.attention?.escalatedAt).toBeTypeOf("number"), { timeout: 10000 });
		await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
		expect(taskView(task).status).toBe("needs_answer");
		const before = mainCalls;
		const notice = vi.spyOn(supervisor.relay, "notice");
		const submit = businessHandlers(paths, supervisor, () => {})[IpcChannel.tasksAnswerOption];
		expect(() => submit(task.id, id, " \n ")).toThrow("ANSWER_INVALID");
		submit(task.id, id, answer);
		expect(notice).toHaveBeenCalledWith(`用户已回答 ${task.id} 的 ${id}：${answer}`, expect.stringMatching(/^event:/));
		expect(() => supervisor.answerOption(task.id, id, "移除")).toThrow("失效");
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
		expect(mainCalls).toBe(before);
		expect(task.inputs.filter((input) => input.kind === "answer")).toHaveLength(1);
		expect(task.attentionHistory?.[0]).toMatchObject({ id, question, answer: { by: "user", basis: [], text: answer } });
		const restored = new TaskStore(new EventLog(paths.eventsFile), paths.workspaceDir, () => {});
		expect(restored.get(task.id)?.attentionHistory).toEqual(task.attentionHistory);
		expect(supervisor.events.ofKind("audit_appended").find((event) => event.data.kind === "answer")?.data).toMatchObject({ taskId: task.id, questionId: id, actor: "user", basis: [], text: answer });
	}, 15000);

	it("forwards a typed user answer through main using the real message ID and original words", async () => {
		const { supervisor, harness } = await setup();
		const task = createTask(supervisor);
		let workerStep = 0;
		const original = "保留兼容层，先通知调用方。";
		const route: FauxResponseStep = (context, _options, _state, model) => {
			if (model.id === "main-1") {
				const user = supervisor.main.state().messages.findLast((message) => message.role === "user");
				if (user?.text === original && task.attention)
					return fauxAssistantMessage(fauxToolCall("task_answer", { taskId: task.id, questionId: task.attention.id, quotes: [{ id: user.id }] }), { stopReason: "toolUse" });
				return fauxAssistantMessage("请回答问题。");
			}
			workerStep++;
			if (workerStep === 1) return fauxAssistantMessage(fauxToolCall("task_report", { state: "blocked", summary: "等答复", question: "是否保留兼容层？" }), { stopReason: "toolUse" });
			if (workerStep === 2) return fauxAssistantMessage("等待。");
			if (workerStep === 3) {
				expect(lastUser(context)).toContain(original);
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "已记录用户决定" }), { stopReason: "toolUse" });
			}
			return fauxAssistantMessage("完成。");
		};
		harness.setResponses(Array(12).fill(route)); supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.attention?.escalatedAt).toBeTypeOf("number"), { timeout: 10000 });
		await supervisor.main.send(original);
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
		const user = supervisor.main.state().messages.find((message) => message.role === "user" && message.text === original)!;
		expect(task.attentionHistory?.[0].answer).toMatchObject({ by: "main", basis: [user.id], text: expect.stringContaining(original) });
	}, 15000);

	it("steers an option answer into a streaming worker without starting a second run", async () => {
		const { supervisor, harness } = await setup();
		const task = createTask(supervisor);
		let release!: () => void;
		const waiting = new Promise<void>((resolve) => { release = resolve; });
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("task_report", { state: "progress", summary: "仍在调查", question: "要兼容旧接口吗？", options: ["保留", "移除"] }), { stopReason: "toolUse" }),
			async () => { await waiting; return fauxAssistantMessage("已完成初步调查。"); },
			(context) => {
				expect(lastUser(context)).toBe("保留");
				return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "已保留" }), { stopReason: "toolUse" });
			}, fauxAssistantMessage("完成。"),
		]);
		try {
			supervisor.approve(task.id);
			await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(2));
			const id = task.attention!.id;
			supervisor.store.escalateAttention(task.id, id);
			supervisor.answerOption(task.id, id, "保留");
			await vi.waitFor(() => expect(task.inputs.at(-1)?.deliveredAt).toBeDefined());
			expect(supervisor.workers.streamingCount()).toBe(1);
		} finally { release(); }
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
		expect(task.runs).toHaveLength(1);
	});

	it("audits approval and cancellation buttons as user actions without fabricated message IDs", async () => {
		const { supervisor, harness } = await setup();
		harness.setResponses([fauxAssistantMessage(fauxToolCall("task_report", { state: "blocked", summary: "等待用户", question: "是否继续？" }), { stopReason: "toolUse" }), fauxAssistantMessage("等待。")]);
		const task = createTask(supervisor);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.attention && supervisor.workers.streamingCount() === 0).toBeTruthy());
		const id = task.attention!.id;
		supervisor.store.escalateAttention(task.id, id);
		supervisor.cancel(task.id);
		expect(() => supervisor.answerOption(task.id, id, "继续")).toThrow("失效");
		expect(task.attention).toBeUndefined();
		const actions = supervisor.events.ofKind("audit_appended").filter((event) => ["approve", "cancel"].includes(String(event.data.kind)));
		expect(actions.map((event) => event.data)).toEqual([
			expect.objectContaining({ kind: "approve", actor: "button", basis: [], taskId: task.id }),
			expect.objectContaining({ kind: "cancel", actor: "user", basis: [], taskId: task.id }),
		]);
	});

	it("requires renewed approval for a blocked readonly task upgraded to write; event facts stay frozen", async () => {
		const { supervisor, harness } = await setup();
		const task = createTask(supervisor);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("task_report", { state: "blocked", summary: "需要改项目文件" }), { stopReason: "toolUse" }), fauxAssistantMessage("等待升级。")]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.runs[0]?.lastReport?.state === "blocked" && supervisor.workers.streamingCount() === 0).toBe(true));
		const call = toolsFor(supervisor);
		expect((await call("task_resume", { taskId: task.id, quotes: [{ id: "#fixture" }], mode: "write", scope: ["README.md"] })).isError).not.toBe(true);
		expect(task.mode).toBe("write");
		expect(taskView(task).status).toBe("pending_approval");
		expect(task.runs).toHaveLength(1);
		expect(task.runs[0].endReason).toBe("blocked");
		const created = supervisor.events.ofKind("task_created")[0].data.task as { mode: string; runs: unknown[] };
		expect(created.mode).toBe("readonly");
		expect(created.runs).toHaveLength(0);
	});

	it("cancels a streaming worker through the task tool without an automatic restart", async () => {
		const { supervisor, harness } = await setup();
		harness.setResponses([async (_context, options) => {
			await new Promise<void>((resolve) => {
				if (options?.signal?.aborted) resolve();
				else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return fauxAssistantMessage("已中断", { stopReason: "aborted" });
		}]);
		const task = createTask(supervisor);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(1));
		expect((await toolsFor(supervisor)("task_cancel", { taskId: task.id, quotes: [{ id: "#fixture" }] })).isError).not.toBe(true);
		await vi.waitFor(() => expect(supervisor.workers.has(task.id)).toBe(false));
		expect(task.ended?.outcome).toBe("cancelled");
		expect(task.runs).toHaveLength(1);
		expect(task.runs[0].endReason).toBe("cancelled");
		expect(supervisor.events.ofKind("audit_appended").find((event) => event.data.kind === "cancel")?.data).toMatchObject({ taskId: task.id, actor: "main", basis: ["#fixture"] });
	});

	it("steers a relay into a busy main before the next model call and acknowledges only consumed context", async () => {
		const { supervisor, harness } = await setup();
		let release!: () => void; const hold = new Promise<void>((resolve) => { release = resolve; });
		let calls = 0;
		harness.setResponses([async () => { calls++; await hold; return fauxAssistantMessage("原回复"); }, (context) => {
			calls++; expect(JSON.stringify(context.messages)).toContain("BUSY_RELAY_FACT");
			return fauxAssistantMessage("已处理 worker 汇报。");
		}]);
		await supervisor.main.send("先开始处理");
		await vi.waitFor(() => expect(calls).toBe(1));
		const task = createTask(supervisor); const run = supervisor.store.startRun(task.id, "dispatch", "faux");
		supervisor.store.report(task.id, run.id, "ready", "BUSY_RELAY_FACT");
		expect(supervisor.events.ofKind("relay_delivered")).toHaveLength(0);
		release();
		await vi.waitFor(() => expect(calls).toBe(2));
		expect(supervisor.events.ofKind("relay_delivered")).toHaveLength(1);
		expect(supervisor.events.ofKind("relay_delivered")[0].data.mode).toBe("steer");
	});

	it("recovers a durable report whose outbox enqueue was interrupted", async () => {
		const { supervisor, paths, harness } = await setup();
		const task = createTask(supervisor); const run = supervisor.store.startRun(task.id, "dispatch", "faux");
		supervisor.relay.dispose();
		supervisor.store.report(task.id, run.id, "ready", "SOURCE_GAP_FACT");
		expect(supervisor.events.ofKind("relay_enqueued")).toHaveLength(0);
		await supervisor.dispose();
		let seen = false;
		harness.setResponses([(context) => { seen = true; expect(JSON.stringify(context.messages)).toContain("SOURCE_GAP_FACT"); return fauxAssistantMessage("恢复汇报。"); }]);
		const recovered = await restart(paths, harness);
		await vi.waitFor(() => expect(seen).toBe(true), { timeout: 10000 });
		expect(recovered.events.ofKind("relay_enqueued")).toHaveLength(1);
		expect(recovered.events.ofKind("relay_delivered")).toHaveLength(1);
	}, 15000);

	it("reconciles Pi history after a lost relay receipt without duplicating the fact or system line", async () => {
		const { supervisor, paths, harness } = await setup();
		vi.spyOn(supervisor.relay, "consumed").mockImplementation(() => {});
		let firstRequest = false;
		harness.setResponses([async (_context, options) => {
			firstRequest = true;
			await new Promise<void>((resolve) => {
				if (options?.signal?.aborted) resolve();
				else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return fauxAssistantMessage("中断", { stopReason: "aborted" });
		}]);
		const task = createTask(supervisor); const run = supervisor.store.startRun(task.id, "dispatch", "faux");
		supervisor.store.report(task.id, run.id, "ready", "RECEIPT_GAP_FACT");
		await vi.waitFor(() => expect(firstRequest).toBe(true), { timeout: 10000 });
		const relayId = String(supervisor.events.ofKind("relay_enqueued")[0].data.relayId);
		expect(supervisor.events.ofKind("relay_delivered")).toHaveLength(0);
		await supervisor.dispose();
		let seen = false;
		harness.setResponses([(context) => {
			seen = true; const transcript = JSON.stringify(context.messages);
			expect(transcript.match(/RECEIPT_GAP_FACT/g)).toHaveLength(1);
			expect(transcript).toContain("rally-resume");
			return fauxAssistantMessage("继续处理原汇报。");
		}]);
		const recovered = await restart(paths, harness);
		await vi.waitFor(() => expect(seen).toBe(true), { timeout: 10000 });
		expect(recovered.events.ofKind("relay_enqueued")).toHaveLength(1);
		expect(recovered.events.ofKind("relay_delivered")[0].data.relayId).toBe(relayId);
		expect(recovered.main.state().messages.filter((message) => message.relayId === relayId)).toHaveLength(1);
	}, 15000);

	it("preserves notices through restart without waking main and consumes each on the next user turn", async () => {
		const { supervisor, paths, harness } = await setup();
		supervisor.relay.notice("NOTICE_RESTART_FACT", "fixture-notice");
		expect(supervisor.events.ofKind("relay_delivered")).toHaveLength(0);
		await supervisor.dispose();
		let calls = 0;
		harness.setResponses([(context) => {
			calls++; expect(JSON.stringify(context.messages).match(/NOTICE_RESTART_FACT/g)).toHaveLength(1);
			return fauxAssistantMessage("收到。");
		}]);
		const recovered = await restart(paths, harness);
		await new Promise<void>((resolve) => setTimeout(resolve, 2200));
		expect(calls).toBe(0);
		await recovered.main.send("开始下一轮");
		await vi.waitFor(() => expect(calls).toBe(1));
		expect(recovered.events.ofKind("relay_delivered")[0].data.mode).toBe("notice");
	}, 15000);

	it("retains unread steered relays after stopping main and delivers one copy on the next user turn", async () => {
		const { supervisor, harness } = await setup();
		let calls = 0;
		harness.setResponses([async (_context, options) => {
			calls++;
			await new Promise<void>((resolve) => {
				if (options?.signal?.aborted) resolve();
				else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return fauxAssistantMessage("已停止", { stopReason: "aborted" });
		}, (context) => {
			calls++; expect(JSON.stringify(context.messages).match(/UNREAD_STEER_FACT/g)).toHaveLength(1);
			return fauxAssistantMessage("恢复处理。");
		}]);
		await supervisor.main.send("先处理"); await vi.waitFor(() => expect(calls).toBe(1));
		const task = createTask(supervisor); const run = supervisor.store.startRun(task.id, "dispatch", "faux");
		supervisor.store.report(task.id, run.id, "ready", "UNREAD_STEER_FACT");
		await supervisor.main.abort();
		await new Promise<void>((resolve) => setTimeout(resolve, 2200));
		expect(calls).toBe(1); expect(supervisor.events.ofKind("relay_delivered")).toHaveLength(0);
		await supervisor.main.send("继续");
		await vi.waitFor(() => expect(calls).toBe(2));
		expect(supervisor.events.ofKind("relay_delivered")).toHaveLength(1);
	}, 15000);

	it("dispatches a role worker with its model, persona, and optional Skills recommendations", async () => {
		const { supervisor, harness, paths } = await setup();
		const input = { id: "api-specialist", name: "小柏 · API 工程师", avatar: null, summary: "专注 HTTP API 与接口数据建模", personality: "简洁、审慎", workstyle: "先检查现有约定，再改动并验证", model: { provider: "rally-test", model: "worker-2" }, recommendedSkills: ["fixture-skill"] };
		const role = supervisor.roleWorkers.save(input, (provider, model) => Boolean(supervisor.models.resolve(provider, model)))[0];
		expect(new RoleWorkerStore(paths.agentDir).get(role.id)).toMatchObject({ name: role.name, model: role.model, recommendedSkills: ["fixture-skill"] });
		const call = toolsFor(supervisor);
		const dispatched = JSON.parse(getMessageText(await call("task_dispatch", { title: "实现 API 接口", quotes: [{ id: "#fixture" }], cwd: paths.workspaceDir, mode: "readonly", roleId: role.id })));
		const task = supervisor.store.get(dispatched.taskId)!;
		expect(task.roleId).toBe(role.id);
		const handlers = businessHandlers(paths, supervisor, () => {});
		expect(() => handlers[IpcChannel.roleWorkersDelete](role.id)).toThrow("仍被未结束任务");
		harness.setResponses([context => {
			expect(getCurrentSystemPrompt(context.messages)).toContain("小柏 · API 工程师");
			expect(getCurrentSystemPrompt(context.messages)).toContain("fixture-skill");
			expect(getCurrentSystemPrompt(context.messages)).toContain("you may ignore them");
			return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "API 方案完成" }), { stopReason: "toolUse" });
		}, fauxAssistantMessage("已汇报。")]);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
		expect(task.runs[0].model).toBe("rally-test/worker-2");
		expect(supervisor.roleWorkers.delete(role.id)).toHaveLength(0);
	});

	it.each(["claude-code", "codex"] as const)("dispatches a %s role without a Rally worker model and closes its ACP session", async executor => {
		const { supervisor, paths } = await setup(false);
		const role = supervisor.roleWorkers.save({ id: "external", name: "外部助手", avatar: null, summary: "检查代码", personality: "认真", workstyle: "只核对事实", recommendedSkills: [], executor, externalModel: "external-fixture" }, () => false, () => true)[0];
		const close = vi.fn(async () => {});
		const start = vi.spyOn(ExternalWorkerSession, "start").mockImplementation(async options => {
			const prompt = vi.fn<ExternalWorkerSession["prompt"]>(async content => {
				expect(JSON.stringify(content)).toContain("逐字原话");
				expect(JSON.stringify(content)).toContain(role.workstyle);
				options.onTool?.({ id: "read-1", name: "Read", status: "running" });
				options.onTool?.({ id: "read-1", status: "ok", output: "fixture" });
				options.onText?.("正在核对。\n");
				options.onText?.("RALLY_STATUS: ready\n核对完成");
				return "end_turn";
			});
			return Object.assign(Object.create(ExternalWorkerSession.prototype) as ExternalWorkerSession, { prompt, close });
		});
		const call = toolsFor(supervisor);
		const receipt = JSON.parse(getMessageText(await call("task_dispatch", { title: "外部检查", quotes: [{ id: "#fixture" }], cwd: paths.workspaceDir, mode: "readonly", roleId: role.id })));
		const task = supervisor.store.get(receipt.taskId)!;
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
		expect(start).toHaveBeenCalledWith(expect.objectContaining({ executor, modelId: "external-fixture", cwd: task.cwd, outputDir: task.outputDir, mode: "readonly" }));
		expect(task.ended?.outcome).toBe("done");
		expect(task.runs[0]).toMatchObject({ model: `${executor}/external-fixture`, lastReport: { state: "ready", summary: "核对完成" } });
		expect(supervisor.store.timeline(task.id)).toEqual([expect.objectContaining({ name: "Read", status: "ok", output: "fixture" })]);
	});

	it("treats a normal external ACP turn with a final answer but no Rally status prefix as completed", async () => {
		const { supervisor, paths } = await setup(false);
		const role = supervisor.roleWorkers.save({ id: "external", name: "Claude 阅读助手", avatar: null, summary: "阅读指定工作区文档", personality: "认真", workstyle: "先阅读再总结", recommendedSkills: [], executor: "claude-code", externalModel: "deepseek-v4-pro" }, () => false, () => true)[0];
		const close = vi.fn(async () => {});
		vi.spyOn(ExternalWorkerSession, "start").mockImplementation(async options => {
			const prompt = vi.fn<ExternalWorkerSession["prompt"]>(async () => {
				options.onText?.("已读取工作区 README。文档介绍了项目结构和开发方式。");
				return "end_turn";
			});
			return Object.assign(Object.create(ExternalWorkerSession.prototype) as ExternalWorkerSession, { prompt, close });
		});
		const call = toolsFor(supervisor);
		const receipt = JSON.parse(getMessageText(await call("task_dispatch", { title: "阅读 README", quotes: [{ id: "#fixture" }], cwd: paths.workspaceDir, mode: "readonly", roleId: role.id })));
		const task = supervisor.store.get(receipt.taskId)!;
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
		expect(task.runs[0]?.lastReport).toMatchObject({ state: "ready", summary: "已读取工作区 README。文档介绍了项目结构和开发方式。" });
		expect(close).toHaveBeenCalledOnce();
	});

	it("closes the external ACP session when a task is cancelled mid-turn", async () => {
		const { supervisor, paths } = await setup(false);
		const role = supervisor.roleWorkers.save({ id: "external", name: "外部助手", avatar: null, summary: "检查代码", personality: "", workstyle: "", recommendedSkills: [], executor: "codex", externalModel: "external-fixture" }, () => false, () => true)[0];
		let finish!: (reason: string) => void;
		const prompt = vi.fn<ExternalWorkerSession["prompt"]>(() => new Promise(resolve => { finish = resolve; }));
		const close = vi.fn(async () => { finish("cancelled"); });
		vi.spyOn(ExternalWorkerSession, "start").mockResolvedValue(Object.assign(Object.create(ExternalWorkerSession.prototype) as ExternalWorkerSession, { prompt, close }));
		const call = toolsFor(supervisor);
		const receipt = JSON.parse(getMessageText(await call("task_dispatch", { title: "外部检查", quotes: [{ id: "#fixture" }], cwd: paths.workspaceDir, mode: "readonly", roleId: role.id })));
		const task = supervisor.store.get(receipt.taskId)!;
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
		await supervisor.cancel(task.id);
		await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
		expect(task.ended?.outcome).toBe("cancelled");
	});

	it("keeps an existing worker on its model when the global worker selection changes", async () => {
		const { supervisor, harness } = await setup();
		harness.setResponses([async (_context, _options, _state, model) => {
			expect(model.id).toBe("worker-1");
			await supervisor.models.selectWorker({ provider: "rally-test", model: "worker-2" });
			return fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }), { stopReason: "toolUse" });
		}, (_context, _options, _state, model) => {
			expect(model.id).toBe("worker-1");
			return fauxAssistantMessage(fauxToolCall("task_report", { state: "ready", summary: "原模型完成" }), { stopReason: "toolUse" });
		}, fauxAssistantMessage("完成。")]);
		const task = createTask(supervisor);
		supervisor.approve(task.id);
		await vi.waitFor(() => expect(task.ended?.outcome).toBe("done"));
		expect(task.runs[0].model).toBe("rally-test/worker-1");
		expect((await supervisor.models.state()).worker?.model).toBe("worker-2");
		expect(harness.getPendingResponseCount()).toBe(0);
	});
});
