// Local sidecar entry for the native (Swift) shell.
//
// The Swift app spawns this process with a bundled Node runtime, writes one
// JSON line to stdin ({ token, vaultKey }), and reads one JSON handshake line
// from stdout ({ rallySidecar, port, pid }). RPC and events then use the same
// HTTP shapes as the cloud runtime, bound to loopback only and gated by the
// per-launch token. Closing stdin or SIGTERM shuts the supervisor down.

import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { businessHandlers } from "./business.ts";
import { defaultTerminalShellLabel, TerminalSession } from "./terminal-session.ts";
import { terminalSize, type TerminalSize, type TerminalState } from "../shared/terminal.ts";
import { cloudVault } from "./cloud/vault.ts";
import { failure, PublicError, readBody, reply } from "./cloud/http.ts";
import { Supervisor } from "./supervisor/index.ts";
import { ensureRallyDirs, resolveRallyPaths } from "./paths.ts";
import { IpcChannel, IpcEvent } from "../shared/ipc.ts";
import type { UploadRequest } from "../shared/resources.ts";

interface LaunchConfig {
	token: string;
	vaultKey: string; // base64url, 32 bytes; held by the shell in the Keychain
}

async function readLaunchConfig(): Promise<LaunchConfig> {
	if (process.env.RALLY_SIDECAR_TOKEN && process.env.RALLY_SIDECAR_VAULT_KEY) {
		return { token: process.env.RALLY_SIDECAR_TOKEN, vaultKey: process.env.RALLY_SIDECAR_VAULT_KEY };
	}
	const line = await new Promise<string>((resolve, reject) => {
		let buffer = "";
		const timer = setTimeout(() => reject(new Error("sidecar launch config timeout")), 15000);
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk: string) => {
			buffer += chunk;
			const end = buffer.indexOf("\n");
			if (end >= 0) {
				clearTimeout(timer);
				resolve(buffer.slice(0, end));
			}
		});
		process.stdin.once("end", () => {
			clearTimeout(timer);
			reject(new Error("sidecar launch config missing"));
		});
	});
	const value = JSON.parse(line) as Partial<LaunchConfig>;
	if (typeof value.token !== "string" || value.token.length < 16) throw new Error("sidecar token invalid");
	if (typeof value.vaultKey !== "string") throw new Error("sidecar vault key missing");
	return { token: value.token, vaultKey: value.vaultKey };
}

const config = await readLaunchConfig();
const paths = resolveRallyPaths();
process.env.RALLY_CODING_AGENT_DIR = paths.agentDir;
const here = dirname(fileURLToPath(import.meta.url));
process.env.RALLY_BUILTIN_SKILLS_DIR ??= join(here, "../../../skills");
process.env.RALLY_EXTERNAL_AGENTS_DIR ??= join(here, "../../../external-agents");

const epoch = randomUUID();
let seq = 0;
let bytes = 0;
const updates: { seq: number; channel: string; data: unknown; bytes: number }[] = [];
const eventWaiters = new Set<() => void>();
function emit(channel: string, data: unknown) {
	const item = { seq: ++seq, channel, data, bytes: Buffer.byteLength(JSON.stringify(data)) };
	updates.push(item);
	bytes += item.bytes;
	while (updates.length > 256 || bytes > 8 * 1024 * 1024) bytes -= updates.shift()!.bytes;
	for (const wake of [...eventWaiters]) wake();
}

const supervisor = new Supervisor(paths, {
	credentialVault: cloudVault(Buffer.from(config.vaultKey, "base64url")),
	emitChat: (e) => emit(IpcEvent.chat, e),
	emitTask: (e) => emit(IpcEvent.task, e),
	emitWorkspace: (e) => emit(IpcEvent.workspace, e),
	emitServices: (e) => emit(IpcEvent.services, e),
});
ensureRallyDirs(paths);

const version = (() => {
	try {
		return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version as string;
	} catch {
		return "0.0.0";
	}
})();

// Terminal sessions for the native shell. Electron keeps these in
// TerminalManager bound to a BrowserWindow (src/main/terminal.ts), which
// the sidecar cannot reuse; this is the same validation and event shape
// over the shared TerminalSession (node-pty host process), with the one
// local client as the only owner. Data chunks are coalesced briefly:
// the shared event buffer above is bounded (256 entries), and raw PTY
// output would otherwise evict chat/task events. The coalesced chunk
// carries the latest host seq, so one terminal:ack covers all of it.
interface TerminalEntry {
	state: TerminalState;
	session?: TerminalSession;
	starting?: Promise<TerminalState>;
	closing?: Promise<void>;
	buffer: string;
	bufferSeq: number;
	flushTimer?: NodeJS.Timeout;
}
const terminals = new Map<string, TerminalEntry>();

function terminalId(id: unknown): string {
	if (typeof id !== "string" || !/^[\w-]{1,100}$/.test(id)) throw new Error("TERMINAL_ID_INVALID");
	return id;
}
function publishTerminal(entry: TerminalEntry) {
	emit(IpcEvent.terminal, { type: "state", state: { ...entry.state } });
}
function flushTerminal(entry: TerminalEntry) {
	if (entry.flushTimer) clearTimeout(entry.flushTimer);
	entry.flushTimer = undefined;
	if (!entry.buffer) return;
	const data = entry.buffer;
	entry.buffer = "";
	emit(IpcEvent.terminal, { type: "data", id: entry.state.id, seq: entry.bufferSeq, data });
}
function requireTerminal(id: unknown): TerminalEntry {
	const entry = terminals.get(terminalId(id));
	if (!entry || entry.closing) throw new Error("TERMINAL_NOT_FOUND");
	return entry;
}
async function closeTerminal(entry: TerminalEntry): Promise<void> {
	entry.closing ??= (async () => {
		if (entry.flushTimer) clearTimeout(entry.flushTimer);
		entry.buffer = "";
		await entry.starting?.catch(() => {});
		await entry.session?.close();
	})();
	await entry.closing;
}
const terminalHandlers = {
	[IpcChannel.terminalCreate]: (id: unknown, size: TerminalSize, taskId?: unknown) => {
		terminalId(id);
		terminalSize(size);
		const existing = terminals.get(id as string);
		if (existing) return existing.starting!.then(() => ({ ...existing.state }));
		if (terminals.size >= 16) throw new Error("TERMINAL_LIMIT: 最多打开 16 个终端");
		if (taskId !== undefined && (typeof taskId !== "string" || !/^T-\d+$/.test(taskId))) {
			throw new Error("TERMINAL_TASK_INVALID");
		}
		const task = typeof taskId === "string" ? supervisor.store.get(taskId) : undefined;
		if (typeof taskId === "string" && !task) throw new Error("TERMINAL_TASK_NOT_FOUND");
		const cwd = realpathSync(task ? task.cwd : supervisor.workspace.base());
		if (!statSync(cwd).isDirectory()) throw new Error("TERMINAL_CWD_INVALID");
		const entry: TerminalEntry = {
			state: { id: id as string, cwd, shell: defaultTerminalShellLabel(), status: "starting" },
			buffer: "",
			bufferSeq: 0,
		};
		terminals.set(entry.state.id, entry);
		entry.starting = Promise.resolve().then(async () => {
			if (entry.closing) throw new Error("TERMINAL_CLOSED");
			const session = entry.session = new TerminalSession({ cwd, size }, (message) => {
				if (entry.closing) return;
				if (message.type === "data") {
					entry.buffer += message.data;
					entry.bufferSeq = message.seq;
					if (entry.buffer.length >= 16384) flushTerminal(entry);
					else entry.flushTimer ??= setTimeout(() => flushTerminal(entry), 50);
				} else if (message.type === "ready") {
					entry.state.status = "running";
					publishTerminal(entry);
				} else {
					flushTerminal(entry);
					entry.state.status = message.type === "exit" ? "exited" : "error";
					if (message.type === "exit") entry.state.exitCode = message.exitCode;
					else entry.state.error = message.error;
					publishTerminal(entry);
					void session.close().catch((error) => {
						entry.state.error = String(error);
						publishTerminal(entry);
					});
				}
			});
			entry.state.shell = session.label;
			try {
				await session.start();
			} catch (error) {
				entry.state.status = "error";
				entry.state.error = String(error);
				publishTerminal(entry);
			}
			return { ...entry.state };
		});
		return entry.starting;
	},
	[IpcChannel.terminalWrite]: (id: unknown, data: unknown) => {
		const entry = requireTerminal(id);
		if (typeof data !== "string" || data.length > 65536) throw new Error("TERMINAL_INPUT_INVALID");
		if (entry.state.status !== "running") throw new Error("TERMINAL_NOT_RUNNING");
		entry.session!.write(data);
	},
	[IpcChannel.terminalResize]: (id: unknown, size: TerminalSize) => {
		const entry = requireTerminal(id);
		terminalSize(size);
		if (entry.state.status === "running") entry.session!.resize(size);
	},
	[IpcChannel.terminalAck]: (id: unknown, seq: unknown) => {
		if (!Number.isSafeInteger(seq) || (seq as number) < 1) throw new Error("TERMINAL_ACK_INVALID");
		requireTerminal(id).session?.ack(seq as number);
	},
	[IpcChannel.terminalClose]: async (id: unknown) => {
		const entry = terminals.get(terminalId(id));
		if (!entry) return;
		try {
			await closeTerminal(entry);
			terminals.delete(entry.state.id);
		} catch (error) {
			entry.closing = undefined;
			entry.state.status = "error";
			entry.state.error = `终端关闭失败，可重试关闭：${String(error)}`;
			publishTerminal(entry);
			throw error;
		}
	},
};

// History conversations, read-only. The runtime owns one live main
// conversation; past ones exist only as retained history split by
// chat_reset events, so this derives summaries from those boundaries
// plus MainAgent.history(). A silent Router handoff (upstream 0.6)
// replaces the Router inside the same logical conversation and writes
// no chat_reset, so it correctly does not split a segment here.
function listSessions() {
	const resets = supervisor.events.ofKind("chat_reset");
	const current = supervisor.main.state().conversation;
	const lines = supervisor.main.history(0, Date.now()).filter(
		(line) => line.delivery?.status !== "queued" && line.delivery?.status !== "cancelled",
	);
	interface Segment { id: string; startedAt: number; lines: typeof lines }
	const segments: Segment[] = [{ id: "legacy", startedAt: 0, lines: [] }];
	for (const reset of resets) {
		const id = reset.data.conversationId;
		segments.push({
			id: typeof id === "string" && /^[0-9a-f-]{36}$/.test(id) ? id : `reset-${reset.seq}`,
			startedAt: reset.at,
			lines: [],
		});
	}
	for (const line of lines) {
		let segment = segments[0];
		for (const candidate of segments) if (line.at >= candidate.startedAt) segment = candidate;
		segment.lines.push(line);
	}
	return segments
		.map((segment, index) => {
			const firstUser = segment.lines.find((line) => line.role === "user" && line.text.trim());
			const title = (firstUser?.text ?? segment.lines[0]?.text ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
			const isCurrent = current ? segment.id === current.id : index === segments.length - 1;
			return {
				id: segment.id === "legacy" && isCurrent && current ? current.id : segment.id,
				title: title || "空会话",
				startedAt: segment.startedAt || segment.lines[0]?.at || 0,
				updatedAt: segment.lines.at(-1)?.at ?? segment.startedAt,
				messageCount: segment.lines.length,
				isCurrent,
			};
		})
		.filter((session) => session.messageCount > 0 || session.isCurrent)
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.slice(0, 100);
}

// Resource uploads for the native shell. Same owner ("desktop") and
// store as Electron's ipc.ts handlers, so chat:send attachment IDs
// resolve under the default actor. The one transport difference:
// Electron IPC carries Uint8Array, JSON RPC cannot, so append takes a
// base64 string. Chunks are capped at 512 KiB decoded because the RPC
// body limit is 1 MiB (cloud/http.ts readBody); the store's own chunk
// limit stays 1 MiB for the Electron/cloud paths.
const resourceHandlers = {
	[IpcChannel.resourceBegin]: (input: UploadRequest) => supervisor.resources.begin("desktop", input),
	[IpcChannel.resourceStatus]: (id: string) => supervisor.resources.status("desktop", id),
	[IpcChannel.resourceAppend]: (id: string, offset: number, base64: string) => {
		if (typeof base64 !== "string") throw new Error("RESOURCE_CHUNK_INVALID: 分块须为 base64 字符串");
		const bytes = Buffer.from(base64, "base64");
		if (bytes.byteLength > 512 * 1024) throw new Error("RESOURCE_CHUNK_TOO_LARGE: sidecar 分块不能超过 512 KiB");
		return supervisor.resources.append("desktop", id, offset, bytes);
	},
	[IpcChannel.resourceComplete]: (id: string) => supervisor.resources.complete("desktop", id),
	[IpcChannel.resourceCancel]: (id: string) => supervisor.resources.cancel("desktop", id),
};

const methods: Record<string, (...args: never[]) => unknown> = {
	...businessHandlers(paths, supervisor, emit),
	...terminalHandlers,
	...resourceHandlers,
	// Sidecar-only (not in IpcChannel): the native shell's history list.
	"sessions:list": () => listSessions(),
	[IpcChannel.identityPickAvatar]: (value: string) => {
		const state = supervisor.identity.setAvatar(value);
		emit(IpcEvent.identity, state);
		return state;
	},
	[IpcChannel.appInfo]: () => ({
		name: "Rally",
		version,
		platform: process.platform,
		arch: process.arch,
		paths,
		versions: { node: process.version, chrome: "", electron: "" },
	}),
};

function authorized(header: string | undefined): boolean {
	const expected = Buffer.from(`Bearer ${config.token}`);
	const actual = Buffer.from(header ?? "");
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

let stopping = false;
const pending = new Set<Promise<unknown>>();
const server = createServer(async (req, res) => {
	try {
		if (stopping) throw new PublicError("服务正在停止", 503);
		if (!authorized(req.headers.authorization)) throw new PublicError("未授权", 401);
		if (req.method === "GET" && req.url === "/healthz") {
			reply(res, 200, { ok: true, epoch, seq });
			return;
		}
		if (req.method !== "POST" || !["/v1/rpc", "/v1/events"].includes(req.url ?? "")) {
			throw new PublicError("接口不存在", 404);
		}
		const body = await readBody(req);
		if (req.url === "/v1/events") {
			const waitMs = typeof body.waitMs === "number" && Number.isFinite(body.waitMs)
				? Math.min(25000, Math.max(0, body.waitMs)) : 0;
			if (waitMs > 0 && body.epoch === epoch && body.seq === seq) {
				await new Promise<void>((resolve) => {
					const wake = () => {
						clearTimeout(timeout);
						eventWaiters.delete(wake);
						res.off("close", wake);
						resolve();
					};
					const timeout = setTimeout(wake, waitMs);
					eventWaiters.add(wake);
					res.once("close", wake);
					if (res.destroyed) wake();
				});
			}
			if (res.destroyed) return;
			const cursor = seq;
			let events = updates.filter((e) => e.seq > Number(body.seq)).map(({ bytes: _bytes, ...event }) => event);
			if (
				body.epoch !== epoch ||
				!Number.isSafeInteger(body.seq) ||
				Number(body.seq) > seq ||
				Number(body.seq) < seq - updates.length
			) {
				events = [
					{ seq: cursor, channel: IpcEvent.chat, data: { type: "snapshot", state: supervisor.main.state() } },
					{ seq: cursor, channel: IpcEvent.task, data: { type: "snapshot", board: supervisor.board(true) } },
					{ seq: cursor, channel: IpcEvent.workspace, data: supervisor.workspace.state() },
					{ seq: cursor, channel: IpcEvent.identity, data: supervisor.identity.state() },
					{ seq: cursor, channel: IpcEvent.services, data: supervisor.services.state() },
				];
			}
			reply(res, 200, { epoch, seq: cursor, events, waitMs });
			return;
		}
		if (
			typeof body.channel !== "string" ||
			!Object.hasOwn(methods, body.channel) ||
			!Array.isArray(body.args) ||
			body.args.length > 5
		) {
			throw new PublicError("不支持此操作");
		}
		const call = Promise.resolve().then(() =>
			Reflect.apply(methods[body.channel as string], undefined, body.args as unknown[]),
		);
		pending.add(call);
		try {
			reply(res, 200, await call);
		} finally {
			pending.delete(call);
		}
	} catch (error) {
		failure(res, error);
	}
});
server.requestTimeout = 300000;

async function stop() {
	if (stopping) return;
	stopping = true;
	server.close();
	server.closeAllConnections();
	try {
		await Promise.allSettled([...terminals.values()].map((entry) => closeTerminal(entry)));
		terminals.clear();
		await supervisor.dispose(Promise.allSettled([...pending]).then(() => {}));
	} catch {
		process.exitCode = 1;
		console.error("Rally sidecar shutdown failed");
	} finally {
		server.closeAllConnections();
	}
}
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
process.stdin.once("end", () => void stop());

try {
	await supervisor.start();
	if (!stopping) {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve());
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("sidecar listen failed");
		process.stdout.write(`${JSON.stringify({ rallySidecar: 1, port: address.port, pid: process.pid })}\n`);
	}
} catch (error) {
	console.error("Rally sidecar startup failed", error);
	process.exitCode = 1;
	await stop();
}
