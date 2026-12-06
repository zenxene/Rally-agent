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
import { readFileSync } from "node:fs";
import { businessHandlers } from "./business.ts";
import { cloudVault } from "./cloud/vault.ts";
import { failure, PublicError, readBody, reply } from "./cloud/http.ts";
import { Supervisor } from "./supervisor/index.ts";
import { ensureRallyDirs, resolveRallyPaths } from "./paths.ts";
import { IpcChannel, IpcEvent } from "../shared/ipc.ts";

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

const methods: Record<string, (...args: never[]) => unknown> = {
	...businessHandlers(paths, supervisor, emit),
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
