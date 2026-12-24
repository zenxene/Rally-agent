import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../../src/main/supervisor/event-log.ts";
import { TaskStore } from "../../src/main/supervisor/task-store.ts";
import { createRecordReadTool, chatEvidence, protectedSnapshot } from "../../src/main/supervisor/record-evidence.ts";
import { toolOutput } from "../../src/shared/tools.ts";

test("real record_read pages exact authorized source across EventLog segment rotation and restart", async () => {
	const home = mkdtempSync(join(tmpdir(), "rally-raw-records-"));
	const file = join(home, "events-0001.jsonl");
	const secretMarker = "this seeded event is withdrawn";
	try {
		const events = new EventLog(file, 4000);
		const tasks = new TaskStore(events, home, () => {});
		events.append("chat_message", {n: 1, role: "user", text:"发群", delivery:{status:"done"}});
		const task = tasks.create({ title: "周报", cwd: home, mode: "readonly", scope: [], dependsOn: [], autoApprove: false,
			quotes: [{messageId:"#1",kind:"user",text:"发群",at:1}] }).task;
		events.append("chat_reset", {conversationId: "11111111-1111-1111-1111-111111111111"});
		const exact = '最新改口：不发群、只写草稿\n' + '😀中"\\'.repeat(6000) + "聊天尾码";
		events.append("chat_message", {n: 2, role: "user", text: exact, attachments: [{id:"stored-attachment",name:"报告.txt",mime:"text/plain",size:9}], delivery:{status:"done"}});
		events.append("chat_message", {n: 3, role: "user", text:secretMarker, delivery:{status:"queued"}});
		events.append("chat_message", {n: 3, role: "user", text:secretMarker, delivery:{status:"cancelled"}});
		tasks.steer(task.id, [{messageId:"#2",kind:"user",text:exact,at:2}], undefined, "等待下次指令");
		const run = tasks.startRun(task.id, "dispatch", "faux");
		const text = '🛠 工具头\n' + '中'.repeat(20000) + "\n中部罕见码\n" + 'x'.repeat(16000) + "\n工具尾码";
		const toolResult = {content: [{type:"text", text}]};
		const preview = toolOutput(toolResult);
		assert.ok(!preview.includes("中部罕见码"));
		tasks.recordTool(task.id, { id: "test-call", runId:run.id, name: "read", input: "", status: "ok",
			startedAt: 1, endedAt: 2, output: preview, evidence: tasks.captureToolEvidence(toolResult) });
		tasks.recordTool(task.id, { id: "legacy-call", runId:run.id, name: "bash", input: "", status: "ok",
			startedAt: 1, endedAt: 2, output: "old preview…（显示已截断）…old tail" });
		const observation = Promise.withResolvers();
		const readRun = tasks.operations.execute(task, run, "read-observation", "read", {}, () => observation.promise, () => false);
		await assert.rejects(tasks.operations.execute(task, run, "effect-unknown", "git", {args:["checkout","fixture"]},
			async () => { throw Error("simulated missing mutation receipt"); }, () => false), /simulated/);
		const frozen = protectedSnapshot(events, tasks.list(), "#2");
		const [first, amended] = frozen.requiredSources.filter(s => s.role.startsWith("frozen user quote"));
		assert.equal(first.text, "发群"); assert.equal(amended.text, exact);
		assert.ok(!JSON.stringify(frozen).includes(secretMarker));
		observation.resolve(); await readRun;
		events.close();

		const resumed = new EventLog(file, 4000), store = new TaskStore(resumed, home, () => {});
		const tool = createRecordReadTool(resumed, store);
		const read = async input => {
			const { content, details } = await tool.execute("checked", input);
			assert.ok(Buffer.byteLength(content[0].text) <= 8192);
			return details;
		};
		assert.equal((await read({ref:first.ref})).text, "发群");
		const getAll = async input => {
			const first = await read(input);
			let fragment = first, accumulated = first.text;
			while (fragment.nextCursor) {
				fragment = await read({ref:first.ref,cursor:fragment.nextCursor});
				accumulated += fragment.text;
			}
			return {payload:accumulated, first};
		};
		const {payload: fromChat, first: chatPage} = await getAll({ref:chatEvidence(resumed,"#2",true).ref});
		assert.equal(fromChat, exact);
		assert.equal(chatPage.source.attachments[0].name,"报告.txt");
		assert.equal((await getAll({ref:amended.ref})).payload,exact);
		const {payload: fromTool, first: toolPage} = await getAll({taskId:task.id,toolCallId:"test-call"});
		assert.equal(fromTool,text);
		assert.equal((await read({taskId:task.id,toolCallId:"legacy-call"})).status,"partial");
		await assert.rejects(read({ref:toolPage.ref,cursor:chatPage.nextCursor}), /cursor/);
		assert.equal((await read({taskId:"another-task",toolCallId:"test-call"})).status,"missing");
		assert.equal((await read({ref:toolPage.ref.slice(0,-1) + (toolPage.ref.endsWith("f") ? "c" : "f")})).status,"changed");
		assert.equal(readdirSync(home).filter(name => name.endsWith(".jsonl")).length > 1,true);
		const archiveDirectory = join(home, "tool-records");
		writeFileSync(join(archiveDirectory, readdirSync(archiveDirectory)[0]), "tampered");
		assert.equal((await read({ref:toolPage.ref})).status,"changed");
		store.cancelRunning(task.id, "system");
		store.archive(task.id, true);
		store.beginDelete(task.id);
		store.finishDelete(task.id);
		assert.equal((await read({ref:first.ref})).status, "missing");
		assert.equal((await read({ref:toolPage.ref})).status, "missing");
	} finally { rmSync(home,{recursive:true,force:true}); }
});

test("archived exact readback preserves active task quotes and does not reveal withdrawn records", () => {
	const home = mkdtempSync(join(tmpdir(), "rally-archive-evidence-"));
	const file = join(home, "events-0001.jsonl");
	try {
		const events = new EventLog(file, 1800);
		const store = new TaskStore(events, home, () => {});
		events.append("chat_message", { n: 1, role: "user", text: "早期约束：只做草稿", delivery: {status: "done"} });
		const source = chatEvidence(events, "#1", false).ref;
		const task = store.create({ title: "Long-lived task", cwd: home, mode: "readonly", scope: [], dependsOn: [], autoApprove: false,
			quotes: [{kind: "user", messageId: "#1", text: "早期约束：只做草稿", at: 2}] }).task;
		events.append("chat_message", { n: 2, role: "user", text: "不可重放旧副作用", delivery: {status: "done"} });
		events.append("chat_message", { n: 3, role: "user", text: "将撤回的旧文", delivery: {status: "done"} });
		const withdrawn = chatEvidence(events, "#3", false).ref;
		events.append("chat_message", { n: 4, role: "user", text: "修改：不发送任何内容", delivery: {status: "done"} });
		for (let i = 0; i < 15; i++) events.append("capacity", { unrelated: "x".repeat(1200) });
		events.append("chat_message", { n: 3, role: "user", text: "将撤回的旧文", delivery: {status: "cancelled"} });
		events.append("chat_message", { n: 2, role: "user", text: "不可重放旧副作用", delivery: {status: "done"} });
		events.close();
		const reopened = new EventLog(file, 1800);
		const tasks = new TaskStore(reopened, home, () => {});
		reopened.all = () => { throw new Error("readback must not materialize archived history"); };
		const result = protectedSnapshot(reopened, tasks.list(), "#4");
		assert.ok(result.requiredSources.some(s => s.text === "早期约束：只做草稿"));
		assert.ok(result.requiredSources.some(s => s.text === "修改：不发送任何内容"));
		assert.ok(!JSON.stringify(result).includes("将撤回的旧文"));
		const tool = createRecordReadTool(reopened, tasks);
		return Promise.all([
			tool.execute("source", {ref: source}).then(({details}) => assert.equal(details.text, "早期约束：只做草稿")),
			tool.execute("withdrawn", {ref: withdrawn}).then(({details}) => assert.equal(details.status, "missing")),
		]).finally(() => {
			reopened.close();
			rmSync(home, { recursive: true, force: true });
		});
	} catch (error) {
		rmSync(home, { recursive: true, force: true });
		throw error;
	}
});

test("ordinary compressor uses a bounded hot index; never searches the entire historical cohort", () => {
	const home = mkdtempSync(join(tmpdir(), "rally-hot-index-"));
	const events = new EventLog(join(home, "events-0001.jsonl"), 8 * 1024);
	try {
		for (let n = 1; n <= 300; n++) events.append("chat_message", { n, role: "user", text: "word-" + n, delivery: {status:"done"} });
		let reads = 0;
		const scan = events.scan.bind(events);
		events.scan = function*(opts) { for (const row of scan(opts)) { reads++; yield row; } };
		const state = protectedSnapshot(events, [], "#300");
		assert.deepEqual(state.requiredSources.map(row => row.text), ["word-300"]);
		assert.equal(state.evidence.length, 12);
		assert.ok(reads < 30, `unexpected archive scan: ${reads}`);
		events.append("router_handoff", {logicalId:"main", epoch:1});
		// An ordinary compression in the clean execution does not re-import the old tail.
		const clean = protectedSnapshot(events, [], "#300");
		assert.deepEqual(clean.requiredSources, []); assert.deepEqual(clean.evidence, []);
		assert.equal(chatEvidence(events, "#300", false).ref, state.requiredSources[0].ref);
	} finally { events.close(); rmSync(home, {recursive:true,force:true}); }
});
