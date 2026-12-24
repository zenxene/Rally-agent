import { describe, expect, it } from "vitest";
import { groupNeedsYou, needsYou, needsYouCount, waitingSince, type NeedsYouTask } from "./needs-you.ts";

const task = (partial: Partial<NeedsYouTask> & Pick<NeedsYouTask, "status">): NeedsYouTask => ({
	createdAt: 0,
	...partial,
});

describe("needs-you grouping", () => {
	it("maps every display status to exactly one group", () => {
		for (const status of ["needs_answer", "needs_gate", "pending_approval", "blocked", "interrupted", "failed"] as const) {
			expect(needsYou(status)).toBe(true);
		}
		for (const status of ["running", "queued", "done", "cancelled", "dropped"] as const) {
			expect(needsYou(status)).toBe(false);
		}
	});

	it("pins needs-input first, longest waiting on top", () => {
		const sections = groupNeedsYou([
			task({ status: "done", createdAt: 1, ended: { at: 900 } }),
			task({ status: "running", createdAt: 2, updatedAt: 800 }),
			task({ status: "needs_answer", createdAt: 3, attention: { escalatedAt: 500 } }),
			task({ status: "pending_approval", createdAt: 4, updatedAt: 100 }),
			task({ status: "queued", createdAt: 5, updatedAt: 700 }),
		]);
		expect(sections.map((section) => section.group)).toEqual(["needs_input", "working", "done"]);
		expect(sections[0].tasks.map((item) => item.status)).toEqual(["pending_approval", "needs_answer"]);
		expect(sections[1].tasks.map((item) => item.status)).toEqual(["running", "queued"]);
	});

	it("waitingSince prefers escalation stamps over activity", () => {
		expect(waitingSince(task({ status: "needs_gate", createdAt: 10, updatedAt: 999, gates: [{ escalatedAt: 300 }, { escalatedAt: 200, decision: {} }] }))).toBe(300);
		expect(waitingSince(task({ status: "blocked", createdAt: 10, updatedAt: 42 }))).toBe(42);
	});

	it("counts only needs-input tasks", () => {
		expect(needsYouCount([task({ status: "failed" }), task({ status: "running" }), task({ status: "done" })])).toBe(1);
	});
});
