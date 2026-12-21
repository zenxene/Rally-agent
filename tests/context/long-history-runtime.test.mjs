import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureRallyDirs, resolveRallyPaths } from "../../src/main/paths.ts";
import { ResourceStore } from "../../src/main/resource-store.ts";
import { EventLog } from "../../src/main/supervisor/event-log.ts";
import { Supervisor } from "../../src/main/supervisor/index.ts";
import { chatEvidence, readRecord } from "../../src/main/supervisor/record-evidence.ts";
import { TaskSnapshot } from "../../src/main/supervisor/task-snapshot.ts";
import { TaskStore } from "../../src/main/supervisor/task-store.ts";

const exact = "旧要求的原文：只保留草稿，不投递。";
const toolText = "工具曾返回：" + "原始内容。".repeat(7000) + "完整尾码";
const segmentBytes = 80 * 1024;
const chatCount = 2200;

function sealDigests(file) {
	const dir = join(file, "..");
	const segments = readdirSync(dir).filter(name => /^events-\d{4,}\.jsonl$/.test(name)).sort();
	return segments.slice(0, -1).map(name => [name, createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")]);
}

test("production cold restore retains archived chat, attachments, task evidence and approval without reopening history", { timeout: 50_000 }, async () => {
	const home = mkdtempSync(join(tmpdir(), "rally-long-history-"));
	const paths = resolveRallyPaths(home);
	ensureRallyDirs(paths);
	const resources = new ResourceStore(join(paths.home, "resources"));
	const events = new EventLog(paths.eventsFile, segmentBytes);
	const cache = new TaskSnapshot(paths.snapshotFile, events);
	let supervisor;
	const bulkRead = EventLog.prototype.all;
	const scan = EventLog.prototype.scan;
	try {
		const blob = await resources.importBytes("old-device", "archive.txt", Buffer.from("既有附件"));
		const toolBlob = await resources.importBytes("worker", "tool-artifact.txt", Buffer.from("归档工具产物"));
		const id = randomUUID();
		events.append("chat_reset", { conversationId: id });
		events.append("chat_message", { n: 1, role: "user", text: exact, attachments: [blob], delivery: { status: "done" } });
		const originalRef = chatEvidence(events, "#1", true).ref;
		const taskStore = new TaskStore(events, paths.workspaceDir, () => {});
		const task = taskStore.create({ title: "既有审批记录", mode: "readonly", quotes: [
			{ messageId: "#1", text: exact, at: 1, kind: "user" },
		], cwd: paths.workspaceDir, scope: [], dependsOn: [], autoApprove: true }).task;
		const run = taskStore.startRun(task.id, "dispatch", "faux");
		const gate = {
			id: "G-7", runId: run.id, toolCallId: "closed-gate", tool: "fixture",
			action: "既有决定", scope: [], arguments: {}, cwd: task.cwd, requestedAt: 1, expiresAt: 2,
			decision: { value: "deny", by: "user", at: 2, basis: [], reason: "只留草稿" },
		};
		taskStore.recordGate(task.id, gate, "gate_decided");
		taskStore.recordTool(task.id, { id: "cold-tool", runId: run.id, name: "read", input: "fixture", output: "preview", startedAt: 1,
			endedAt: 2, status: "ok", attachments: [toolBlob], evidence: taskStore.captureToolEvidence({ content: [{ type: "text", text: toolText }] }) });
		taskStore.cancelRunning(task.id, "system");
		taskStore.archive(task.id, true);
		for (let i = 2; i <= chatCount; i++)
			events.append("chat_message", { n: i, role: "user", text: "无关已处理历史。" + "填".repeat(130) + i, delivery: { status: "done" } });
		assert.ok(cache.flush());
		const checkpoint = events.lastSeq();
		const cold = sealDigests(paths.eventsFile);
		assert.ok(cold.length >= 3);
		events.append("chat_message", { n: chatCount + 1, role: "user", text: "检查点后新增内容", delivery: { status: "done" } });
		cache.dispose(false);
		events.close();
		await resources.close();

		// This exercises the normal trusted checkpoint, not the explicit full replay fallback.
		// A hot cache cap alone would still let boot and recovery re-expand the archive.
		EventLog.prototype.all = () => assert.fail("trusted startup or exact readback expanded the entire history");
		EventLog.prototype.scan = function (options) {
			assert.ok(!options?.key?.includes(":resources"), "resource recovery decoded archived attachment bodies");
			return scan.call(this, options);
		};
		supervisor = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {}, eventSegmentBytes: segmentBytes });
		await supervisor.start();
		EventLog.prototype.scan = scan;
		assert.equal(supervisor.snapshot.loadedSeq, checkpoint);
		const state = supervisor.main.state();
		assert.equal(state.conversation.id, id);
		assert.ok(state.messages.length < chatCount / 2);
		assert.ok(state.messages.some(line => line.text === "检查点后新增内容"));
		const pageBehindHot = supervisor.main.historyPage({ before: state.historyBefore, conversationId: id });
		assert.ok(pageBehindHot.messages.length > 0);
		assert.ok(pageBehindHot.messages.every(line => Number(line.id.slice(1)) < state.historyBefore));
		assert.equal(supervisor.main.historyPage({ before: 2, conversationId: id }).messages[0].text, exact);
		assert.equal(supervisor.main.quote({ id: "#1" }).text, exact, "an old current-chat user ID is still quotable");
		assert.equal(readRecord(supervisor.events, supervisor.store, { ref: originalRef }).text, exact);
		assert.deepEqual(supervisor.store.get(task.id).gates[0].decision, gate.decision);
		const first = readRecord(supervisor.events, supervisor.store, { taskId: task.id, toolCallId: "cold-tool" });
		assert.equal(first.status, "ok");
		let page = first, result = first.text;
		while (page.nextCursor) {
			page = readRecord(supervisor.events, supervisor.store, { ref: first.ref, cursor: page.nextCursor });
			assert.equal(page.status, "ok");
			result += page.text;
		}
		assert.equal(result, toolText);
		await supervisor.resources.sweep(Date.now() + 25 * 3600000);
		assert.equal(readFileSync(supervisor.resources.path(blob.id, "another-user-device"), "utf8"), "既有附件");
		assert.equal(readFileSync(supervisor.resources.path(toolBlob.id, "another-user-device"), "utf8"), "归档工具产物");
		assert.deepEqual(sealDigests(paths.eventsFile).slice(0, cold.length), cold, "archive seal doesn't edit any original bytes");
	} finally {
		EventLog.prototype.all = bulkRead;
		EventLog.prototype.scan = scan;
		await supervisor?.dispose();
		await resources.close();
		cache.dispose(false);
		events.close();
		rmSync(home, { recursive: true, force: true });
	}
});
