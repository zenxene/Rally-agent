import { ScheduledTasks } from "./schedules.ts";
import { createScheduleTools } from "./schedule-tools.ts";
import { managedModelConfigValue } from "./model-config-value.ts";
// Supervisor assembly: EventLog + task facts + scheduler + worker sessions + relay (docs 01 §4).
// The single writer is this process; renderers only mirror what it broadcasts.

import type { ChatEvent, RallyPaths, TaskEvent } from "../../shared/ipc.ts";
import type { WorkspaceState } from "../../shared/workspace.ts";
import { type QuoteRef, type ReportState, type Task, type TaskBoard, type TaskRun, taskSummary, taskView } from "../../shared/task.ts";
import { ModelStore } from "../model-store.ts";
import { WorkspaceStore } from "../workspace-store.ts";
import { FeishuConnection } from "../feishu-connection.ts";
import { QqBotConnection, type QqBotFactory } from "../qqbot-connection.ts";
import type { CredentialVault } from "../credential-vault.ts";
import { QqMailConnection } from "../qqmail-connection.ts";
import { SshConnections } from "../ssh-connection.ts";
import { SshSessions } from "./ssh-sessions.ts";
import type { QqMailTransport } from "../qqmail-transport.ts";
import { IdentityStore } from "../identity-store.ts";
import { RoleWorkerStore } from "../role-worker-store.ts";
import { ResourceStore } from "../resource-store.ts";
import { recoverResourceReferences } from "./resource-lifecycle.ts";
import { MemoryStore } from "../memory-store.ts";
import { CoachStore } from "../coach-store.ts";
import { Coach } from "./coach.ts";
import { contextContinuity, createHandoffCoach } from "./context-coach.ts";
import { createMemoryTools } from "./memory-tools.ts";
import { createChatSearchTool } from "./chat-search.ts";
import { createRecordReadTool } from "./record-evidence.ts";
import { rallyState } from "./rally-state.ts";
import { CapabilityCatalog } from "./capability-catalog.ts";
import { createRouterReadTools } from "./router-tools.ts";
import { EventLog } from "./event-log.ts";
import { MainAgent } from "./main-agent.ts";
import { Relay } from "./relay.ts";
import { Scheduler } from "./scheduler.ts";
import { TaskStore } from "./task-store.ts";
import { TaskSnapshot } from "./task-snapshot.ts";
import { StateDirectoryLock } from "./state-lock.ts";
import { createMainTaskTools, createWorkerTools, type TaskToolHost, type WorkerToolHost } from "./tools.ts";
import { type ReportResult, WorkerManager } from "./worker.ts";
import { GateService } from "./gates.ts";
import { AuditLog } from "./audit.ts";
import { createGateTools } from "./gate-tools.ts";
import { join } from "node:path";
import { unlinkSync } from "node:fs";
import { createGitInspectTool } from "./git-inspect.ts";
import { managedGitRunner } from "./git-runner.ts";
import { createGithubReadTool } from "./github-tool.ts";
import { managedGithubRunner } from "./github-runner.ts";
import { NetworkRunner } from "./network-runner.ts";
import { createFetchPageTool } from "./network-tools.ts";
import { createWebSearchTool } from "./provider-tools.ts";
import { ToolProviderStore } from "../tool-provider-store.ts";
import { WebsiteAccounts } from "../website-accounts.ts";
import { AgentBrowserService } from "../agent-browser/service.ts";
import { createCredentialListTool, createCredentialRequestTool } from "./credential-tools.ts";
import { ProcessRegistry } from "./process-registry.ts";
import { JobManager } from "./jobs.ts";
import { ServiceManager } from "./services.ts";
import type { ServicesState } from "../../shared/services.ts";
import { InactivityProtection } from "./inactivity.ts";
import { createWorldTools } from "./world-tools.ts";

export interface SupervisorOptions {
	/** Arm the application's independent shutdown deadline before startup cleanup. */
	onStartupFailure?(error: unknown): void | Promise<void>;
	/** Event rotation threshold. Defaults to 20 MiB; injectable for offline recovery tests. */
	eventSegmentBytes?: number;
	mainSegmentBytes?: number;
	mainSegmentCompactions?: number;
	jobForegroundSeconds?: number;
	jobStopGraceMs?: number;
	serviceReadyMs?: number;
	serviceStopGraceMs?: number;
	watchdogNow?: () => number;
	coachNow?: () => number;
	coachRandom?: () => number;
	inactivityNow?: () => number;
	emitServices?(state: ServicesState): void;
	emitChat(event: ChatEvent): void;
	emitTask(event: TaskEvent): void;
	emitWorkspace?(state: WorkspaceState): void;
	/** Slot limit; settings will drive this later (docs 04 §3.2). */
	limit?: number;
	credentialVault?: CredentialVault;
	qqMailTransport?: QqMailTransport;
	qqBotFactory?: QqBotFactory;
}

export class Supervisor {
	readonly paths: RallyPaths;
	readonly events: EventLog;
	readonly store: TaskStore;
	readonly snapshot: TaskSnapshot;
	readonly models: ModelStore;
	readonly toolProviders: ToolProviderStore;
	readonly websiteAccounts: WebsiteAccounts;
	readonly agentBrowser: AgentBrowserService;
	readonly workspace: WorkspaceStore;
	readonly memory: MemoryStore;
	readonly coachSettings: CoachStore;
	readonly coach: Coach;
	readonly main: MainAgent;
	readonly workers: WorkerManager;
	readonly relay: Relay;
	readonly scheduler: Scheduler;
	readonly schedules: ScheduledTasks;
	readonly identity: IdentityStore;
	readonly roleWorkers: RoleWorkerStore;
	readonly resources: ResourceStore;
	readonly feishu: FeishuConnection;
	readonly qqBot: QqBotConnection;
	readonly qqMail: QqMailConnection;
	readonly ssh: SshConnections;
	readonly sshSessions: SshSessions;
	readonly gates: GateService;
	readonly audit: AuditLog;
	readonly processes: ProcessRegistry;
	readonly network = new NetworkRunner();
	readonly jobs: JobManager;
	readonly services: ServiceManager;
	readonly inactivity: InactivityProtection;

	private readonly options: SupervisorOptions;
	private readonly stateLock: StateDirectoryLock;
	private autoApprove = false;
	private disposed = false;
	private disposal?: Promise<void>;
	private resourceTimer?: ReturnType<typeof setInterval>;
	private resourceMaintenance?: Promise<void>;

	constructor(paths: RallyPaths, options: SupervisorOptions) {
		this.paths = paths;
		this.options = options;
		this.stateLock = new StateDirectoryLock(paths.stateDir);
		let events: EventLog | undefined;
		let snapshot: TaskSnapshot | undefined;
		try {
			this.events = events = new EventLog(paths.eventsFile, options.eventSegmentBytes, () => this.stateLock.assertHeld());
			this.inactivity = new InactivityProtection(this.events, {
				now: options.inactivityNow,
				pause: () => this.pauseActivities(),
				changed: () => { if (this.main && !this.disposed) options.emitChat({ type: "snapshot", state: this.main.state() }); },
			});
			this.processes = new ProcessRegistry(paths.stateDir, {
				canRun: owner => owner.kind === "config" || this.inactivity.canRun(),
				credentials: () => this.websiteAccounts,
				assertWritable: () => this.events.assertWritable(),
				onStopped: (entry, reason, result) => this.events.append("process_stopped", { ...entry, reason, result }),
			});
			this.audit = new AuditLog(paths.auditFile, this.events);
			this.memory = new MemoryStore(paths.memoryDir, this.events, this.audit);
			this.workspace = new WorkspaceStore(paths.home, paths.workspaceDir);
			this.identity = new IdentityStore(paths.home);
			this.roleWorkers = new RoleWorkerStore(paths.agentDir);
			this.feishu = new FeishuConnection(paths.home, options.credentialVault, (text, source) => this.main.receiveFromIm(text, source));
			this.qqBot = new QqBotConnection(paths.home, options.credentialVault, (text, source) => this.main.receiveFromIm(text, source), options.qqBotFactory);
			this.qqMail = new QqMailConnection(paths.home, options.credentialVault, options.qqMailTransport);
			this.ssh = new SshConnections(paths.home, options.credentialVault);
			const catalog = new CapabilityCatalog(paths.agentDir, () => [paths.mainCwd, this.workspace.base(), ...this.workspace.state().recentProjects]);
			const approval = this.events.latest("approval_mode");
			this.autoApprove = approval?.data.enabled === true;
			this.snapshot = snapshot = new TaskSnapshot(paths.snapshotFile, this.events, (message) => this.main?.addSystemLine(message));
			this.store = new TaskStore(this.events, () => this.workspace.state().defaultWorkspace, (task, kind) => this.onStoreChange(task, kind), this.audit, this.snapshot.recover());
			this.jobs = new JobManager({ store: this.store, processes: this.processes, directory: paths.jobsDir, settingsFile: join(paths.agentDir, "settings.json"), foregroundSeconds: options.jobForegroundSeconds, stopGraceMs: options.jobStopGraceMs,
				onDone: (job, text) => {
					const input = this.store.jobDone(job, text);
					if (input && !this.disposed) this.workers.deliver(job.taskId, text, input.id);
				},
				onBusyChange: () => { if (!this.disposed) { this.workers?.jobsChanged(); this.scheduler?.tick(); } },
				onActivity: taskId => this.workers?.noteActivity(taskId),
				onError: error => console.error("Rally job lifecycle failed", error),
			});
			this.services = new ServiceManager({ store: this.store, processes: this.processes, events: this.events, audit: this.audit, directory: paths.jobsDir,
				readyMs: options.serviceReadyMs, stopGraceMs: options.serviceStopGraceMs,
				onChange: state => options.emitServices?.(state),
				onUserStop: service => { if (!this.disposed) this.main.addSystemLine(`已停止本地服务 ${service.name}（${service.id}，${service.taskId}）。`); },
				onError: error => console.error("Rally service lifecycle failed", error),
			});
			this.toolProviders = new ToolProviderStore(join(paths.agentDir, "rally-tool-providers.json"), options.credentialVault);
			this.websiteAccounts = new WebsiteAccounts(join(paths.agentDir, "website-accounts.txt"), options.credentialVault, (taskId, runId) => {
				const task = this.store.get(taskId), run = task?.runs.at(-1);
				return !!task && !task.ended && (!runId || (run?.id === runId && !run.endedAt));
			});
			this.agentBrowser = new AgentBrowserService(join(paths.agentDir, "browser-profile"), this.websiteAccounts, this.processes);
			this.sshSessions = new SshSessions({ connections: this.ssh, credentials: this.websiteAccounts, store: this.store, directory: paths.jobsDir,
				onDone: (job, text) => {
					const input = this.store.jobDone(job, text);
					if (input && !this.disposed) this.workers?.deliver(job.taskId, text, input.id);
				},
				onBusyChange: () => { if (!this.disposed) { this.workers?.jobsChanged(); this.scheduler?.tick(); } },
				onActivity: taskId => this.workers?.noteActivity(taskId),
			});
			this.models = new ModelStore(paths.modelsFile, managedModelConfigValue(this.processes, paths.agentDir));
			this.gates = new GateService({ store: this.store, audit: this.audit, events: this.events,
				quote: (ref) => this.main.quote(ref), requested: () => this.relay.captureSources(),
				notice: () => this.relay.captureSources() });
			this.schedules = new ScheduledTasks(this.events, this.store, () => this.autoApprove, () => this.scheduler.tick(), options.inactivityNow, () => this.inactivity.canRun());
			const capabilities = async () => (await catalog.context()) + this.roleWorkers.context() + (this.feishu.toolsEnabled() ? "\nFeishu worker MCP (rally_feishu): read shared documents and wiki nodes, search shared Bitable records. Only workers may call it." : "") + (this.qqMail.available() ? "\nQQ Mail worker tools: search/read the inbox, save attachments, and send/reply. Rally enforces per-tool permissions configured in Connections; sending requires user confirmation by default. Only workers may call them." : "") + (this.ssh.state().some(server => server.enabled) ? "\nSSH worker tools: discover configured servers with ssh_list, run remote commands with ssh_exec, and continue reading or sending input with ssh_write_stdin. Only built-in workers may call them. Use Connections > SSH for missing configuration or host-key confirmation. Never ask for passwords or private keys in ordinary chat. A disconnect does not prove the remote action failed." : "");
			this.main = new MainAgent(paths, this.events, options.emitChat, {
				canReply: source => source.platform === "feishu" ? this.feishu.canReply(source) : this.qqBot.canReply(source),
				reply: (source, text) => source.platform === "feishu" ? this.feishu.reply(source, text) : this.qqBot.reply(source, text),
				canRun: () => this.inactivity.canRun(),
				inactivity: () => this.inactivity.state(),
				beforeUserInput: async () => { await this.inactivity.userMessage(); },
				resources: () => this.resources,
				models: this.models,
				toolProviders: this.toolProviders,
				segmentBytes: options.mainSegmentBytes,
				segmentCompactions: options.mainSegmentCompactions,
				onRouterChanged: () => this.relay.routerChanged(),
				handoffRuntime: () => {
					const live = this.store.list().filter(t => !t.ended && !t.archivedAt);
					return {
						tasks: live.map(t => ({ id: t.id, state: taskView(t).status, runId: t.runs.at(-1)?.id })),
						gates: live.flatMap(t => (t.gates ?? []).map(g => ({ id: g.id, taskId: t.id, runId: g.runId,
							state: g.decision?.value ?? (g.expiresAt <= Date.now() ? "expired" : "pending") }))),
						jobs: live.flatMap(t => (t.jobs ?? []).map(j => ({ id: j.id, taskId: t.id, runId: j.runId, state: j.status }))),
						operations: this.store.operations.handoffState(),
						schedules: this.schedules.list().map(s => ({ id: s.id, state: (s.enabled ? "enabled:" : "paused:") + (s.revision ?? 1) })),
						inbox: this.main.handoffInbox(), relays: this.relay.handoffState(),
					};
				},
				continuity: contextContinuity({ events: this.events, tasks: this.store, latestUserId: () => this.main.recentQuoteIds()[0] }),
				handoffCoach: createHandoffCoach({ models: this.models, events: this.events, tasks: this.store,
					canRun: () => !this.disposed && this.inactivity.canRun(),
					selected: () => this.coachSettings.state().model }),
				taskState: () => rallyState(this.store, this.workers.streamingCount(), this.scheduler.limit, this.autoApprove),
				scheduleState: () => this.schedules.context(),
				capabilities,
				customTools: [createRecordReadTool(this.events, this.store), createCredentialListTool(this.websiteAccounts), createCredentialRequestTool(this.websiteAccounts, this.store), ...createScheduleTools(() => this.schedules, ref => this.main.quote(ref), { recentTurns: count => this.main.recentContext(count), memory: file => this.memory.read(file) }, () => this.main.recentQuoteIds()), createChatSearchTool((params) => this.main.search(params)), ...createMemoryTools(this.memory, () => !this.disposed), ...createRouterReadTools(() => this.workspace.base(), this.processes, () => catalog.skillPaths), createGitInspectTool(() => this.workspace.base(), join(paths.stateDir, "tool-output", "main"), managedGitRunner(this.processes)), createGithubReadTool(() => this.workspace.base(), join(paths.stateDir, "tool-output", "main"), managedGithubRunner(this.processes)), createFetchPageTool(this.network), ...createWorldTools(this.network), createWebSearchTool(this.toolProviders), ...createMainTaskTools(this.host()), ...createGateTools(this.gates, this.store)],
				memory: () => this.memory.context(),
				identity: () => this.identity.context(),
				workspace: () => this.workspace.state(),
				onRelayRead: (ids) => this.relay.consumed(ids),
				onAvailable: () => { this.relay?.available(); this.scheduler?.tick(); },
				beforeInput: async () => { await this.coach?.interrupt(); },
				beforeUserTurn: () => this.relay.prepareUserTurn(),
				onSettled: (aborted, failedRelayIds) => {
					if (this.disposed) return;
					this.gates.fallback(this.relay.takeDeliveredGates());
					this.store.fallbackQuestions(this.relay.takeDeliveredQuestions());
					this.relay.settled(aborted, failedRelayIds);
				},
			});
			this.relay = new Relay(this.main, this.events, this.store);
			this.coachSettings = new CoachStore(paths.home, (previous, next) => this.coach?.settingsChanged(previous, next));
			this.coach = new Coach({
				canRun: () => this.inactivity.canRun(),
				settings: () => this.coachSettings.state(), models: this.models, memory: this.memory, events: this.events, audit: this.audit, processes: this.processes, agentDir: paths.agentDir,
				messages: () => this.main.state().messages, history: (since, until) => this.main.history(since, until),
				lastUserAt: () => this.inactivity.state().lastUserAt, mainBusy: () => this.main.isBusy() || !this.main.canReceiveRelay(),
				tryQuietHandoff: (windowDay, current, signal) => this.main.tryQuietHandoff(windowDay, current, signal),
				tasks: () => this.store.list(), schedules: () => this.schedules.list(), capabilities,
				deliverIdea: render => this.relay.idea(render), now: options.coachNow, random: options.coachRandom,
			});
			this.workers = new WorkerManager({
				canRun: () => this.inactivity.canRun(),
				agentBrowser: this.agentBrowser,
				credentials: this.websiteAccounts,
				resources: () => this.resources,
				network: this.network,
				toolProviders: this.toolProviders,
				paths,
				store: this.store,
				roleWorkers: this.roleWorkers,
				models: this.models,
				gates: this.gates,
				audit: this.audit,
				processes: this.processes,
				jobs: this.jobs,
				services: this.services,
				feishu: this.feishu,
				qqMail: this.qqMail,
				ssh: this.ssh,
				sshSessions: this.sshSessions,
				watchdogNow: options.watchdogNow,
				createTools: (task) => createWorkerTools(this.workerHost(task)),
				report: (task, runId, state, summary, question, answers) =>
					this.onWorkerReport(task, runId, state, summary, question, answers),
				onBusyChange: () => { if (!this.disposed) this.scheduler.tick(); },
			});
			this.scheduler = new Scheduler({
				canRun: () => this.inactivity.canRun(),
				store: this.store,
				events: this.events,
				limit: options.limit,
				activeIds: () => this.workers.streamingIds(),
				pendingIds: () => this.workers.pendingIds(),
				wake: taskId => this.workers.wake(taskId),
				start: (task, run) => this.startRun(task, run),
				onDependencyFailed: () => this.relay.captureSources(),
			});
			this.resources = new ResourceStore(join(paths.home, "resources"));
		} catch (error) {
			// No sessions start in the constructor. Drop partial timers before unlocking.
			try { snapshot?.dispose(false); } finally { events?.close(); this.stateLock.release(); }
			throw error;
		}
	}

	async start(): Promise<void> {
		if (this.disposed) return;
		try {
			const missingResources = recoverResourceReferences(this.resources, this.events, this.store);
			if (!this.events.warnings.length) await this.maintainResources();
			if (missingResources) this.main.addSystemLine(`${missingResources} 个附件的资源记录缺失，请从完整备份恢复资源目录。`);
			await this.processes.recover();
			await this.agentBrowser.recover();
			if (this.disposed) return;
			this.jobs.recover();
			this.sshSessions.recover();
			this.services.recover();
			await this.main.start();
			if (this.disposed) return;
			this.recoverInterrupted();
			await this.inactivity.start();
			if (this.disposed) return;
			if (this.events.warnings.length) this.main.addSystemLine(`事件恢复跳过 ${this.events.warnings.length} 条损坏记录，原文件已保留。${this.events.warnings.slice(0, 3).join("；")}`);
			if (this.snapshot.warning) this.main.addSystemLine(this.snapshot.warning);
			this.relay.start();
			for (const request of this.websiteAccounts.state().requests) {
				if (request.status !== "pending") this.relay.enqueue({ kind: "credential_result", request }, [`credential:${request.id}:${request.status}`]);
			}
			this.schedules.start();
			this.coach.start();
			this.feishu.start();
			this.qqBot.start();
			this.main.available();
			this.scheduler.tick();
			if (!this.events.warnings.length) {
				this.resourceTimer = setInterval(() => void this.maintainResources(), 60 * 60 * 1000);
				this.resourceTimer.unref();
			}
		} catch (error) {
			// The application arms its independent deadline before cleanup can await a stuck session.
			const failures: unknown[] = [error];
			try { await this.options.onStartupFailure?.(error); } catch (preparation) { failures.push(preparation); }
			try { await this.dispose(); } catch (cleanup) { failures.push(cleanup); }
			if (failures.length > 1) throw new AggregateError(failures, "Rally startup and cleanup failed");
			throw error;
		}
	}

	dispose(pendingRequests?: Promise<void>): Promise<void> {
		if (this.disposal) return this.disposal;
		this.disposed = true;
		this.disposal = this.close(pendingRequests);
		return this.disposal;
	}

	private async close(pendingRequests?: Promise<void>): Promise<void> {
		const errors: unknown[] = [];
		clearInterval(this.resourceTimer);
		for (const stop of [() => this.qqMail.dispose(), () => this.qqBot.dispose(), () => this.schedules.dispose(), () => this.scheduler.dispose(), () => this.relay.dispose(), () => this.gates.dispose()]) {
			try { stop(); } catch (error) { errors.push(error); }
		}
		// allSettled prevents an early rejection from releasing the lock while another session still closes.
		const results = await Promise.allSettled([
			Promise.resolve().then(() => { this.sshSessions.dispose(); this.ssh.dispose(); }),
			this.inactivity.dispose(),
			Promise.resolve().then(() => this.agentBrowser.dispose()),
			pendingRequests,
			this.resourceMaintenance,
			Promise.resolve().then(() => this.feishu.dispose()),
			Promise.resolve().then(() => this.jobs.dispose()),
			Promise.resolve().then(() => this.services.dispose()),
			Promise.resolve().then(() => this.processes.dispose()),
			Promise.resolve().then(() => this.network.dispose()),
			Promise.resolve().then(() => this.workers.dispose()),
			Promise.resolve().then(() => this.coach.dispose()),
			Promise.resolve().then(() => this.main.dispose()),
		]);
		errors.push(...results.flatMap(result => result.status === "rejected" ? [result.reason] : []));
		try { await this.resources.close(); } catch (error) { errors.push(error); }
		try { this.snapshot.dispose(); } catch (error) { errors.push(error); }
		this.events.close();
		// If cleanup is uncertain, retain ownership until process exit releases the OS lock.
		if (errors.length) throw new AggregateError(errors, "Rally shutdown failed; state lock retained until exit");
		this.stateLock.release();
	}

	private maintainResources(): Promise<void> {
		return this.resourceMaintenance ??= this.resources.sweep().catch(error => {
			console.error("Resource maintenance failed", error);
		}).finally(() => { this.resourceMaintenance = undefined; });
	}

	private async pauseActivities(): Promise<void> {
		const tasks = this.store.list();
		for (const task of tasks) this.store.setInactivityPause(task.id, this.inactivity.state().pausedAt);
		// Set reasons before aborting the sessions so job/service cancellation remains explainable.
		const stopping = [
			...tasks.map(task => this.sshSessions.killTask(task.id, "inactivity")),
			...tasks.map(task => this.jobs.killTask(task.id, "inactivity")),
			...this.services.state().services.filter(service => service.status === "running").map(service => this.services.stop(service.id, "inactivity")),
			this.main.pause(),
			this.coach.interrupt(),
			this.workers.pause(),
			this.network.interrupt(),
			this.processes.interrupt(),
		];
		const results = await Promise.allSettled(stopping);
		const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
		if (errors.length) throw new AggregateError(errors, "闲置保护已阻止新活动，但部分运行未能完成停止");
		if (!this.disposed) this.options.emitChat({ type: "snapshot", state: this.main.state() });
	}

	/** The user opened or focused a client. Coaches use it to tell presence from absence. */
	userSeen(): void {
		if (this.disposed || Date.now() - (this.events.latest("user_seen")?.at ?? 0) < 60 * 60 * 1000) return;
		this.events.append("user_seen", {});
	}

	board(includeDetails = true): TaskBoard {
		return { ...this.store.board(this.workers.streamingCount(), this.scheduler.limit, Date.now(), includeDetails), autoApprove: this.autoApprove };
	}

	archive(taskId: string, archived: boolean): TaskBoard {
		if (typeof archived !== "boolean") throw new Error("无效的归档操作");
		if (archived && !this.store.get(taskId)?.ended && this.workers.streamingIds().includes(taskId)) {
			throw new TaskErrorLike("TASK_RUNNING", "任务仍在执行，请停止后再归档");
		}
		this.store.archive(taskId, archived);
		if (archived && !this.store.get(taskId)?.ended) {
			void this.workers.closeTask(taskId).catch(error => console.error("Archived worker cleanup failed", error));
		}
		const board = this.board(false);
		this.options.emitTask({ type: "snapshot", board });
		return board;
	}

	async deleteArchived(taskId: string): Promise<TaskBoard> {
		if (!/^T-\d+$/.test(taskId)) throw new Error("无效任务编号");
		const task = this.store.beginDelete(taskId);
		try {
			await this.workers.closeTask(taskId);
			await this.jobs.killTask(taskId);
			this.sshSessions.deleteTask(taskId);
			for (const service of task.services ?? []) await this.services.stop(service.id, "user");
			this.events.assertWritable();
			// Only app-owned files with host-generated names. Never traverse task cwd/outputDir.
			const files = [join(this.paths.sessionsTasksDir, `${taskId}.jsonl`),
				...(task.jobs ?? []).filter(job => /^J-\d+$/.test(job.id)).map(job => join(this.paths.jobsDir, `${job.id}.log`)),
				...(task.services ?? []).filter(service => /^S-\d+$/.test(service.id)).map(service => join(this.paths.jobsDir, `${service.id}.log`))];
			for (const file of files) { try { unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
			this.schedules.holdUnverified(task);
			this.store.finishDelete(taskId);
			this.resources.release(`task:${taskId}`);
			this.options.emitServices?.(this.services.state());
			return this.board(false);
		} finally { this.store.abortDelete(taskId); }
	}

	setAutoApprove(enabled: boolean): TaskBoard {
		this.autoApprove = enabled;
		this.events.append("approval_mode", { enabled });
		const board = this.board(false);
		this.options.emitTask({ type: "snapshot", board });
		return board;
	}

	/** Button approval: the user clicked, so no quote is involved (docs 01 §4.1 step 4). */
	approve(taskId: string): TaskBoard {
		this.store.approve(taskId, "button", []);
		this.scheduler.tick();
		return this.board(false);
	}

	/** Button cancel: a direct control action, but it still ends the task as cancelled. */
	cancel(taskId: string): TaskBoard {
		this.store.cancelRunning(taskId, "main", { actor: "user", basis: [] });
		void this.workers.abort(taskId);
		this.scheduler.tick();
		return this.board(false);
	}

	/** Direct user answers, either a selected option or text entered on the question card. */
	answerOption(taskId: string, questionId: string, option: string): TaskBoard {
		if (this.disposed) throw new TaskErrorLike("QUESTION_STALE", "Rally 正在关闭");
		this.store.answerAttention(taskId, questionId, option, "user", []);
		this.deliverInput(taskId, option);
		void this.inactivity.userMessage().then(() => {
			if (this.disposed) return;
			this.scheduler.tick();
			this.relay.available();
		}).catch(error => { if (!this.disposed) this.main.addSystemLine(`闲置保护恢复失败：${String(error)}`); });
		return this.board(false);
	}

	private readonly pendingAccessUpdates = new Set<string>();
	private onStoreChange(task: Task, kind: string): void {
		if (kind === "access_recorded" || kind === "task_files_changed") {
			if (!this.pendingAccessUpdates.has(task.id)) {
				this.pendingAccessUpdates.add(task.id);
				setTimeout(() => {
					this.pendingAccessUpdates.delete(task.id);
					if (!this.disposed && this.store.get(task.id)) this.options.emitTask({ type: "task", task: taskSummary(taskView(task)) });
				}, 100).unref();
			}
			return;
		}
		if (kind === "task_deleted") {
			this.options.emitTask({ type: "deleted", taskId: task.id, board: this.board(false) });
			return;
		}
		if (["task_created", "task_updated", "task_input"].includes(kind)) {
			const attachments = [...[...task.quotes, ...task.inputs.flatMap(input => input.quotes ?? [])].flatMap(quote => quote.attachments ?? []), ...task.inputs.flatMap(input => input.attachments ?? [])];
			if (attachments.length) this.resources?.retain(`task:${task.id}`, attachments.map(ref => ref.id));
		}
		if (["task_report", "gate_requested", "task_queued", "task_approved", "attention_answered", "gate_decided"].includes(kind)) this.relay?.captureSources();
		if (kind === "task_ended") this.gates?.closeTask(task.id, "Task ended.");
		if (kind === "task_ended") void this.jobs?.killTask(task.id).catch(error => console.error("Task job cleanup failed", error));
		if (kind === "task_ended") this.sshSessions?.killTask(task.id);
		if (kind === "run_started") {
			try { const state = this.workspace.recordProject(task.cwd); this.options.emitWorkspace?.(state); }
			catch (error) { this.main.addSystemLine(`最近项目记录失败：${String(error)}`); }
		}
		this.options.emitTask({ type: "task", task: taskSummary(taskView(task)) });
		if (kind === "task_created" || kind === "task_approved" || kind === "task_updated" || kind === "task_ended")
			this.scheduler?.tick();
	}

	private async startRun(task: Task, run: TaskRun): Promise<void> {
		if (this.disposed || !this.inactivity.canRun()) return;
		try {
			const warnings = this.store.warnOverlaps(task.id, "start");
			if (warnings.length) this.main.addSystemLine(`${task.id} 写范围重叠：${warnings.map((item) => `${item.withTaskId} · ${item.paths.join("、")}`).join("；")}（仍会启动）`);
			await this.workers.start(task, run);
		} catch (error) {
			if (this.disposed || !this.inactivity.canRun() || task.ended || run.endedAt) return;
			const message = error instanceof Error ? error.message : String(error);
			this.store.report(task.id, run.id, "failed", message);
			this.scheduler.tick();
		}
	}

	private onWorkerReport(
		task: Task,
		runId: string,
		state: ReportState,
		summary: string,
		question?: string | null,
		options?: string[],
	): ReportResult {
		const attachments = [...new Map(this.store.attachedTools(task.id).filter(call => call.runId === runId && (call.name === "resource_publish" || call.name === "image_gen") && call.status === "ok").flatMap(call => call.attachments ?? []).map(ref => [ref.id, ref])).values()];
		const result = this.store.report(task.id, runId, state, summary, question, options, attachments);
		this.workers.noteReport(task.id, state);
		const notifiedMain = result.attentionOpened || (!result.attention && state !== "progress");
		this.scheduler.tick();
		return { taskId: task.id, ended: result.ended, notifiedMain, attentionId: result.attention?.id, answer: result.attention?.answer?.text };
	}

	private recoverInterrupted(): Task[] {
		const interrupted: Task[] = [];
		for (const task of this.store.list()) {
			if (task.ended) continue;
			const open = task.runs.find((run) => !run.endedAt);
			if (!open) { this.store.operations.reconcile(task); continue; }
			this.store.recoverWorker(task, open);
			if (!open.endedAt) continue;
			interrupted.push(this.store.get(task.id) ?? task);
		}
		return interrupted;
	}

	private host(): TaskToolHost {
		const workspace = this.workspace;
		return {
			store: this.store,
			get workspaceDir() { return workspace.state().defaultWorkspace; },
			autoApprove: () => this.autoApprove,
			quote: (ref: QuoteRef) => this.main.quote(ref),
			recentQuoteIds: () => this.main.recentQuoteIds(),
			contextSources: { recentTurns: count => this.main.recentContext(count), memory: file => this.memory.read(file) },
			tick: () => this.scheduler.tick(),
			deliverSteer: (taskId: string, text: string) => {
				return this.deliverInput(taskId, text);
			},
			deliverAnswer: (taskId: string, text: string) => {
				return this.deliverInput(taskId, text);
			},
			abortWorker: (taskId: string) => {
				return this.workers.abort(taskId);
			},
			killJobs: async taskId => {
				const sshCount = this.sshSessions.killTask(taskId);
				return sshCount + await this.jobs.killTask(taskId);
			},
			board: () => this.board(false),
			roleWorker: id => { const role = this.roleWorkers.get(id); return role && { id: role.id, name: role.name, summary: role.summary }; },
		};
	}

	private workerHost(task: Task): WorkerToolHost {
		return {
			store: this.store,
			taskId: task.id,
			dependsOn: task.dependsOn,
			report: (state: ReportState, summary: string, question?: string | null, options?: string[]) => {
				const run = task.runs[task.runs.length - 1];
				if (!run) throw new TaskErrorLike("RUN_NOT_FOUND", "任务还没有运行");
				const result = this.onWorkerReport(task, run.id, state, summary, question, options);
				return result;
			},
		};
	}

	private latestInput(taskId: string): string | undefined {
		const task = this.store.get(taskId);
		const pending = task?.inputs.filter((input) => !input.deliveredAt);
		return pending?.[pending.length - 1]?.id;
	}

	private deliverInput(taskId: string, text: string) {
		const task = this.store.get(taskId);
		const inputId = this.latestInput(taskId);
		const firstMessage = !task?.runs.length;
		if (this.workers.deliver(taskId, text, inputId)) return "steered" as const;
		this.scheduler.tick();
		if (firstMessage) return "queued_with_first_message" as const;
		return task?.inputs.find((input) => input.id === inputId)?.deliveredAt ? "woke_worker" as const : "queued_for_worker" as const;
	}
}

/** Small local error so worker tools keep the same code-style failures as TaskError. */
export class TaskErrorLike extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(`${code}: ${message}`);
		this.code = code;
	}
}
