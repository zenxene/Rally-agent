import { fauxAssistantMessage, fauxToolCall } from "@rally/ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ContinuityDraft, ContinuitySnapshot } from "../../src/core/compaction/continuity.ts";
import { createHarness, type Harness } from "./harness.ts";

const ref = "chat:3:0:fixture";
const activeSource = { ref, text: "改成只保存草稿，不能发。", role: "user" };
function draft(source = ref): ContinuityDraft {
	return {
		sections: {
			focus: [{ text: "未完成的周报草稿", refs: [source] }],
			requirements: [{ text: "只做草稿", refs: [source] }],
			state: [],
			decisions: [],
			open: [{ text: "送达结果未知", refs: [] }],
			lookup: [],
		},
	};
}

describe("live continuity compaction (offline)", () => {
	let harness: Harness | undefined;
	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});
	async function setup(contextWindow = 128000) {
		harness = await createHarness({
			models: [{ id: "offline", contextWindow, maxTokens: 4096 }],
			initialActiveToolNames: [],
			settings: { compaction: { enabled: false, reserveTokens: 512 } },
		});
		const snapshot: ContinuitySnapshot = { revision: "rev1", through: 3, requiredSources: [activeSource] };
		harness.session.setContinuityCompaction({ readSnapshot: () => snapshot });
		harness.setResponses([fauxAssistantMessage("原历史回执，不是新授权")]);
		await harness.session.prompt("旧历史，另有承诺");
		return { ...harness, snapshot };
	}

	it("commits zero fixed closed tail, keeps original raw history and injects protected source", async () => {
		const h = await setup();
		h.setResponses([
			(context) => {
				expect(JSON.stringify(context.messages)).toContain("原历史回执，不是新授权");
				return fauxAssistantMessage(JSON.stringify(draft()));
			},
		]);
		const result = await h.session.compact();
		const entry = h.sessionManager.getBranch().at(-1);
		expect(entry).toMatchObject({
			type: "compaction",
			firstKeptEntryId: entry?.id,
			details: { continuity: { total: 1, through: 3 } },
		});
		expect(result.summary).toContain(activeSource.text);
		expect(result.summary).toContain("不要重发");
		expect(h.sessionManager.getBranch()).toContainEqual(
			expect.objectContaining({ type: "message", message: expect.objectContaining({ role: "user" }) }),
		);
		expect(h.sessionManager.buildSessionProjection().messages.filter((message) => message.role !== "system")).toEqual(
			[expect.objectContaining({ role: "compactionSummary", summary: result.summary })],
		);
	});

	it("preserves 3000 Chinese characters outside the 4096 summary allowance, including on the next turn", async () => {
		const h = await setup(16384);
		const original = "甲乙丙丁戊".repeat(600);
		h.snapshot.requiredSources = [{ ...activeSource, text: original }];
		const succinct = JSON.stringify(draft());
		h.setResponses([fauxAssistantMessage(succinct)]);
		expect((await h.session.compact()).summary).toContain(original);
		let observed = 0;
		h.setResponses([
			(context) => {
				expect(JSON.stringify(context.messages).split(original)).toHaveLength(2);
				observed++;
				return fauxAssistantMessage("closed");
			},
			(context) => {
				// Reuse the prose/index, but get verbatim evidence fresh from the host (not twice).
				expect(JSON.stringify(context.messages).split(original)).toHaveLength(2);
				observed++;
				return fauxAssistantMessage(succinct);
			},
		]);
		await h.session.prompt("继续核对");
		expect((await h.session.compact()).summary).toContain(original);
		expect(observed).toBe(2);
	});

	it("skips bulky escaped evidence without losing a smaller source later in the archive", async () => {
		const h = await setup(16384);
		const early = { ref: "chat:5:0:fixture", text: "早期记录：允许查看。", role: "user" };
		const later = { ref: "chat:6:0:fixture", text: "较小但相关的后续要求。", role: "user" };
		const bulky = '\u0000"\n𠮷'.repeat(5000);
		h.snapshot.evidence = [
			early,
			...Array.from({ length: 1000 }, (_, n) => ({ ref: `history:${n}`, text: bulky, role: "user" })),
			later,
		];
		h.setResponses([(context) => {
			const message = context.messages.findLast(item => item.role === "user")!;
			const payload = JSON.parse(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
			expect(payload.evidence).toEqual([early, later]);
			expect(payload.omittedEvidence).toBe(1000);
			expect(payload.required[0].text).toBe(activeSource.text);
			return fauxAssistantMessage(JSON.stringify(draft()));
		}]);
		expect((await h.session.compact()).summary).toContain(activeSource.text);
	});


	it("rejects an oversized generated summary even when the protected original has its own allowance", async () => {
		const h = await setup(32768);
		const before = h.sessionManager.getLeafId();
		h.snapshot.requiredSources = [{ ...activeSource, text: "原".repeat(3000) }];
		const oversized = draft();
		oversized.sections.focus[0].text = "大".repeat(3000);
		h.setResponses([fauxAssistantMessage(JSON.stringify(oversized))]);
		await expect(h.session.compact()).rejects.toThrow("summary exceeds its budget");
		expect(h.sessionManager.getLeafId()).toBe(before);
	});

	it("charges the protected appendix against the live Router request and retains history on overflow", async () => {
		const h = await setup(12288);
		const before = h.sessionManager.getLeafId();
		const original = "原".repeat(3000);
		h.snapshot.requiredSources = [{ ...activeSource, text: original }];
		h.session.setContinuityCompaction({
			readSnapshot: () => h.snapshot,
			async previewContext(messages) {
				expect(JSON.stringify(messages)).toContain(original);
				// Neither the ~8k live facts nor the ~4.5k original alone fills the model.
				return [
					...messages,
					{ role: "custom", display: false, customType: "live-facts", timestamp: 0, content: "x".repeat(24000) },
				];
			},
		});
		h.setResponses([fauxAssistantMessage(JSON.stringify(draft()))]);
		await expect(h.session.compact()).rejects.toThrow("candidate with live context does not fit");
		expect(h.sessionManager.getLeafId()).toBe(before);
	});

	it("leaves the entire unclosed request and tool protocol after the projected checkpoint", async () => {
		const h = await setup();
		const userId = h.sessionManager.appendMessage({
			role: "user",
			content: "完整保留我的最新改口：只保存第二份草稿。",
			timestamp: 3,
		});
		const call = fauxToolCall("fake_save", { version: 2 });
		h.sessionManager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
		h.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "结果仍未知" }],
			timestamp: 4,
			isError: true,
		});
		h.setResponses([fauxAssistantMessage(JSON.stringify(draft()))]);
		const result = await h.session.compact();
		expect(result.firstKeptEntryId).toBe(userId);
		const tail = h.sessionManager.buildSessionProjection().messages.slice(-3);
		expect(tail).toMatchObject([
			{ role: "user", content: "完整保留我的最新改口：只保存第二份草稿。" },
			{ role: "assistant", stopReason: "toolUse" },
			{ role: "toolResult", toolCallId: call.id },
		]);
	});

	it("uses the same candidate workflow during request-pressure compaction, then sends the untouched latest request", async () => {
		harness = await createHarness({
			models: [{ id: "4k", contextWindow: 4096, maxTokens: 512 }],
			initialActiveToolNames: [],
			settings: { compaction: { enabled: true, reserveTokens: 512, keepRecentTokens: 20000 } },
		});
		const h = harness;
		h.session.setContinuityCompaction({
			readSnapshot: () => ({ revision: "rev1", through: 3, requiredSources: [activeSource] }),
		});
		h.sessionManager.appendMessage({ role: "user", content: "已关闭事项：旧资料归档", timestamp: 1 });
		h.sessionManager.appendMessage(fauxAssistantMessage("OLD_BODY " + "x".repeat(12400)));
		let calls = 0;
		h.setResponses([
			(context) => {
				calls++;
				expect(JSON.stringify(context)).toContain("只保存草稿");
				return fauxAssistantMessage(JSON.stringify(draft()));
			},
			(context) => {
				calls++;
				const sent = JSON.stringify(context);
				expect(sent).toContain("最新需求原样：不要投递");
				expect(sent).toContain("热点索引");
				expect(sent).not.toContain("OLD_BODY");
				return fauxAssistantMessage("now closed");
			},
		]);
		await h.session.prompt("最新需求原样：不要投递");
		expect(calls).toBe(2);
		expect(h.session.getLastAssistantText()).toBe("now closed");
		expect(h.sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
	});

	it.each(["invalid reference", "runtime changed", "generation failure"] as const)(
		"preserves the prior projection when %s",
		async (failure) => {
			const h = await setup();
			const before = h.sessionManager.getLeafId();
			const projection = h.sessionManager.buildSessionProjection().messages;
			h.setResponses([
				() => {
					if (failure === "runtime changed") h.snapshot.revision = "rev2";
					if (failure === "generation failure") return fauxAssistantMessage("", { stopReason: "length" });
					return fauxAssistantMessage(
						JSON.stringify(draft(failure === "invalid reference" ? "tool:forged" : ref)),
					);
				},
			]);
			await expect(h.session.compact()).rejects.toThrow(
				failure === "runtime changed" ? "CONTINUITY_STALE" : "CONTINUITY_INVALID",
			);
			expect(h.sessionManager.getLeafId()).toBe(before);
			expect(h.sessionManager.buildSessionProjection().messages).toEqual(projection);
		},
	);

	it("resumes a legacy checkpoint without running a rebuild or requiring receipts from the summarizer", async () => {
		const h = await setup();
		const oldRef = "tool:4:0:previously-admitted";
		const previous = "旧工作摘要\n\n## 热点索引（原文引用）\n- " + oldRef;
		const protectedBefore = "过去的宿主附录，仅属于当时的任务。";
		h.sessionManager.appendCompaction(previous + protectedBefore, null, 50, {
			continuity: { total: 4, through: 2, appendixOffset: previous.length, refs: [oldRef],
				depth: 4, verifiedThrough: 1, verifiedRefs: ["obsolete"], coverage: { reviewed: 1 } },
		});
		h.sessionManager.appendMessage({ role: "user", content: "继续核对，不执行新的操作", timestamp: 4 });
		h.sessionManager.appendMessage(fauxAssistantMessage("已检查"));
		let calls = 0;
		h.setResponses([ctx => {
			calls++;
			const payload = JSON.stringify(ctx.messages);
			expect(payload).toContain(previous.split("\n")[0]);
			expect(payload).toContain(oldRef);
			expect(payload).not.toContain(protectedBefore);
			return fauxAssistantMessage(JSON.stringify(draft(oldRef)));
		}]);
		const result = await h.session.compact();
		expect(calls).toBe(1);
		expect(result.summary).toContain(activeSource.text);
		expect(result.summary).toContain(oldRef);
		expect(result.details).toEqual({ continuity: {
			total: 5, through: 3, appendixOffset: expect.any(Number), refs: [oldRef],
		} });
	});

	it("rejects a draft that fits by itself but not with live prompt additions", async () => {
		const h = await setup();
		const old = h.sessionManager.getLeafId();
		h.session.setContinuityCompaction({
			readSnapshot: () => h.snapshot,
			async previewContext(messages) {
				return [
					...messages,
					{
						role: "custom",
						display: false,
						customType: "large-live-state",
						timestamp: 0,
						content: "live".repeat(200000),
					},
				];
			},
		});
		h.setResponses([fauxAssistantMessage(JSON.stringify(draft()))]);
		await expect(h.session.compact()).rejects.toThrow("candidate with live context does not fit");
		expect(h.sessionManager.getLeafId()).toBe(old);
	});
});
