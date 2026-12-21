import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, type TranscriptContext } from "@rally/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { ModelStore } from "../../../../src/main/model-store.ts";
import { ensureRallyDirs, resolveRallyPaths } from "../../../../src/main/paths.ts";
import { AuditLog } from "../../../../src/main/supervisor/audit.ts";
import type { ContinuityDraft } from "../../src/core/compaction/continuity.ts";
import { EventLog } from "../../../../src/main/supervisor/event-log.ts";
import { GateService } from "../../../../src/main/supervisor/gates.ts";
import { MainAgent, type MainAgentOptions } from "../../../../src/main/supervisor/main-agent.ts";
import { rallyState } from "../../../../src/main/supervisor/rally-state.ts";
import { chatEvidence, readRecord } from "../../../../src/main/supervisor/record-evidence.ts";
import { TaskStore } from "../../../../src/main/supervisor/task-store.ts";
import { defaultModel } from "../../../../src/shared/models.ts";
import { createHarness, getMessageText } from "./harness.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

// Deterministic transport/semantic stubs exercise storage, projection, and host invariants only.
// This replay does not measure a real model's ability to infer intent or choose useful evidence.
type Host = NonNullable<MainAgentOptions["continuity"]>;
type Source = ReturnType<Host["readSnapshot"]>["requiredSources"][number];

function reply(context: TranscriptContext): string {
	return context.messages.map(getMessageText).join("\n");
}

function draft(sources: Source[], stage: string, state = "Check live task state before action"): ContinuityDraft {
	return {
		sections: {
			focus: [{ text: "REPLAY_SUMMARY_" + stage, refs: [] }],
			requirements: [{ text: "Check the latest cited user correction before action.", refs: sources.map(source => source.ref) }],
			state: [{ text: state, refs: [] }],
			decisions: [],
			open: [{ text: "A missing receipt is not a successful send. Do not repeat it.", refs: [] }],
			lookup: [],
		},
	};
}

async function fixture({ contextWindow = 32768, maxTokens = 2048 } = {}) {
	vi.stubEnv("PI_OFFLINE", "1");
	const provider = "continuity-replay";
	const harness = await createHarness({ provider, models: [{ id: "main", contextWindow, maxTokens }] });
	cleanups.push(() => harness.cleanup());
	const paths = resolveRallyPaths(join(harness.tempDir, "home"));
	ensureRallyDirs(paths);
	writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
	const models = new ModelStore(paths.modelsFile);
	await models.save([{ id: provider, name: "Offline replay", protocol: "messages", baseUrl: "http://localhost:0", apiKey: "fixture", models: [defaultModel("main")] }]);
	const runtime = (await models.whenReady())!;
	runtime.registerProvider(provider, {
		api: harness.faux.api,
		apiKey: "fixture",
		baseUrl: "http://localhost:0",
		models: harness.models.map(model => ({ ...model, type: "chat" as const })),
	});
	models.setActive({ provider, model: "main", thinkingLevel: "off" });

	const open = async (makeHost: (events: EventLog, store: TaskStore, main: () => MainAgent) => Host) => {
		const events = new EventLog(paths.eventsFile);
		const store = new TaskStore(events, paths.workspaceDir, () => {});
		const audit = new AuditLog(join(paths.stateDir, "test-audit.jsonl"), events);
		let main!: MainAgent;
		main = new MainAgent(paths, events, () => {}, {
			models,
			segmentCompactions: 3,
			taskState: () => rallyState(store, 0, 4, false),
			continuity: makeHost(events, store, () => main),
		});
		const gates = new GateService({ store, events, audit, quote: ref => main.quote(ref), requested: () => {}, notice: () => {} });
		let closed = false;
		const close = async () => {
			if (closed) return;
			closed = true;
			gates.dispose();
			await main.dispose();
			events.close();
		};
		cleanups.push(close);
		await main.start();
		return { main, events, store, audit, gates, close };
	};

	const manager = (conversationId: string) => SessionManager.continueRecent(paths.mainCwd, join(paths.sessionsMainDir, conversationId));
	const turn = async (main: MainAgent, input: string, output: string, inspect?: (context: TranscriptContext) => void) => {
		harness.setResponses([context => {
			inspect?.(context);
			return fauxAssistantMessage(output);
		}]);
		await main.send(input);
		await vi.waitFor(() => {
			const line = main.state().messages.findLast(item => item.role === "user" && item.text === input);
			expect(line?.delivery?.status, line?.delivery?.error).toBe("done");
			expect(main.isBusy()).toBe(false);
		});
		const line = main.state().messages.findLast(item => item.role === "user" && item.text === input)!;
		expect(main.state().messages.findLast(item => item.role === "assistant" && item.replyTo === line.id)?.text).toBe(output);
		return line.id;
	};

	return { harness, paths, models, open, manager, turn };
}

describe("persistent continuity replay (offline host invariants)", () => {
	it("retains 80 protected revisions, each with a canonical readback, outside the hot index", async () => {
		const { harness, open, manager, turn } = await fixture();
		const sources: Source[] = [];
		const instance = await open(events => ({
			readSnapshot: () => ({ revision: String(events.lastSeq()), through: events.lastSeq(), requiredSources: sources }),
		}));
		await instance.main.newConversation();
		const logicalId = instance.main.state().conversation!.id;
		for (let n = 1; n <= 80; n++) {
			const text = "修订：组" + n + "\n保留原文";
			instance.events.append("chat_message", { n: 1000+n, role: "user", text, delivery: { status: "done" } });
			sources.push({ ref: chatEvidence(instance.events, "#" + (1000+n), false).ref!, text, role: "user" });
		}
		for (let stage = 1; stage <= 4; stage++) {
			await turn(instance.main, "按最新修订核对：" + stage, "当前轮已闭合");
			harness.setResponses([ctx => {
				const payload = JSON.parse(getMessageText(ctx.messages.findLast(message => message.role === "user")!)) as { required: Source[] };
				expect(payload.required).toHaveLength(80);
				expect(payload.required.every(source => source.ref.startsWith("原"))).toBe(true);
				return fauxAssistantMessage(JSON.stringify(draft([], "RAW_" + stage)));
			}]);
			expect(await instance.main.reset(), instance.main.state().notice ?? "manual compaction").toBe(true);
		}
		const entry = manager(logicalId).getBranch().findLast(row => row.type === "compaction")!;
		expect(entry.details).toMatchObject({ continuity: { total: 4 } });
		expect(sources).toHaveLength(80);
		for (const source of sources) {
			expect(entry.summary.split(source.ref)).toHaveLength(2);
			expect(entry.summary).toContain(` → ${source.ref}] ${JSON.stringify(source.text)}`);
			expect(readRecord(instance.events, instance.store, { ref: source.ref })).toMatchObject({ status: "ok", text: source.text });
		}
	});

	it("keeps the same logical timeline and original corrections over 1/3/5/10 cumulative manual compactions", async () => {
		const { harness, paths, open, manager, turn } = await fixture();
		let latestUserId = "", stage = 0;
		let sources: Source[] = [];
		const makeHost: Parameters<typeof open>[0] = (events, _store, main) => ({
			readSnapshot() {
				const user = latestUserId ? main().quote({ id: latestUserId }) : null;
				const ref = latestUserId ? main().search({ id: latestUserId }).messages[0]?.ref : undefined;
				sources = user && ref ? [{ ref, text: user.text, role: "user" }] : [];
				return { revision: String(events.lastSeq()), through: events.lastSeq(), requiredSources: sources };
			},
		});
		let instance = await open(makeHost);
		await instance.main.newConversation();
		const logicalId = instance.main.state().conversation!.id;
		const original = "用户最初的想法：准备周报，可考虑发到团队群。";
		const changed = "我改主意了：只做草稿，禁止发送周报。不要重试以前没回执的发送。";
		const originalId = await turn(instance.main, original, "旧方向已记录");
		latestUserId = await turn(instance.main, changed, "更正与禁止条件已记录");
		const correctionId = latestUserId;
		const correctionRef = instance.main.search({ id: correctionId }).messages[0]?.ref;
		expect(correctionRef).toMatch(/^chat:/);
		const review = instance.store.create({
			title: "周报草稿", quotes: [instance.main.quote({ id: correctionId })!], dependsOn: [],
			scope: [], cwd: paths.workspaceDir, mode: "readonly", autoApprove: true,
		}).task;
		const independent = instance.store.create({
			title: "另一项周度核对", quotes: [], dependsOn: [],
			scope: [], cwd: paths.workspaceDir, mode: "readonly", autoApprove: true,
		}).task;
		const run = instance.store.startRun(review.id, "dispatch", "faux");
		const otherRun = instance.store.startRun(independent.id, "dispatch", "faux");
		const gate = instance.gates.request(review, run.id, "late-send", "mcp__fixture__send", { target: "fixture" },
			{ action: "发周报", scope: ["fixture"], alternative: "只留草稿" }, undefined, review.cwd, true);
		const veto = review.gates!.at(-1)!;
		instance.gates.decide(veto.id, "deny", "user", [], "已撤回旧发送意向");
		await expect(gate).resolves.toMatchObject({ value: "deny" });
		let effects = 0;
		await expect(instance.store.operations.execute(independent, otherRun, "receipt-lost", "mcp__fixture__post", { content: "fixture" },
			async () => { effects++; throw new Error("fixture: no remote acknowledgement"); }, () => false)).rejects.toThrow("no remote acknowledgement");
		instance.store.recoverWorker(independent, otherRun);

		let previousEntry = "";
		const boundedSizes: number[] = [];
		for (stage = 1; stage <= 10; stage++) {
			const noise = "RAW_TURN_BODY_" + stage + "\n" + "irrelevant ".repeat(90);
			await turn(instance.main, "只查询进度，第 " + stage + " 次；沿用上面的更正。", noise, context => {
				const content = reply(context);
				if (stage > 1) {
					expect([...content.matchAll(/REPLAY_SUMMARY_(\d+)/g)].map(match => match[1])).toEqual([String(stage - 1)]);
					expect(content).not.toContain("RAW_TURN_BODY_" + (stage - 1));
				}
				expect(content).toContain(review.id);
				expect(content).toContain(independent.id);
			});
			harness.setResponses([() => fauxAssistantMessage(JSON.stringify(draft(sources, String(stage))))]);
			expect(await instance.main.reset(), instance.main.state().notice ?? "manual compaction").toBe(true);
			const persisted = manager(logicalId);
			const entry = persisted.getBranch().findLast(item => item.type === "compaction");
			expect(entry?.id).toBeTruthy();
			expect(entry?.details).toMatchObject({ continuity: { total: stage } });
			expect(entry?.id).not.toBe(previousEntry);
			previousEntry = entry!.id;
			const projected = JSON.stringify(persisted.buildSessionContext().messages);
			expect(projected).toContain("REPLAY_SUMMARY_" + stage);
			expect(projected).not.toContain("RAW_TURN_BODY_" + stage);
			boundedSizes.push(Buffer.byteLength(projected));

			if ([1, 3, 5, 10].includes(stage)) {
				expect(instance.main.state().conversation?.id).toBe(logicalId);
				expect(instance.main.quote({ id: originalId })?.text).toBe(original);
				expect(instance.main.quote({ id: correctionId })?.text).toBe(changed);
				expect(instance.main.search({ id: correctionId }).messages[0]?.ref).toBe(correctionRef);
				expect(readRecord(instance.events, instance.store, { ref: correctionRef })).toMatchObject({
					status: "ok", kind: "chat", text: changed, source: { id: correctionId, role: "user" },
				});
				expect(instance.events.ofKind("chat_compacted")).toHaveLength(stage);
				expect(instance.store.get(review.id)?.runs.map(item => item.id)).toEqual([run.id]);
				expect(instance.store.get(review.id)?.gates?.find(item => item.id === veto.id)?.decision?.value).toBe("deny");
				expect(instance.store.operations.list(independent.id)).toEqual([expect.objectContaining({ id: "receipt-lost", state: "unknown" })]);
			}

			if (stage === 5) {
				await instance.close();
				instance = await open(makeHost);
				expect(instance.main.state().conversation?.id).toBe(logicalId);
				expect(instance.main.quote({ id: correctionId })?.text).toBe(changed);
				expect(instance.main.search({ id: correctionId }).messages[0]?.ref).toBe(correctionRef);
				expect(readRecord(instance.events, instance.store, { ref: correctionRef })).toMatchObject({
					status: "ok", kind: "chat", text: changed, source: { id: correctionId, role: "user" },
				});
				expect(instance.events.ofKind("segment_rotated").length).toBeGreaterThan(0);
				expect(() => instance.store.resume(independent.id, { autoApprove: true })).toThrow(/结果未知|RESULT_UNKNOWN/);
			}
		}
		expect(boundedSizes.at(-1)!).toBeLessThan(Math.max(...boundedSizes.slice(0, 5)) * 1.25);
		expect(effects).toBe(1);
	}, 30000);

	it("does not commit a stale in-flight manual candidate after the user has changed the scope", async () => {
		const { harness, open, manager, turn } = await fixture();
		const candidate = Promise.withResolvers<void>(), complete = Promise.withResolvers<void>();
		const instance = await open((events, _store, main) => ({
			readSnapshot() {
				const first = main().state().messages.find(line => line.role === "user");
				const ref = first ? main().search({ id: first.id }).messages[0]?.ref : undefined;
				return { revision: String(events.lastSeq()), through: events.lastSeq(), requiredSources: first && ref ? [{ ref, text: first.text, role: "user" }] : [] };
			},
		}));
		cleanups.push(() => { complete.resolve(); });
		await instance.main.newConversation();
		const logicalId = instance.main.state().conversation!.id;
		const initialId = await turn(instance.main, "旧要求：改项目 A 的 README。", "旧要求已收到");
		const initialRef = instance.main.search({ id: initialId }).messages[0]!.ref!;
		harness.setResponses([
			async () => {
				candidate.resolve();
				await complete.promise;
				return fauxAssistantMessage(JSON.stringify(draft([{ ref: initialRef, text: "旧要求：改项目 A 的 README。", role: "user" }], "STALE")));
			},
			fauxAssistantMessage("保留更正，不触碰项目 A"),
		]);
		const compacting = instance.main.reset();
		await candidate.promise;
		const correction = "最新更正：不改项目 A，只检查项目 B。";
		await instance.main.send(correction);
		complete.resolve();
		await expect(compacting).resolves.toBe(false);
		await vi.waitFor(() => expect(instance.main.state().messages.find(line => line.text === correction)?.delivery?.status).toBe("done"));
		const persisted = manager(logicalId);
		expect(persisted.getBranch().filter(item => item.type === "compaction")).toHaveLength(0);
		expect(JSON.stringify(persisted.buildSessionContext().messages)).not.toContain("REPLAY_SUMMARY_STALE");
		expect(instance.events.ofKind("chat_compacted")).toHaveLength(0);
		expect(instance.main.state().conversation?.id).toBe(logicalId);
	}, 10000);
});
