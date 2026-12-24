import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ensureRallyDirs, resolveRallyPaths } from "../src/main/paths.ts";
import { EventLog } from "../src/main/supervisor/event-log.ts";
import { MainAgent } from "../src/main/supervisor/main-agent.ts";

const source = { platform: "qq", appId: "fixture", chatId: "fixture-owner", messageId: "fixture-request" };
const saved = "reply already generated";
const connectorRecord = home => join(home, "fake-platform-receipts");
const row = (reply, n = 1, status = "done") => ({ n, role: "user", text: "original request", source, delivery: { status, ...(reply ? { reply } : {}) } });

async function child(mode, home) {
	const paths = resolveRallyPaths(home);
	ensureRallyDirs(paths);
	const events = new EventLog(paths.eventsFile);
	if (mode === "accept-without-ack") {
		events.append("chat_message", row({ status: "pending", text: saved }));
		events.append("chat_message", row({ status: "failed", text: saved }, 2));
		events.append("chat_message", row(undefined, 3, "processing"));
	}
	const main = new MainAgent(paths, events, () => {}, {
		// No model or real network: generating a turn in this fixture would be a bug.
		models: {},
		canReply: () => true,
		reply: async (destination, text) => {
			assert.deepEqual(destination, source);
			assert.equal(text, saved);
			assert.equal(events.ofKind("chat_message").at(-1).data.delivery.reply.status, "sending");
			appendFileSync(connectorRecord(home), text + "\n");
			if (mode === "accept-without-ack") {
				process.send("fake-platform-accepted");
				await new Promise(() => {});
			}
		},
	});
	main.available();
	if (mode === "accept-without-ack") {
		// IPC by itself need not keep Node alive; parent must actually terminate this process.
		setInterval(() => {}, 60_000);
		return;
	}
	try {
		if (mode === "resume") {
			assert.deepEqual(main.state().messages.map(m => [m.delivery.status, m.delivery.reply?.status]),
				[["done", "unknown"], ["done", "unknown"], ["interrupted", undefined]]);
			await assert.rejects(main.updateInbox({ action: "retry", id: "#1" }), /核对原聊天/);
			await assert.rejects(main.updateInbox({ action: "retry", id: "#2" }), /核对原聊天/);
			await assert.rejects(main.updateInbox({ action: "retry", id: "#3" }), /不会重跑/);
			await main.updateInbox({ action: "cancel", id: "#3" });
			assert.equal(main.state().messages[0].delivery.reply.text, saved);
			assert.equal(main.state().messages[2].delivery.status, "cancelled");
			assert.equal(readFileSync(connectorRecord(home), "utf8"), saved + "\n");
		}
	} finally { await main.dispose(); }
	process.send("checked", () => process.disconnect());
}

if (process.argv[2] === "child") await child(process.argv[3], process.argv[4]);
else test("an IM reply accepted before SIGKILL is never resent, and interrupted work is never rerun", { timeout: 25_000 }, async () => {
	const home = mkdtempSync(join(tmpdir(), "rally-im-process-"));
	const children = [];
	const run = mode => {
		const proc = fork(fileURLToPath(import.meta.url), ["child", mode, home], { execArgv: ["--conditions=source"] });
		children.push(proc);
		const exit = once(proc, "exit");
		const message = Promise.race([once(proc, "message").then(([signal]) => signal), exit.then(([code]) => assert.fail(`child ${mode} exited before checkpoint: ${code}`))]);
		return { proc, message, exit };
	};
	try {
		const first = run("accept-without-ack");
		assert.equal(await first.message, "fake-platform-accepted");
		first.proc.kill("SIGKILL");
		assert.equal((await first.exit)[1], "SIGKILL");
		const second = run("resume");
		assert.equal(await second.message, "checked");
		assert.equal((await second.exit)[0], 0);
		const log = readFileSync(resolveRallyPaths(home).eventsFile, "utf8");
		assert.equal(log.split("\n").filter(line => line.includes('"status":"sending"')).length, 1);
	} finally {
		await Promise.all(children.map(async child => {
			if (child.exitCode === null && child.signalCode === null) {
				const exited = once(child, "exit");
				child.kill("SIGKILL");
				await exited;
			}
		}));
		rmSync(home, { recursive: true, force: true });
	}
});
