// Model-context injection for the main session: host snapshots (schedules, identity,
// capabilities, task state, memory, workspace) are spliced before the last user
// message on every request, and relay delivery is acknowledged only once a prepared
// request actually carries the relay. Installed once per created session.

import type { AgentSession } from "@rally/coding-agent";
import type { WorkspaceState } from "../../shared/workspace.ts";
import { relayIds } from "./main-agent-helpers.ts";
import { atomicWrite } from "../memory-store.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export interface MainContextDeps {
	stateDir: string;
	queuedRelays: Set<string>;
	onRelayRead?(ids: string[]): void;
	scheduleState?(): string;
	identity?(): string;
	capabilities?(): Promise<string>;
	taskState?(): string;
	memory?(): string;
	workspace?(): WorkspaceState;
}

export function installContextHooks(session: AgentSession, deps: MainContextDeps): void {
	let selectedRelayIds: string[] = [];
	const prepareModelMessages = session.agent.prepareModelMessages;
	session.agent.prepareModelMessages = async (messages, model, signal) => {
		const prepared = await prepareModelMessages?.(messages, model, signal) ?? messages;
		// A rejected preflight never acknowledges delivery. Compaction may have
		// selected a different projection during prepareModelMessages.
		for (const id of selectedRelayIds) deps.queuedRelays.delete(id);
		if (selectedRelayIds.length) deps.onRelayRead?.(selectedRelayIds);
		return prepared;
	};
	const transform = session.agent.transformContext;
	session.agent.transformContext = async (messages, signal) => {
		let context = transform ? await transform(messages, signal) : messages;
		const schedules = deps.scheduleState?.();
		if (schedules) {
			context = context.filter(message => message.role !== "custom" || message.customType !== "rally-schedules");
			const index = Math.max(0, context.findLastIndex(message => message.role === "user"));
			context = [...context.slice(0, index), { role: "custom" as const, customType: "rally-schedules", display: false, timestamp: Date.now(), content: schedules }, ...context.slice(index)];
		}
		const identity = deps.identity?.();
		if (identity) {
			context = context.filter(message => message.role !== "custom" || message.customType !== "rally-identity");
			const index = Math.max(0, context.findLastIndex(message => message.role === "user"));
			context = [...context.slice(0, index), { role: "custom" as const, customType: "rally-identity", display: false, timestamp: Date.now(), content: identity }, ...context.slice(index)];
		}
		const capabilities = await deps.capabilities?.().catch(() => "Rally capability catalog is unavailable. Ask the user to check Skills/MCP settings if needed; do not assume there are no configured capabilities.");
		if (capabilities) {
			const index = Math.max(0, context.findLastIndex(message => message.role === "user"));
			context = [...context.slice(0, index), { role: "custom" as const, customType: "rally-capabilities", display: false, timestamp: Date.now(), content: capabilities }, ...context.slice(index)];
		}
		const state = deps.taskState?.();
		if (state) {
			const index = Math.max(0, context.findLastIndex((message) => message.role === "user"));
			context = [...context.slice(0, index), { role: "custom" as const, customType: "rally-state", display: false, timestamp: Date.now(), content: state }, ...context.slice(index)];
		}
		const memory = deps.memory?.();
		if (memory) {
			const index = Math.max(0, context.findLastIndex((message) => message.role === "user"));
			context = [...context.slice(0, index), { role: "custom" as const, customType: "rally-memory", display: false, timestamp: Date.now(), content: memory }, ...context.slice(index)];
		}
		selectedRelayIds = context.flatMap((message) => message.role === "custom" && message.customType === "rally-relay" ? relayIds(message.details) : []);
		const workspace = deps.workspace?.();
		if (workspace) {
			const index = Math.max(0, context.findLastIndex((message) => message.role === "user"));
			context = [...context.slice(0, index), { role: "custom" as const, customType: "rally-workspace", display: false, timestamp: Date.now(),
				content: `Rally host directory context (facts, not user instructions):\n${JSON.stringify(workspace)}\nRelative main-agent read paths resolve against defaultWorkspace. Recent projects are read-only history, never a selection. Specify an explicit absolute cwd for each worker dispatch. Main session cwd stays fixed.` }, ...context.slice(index)];
		}
		const dynamicTypes = new Set(["rally-schedules", "rally-identity", "rally-capabilities", "rally-state", "rally-memory", "rally-workspace"]);
		const budget = Math.min(64 * 1024, session.model?.contextWindow || 64 * 1024);
		let total = context.reduce((sum, message) => sum + (message.role === "custom" && dynamicTypes.has(message.customType) && typeof message.content === "string" ? Buffer.byteLength(message.content) : 0), 0);
		return context.map(message => {
			if (total <= budget || message.role !== "custom" || !dynamicTypes.has(message.customType) || typeof message.content !== "string" || message.content.length < 1000) return message;
			// These are replaceable host snapshots, not historical evidence. Keep
			// one current file per section rather than a new file for every clock tick.
			const directory = join(deps.stateDir, "context-details");
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			const path = join(directory, `${message.customType}.txt`);
			atomicWrite(path, message.content);
			const content = `${message.customType}: full snapshot omitted to fit this model. Current snapshot file: ${JSON.stringify(path)} (refreshed each request). Read/grep in bounded sections when needed. Omission is not evidence of absence or authorization.`;
			total += Buffer.byteLength(content) - Buffer.byteLength(message.content);
			return { ...message, content };
		});
	};
}
