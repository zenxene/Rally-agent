import { mkdtempSync, readFileSync, readdirSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventLog } from "../../src/main/supervisor/event-log.ts";
import { TaskSnapshot } from "../../src/main/supervisor/task-snapshot.ts";

const eventUrl = new URL("../../src/main/supervisor/event-log.ts", import.meta.url).href;
test("real SIGKILL before and after index publication leaves raw event authority intact", {skip:process.platform==="win32"}, () => {
	for(const when of ["before","after"]) {
		const file=join(mkdtempSync(join(tmpdir(),"rally-archive-crash-")),"events.jsonl");
		const log=new EventLog(file,1);
		log.append("notice_enqueued",{relayId:"R-1", item:{id:"R-1",kind:"notice",sources:[],text:"committed"}}); log.close();
		const raw=readFileSync(file,"utf8");
		const child=spawnSync(process.execPath,["--input-type=module","-e",`
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rename=fs.renameSync;
fs.renameSync=(a,b)=>{
 if(!String(b).endsWith(".index")) return rename(a,b);
 if(${JSON.stringify(when)}==="after") rename(a,b);
 process.kill(process.pid,"SIGKILL");
};
syncBuiltinESMExports();
const {EventLog} = await import(${JSON.stringify(eventUrl)});
const log = new EventLog(${JSON.stringify(file)},1);
log.append("relay_delivered",{relayId:"R-1"});
`],{encoding:"utf8"});
		assert.equal(child.signal,"SIGKILL",child.stderr);
		assert.equal(readFileSync(file,"utf8"),raw);
		const restored=new EventLog(file,1);
		assert.deepEqual([...restored.relayPendingIds()],["R-1"]);
		assert.deepEqual(restored.all().map(e=>e.seq),[1]);
		assert.equal(restored.append("relay_delivered",{relayId:"R-1"}).seq,2);
		const cold=new EventLog(file,1);
		assert.deepEqual([...cold.relayPendingIds()],[]);
		assert.deepEqual(cold.all().map(e=>e.seq),[1,2]);
		assert.equal(cold.recovery.indexedArchives,1);
		assert.equal(cold.recovery.sourceSegmentsScanned,1);
	}
});
test("indexed startup skips sealed bodies, recovers missing/corrupt sidecars and monotonic rich lookup",()=>{
	const dir=mkdtempSync(join(tmpdir(),"rally-archive-index-")), file=join(dir,"events.jsonl");
	const log = new EventLog(file,900);
	for(let n=1;n<=50;n++) {
		log.append("chat_message",{n,role:"user",text:"source"+n+"你好😀".repeat(20),
			delivery:{status:n%10===0?"queued":"done"}});
		if(n%20===0) log.append("chat_message",{n,role:"user",text:"revised"+n,delivery:{status:"done"}});
	}
	log.close();
	const bytes=Object.fromEntries(readdirSync(dir).filter(n=>n.endsWith(".jsonl")).map(n=>[n,readFileSync(join(dir,n),"utf8")]));
	const cold=new EventLog(file,900);
	assert.ok(cold.recovery.indexedArchives>3);
	assert.equal(cold.recovery.sourceSegmentsScanned,1);
	const history=cold.all();
	const expected=history.filter(e=>e.data.n===10);
	assert.deepEqual([...cold.scan({key:"chat:10"})],expected);
	assert.deepEqual([...cold.chatPendingIds()],[10,30,50]);
	assert.deepEqual([...cold.chatIds({reverse:true,limit:4})],[50,49,48,47]);
	assert.equal(cold.at(3)?.seq,3);
	assert.deepEqual([...cold.scan({afterSeq:8,toSeq:16,reverse:true})].map(e=>e.seq),[16,15,14,13,12,11,10,9]);
	// An invalid header causes rebuild before reading any rows; an invalid index body rebuilds on access.
	unlinkSync(file+".index");
	const cold2=new EventLog(file,900);
	assert.equal(cold2.recovery.sourceSegmentsScanned,2);
	const second=Object.keys(bytes).find(n=>n.includes("0002"));
	const sidecar=join(dir,second)+".index";
	const header=readFileSync(sidecar,"utf8").split("\n")[0];
	writeFileSync(sidecar,header+"\n"+"{interrupted index");
	const cold3=new EventLog(file,900);
	assert.deepEqual(cold3.all(),history);
	for(const [n,raw] of Object.entries(bytes)) assert.equal(readFileSync(join(dir,n),"utf8"),raw);
});
test("a same-length change to sealed originals invalidates an older task cache instead of using stale completed state",()=>{
	const dir=mkdtempSync(join(tmpdir(),"rally-archive-task-")),file=join(dir,"events.jsonl"),snapshot=join(dir,"task.json");
	const log=new EventLog(file,200);
	log.append("task_created",{task:{id:"T-1",runs:[],title:"old-name"}});
	log.append("assistant_message",{taskId:"T-1",message:{id:"x",text:"RAW_TRANSCRIPT"+"X".repeat(512)}});
	const cache=new TaskSnapshot(snapshot,log);
	assert.equal(cache.flush(),true);
	cache.dispose();
	assert.doesNotMatch(readFileSync(snapshot,"utf8"),/RAW_TRANSCRIPT/);
	const changed=readFileSync(file,"utf8").replace("old-name","new-name");
	writeFileSync(file,changed,"utf8");
	const reopened=new EventLog(file,200), restored=new TaskSnapshot(snapshot,reopened);
	assert.equal(restored.loadedSeq,0);
	assert.match(restored.warning,/回退/);
	assert.equal([...restored.recover()].find(e=>e.kind==="task_created").data.task.title,"new-name");
	assert.equal(restored.flush(),true);
	restored.dispose(); reopened.close();
});

test("a killed task checkpoint writer recovers durable unknown effects on either side of publication", {skip:process.platform==="win32"}, () => {
	const snapshotUrl = new URL("../../src/main/supervisor/task-snapshot.ts", import.meta.url).href;
	for (const when of ["before", "after"]) {
		const dir=mkdtempSync(join(tmpdir(),"rally-snapshot-crash-")), file=join(dir,"events.jsonl"), snapshot=join(dir,"tasks.json");
		const log=new EventLog(file,200), old=new TaskSnapshot(snapshot,log);
		log.append("task_created",{task:{id:"T-1",runs:[{id:"run"}],title:"task"}});
		assert.equal(old.flush(),true); old.dispose(); log.close();
		const child=spawnSync(process.execPath,["--input-type=module","-e",`
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const {EventLog}=await import(${JSON.stringify(eventUrl)});
const {TaskSnapshot}=await import(${JSON.stringify(snapshotUrl)});
const log=new EventLog(${JSON.stringify(file)},200);
const checkpoint=new TaskSnapshot(${JSON.stringify(snapshot)},log);
log.append("worker_operation",{taskId:"T-1",op:{id:"external",runId:"run",state:"unknown",signature:"fixture"}});
const rename=fs.renameSync;
fs.renameSync=(a,b)=>{
 if(b!==${JSON.stringify(snapshot)}) return rename(a,b);
 if(${JSON.stringify(when)}==="after") rename(a,b);
 process.kill(process.pid,"SIGKILL");
};
syncBuiltinESMExports();
checkpoint.flush();
`],{encoding:"utf8"});
		assert.equal(child.signal,"SIGKILL",child.stderr);
		const restored=new EventLog(file,200), cache=new TaskSnapshot(snapshot,restored);
		assert.equal(cache.loadedSeq,when==="before"?1:2);
		const operations=[...cache.recover()].filter(e=>e.kind==="worker_operation");
		assert.equal(operations.length,1);
		assert.equal(operations[0].data.op.state,"unknown");
		cache.dispose(); restored.close();
	}
});
