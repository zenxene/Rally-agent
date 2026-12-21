import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventLog } from "../../src/main/supervisor/event-log.ts";
import { TaskStore } from "../../src/main/supervisor/task-store.ts";

test("task pages preserve first-seen order/latest value, cold receipts and attachments without loading the whole transcript", () => {
	const dir = mkdtempSync(join(tmpdir(), "rally-task-pages-")), file = join(dir, "events-0001.jsonl");
	let log = new EventLog(file, 4096);
	try {
		let store = new TaskStore(log, dir, () => {});
		const task = store.create({title: "pages", cwd: dir, mode: "readonly", quotes: [], scope: [], dependsOn: [], autoApprove: false}).task;
		const ref = {id: "cold-attachment", name: "test.txt", mime: "text/plain", size: 3};
		const call = n => ({id: "call-" + n, name: "read", input: "input", output: "old", startedAt: n, runId: "r", status: "ok"});
		const msg = n => ({id: "r:assistant:" + n, runId: "r", at: n, text: "message-" + n, streaming: false, blocks: [{type:"tool",toolCallId:"call-" + n}]});
		for (let i = 1; i <= 72; i++) {
			store.recordTool(task.id, {...call(i), ...(i === 1 ? {attachments: [ref]} : {})});
			store.recordAssistant(task.id, msg(i), true);
			store.recordAccess(task.id, {toolCallId: "r:" + i, runId: "r", tool: "read", at: i, kind:"fs_read", target:"file-" + i});
		}
		// Completing an item out of order must not move it, drop its latest attachment or create a duplicate.
		store.recordTool(task.id, {...call(1), output: "late final", attachments: [ref]});
		store.recordAssistant(task.id, {...msg(1), text: "late final"}, true);
		log.close(); log = new EventLog(file, 4096);
		store = new TaskStore(log, dir, () => {});
		const recovered = store.get(task.id);
		const newest = store.view(recovered), middle = store.view(recovered, undefined, newest.olderMessagesBefore);
		const oldest = store.view(recovered, undefined, middle.olderMessagesBefore);
		assert.equal(newest.assistantMessages.length, 32); assert.equal(newest.toolCalls.length, 20);
		assert.equal(oldest.olderMessagesBefore, undefined);
		assert.deepEqual([...oldest.assistantMessages, ...middle.assistantMessages, ...newest.assistantMessages].map(m => m.id),
			Array.from({length: 72}, (_, i) => msg(i + 1).id));
		assert.equal(oldest.assistantMessages[0].text, "late final");
		assert.equal(oldest.assistantMessages[0].toolCalls[0].output, "late final");
		assert.deepEqual(oldest.assistantMessages[0].attachments, [ref]);
		assert.deepEqual(store.attachedTools(task.id).map(c => c.id), ["call-1"]);
		const scan = log.scan;
		log.scan = () => assert.fail("owner rebuild should read compact attachment IDs, not raw tool bodies");
		try { assert.deepEqual(store.attachedToolRefIds(task.id), [ref.id]); } finally { log.scan = scan; }
		assert.equal(store.lastMessageSequence(task.id, "r"), 72);
		assert.deepEqual(store.toolPage(task.id, 70, 2).items.map(c => c.id), ["call-2","call-1"]);
		const before = log.lastSeq();
		store.recordAccess(task.id, {toolCallId: "r:1", runId: "r", tool: "read", at: 800, kind:"fs_read", target:"file-1"});
		assert.equal(log.lastSeq(), before, "dedup survives hot eviction and restart");
		const access = store.accessPage(task.id, 64, 3);
		assert.equal(access.total, 72); assert.equal(access.nextOffset, 67);
		assert.deepEqual(access.items.map(a => a.target), ["file-65","file-66","file-67"]);
	} finally { log.close(); rmSync(dir, {recursive: true, force: true}); }
});
