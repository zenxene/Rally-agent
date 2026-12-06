// Rally's on-disk layout (docs/superagent/04 section 1). Pure path math; ensureRallyDirs creates them.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { RallyPaths } from "../shared/ipc.ts";

/** Resolve all Rally paths under the given home directory. */
export function resolveRallyPaths(home = homedir()): RallyPaths {
	const rallyHome = join(home, ".rally");
	const agentDir = join(rallyHome, "agent");
	const sessionsDir = join(agentDir, "sessions");
	const stateDir = join(rallyHome, "state");
	return {
		home: rallyHome,
		agentDir,
		mainCwd: join(agentDir, "main"),
		sessionsDir,
		sessionsMainDir: join(sessionsDir, "main"),
		sessionsTasksDir: join(sessionsDir, "tasks"),
		modelsFile: join(agentDir, "rally-models.json"),
		stateDir,
		eventsFile: join(stateDir, "events-0001.jsonl"),
		snapshotFile: join(stateDir, "snapshot.json"),
		auditFile: join(stateDir, "audit.jsonl"),
		jobsDir: join(stateDir, "jobs"),
		memoryDir: join(rallyHome, "memory"),
		workspaceDir: join(home, "rally"),
	};
}

/**
 * Finder-launched macOS apps inherit launchd's minimal PATH, without Homebrew
 * or user-local tools. Add the standard locations (both Homebrew prefixes, so
 * Intel and Apple Silicon behave the same) without disturbing existing order.
 */
export function augmentedPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string {
	const current = env.PATH ?? "";
	if (platform !== "darwin") return current;
	const entries = current.split(delimiter).filter(Boolean);
	const additions = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin", join(home, ".local", "bin")]
		.filter(path => !entries.includes(path));
	return [...additions, ...entries].join(delimiter);
}

/** Create the directories Rally writes into. The default workspace is created lazily by tasks. */
export function ensureRallyDirs(paths: RallyPaths): void {
	for (const dir of [
		paths.agentDir,
		paths.mainCwd,
		paths.sessionsDir,
		paths.sessionsMainDir,
		paths.sessionsTasksDir,
		paths.stateDir,
		paths.jobsDir,
		paths.memoryDir,
	]) {
		mkdirSync(dir, { recursive: true });
	}
}
