// Offline process-boundary tests: a local append is the simulated external mail server.
// No connector, network, model, or real account is used. Children die without finally/shutdown.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { EventLog } from "../src/main/supervisor/event-log.ts";
import { TaskSnapshot } from "../src/main/supervisor/task-snapshot.ts";
import { TaskStore } from "../src/main/supervisor/task-store.ts";
import { WorkerManager } from "../src/main/supervisor/worker.ts";
import { Scheduler } from "../src/main/supervisor/scheduler.ts";
import { ScheduledTasks } from "../src/main/supervisor/schedules.ts";
import { JobManager } from "../src/main/supervisor/jobs.ts";
import { AuditLog } from "../src/main/supervisor/audit.ts";
import { createQqMailTools } from "../src/main/supervisor/qqmail-tools.ts";

const secret = "private fixture mail content";
const params = {to:["fixture@example.invalid"], subject:"fixture", text:secret};
function crash() { process.kill(process.pid, "SIGKILL"); }
function setup(dir) {
	const events = new EventLog(join(dir, "events.jsonl")), cache = new TaskSnapshot(join(dir, "snapshot.json"), events);
	const store = new TaskStore(events, dir, () => {}, undefined, cache.replay());
	const worker = new WorkerManager({store});
	const create = (title = "fixture") => store.create({title, scope:[], quotes:[], dependsOn:[], mode:"write", autoApprove:true, cwd:dir}).task;
	return {events, cache, store, worker, create};
}

async function child(dir, mode, restarting) {
	const {events, cache, store, worker, create} = setup(dir);
	const task = store.list()[0] ?? create();
	const run = task.runs[0] ?? store.startRun(task.id, "dispatch", "faux");
	const effect = join(dir, "external-receipt");
	const audit = new AuditLog(join(dir,"audit.jsonl"), events);
	const accept = () => appendFileSync(effect, "accepted\n");
	const mail = (activeRun) => createQqMailTools({lease: () => ({address:"fixture@example.invalid", run: cb => cb({}, new AbortController().signal)}),
		transport:{send: async () => {accept(); if (!restarting && ["lost","paused","inactivity","cancelled"].includes(mode)) {
			if (mode === "paused") store.pauseForVerification(task, run, "verify");
			if (mode === "inactivity") store.setInactivityPause(task.id, Date.now());
			if (mode === "cancelled") store.cancelRunning(task.id, "system");
			crash();
		} return {messageId:"fixture:1"}; }}},
		{task, run:activeRun, audit, store, permissions:{tier:()=>"external"}}).find(tool => tool.name === "qqmail_send");
	const wrapped = (r) => worker.guardTool(task,r,mail(r));
	const call = (r,id) => wrapped(r).execute(id,params, new AbortController().signal, ()=>{}, {});
	if (!restarting) {
		if (mode === "before") crash();
		if (mode === "job") {
			const shell = worker.guardTool(task,run,{name:"bash", execute: async () => {
				store.recordJob({id:"J-1",taskId:task.id,runId:run.id,toolCallId:"outer/1",shell:"bash",command:"fixture",cwd:dir,status:"running",startedAt:1,backgroundedAt:2},"job_started");
				accept(); return {content:[],details:{jobId:"J-1",background:true}};
			}});
			await shell.execute("outer/1",{command:"fixture"},undefined,()=>{},{});
			assert.equal(store.operations.list(task.id)[0].state,"running"); cache.flush(); crash();
		}
		if (mode === "local-write") {
			const write = worker.guardTool(task,run,{name:"write",execute: async (_id, p) => {
				writeFileSync(p.path, p.content); return {content:[]};
			}});
			const append = events.append.bind(events);
			events.append = (kind,data) => { if (kind === "worker_operation" && data.op.state === "succeeded") crash(); return append(kind,data); };
			await write.execute("outer/1",{path:effect, content:"accepted\n"}, undefined, ()=>{}, {});
		}
		if (mode === "audit") {
			const append = audit.append.bind(audit);
			audit.append = (kind,data) => { append(kind,data); if (data.result === "submitted") { cache.flush(); crash(); } };
		}
		if (mode === "opaque") {
			await worker.sendExternal({taskId:task.id,runId:run.id,kind:"external",session:{ acceptsImages:false, prompt:async () => {accept();crash();} }}, "fixture", [], []);
		} else await call(run,"outer/1");
		cache.flush(); crash(); return;
	}
	new JobManager({store,directory:join(dir,"jobs")}).recover();
	if (!task.ended && !run.endedAt) store.recoverWorker(task,run); else store.operations.reconcile(task);
	const op = store.operations.list(task.id)[0];
	if (mode === "before") {
		assert.equal(op,undefined); assert.equal(existsSync(effect),false);
		store.resume(task.id,{autoApprove:true});
		await call(store.startRun(task.id,"resume","faux"),"new");
	} else if (["done","audit","local-write"].includes(mode)) {
		assert.equal(op.state,"succeeded");
		store.resume(task.id,{autoApprove:true});
		const next = store.startRun(task.id,"resume","faux");
		if(mode === "local-write") {
			const write = worker.guardTool(task,next,{name:"write", execute:async () => {accept(); return {content:[]};}});
			await assert.rejects(write.execute("different-id",{path:effect,content:"accepted\n"},undefined,()=>{},{}), /ALREADY_RECORDED/);
		} else await assert.rejects(call(next,"different-id"),/ALREADY_RECORDED/);
	} else {
		assert.equal(op.state,"unknown");
		assert.throws(()=>store.resume(task.id,{autoApprove:true}),{code:"RESULT_UNKNOWN"});
		if (mode === "cancelled") assert.equal(task.ended.outcome,"cancelled");
		else assert.equal(run.endReason,"interrupted");
		const other = create("independent");
		const started = [];
		const scheduler = new Scheduler({store,events,limit:1,activeIds:()=>[],pendingIds:()=>[],wake:()=>{},onDependencyFailed:()=>{},start:async t=>{started.push(t.id);}});
		scheduler.tick(); scheduler.dispose(); assert.deepEqual(started,[other.id]);
	}
	assert.equal(readFileSync(effect,"utf8"),"accepted\n");
	assert.ok(!events.ofKind("worker_operation").some(e=>JSON.stringify(e.data).includes(secret)));
	cache.dispose();
}
if (process.argv[2] === "child") await child(process.argv[3],process.argv[4],process.argv[5] === "restart");
else {
	test("hard stop, cold restore (including compact snapshot), no duplicate effects", {timeout:90_000}, () => {
		for (const mode of ["before","lost","audit","done","local-write","inactivity","paused","cancelled","opaque","job"]) {
			const dir = mkdtempSync(join(tmpdir(),"rally-worker-crash-"));
			try {
				const fork = stage => spawnSync(process.execPath,["--conditions=source",fileURLToPath(import.meta.url),"child",dir,mode,stage],{encoding:"utf8",timeout:20_000});
				const first = fork("start"); assert.equal(first.signal,"SIGKILL",mode+": "+first.stderr);
				const second = fork("restart"); assert.equal(second.status,0,mode+": "+second.stderr);
			} finally { rmSync(dir,{recursive:true,force:true}); }
		}
	});
	test("lost local ACK fences further actions and terminal reports in the same process; recurring schedule doesn't redispatch", async () => {
		const dir=mkdtempSync(join(tmpdir(),"rally-ack-loss-"));
		try {
			const {events,cache,store,worker} = setup(dir);
			let now=Date.now(); const schedule=new ScheduledTasks(events,store,()=>true,()=>{},()=>now);
			const plan=schedule.create({title:"recurring",mode:"write",cwd:dir,timing:{kind:"interval",minutes:1}},[{messageId:"#1",kind:"user",text:"fixture",at:now}]);
			now=plan.nextAt; schedule.poll();
			const task=store.list()[0], run=store.startRun(task.id,"dispatch","faux");
			let effects=0, failAck=true;
			const append=events.append.bind(events);
			events.append=(kind,data)=>{if (kind==="worker_operation" && data.op.state==="succeeded" && failAck) {failAck=false; throw Error("disk fault");} return append(kind,data);};
			const fake=worker.guardTool(task,run,{name:"mcp__fixture__pay",execute:async()=>{effects++;return {content:[]};}});
			await assert.rejects(fake.execute("outer/1",{},undefined,()=>{},{}),/disk fault/);
			assert.equal(run.endReason,"interrupted");
			await assert.rejects(fake.execute("outer/2",{},undefined,()=>{},{}),/TASK_ENDED|RESULT_UNKNOWN/);
			const report=worker.guardTool(task,run,{name:"task_report",execute:async()=>assert.fail("must not report done")});
			await assert.rejects(report.execute("report",{state:"ready"},undefined,()=>{},{}),/TASK_ENDED|RESULT_UNKNOWN/);
			store.recoverWorker(task,run); schedule.poll(); // before the next due time
			assert.equal(schedule.list()[0].enabled,false);
			assert.match(schedule.list()[0].error,/核对/);
			now+=120_000; schedule.poll();
			assert.equal(store.list().length,1); assert.equal(task.ended,undefined);
			store.cancelRunning(task.id,"system"); schedule.poll();
			assert.equal(task.ended.outcome,"cancelled"); assert.equal(store.list().length,1); assert.equal(effects,1); cache.dispose();
		} finally { rmSync(dir,{recursive:true,force:true}); }
	});
}
