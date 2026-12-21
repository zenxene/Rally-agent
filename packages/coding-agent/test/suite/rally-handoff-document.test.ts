import { join } from "node:path";
import { fauxAssistantMessage, getCurrentTools, normalizeContext } from "@rally/ai";
import { streamSimple } from "@rally/ai/api/anthropic-messages";
import { describe, expect, it, vi } from "vitest";
import { createHarness, getMessageText } from "./harness.ts";
import { ModelStore } from "../../../../src/main/model-store.ts";
import { EventLog } from "../../../../src/main/supervisor/event-log.ts";
import { TaskStore } from "../../../../src/main/supervisor/task-store.ts";
import { chatEvidence } from "../../../../src/main/supervisor/record-evidence.ts";
import { createHandoffCoach } from "../../../../src/main/supervisor/context-coach.ts";
import { buildRouterHandoff, renderRouterHandoff, type HandoffCoachInput } from "../../../../src/main/supervisor/router-handoff-document.ts";
import { defaultModel } from "../../../../src/shared/models.ts";

function fixture(): HandoffCoachInput {
	return { messages: [{role:"compactionSummary", summary:"工作摘要，热点索引 #7", tokensBefore:1234, timestamp:1},
		{role:"user", content:"修订：只保留本地草稿",timestamp:2}],
		signal:new AbortController().signal, budget:{summary:1024,index:256}, runtime:{tasks:[],
			operations:[{id:"op",state:"unknown"},{id:"old-op",state:"succeeded"}],gates:[],relays:[],inbox:[],schedules:[]} };
}
describe("handoff-only Coach and clean note", () => {
	it("passes live runtime facts, only renders the new handoff note, never copies previous chat or source proofs", async () => {
		const raw = fixture();
		raw.runtime.inbox.push({id:"#8",state:"queued",body:"PRIVATE-QUEUED"} as {id:string;state:string});
		const coach = vi.fn(async (request: HandoffCoachInput) => {
			expect(request.runtime.operations).toEqual([{id:"op",state:"unknown"}]);
			expect(request.messages).toEqual(raw.messages);
			expect(JSON.stringify(request.runtime)).not.toMatch(/PRIVATE-QUEUED|old-op/);
			return "等用户验收。原始要求可查 #7。";
		});
		const doc = await buildRouterHandoff({...raw, coach, logicalId:"main", baseEpoch:1, asOfSeq:10});
		const view = renderRouterHandoff(doc);
		expect(view).toContain("等用户验收"); expect(view).toContain("不要重派");
		expect(JSON.stringify(doc)).not.toMatch(/PRIVATE-QUEUED|old-op|修订：只保留|reviewed|verifiedRefs|sourceMap/);
		const abort = new AbortController();
		await expect(buildRouterHandoff({...raw,signal:abort.signal,logicalId:"main",baseEpoch:1,asOfSeq:10,
			coach:async()=> { abort.abort(); return "过期草稿"; }})).rejects.toThrow();
	});
	it("one bounded model call by default; optional indexed read adds exactly one call and cannot resurrect a withdrawal", async () => {
		const provider = "handoff-note-test";
		const h = await createHarness({provider,models:[{id:"note",contextWindow:32768,maxTokens:2048,reasoning:true}]});
		const events = new EventLog(join(h.tempDir,"events-0001.jsonl"));
		try {
			const tasks = new TaskStore(events,h.tempDir,()=>{});
			const models = new ModelStore(join(h.tempDir,"providers.json"));
			await models.save([{id:provider,name:"Offline",protocol:"messages",baseUrl:"http://localhost:0",apiKey:"faux",models:[defaultModel("note")]}]);
			const runtime = (await models.whenReady())!;
			runtime.registerProvider(provider,{api:h.faux.api,apiKey:"faux",baseUrl:"http://localhost:0",models:h.models.map(m=>({...m,type:"chat" as const}))});
			models.setActive({provider,model:"note",thinkingLevel:"off"});
			events.append("chat_message",{n:7,role:"user",text:"ORIGINAL",delivery:{status:"done"}});
			const ref=chatEvidence(events,"#7",false).ref!;
			const expected = {document:"只保留本地草稿。查询 #7。"};
			const answer = fauxAssistantMessage(JSON.stringify(expected));
			const coach=createHandoffCoach({models,events,tasks,canRun:()=>true});
			const scan = vi.spyOn(events,"scan");
			h.setResponses([(ctx,opts)=>{
				expect(getCurrentTools(ctx.messages)).toHaveLength(0);
				expect(opts?.maxTokens).toBe(1280); expect(opts?.maxRetries).toBe(0);
				const raw = getMessageText(ctx.messages.at(-1));
				expect(raw).toContain("工作摘要，热点索引 #7"); expect(raw).toContain("修订：只保留本地草稿"); expect(raw).not.toContain("ORIGINAL");
				return answer;
			}]);
			expect(await coach(fixture())).toBe(expected.document);
			expect(scan).not.toHaveBeenCalled();
			const chosenCoach = createHandoffCoach({ models, events, tasks, canRun: () => true,
				selected: () => ({ provider, model: "note", thinkingLevel: "high" }) });
			expect(models.levelsFor(provider, "note")).toContain("high");
			h.setResponses([(_ctx, opts) => { expect(opts?.reasoning).toBe("high"); return answer; }]);
			expect(await chosenCoach(fixture())).toBe(expected.document);
			const missingCoach = createHandoffCoach({ models, events, tasks, canRun: () => true,
				selected: () => ({ provider, model: "no-longer-configured", thinkingLevel: "off" }) });
			h.setResponses([answer]);
			await expect(missingCoach(fixture())).rejects.toThrow("HANDOFF_COACH_UNAVAILABLE");
			expect(h.getPendingResponseCount()).toBe(1);
			const lookup=fauxAssistantMessage(JSON.stringify({read:"#7"}));
			h.setResponses([lookup,ctx=>{
				const page=JSON.parse(getMessageText(ctx.messages.at(-1)));
				expect(page.source).toMatchObject({ref,text:"ORIGINAL",status:"ok"});
				return answer;
			}]);
			expect(await coach(fixture())).toBe(expected.document);
			expect(scan.mock.calls.every(([options])=>options?.key === "chat:7" || (options?.toSeq !== undefined && options.afterSeq === options.toSeq - 1))).toBe(true);
			events.append("chat_message",{n:7,role:"user",text:"ORIGINAL",delivery:{status:"interrupted"}});
			events.append("chat_message",{n:7,role:"user",text:"ORIGINAL",delivery:{status:"cancelled"}});
			h.setResponses([lookup,ctx=>{
				const page=JSON.parse(getMessageText(ctx.messages.at(-1)));
				expect(page.source.status).toBe("missing"); expect(JSON.stringify(page)).not.toContain("ORIGINAL");
				return lookup;
			},answer]);
			await expect(coach(fixture())).rejects.toThrow("INVALID_DOCUMENT");
			expect(h.getPendingResponseCount()).toBe(1);
			const withdrawnProjection = fixture();
			events.append("chat_message",{n:8,role:"user",text:"QUEUED-BODY",delivery:{status:"queued"}});
			events.append("chat_message",{n:9,role:"user",text:"FAILED-BODY",delivery:{status:"failed",notStarted:true}});
			events.append("chat_message",{n:10,role:"user",text:"RETAINED-BODY",delivery:{status:"done"}});
			withdrawnProjection.messages = [
				{role:"user",content:[{type:"text",text:"[User message #7]\nORIGINAL"},{type:"text",text:"RETRACTED-ATTACHMENT"}],timestamp:1},
				{role:"user",content:"[User message #8]\nQUEUED-BODY",timestamp:2},
				{role:"user",content:"[User message #9]\nFAILED-BODY",timestamp:3},
				{role:"user",content:"[User message #10]\nRETAINED-BODY",timestamp:4},
			];
			scan.mockClear();
			h.setResponses([ctx=>{
				const raw = getMessageText(ctx.messages.at(-1));
				expect(raw).not.toMatch(/ORIGINAL|RETRACTED-ATTACHMENT|QUEUED-BODY|FAILED-BODY/);
				expect(raw).toMatch(/#7.*cancelled.*#8.*queued.*#9.*failed.*RETAINED-BODY/);
				return answer;
			}]);
			expect(await coach(withdrawnProjection)).toBe(expected.document);
			expect(scan.mock.calls.map(([options])=>options?.key)).toEqual(["chat:7","chat:8","chat:9","chat:10"]);
			h.setResponses([fauxAssistantMessage(JSON.stringify({read:"#7"})),answer]);
			const partial=fixture(); partial.messages=[{role:"user",content:"可查 #71",timestamp:0}];
			await expect(coach(partial)).rejects.toThrow("INVALID_LOOKUP");
			expect(h.getPendingResponseCount()).toBe(1);
			const huge=fixture();
			huge.messages=[{role:"user",content:"汉".repeat(50_000),timestamp:0}];
			await expect(coach(huge)).rejects.toThrow("HANDOFF_BUDGET");
			expect(h.getPendingResponseCount()).toBe(1);
			// Faux does not serialize a provider-specific wire body. Exercise the same
			// pre-transport hook with an adapter body that has no output limit field.
			const transport = vi.fn();
			const adapter = vi.spyOn(runtime, "completeSimple").mockImplementationOnce(async (model, _context, opts)=>{
				await opts?.onPayload?.({input:"output limit unsupported"}, model);
				transport();
				return answer;
			});
			await expect(coach(fixture())).rejects.toThrow("HANDOFF_BUDGET");
			expect(transport).not.toHaveBeenCalled();
			const chosen = models.selection()!;
			const selection = vi.spyOn(models, "selection").mockReturnValueOnce({ ...chosen,
				model: { ...chosen.model, api: "openai-codex-responses", maxTokens: 1024 } });
			adapter.mockClear();
			await expect(coach(fixture())).rejects.toThrow(/Native Codex has no hard output limit/);
			expect(adapter).not.toHaveBeenCalled();
			const levels = vi.spyOn(models, "levelsFor").mockReturnValue(["off", "medium", "high"]);
			const request = fixture();
			request.budget = { summary: 4096, index: 1024 };
			for (const [level, adaptive, limit] of [
				["off", false, 5120], ["medium", false, 13312], ["high", false, 16384], ["medium", true, 5120],
			] as const) {
				const model = { ...chosen.model, api: "anthropic-messages" as const, contextWindow: 131072,
					maxTokens: 16384, compat: { forceAdaptiveThinking: adaptive } };
				selection.mockReturnValueOnce({ ...chosen, model, thinkingLevel: level });
				adapter.mockImplementationOnce(async (_, context, options) => {
					let payload: unknown;
					await streamSimple(model, normalizeContext(context), {
						...options, apiKey: "faux",
						fetch: async () => { throw Error("offline only"); },
						onPayload(body) {
							payload = body;
							throw Error("stop before transport");
						},
					}).result();
					expect(payload).toMatchObject({ max_tokens: limit });
					await options?.onPayload?.(payload, model);
					return answer;
				});
				expect(await coach(request)).toBe(expected.document);
			}
			levels.mockRestore();
			selection.mockRestore();
			adapter.mockRestore();
		} finally {events.close();h.cleanup();}
	});
});
