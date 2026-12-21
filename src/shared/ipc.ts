import type { ScheduledTask } from "./schedules.ts";
import type { SshServer, SshServerInput, SshVerification } from "./ssh.ts";
import type { ToolProviderState, ToolProviderUpdate } from "./tool-providers.ts";
import type { ResourceApi, ResourceRef } from "./resources.ts";
import type { CloseBehavior, DesktopSettings } from "./desktop.ts";
import type { ConnectorId, ConnectorToolSettings, FeishuConnectionState, FeishuCredentials, ImBotCredentials, ImBotState, ImSource, QqMailCredentials, QqMailState } from "./connections.ts";
import type { IdentityState, IdentityText } from "./identity.ts";
// IPC contract shared by main, preload and renderer: channel names and the typed API the preload exposes.

import type { NotificationSettings, NotificationTarget } from "./notifications.ts";
import type { FetchModelsInput, FetchModelsResult, ModelsState, ProviderEntry, SelectModelInput } from "./models.ts";
import type { TaskBoard, TaskView } from "./task.ts";
import type { WorkspacePatch, WorkspaceState } from "./workspace.ts";
import type { ToolCall } from "./tools.ts";
import type { AssistantBlock } from "./conversation.ts";
import type { SkillsState } from "./skills.ts";
import type { ProjectTrustState } from "./trust.ts";
import type { McpConfigurationState, McpExposure, McpRiskTier } from "./mcp.ts";
import type { CoachSettings } from "./coach.ts";
import type { FeedReaction, FeedRunReportView, FeedState } from "./feed.ts";
import type { MemoryFileKey, MemoryState } from "./memory.ts";
import type { ServicesState } from "./services.ts";
import type { BrowserState, BrowserLayout, BrowserAction, BrowserEvent } from "./browser.ts";
import type { CredentialInput, CredentialState, CredentialSubmission } from "./credentials.ts";
import type { AgentBrowserWindow, BrowserFrame, BrowserUserInput } from "./agent-browser.ts";
import type { TerminalSize, TerminalState, TerminalEvent } from "./terminal.ts";
import type { ExternalAgentModel, RoleWorkerDraft, RoleWorkerExecutor, RoleWorkerProfile } from "./role-workers.ts";

/** Basic facts about the running app, shown in the shell and used by smoke checks. */
export interface AppInfo {
	name: string;
	version: string;
	platform: string;
	arch: string;
	versions: { electron: string; chrome: string; node: string };
	paths: RallyPaths;
}

/** Rally's on-disk layout (docs/superagent/04 section 1). */
export interface RallyPaths {
	/** ~/.rally: system-owned state. */
	home: string;
	/** ~/.rally/agent: Pi agent dir (settings, models, auth, mcp, skills, sessions). */
	agentDir: string;
	/** ~/.rally/agent/main: fixed cwd of the main session. */
	mainCwd: string;
	/** ~/.rally/agent/sessions: per-role session files. */
	sessionsDir: string;
	/** ~/.rally/agent/sessions/main: main-session segments. */
	sessionsMainDir: string;
	/** ~/.rally/agent/sessions/tasks: one session file per task. */
	sessionsTasksDir: string;
	/** ~/.rally/agent/rally-models.json: Rally's own provider/model config (never Pi's models.json). */
	modelsFile: string;
	/** ~/.rally/state: events, snapshot, audit, job logs. */
	stateDir: string;
	/** ~/.rally/state/events-0001.jsonl: first segment of the append-only event stream. */
	eventsFile: string;
	/** ~/.rally/state/snapshot.json: derived state rebuild cache. */
	snapshotFile: string;
	/** ~/.rally/state/audit.jsonl: tool / approval / gate audit trail. */
	auditFile: string;
	/** ~/.rally/state/jobs: background command logs. */
	jobsDir: string;
	/** ~/.rally/memory */
	memoryDir: string;
	/** ~/rally: default workspace. */
	workspaceDir: string;
}

/** Invoke channels (renderer -> main, request/response). */
export const IpcChannel = {
	sshState: "ssh:state",
	sshSave: "ssh:save",
	sshVerify: "ssh:verify",
	sshUpdate: "ssh:update",
	sshRemove: "ssh:remove",
	agentBrowserState: "agent-browser:state",
	agentBrowserFrame: "agent-browser:frame",
	agentBrowserTake: "agent-browser:take",
	agentBrowserReturn: "agent-browser:return",
	agentBrowserInput: "agent-browser:input",
	agentBrowserDisconnect: "agent-browser:disconnect",
	agentBrowserHeartbeat: "agent-browser:heartbeat",
	credentialsState: "credentials:state",
	credentialsSubmit: "credentials:submit",
	credentialsCancel: "credentials:cancel",
	credentialsUpdate: "credentials:update",
	credentialsRemove: "credentials:remove",
	credentialsReplace: "credentials:replace",
	credentialsClearLogin: "credentials:clear-login",
	resourceBegin: "resources:begin",
	resourceStatus: "resources:status",
	resourceAppend: "resources:append",
	resourceComplete: "resources:complete",
	resourceCancel: "resources:cancel",
	resourceGet: "resources:get",
	resourcePreview: "resources:preview",
	resourceSave: "resources:save",
	resourceCancelSave: "resources:cancel-save",
	connectionUpload: "connection:upload",
	connectionSave: "connection:save-resource",
	connectionCancelSave: "connection:cancel-save",
	connectionState: "connection:state",
	connectionSelect: "connection:select",
	connectionRequest: "connection:request",
	connectorToolsState: "connector-tools:state",
	connectorToolsTier: "connector-tools:tier",
	qqMailState: "qqmail:state",
	qqMailSave: "qqmail:save",
	qqMailVerify: "qqmail:verify",
	qqMailDisconnect: "qqmail:disconnect",
	qqBotState: "qqbot:state",
	qqBotSave: "qqbot:save",
	qqBotRetry: "qqbot:retry",
	qqBotPair: "qqbot:pair",
	qqBotDisconnect: "qqbot:disconnect",
	feishuState: "feishu:state",
	feishuSave: "feishu:save",
	feishuRetry: "feishu:retry",
	feishuPair: "feishu:pair",
	feishuTools: "feishu:tools",
	feishuDisconnect: "feishu:disconnect",
	identityState: "identity:state",
	identityInitialize: "identity:initialize",
	identityUpdate: "identity:update",
	identityPickAvatar: "identity:pick-avatar",
	identityResetAvatar: "identity:reset-avatar",
	schedulesState: "schedules:state",
	schedulesUpdate: "schedules:update",
	notificationsState: "notifications:state",
	notificationsUpdate: "notifications:update",
	notificationsTarget: "notifications:target",
	browserCreate: "browser:create",
	terminalCreate: "terminal:create",
	terminalWrite: "terminal:write",
	terminalResize: "terminal:resize",
	terminalAck: "terminal:ack",
	terminalClose: "terminal:close",
	terminalOpenLink: "terminal:open-link",
	browserNavigate: "browser:navigate",
	browserAction: "browser:action",
	browserLayout: "browser:layout",
	browserClose: "browser:close",
	servicesState: "services:state",
	servicesStop: "services:stop",
	coachState: "coach:state",
	coachUpdate: "coach:update",
	feedState: "feed:state",
	feedRun: "feed:run",
	feedReact: "feed:react",
	feedDelete: "feed:delete",
	feedBrief: "feed:brief",
	userSeen: "user:seen",
	memoryState: "memory:state",
	memoryOpen: "memory:open",
	appInfo: "app:info",
	windowMinimize: "window:minimize",
	windowToggleMaximize: "window:toggle-maximize",
	windowClose: "window:close",
	windowIsMaximized: "window:is-maximized",
	desktopState: "desktop:state",
	desktopUpdate: "desktop:update",
	desktopSetOpenAtLogin: "desktop:setOpenAtLogin",
	chatState: "chat:state",
	chatHistory: "chat:history",
	chatSend: "chat:send",
	chatAbort: "chat:abort",
	chatInbox: "chat:inbox",
	chatReset: "chat:reset",
	chatNewConversation: "chat:newConversation",
	chatListConversations: "chat:listConversations",
	chatSwitchConversation: "chat:switchConversation",
	tasksState: "tasks:state",
	tasksDetail: "tasks:detail",
	tasksApprove: "tasks:approve",
	tasksCancel: "tasks:cancel",
	tasksArchive: "tasks:archive",
	tasksDelete: "tasks:delete",
	tasksAnswerOption: "tasks:answer-option",
	tasksApprovalMode: "tasks:approval-mode",
	toolProvidersState: "tool-providers:state",
	toolProvidersSave: "tool-providers:save",
	modelsState: "models:state",
	modelsSave: "models:save",
	modelsFetch: "models:fetch",
	modelsSelect: "models:select",
	modelsSelectWorker: "models:select-worker",
	roleWorkersState: "role-workers:state",
	roleWorkersSave: "role-workers:save",
	roleWorkersDelete: "role-workers:delete",
	roleWorkersAgentModels: "role-workers:agent-models",
	workspaceState: "workspace:state",
	workspaceUpdate: "workspace:update",
	workspacePick: "workspace:pick",
	skillsState: "skills:state",
	skillsImport: "skills:import",
	skillsEnable: "skills:enable",
	trustState: "trust:state",
	trustSet: "trust:set",
	mcpState: "mcp:state",
	mcpSave: "mcp:save",
	mcpSaveServer: "mcp:save-server",
	mcpUpdate: "mcp:update",
	mcpTier: "mcp:tier",
	mcpExposure: "mcp:exposure",
	gateDecide: "gate:decide",
} as const;

/** Event channels (main -> renderer). */
export const IpcEvent = {
	resourceSave: "resources:save-progress",
	identity: "identity:changed",
	notification: "notifications:event",
	browser: "browser:event",
	terminal: "terminal:event",
	services: "services:event",
	windowMaximizedChanged: "window:maximized-changed",
	chat: "chat:event",
	task: "task:event",
	workspace: "workspace:event",
} as const;

/** Frameless window controls; the title bar is drawn by the renderer. */
export interface WindowApi {
	minimize(): void;
	toggleMaximize(): void;
	close(): void;
	isMaximized(): Promise<boolean>;
	/** Subscribe to maximize/restore changes. Returns an unsubscribe function. */
	onMaximizedChange(listener: (maximized: boolean) => void): () => void;
}

/** A chat line shown in the main conversation. `id` is the global "#123" counter (docs 01 section 6). */
export type ChatRole = "user" | "assistant" | "system";

export interface ChatLine {
	/** Durable cloud retry key; not part of model input. */
	submissionId?: string;
	delivery?: ChatDelivery;
	/** User message this assistant output answers; independent of arrival order. */
	replyTo?: string;
	attachments?: ResourceRef[];
	source?: ImSource;
	relayId?: string;
	blocks?: AssistantBlock[];
	toolCalls?: ToolCall[];
	id: string;
	role: ChatRole;
	text: string;
	at: number;
	streaming: boolean;
}

export interface ChatDelivery {
	status: "queued" | "processing" | "done" | "failed" | "interrupted" | "cancelled";
	retried?: boolean;
	/** The original turn was never admitted to the model. Legacy failures lack this evidence. */
	notStarted?: true;
	error?: string;
	reply?: {
		status: "pending" | "sending" | "sent" | "failed" | "unknown" | "cancelled";
		text: string;
		error?: string;
		/** Positive evidence that the connector never attempted sending this reply. */
		notSent?: true;
	};
}

export type InboxAction = { action: "resume" } | { action: "cancel" | "retry"; id: string };

export type ChatActivity = "thinking" | "replying" | "querying" | "planning" | "orchestrating" | "compacting" | "tooling";

export interface ChatHeaderState {
	/** Real main-loop outcome; a short-lived presentation hint, never task success. */
	loopResult?: { outcome: "completed" | "error" | "aborted"; at: number };
	activity: ChatActivity | null;
	showCompact: boolean;
	showNewConversation: boolean;
}

/** Persistent host protection; opening a client does not reset its clock. */
export interface InactivityState {
	lastUserAt: number;
	pausedAt?: number;
}

/** Snapshot of the main conversation; sent on subscribe and after resets. */
export interface ChatState {
	/** Exclusive cursor for lazily loading earlier messages from this logical conversation. */
	historyBefore?: number;
	inboxPaused?: boolean;
	inactivity?: InactivityState;
	messages: ChatLine[];
	header: ChatHeaderState;
	conversation?: { id: string; at: number };
	busy: boolean;
	/** "provider/model" of the main session, or null when no model is configured. */
	model: string | null;
	/** Active thinking level of the main session, or null without a model. */
	thinkingLevel: string | null;
	/** Levels the current model accepts; empty when it does not support thinking. */
	thinkingLevels: string[];
	/** Non-fatal startup warning, e.g. the saved model is gone. */
	notice: string | null;
}

/** Incremental updates pushed from main; `message` is an upsert keyed by id. */
export type ChatEvent =
	| { type: "snapshot"; state: ChatState }
	| { type: "message"; message: ChatLine }
	| { type: "busy"; busy: boolean }
	| { type: "header"; header: ChatHeaderState };

/** One main conversation, past or current, as shown in the switcher list. */
export interface ConversationSummary {
	/** Conversation uuid, or "legacy" for the pre-uuid conversation in sessions/main itself. */
	id: string;
	/** First user message, clipped; "空会话" when nothing was said yet. */
	title: string;
	startedAt: number;
	updatedAt: number;
	messageCount: number;
	isCurrent: boolean;
}

/** Main-conversation API. Only the main agent talks to the user (docs 01 section 4.6). */
export interface ChatPage { conversationId: string; messages: ChatLine[]; next?: number }

export interface ChatApi {
	getState(): Promise<ChatState>;
	history(input: { conversationId: string } & ({ before: number } | { after: number })): Promise<ChatPage>;
	send(text: string, attachments?: string[]): Promise<void>;
	abort(): Promise<void>;
	inbox(input: InboxAction): Promise<void>;
	/** Compact context without clearing the conversation. */
	reset(): Promise<boolean>;
	newConversation(): Promise<void>;
	/** All main conversations, most recently active first (capped). */
	listConversations(): Promise<ConversationSummary[]>;
	/** Make a past conversation the live one again; returns its snapshot. */
	switchConversation(id: string): Promise<ChatState>;
	onEvent(listener: (event: ChatEvent) => void): () => void;
}

/** Task board updates pushed from main; `task` upserts one card. */
export type TaskEvent = { type: "snapshot"; board: TaskBoard } | { type: "task"; task: TaskView } | { type: "deleted"; taskId: string; board: TaskBoard };

/** Task board and explicit user actions, including selected and typed question answers. */
export interface TasksApi {
	getState(): Promise<TaskBoard>;
	getDetail(taskId: string, beforeMessageSeq?: number): Promise<TaskView>;
	/** The user's explicit click on a dispatch card; no quote needed (docs 01 §4.1). */
	approve(taskId: string): Promise<TaskBoard>;
	cancel(taskId: string): Promise<TaskBoard>;
	archive(taskId: string, archived: boolean): Promise<TaskBoard>;
	deleteArchived(taskId: string): Promise<TaskBoard>;
	answerOption(taskId: string, questionId: string, option: string): Promise<TaskBoard>;
	setAutoApprove(enabled: boolean): Promise<TaskBoard>;
	onEvent(listener: (event: TaskEvent) => void): () => void;
}

/** Provider config + main-session model switching (M1-C). */
export interface ModelsApi {
	getState(): Promise<ModelsState>;
	/** Replace the whole provider list; returns what actually registered plus errors. */
	save(providers: ProviderEntry[], revision?: string): Promise<ModelsState>;
	/** Ask the provider for its model list; failures are returned, not thrown. */
	fetchModels(input: FetchModelsInput): Promise<FetchModelsResult>;
	/** Switch the main session model (and optionally its thinking level); persists the choice. */
	select(input: SelectModelInput): Promise<ChatState>;
	selectWorker(input: SelectModelInput): Promise<ModelsState>;
}

export interface RoleWorkersApi {
	getState(): Promise<RoleWorkerProfile[]>;
	getAgentModels(executor: Exclude<RoleWorkerExecutor, "rally">): Promise<ExternalAgentModel[]>;
	save(role: RoleWorkerDraft): Promise<RoleWorkerProfile[]>;
	delete(id: string): Promise<RoleWorkerProfile[]>;
}

/** API exposed on `window.rally` by the preload script. */
export interface RallyApi {
	agentBrowser: {
		getState(): Promise<AgentBrowserWindow[]>;
		frame(id: string, preview?: boolean): Promise<BrowserFrame>;
		take(id: string): Promise<AgentBrowserWindow>;
		handBack(id: string): Promise<AgentBrowserWindow>;
		input(id: string, frame: Pick<BrowserFrame, "epoch" | "document" | "seq">, input: BrowserUserInput): Promise<void>;
		disconnect(id?: string): Promise<void>;
		heartbeat(id: string): Promise<void>;
	};
	credentials: {
		getState(): Promise<CredentialState>;
		submit(input: CredentialSubmission): Promise<CredentialState>;
		cancel(id: string): Promise<CredentialState>;
		update(id: string, enabled: boolean): Promise<CredentialState>;
		remove(id: string): Promise<CredentialState>;
		replace(id: string, input: CredentialInput): Promise<CredentialState>;
		clearLogin(): Promise<void>;
	};
	resources: ResourceApi;
	connectorTools: {
		getState(connector: ConnectorId): Promise<ConnectorToolSettings[]>;
		setTier(connector: ConnectorId, name: string, tier: McpRiskTier): Promise<ConnectorToolSettings[]>;
	};
	ssh: {
		getState(): Promise<SshServer[]>;
		save(input: SshServerInput): Promise<SshServer[]>;
		verify(id: string, fingerprint?: string): Promise<SshVerification>;
		update(id: string, enabled: boolean): Promise<SshServer[]>;
		remove(id: string): Promise<SshServer[]>;
	};
	qqMail: {
		getState(): Promise<QqMailState>;
		save(credentials: QqMailCredentials): Promise<QqMailState>;
		verify(): Promise<QqMailState>;
		disconnect(): Promise<QqMailState>;
	};
	qqBot: {
		getState(): Promise<ImBotState>;
		save(credentials: ImBotCredentials): Promise<ImBotState>;
		retry(): Promise<ImBotState>;
		pair(): Promise<ImBotState>;
		disconnect(): Promise<ImBotState>;
	};
	feishu: {
		getState(): Promise<FeishuConnectionState>;
		save(credentials: FeishuCredentials): Promise<FeishuConnectionState>;
		retry(): Promise<FeishuConnectionState>;
		pair(): Promise<FeishuConnectionState>;
		setTools(enabled: boolean): Promise<FeishuConnectionState>;
		disconnect(): Promise<FeishuConnectionState>;
	};
	identity: {
		getState(): Promise<IdentityState>;
		initialize(legacy: IdentityText): Promise<IdentityState>;
		update(patch: Partial<IdentityText>): Promise<IdentityState>;
		pickAvatar(): Promise<IdentityState | null>;
		resetAvatar(): Promise<IdentityState>;
		onChange(listener: (state: IdentityState) => void): () => void;
	};
	schedules: { getState(): Promise<ScheduledTask[]>; update(id: string, enabled: boolean | null): Promise<ScheduledTask[]> };
	notifications: {
		getState(): Promise<NotificationSettings>;
		update(value: NotificationSettings): Promise<NotificationSettings>;
		takeTarget(): Promise<NotificationTarget | null>;
		onClick(listener: () => void): () => void;
	};
	terminal: {
		create(id: string, size: TerminalSize, taskId?: string): Promise<TerminalState>;
		write(id: string, data: string): Promise<void>;
		resize(id: string, size: TerminalSize): Promise<void>;
		ack(id: string, seq: number): Promise<void>;
		close(id: string): Promise<void>;
		openLink(url: string): Promise<void>;
		onEvent(listener: (event: TerminalEvent) => void): () => void;
	};
	browser: {
		create(id: string, url?: string): Promise<BrowserState>;
		navigate(id: string, url: string): Promise<BrowserState>;
		action(id: string, action: BrowserAction): Promise<BrowserState>;
		layout(layout: BrowserLayout): Promise<void>;
		close(id: string): Promise<void>;
		onEvent(listener: (event: BrowserEvent) => void): () => void;
	};
	services: { getState(): Promise<ServicesState>; stop(id: string): Promise<ServicesState>; onChange(listener: (state: ServicesState) => void): () => void };
	coach: { getState(): Promise<CoachSettings>; update(patch: Partial<CoachSettings>): Promise<CoachSettings> };
	feed: {
		getState(): Promise<FeedState>;
		/** 手动生成一轮；无数据源时跳过并在报告 errors 里说明。 */
		run(): Promise<FeedRunReportView>;
		react(unitId: string, kind: FeedReaction): Promise<FeedState>;
		/** 墓碑删除：删了不回生。 */
		delete(unitId: string): Promise<FeedState>;
		/** 保存新 brief（版本+1），并在有数据源时顺带触发一轮生成。 */
		updateBrief(text: string): Promise<FeedState>;
	};
	userSeen(): Promise<void>;
	memory: { getState(): Promise<MemoryState>; open(file?: MemoryFileKey): Promise<void> };
	gates: { decide(id: string, decision: "allow" | "deny"): Promise<TaskBoard> };
	mcp: {
		saveServer(name: string, json: string, originalName?: string, revision?: string): Promise<McpConfigurationState>;
		getState(): Promise<McpConfigurationState>;
		save(json: string, revision?: string): Promise<McpConfigurationState>;
		update(name: string, enabled: boolean | null): Promise<McpConfigurationState>;
		setTier(name: string, tier: McpRiskTier): Promise<McpConfigurationState>;
		setExposure(name: string, exposure: McpExposure | null, tool?: string): Promise<McpConfigurationState>;
	};
	trust: {
		getState(): Promise<ProjectTrustState>;
		set(path: string, trusted: boolean): Promise<ProjectTrustState>;
	};
	skills: {
		getState(): Promise<SkillsState>;
		importDirectory(path: string): Promise<SkillsState>;
		setEnabled(path: string, enabled: boolean): Promise<SkillsState>;
	};
	getAppInfo(): Promise<AppInfo>;
	desktop: { getState(): Promise<DesktopSettings>; update(behavior: CloseBehavior): Promise<DesktopSettings>; setOpenAtLogin(enabled: boolean): Promise<DesktopSettings> };
	window: WindowApi;
	chat: ChatApi;
	tasks: TasksApi;
	toolProviders: { getState(): Promise<ToolProviderState>; save(update: ToolProviderUpdate): Promise<ToolProviderState> };
	models: ModelsApi;
	roleWorkers: RoleWorkersApi;
	workspace: {
		getState(): Promise<WorkspaceState>;
		update(patch: WorkspacePatch): Promise<WorkspaceState>;
		pickDirectory(): Promise<string | null>;
		onChange(listener: (state: WorkspaceState) => void): () => void;
	};
}
