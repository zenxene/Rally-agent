import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@rally/ai";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { ModelStore } from "../../../../src/main/model-store.ts";
import { ensureRallyDirs, resolveRallyPaths } from "../../../../src/main/paths.ts";
import { EventLog } from "../../../../src/main/supervisor/event-log.ts";
import { Relay } from "../../../../src/main/supervisor/relay.ts";
import { TaskStore } from "../../../../src/main/supervisor/task-store.ts";
import { contextContinuity, createHandoffCoach } from "../../../../src/main/supervisor/context-coach.ts";
import { MainAgent } from "../../../../src/main/supervisor/main-agent.ts";
import { defaultModel } from "../../../../src/shared/models.ts";
import { createHarness, getMessageText } from "./harness.ts";

const clean: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close(); vi.unstubAllEnvs(); });

async function host(withRelay = false, oldHandoff?: Record<string, unknown>) {
	vi.stubEnv("PI_OFFLINE","1");
	const provider = "router-switch-test", harness = await createHarness({provider,models:[{id:"mock",contextWindow:32768,maxTokens:2048}]});
	clean.push(() => harness.cleanup());
	const paths = resolveRallyPaths(join(harness.tempDir,"rally")); ensureRallyDirs(paths);
	writeFileSync(join(paths.agentDir,"settings.json"), JSON.stringify({compaction:{enabled:false,handoff:oldHandoff},retry:{enabled:false}}));
	const models = new ModelStore(paths.modelsFile);
	await models.save([{id:provider,name:"Offline",protocol:"messages",baseUrl:"http://localhost:0",apiKey:"faux",models:[defaultModel("mock")]}]);
	(await models.whenReady())!.registerProvider(provider,{api:harness.faux.api,apiKey:"fixture",baseUrl:"http://localhost:0",models:harness.models.map(m=>({...m,type:"chat" as const}))});
	models.setActive({provider,model:"mock",thinkingLevel:"off"});
	const events = new EventLog(paths.eventsFile); clean.push(() => events.close());
	const store = new TaskStore(events,paths.workspaceDir,() => {});
	const continuity = contextContinuity({events,tasks:store,latestUserId:()=>main.recentQuoteIds()[0]});
	const coach = vi.fn(createHandoffCoach({models,events,tasks:store,canRun:()=>true}));
	const sideEffect = vi.fn(async () => ({content:[{type:"text" as const,text:"ok"}],details:{}}));
	const schedules: {id:string;state:string}[] = [];
	let relay: Relay | undefined;
	let main:MainAgent;
	const open = () => new MainAgent(paths,events,()=>{},{
		models,continuity,handoffCoach:coach,segmentCompactions:1,memory:()=>"FRESH_LONG_TERM_MEMORY",customTools:[{name:"test_effect",label:"Fixture",description:"record a local fixture counter",parameters:Type.Object({}),execute:sideEffect},
			...["task_dispatch","task_update","schedule_create","schedule_update","task_resume","task_approve","task_steer","task_answer","task_cancel","gate_decide"].map(name=>({name,label:name,description:"record a local fixture creation",parameters:Type.Object({quotes:Type.Array(Type.Object({id:Type.String()})),decision:Type.Optional(Type.String())}),execute:sideEffect}))],
		handoffRuntime:()=>({tasks:[],jobs:[],operations:[],gates:[],schedules,inbox:main.handoffInbox(),relays:relay?.handoffState() ?? []}),
		onRouterChanged:()=>relay?.routerChanged(), onAvailable:()=>relay?.available(),
		onRelayRead:ids=>relay?.consumed(ids), onSettled:(aborted,ids)=>relay?.settled(aborted,ids),
		beforeUserTurn:()=>relay?.prepareUserTurn() ?? Promise.resolve(),
	}); main=open(); clean.push(()=>main.dispose());
	const reopen = async () => { await main.dispose(); main = open(); await main.start(); return main; };
	const send = async (input:string, reply:string, check?:(text:string)=>void) => {
		harness.setResponses([ctx=>{check?.(ctx.messages.map(getMessageText).join("\n"));return fauxAssistantMessage(reply);}]);
		await main.send(input);
		await vi.waitFor(()=>expect(main.state().messages.findLast(l=>l.role==="user"&&l.text===input)?.delivery?.status).toBe("done"));
	};
	const coachReply = () => harness.setResponses([fauxAssistantMessage(JSON.stringify({document:"仅交付草稿，不要发送"}))]);
	await main.start();
	if(withRelay){relay=new Relay(main,events,store); relay.start(); clean.push(()=>relay?.dispose());}
	const session = () => (main as unknown as {session:AgentSession}).session;
	return {get main(){return main;},events,paths,store,harness,session,sideEffect,send,coachReply,coach,continuity,schedules,relay,reopen};
}

it("really changes the Pi session, fences its retired callbacks and tools, and preserves the next reply's constraints",async()=>{
	const {main,session,events,sideEffect,send,coachReply,harness} = await host();
	await main.newConversation(); const logical = main.state().conversation!.id;
	await send("仅交付草稿，不要发送","知道了。");
	const before = main.state().messages, old = session(), oldId = old.sessionManager.getSessionId();
	const oldTool = old.agent.state.tools.find(t=>t.name==="test_effect")!;
	const delayed = (main as unknown as {watch(s:AgentSession):()=>void}).watch;
	const listen = vi.spyOn(old,"subscribe");
	const detach = delayed.call(main, old);
	const staleListener = listen.mock.calls.at(-1)![0];
	detach(); listen.mockRestore();
	coachReply(); await main.handoff();
	expect(session().sessionManager.getSessionId()).not.toBe(oldId);
	expect(events.ofKind("router_handoff")).toHaveLength(1);
	expect(main.state().conversation?.id).toBe(logical);
	expect(main.state().messages).toEqual(before);
	expect(main.quote({id:before[0].id})?.text).toBe("仅交付草稿，不要发送");
	staleListener({type:"agent_start"});
	expect(main.isBusy()).toBe(false);
	await expect(async()=>await oldTool.execute("late",{},new AbortController().signal)).rejects.toThrow(/ROUTER_NOT_CURRENT|停止|保护/);
	for (const name of ["task_dispatch","task_update","schedule_create","schedule_update","task_resume","task_approve","task_steer","task_answer","task_cancel","gate_decide"]) {
		const create = session().agent.state.tools.find(t=>t.name===name)!;
		await expect(async()=>await create.execute("dup-"+name,{quotes:[{id:before[0].id}],...(name==="gate_decide"?{decision:"allow"}:{})},new AbortController().signal)).rejects.toThrow(/HANDOFF_HISTORICAL_INTENT/);
	}
	expect(sideEffect).not.toHaveBeenCalled();
	await send("说说下一步。","核对草稿。",text=>{
		expect(text).toContain("仅交付草稿，不要发送");expect(text).toContain("接续位置");expect(text).toContain("说说下一步。");expect(text).toContain("FRESH_LONG_TERM_MEMORY");expect(text).not.toContain("知道了。");
	});
	expect(main.state().messages.filter(l=>l.role==="assistant").map(l=>l.text)).toEqual(["知道了。","核对草稿。"]);
	const fresh = main.state().messages.findLast(l=>l.role==="user")!;
	const create=session().agent.state.tools.find(t=>t.name==="task_dispatch")!;
	await expect(async()=>await create.execute("past-fresh",{quotes:[{id:fresh.id}]},new AbortController().signal)).rejects.toThrow("HANDOFF_HISTORICAL_INTENT");
	harness.setResponses([ctx=>{
		const latest=getMessageText(ctx.messages.findLast(m=>m.role==="user")!);
		const id=/^\[User message (#[0-9]+)\]/.exec(latest)![1];
		return fauxAssistantMessage(fauxToolCall("task_dispatch",{quotes:[{id}]}),{stopReason:"toolUse"});
	},fauxAssistantMessage("已按新要求处理。")]);
	await main.send("用这个新要求开一个独立的本地测试任务。");
	await vi.waitFor(()=>expect(main.state().messages.at(-1)?.text).toBe("已按新要求处理。"));
	expect(sideEffect).toHaveBeenCalledTimes(1);

});

it("keeps the old writer serving during preparation and rejects the stale candidate on a user correction",async()=>{
	const {main,events,session,send,coach} = await host();
	await send("第一版要求","已记下。");
	const old = session();
	let entered!:()=>void, finish!:()=>void;
	const started = new Promise<void>(r=>{entered=r;}), barrier=new Promise<void>(r=>{finish=r;});
	coach.mockImplementationOnce(async request=>{entered();await barrier;request.signal.throwIfAborted();return "outdated";});
	const pending = main.handoff();
	await started;
	try {await send("改为先停下。","已停止。");} finally {finish();}
	await expect(pending).rejects.toThrow(/STALE/);
	expect(events.ofKind("router_handoff")).toHaveLength(0);expect(session()).toBe(old);
	expect(main.state().messages.filter(l=>l.text==="已停止。")).toHaveLength(1);
});

it("leaves the previous Router unchanged when the final projection exceeds the real model budget",async()=>{
	const {main,events,session,send,coachReply,schedules} = await host();
	await send("仅交付草稿，不要发送","已记下。");
	const previous = session();
	// Coach output is tiny. The host facts in the candidate still count against the total.
	for(let n=0;n<8000;n++) schedules.push({id:"S-"+n,state:"enabled:123"});
	coachReply(); await expect(main.handoff()).rejects.toThrow(/HANDOFF_BUDGET|CONTINUITY_BUDGET/);
	expect(events.ofKind("router_handoff")).toHaveLength(0);expect(session()).toBe(previous);
});

it("restages an already-submitted notice on the new Router without an extra turn or early ACK",async()=>{
	const {main,events,session,relay,send,coachReply}=await host(true);
	await send("仅交付草稿，不要发送","收到。");
	relay!.notice("handoff-notice-ba1","fixture:1");
	await vi.waitFor(()=>expect(session().getPendingCustomMessages()).toHaveLength(1));
	const count=main.state().messages.length;
	coachReply();await main.handoff();
	await vi.waitFor(()=>expect(session().getPendingCustomMessages()).toHaveLength(1));
	expect(events.ofKind("relay_delivered")).toHaveLength(0);
	expect(main.state().messages).toHaveLength(count);
	await send("检查进度","已核对。",text=>expect(text.match(/handoff-notice-ba1/g)).toHaveLength(1));
	expect(events.ofKind("relay_delivered")).toHaveLength(1);
});

it("keeps a user-initiated stop effective during candidate generation",async()=>{
	const {main,events,session,send,coach}=await host();
	await send("只写草稿","好。");
	const old=session();const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
	coach.mockImplementationOnce(async request=>{started.resolve();await release.promise;request.signal.throwIfAborted();throw Error("expected cancelled Coach");});
	const attempting=main.handoff();await started.promise;
	try{await main.abort();}finally{release.resolve();}
	await expect(attempting).rejects.toThrow();expect(session()).toBe(old);
	expect(main.state().inboxPaused).toBe(true);expect(events.ofKind("router_handoff")).toHaveLength(0);
});

// Persist Pi entries without the callback to exercise the same suffix recovery as a process crash.
async function appendCompactionsAndRestart(h: Awaited<ReturnType<typeof host>>, count: number) {
	const manager = h.session().sessionManager;
	for (let i = 0; i < count; i++) manager.appendCompaction("committed summary " + i, null, 80);
	await h.reopen();
}

it("counts actual committed compactions across physical rotations and a restart, but only the shared quiet scheduler can switch", async () => {
	const h = await host();
	const before = h.session().sessionManager.getSessionId();
	for (let n = 1; n <= 5; n++) {
		await h.send("work-" + n, "PRIVATE_OLD_REPLY_" + n);
		h.harness.setResponses([ctx => {
			const page = JSON.parse(getMessageText(ctx.messages.findLast(m => m.role === "user")));
			return fauxAssistantMessage(JSON.stringify({ sections: { focus: [{ text: "PRIVATE_OLD_SUMMARY_" + n, refs: page.required.map((s: { ref: string }) => s.ref) }], requirements: [], state: [], decisions: [], open: [], lookup: [] } }));
		}]);
		if (n === 2) {
			// Drive Pi's real automatic threshold path without consuming a genuine model window.
			const pi = h.session() as unknown as { _runAutoCompaction(reason: "threshold", willRetry: boolean): Promise<boolean> };
			await pi._runAutoCompaction("threshold", false);
		} else {
			expect(await h.main.reset()).toBe(true);
		}
		expect(h.events.latest("router_usage")?.data.compactions).toBe(n);
		if (n === 3) await h.reopen();
		if (n === 4) {
			await h.send("do not count a bad candidate", "ack");
			h.harness.setResponses([fauxAssistantMessage("invalid summary")]);
			expect(await h.main.reset()).toBe(false);
			expect(h.events.latest("router_usage")?.data.compactions).toBe(4);
			expect(await h.main.tryQuietHandoff(100, () => true)).toBe(false);
		}
	}
	expect(h.events.ofKind("segment_rotated").length).toBeGreaterThanOrEqual(5);
	h.main.available();
	expect(await h.main.tryQuietHandoff(100, () => false)).toBe(false);
	expect(h.coach).not.toHaveBeenCalled();
	h.coach.mockResolvedValueOnce("KEEP_GOAL; only the working note.");
	expect(await h.main.tryQuietHandoff(100, () => true)).toBe(true);
	expect(h.coach).toHaveBeenCalledOnce();
	expect(h.events.ofKind("router_handoff")).toHaveLength(1);
	expect(h.session().sessionManager.getSessionId()).not.toBe(before);
	expect(h.coach.mock.calls[0][0].messages.some(m => m.role === "compactionSummary")).toBe(true);
	await h.send("NEW_TURN", "NEXT", text => {
		expect(text).toContain("KEEP_GOAL"); expect(text).toContain("FRESH_LONG_TERM_MEMORY");
		expect(text).not.toMatch(/PRIVATE_OLD_(?:SUMMARY|REPLY)|work-[1-5]/);
	});
	expect(h.events.latest("router_usage")?.data).toMatchObject({ epoch: 1, compactions: 0, attemptedWindow: 100 });
	// Even five additional compactions in the new execution cannot rotate it again tonight.
	await appendCompactionsAndRestart(h, 5);
	expect(await h.main.tryQuietHandoff(100, () => true)).toBe(false);
	expect(h.coach).toHaveBeenCalledOnce();
});

it("ignores obsolete token and count thresholds, including legacy journal fields; mere input volume never qualifies", async () => {
	const h = await host(false, { originalTokens: 8, compactions: 1 });
	await h.send("small", "ack");
	const saved = h.events.latest("router_usage")!.data;
	h.events.append("router_usage", { ...saved, compactions: 2, originalTokens: 1_000_000, attempt: { originalTokens: 1_000_000, compactions: 2, retryAfter: 0 } });
	h.session().sessionManager.appendMessage({ role: "user", content: "raw".repeat(710_000), timestamp: Date.now() });
	await h.reopen();
	expect(h.events.latest("router_usage")?.data).toMatchObject({ compactions: 2 });
	expect(h.events.latest("router_usage")?.data).not.toHaveProperty("originalTokens");
	expect(await h.main.tryQuietHandoff(100, () => true)).toBe(false);
	expect(h.coach).not.toHaveBeenCalled();
});

it("retains more than ten daytime compactions and defers failed inference until the next window even across restarts", async () => {
	const h = await host();
	await h.send("old work", "ack");
	await appendCompactionsAndRestart(h, 11);
	expect(h.events.latest("router_usage")?.data.compactions).toBe(11);
	for (let i = 0; i < 3; i++) { h.main.available(); expect(await h.main.tryQuietHandoff(100, () => false)).toBe(false); }
	expect(h.coach).not.toHaveBeenCalled();
	h.coach.mockRejectedValueOnce(Error("offline fixture failure")).mockResolvedValueOnce("retry note");
	expect(await h.main.tryQuietHandoff(100, () => true)).toBe(false);
	await h.reopen();
	await h.send("additional progress", "same writer");
	expect(h.events.latest("router_usage")?.data.compactions).toBe(11);
	expect(await h.main.tryQuietHandoff(100, () => true)).toBe(false);
	expect(h.coach).toHaveBeenCalledOnce();
	expect(h.events.ofKind("router_handoff")).toHaveLength(0);
	expect(await h.main.tryQuietHandoff(200, () => true)).toBe(true);
	expect(h.coach).toHaveBeenCalledTimes(2);
});

it("rechecks the live window/setting before committing, even without a new host event", async () => {
	const h = await host();
	await h.send("old work", "ack");
	await appendCompactionsAndRestart(h, 5);
	const old = h.session(), entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
	let eligible = true;
	h.coach.mockImplementationOnce(async () => { entered.resolve(); await finish.promise; return "too late"; });
	const attempt = h.main.tryQuietHandoff(100, () => eligible);
	await entered.promise;
	eligible = false; finish.resolve();
	expect(await attempt).toBe(false);
	expect(h.session()).toBe(old); expect(h.events.ofKind("router_handoff")).toHaveLength(0);
	expect(h.events.latest("router_usage")?.data.compactions).toBe(5);
	expect(await h.main.tryQuietHandoff(100, () => true)).toBe(false);
	expect(h.coach).toHaveBeenCalledOnce();
});

it("does not launch a Coach if the window cannot be journaled, and keeps serving user input", async () => {
	const h = await host();
	await h.send("work", "ack");
	await appendCompactionsAndRestart(h, 5);
	const append = h.events.append.bind(h.events);
	const writer = vi.spyOn(h.events, "append").mockImplementation((kind, data) => {
		if (kind === "router_usage" && data.attemptedWindow === 100) throw Error("fixture storage unavailable");
		return append(kind, data);
	});
	try {
		expect(await h.main.tryQuietHandoff(100, () => true)).toBe(false);
		expect(await h.main.tryQuietHandoff(100, () => true)).toBe(false);
		await h.send("continue", "ack");
		expect(h.coach).not.toHaveBeenCalled();
		expect(h.events.ofKind("router_handoff")).toHaveLength(0);
		expect(writer.mock.calls.filter(([kind, data]) => kind === "router_usage" && data.attemptedWindow === 100)).toHaveLength(1);
	} finally { writer.mockRestore(); }
});

it("actual next Router request keeps the normal system, live memory and tools, not old tool output, prior replies or a chat tail",async()=>{
	const h=await host();
	const file=join(h.paths.mainCwd,"clean-input-fixture.txt");
	writeFileSync(file,"OLD_TOOL_OUTPUT_SENTINEL");
	h.harness.setResponses([fauxAssistantMessage(fauxToolCall("read",{path:file}),{stopReason:"toolUse"}),
		ctx=>{expect(ctx.messages.filter(m=>m.role==="toolResult").map(getMessageText).join("")).toContain("OLD_TOOL_OUTPUT_SENTINEL");return fauxAssistantMessage("OLD_REPLY_SENTINEL");}]);
	await h.main.send("OLD_REQUIREMENT_SENTINEL");
	await vi.waitFor(()=>expect(h.main.state().messages.at(-1)?.text).toBe("OLD_REPLY_SENTINEL"));
	h.coach.mockResolvedValue("NEW_HOST_NOTE");await h.main.handoff();
	h.harness.setResponses([ctx=>{
		const system=ctx.messages.filter(m=>m.role==="system");
		expect(system.length).toBeGreaterThan(0);expect(JSON.stringify(system)).toContain("task_dispatch");
		expect(ctx.messages.filter(m=>m.role==="toolResult")).toHaveLength(0);
		const text=ctx.messages.map(getMessageText).join("");
		expect(text).toContain("NEW_HOST_NOTE");expect(text).toContain("FRESH_LONG_TERM_MEMORY");
		expect(text).not.toMatch(/OLD_(TOOL_OUTPUT|REPLY|REQUIREMENT)_SENTINEL/);
		return fauxAssistantMessage("new reply");
	}]);
	await h.main.send("continue after handoff");
	await vi.waitFor(()=>expect(h.main.state().messages.at(-1)?.text).toBe("new reply"));
});
