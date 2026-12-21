import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelStore } from "../../../../src/main/model-store.ts";
import { ensureRallyDirs, resolveRallyPaths } from "../../../../src/main/paths.ts";
import { EventLog } from "../../../../src/main/supervisor/event-log.ts";
import { MainAgent } from "../../../../src/main/supervisor/main-agent.ts";

describe("Rally chat search history", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	});

	it("still finds messages from before a new conversation and a restart", async () => {
		const directory = mkdtempSync(join(tmpdir(), "rally-chat-history-"));
		cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
		const paths = resolveRallyPaths(directory);
		ensureRallyDirs(paths);
		const events = new EventLog(paths.eventsFile);
		cleanups.push(() => events.close());
		events.append("chat_message", { n: 366, role: "assistant", at: 1_000, text: "重启前的回答" });
		events.append("chat_message", { n: 367, role: "user", at: 2_000, text: "issues 都关" });
		events.append("chat_reset", { conversationId: "0f8fad5b-d9cb-469f-a165-70867728950e" });
		events.append("chat_message", { n: 370, role: "user", at: 3_000, text: "我回来了" });

		// A restart replays the log from the last reset, so only the current conversation is live.
		const models = new ModelStore(paths.modelsFile);
		await models.whenReady();
		const main = new MainAgent(paths, events, () => {}, { models });
		cleanups.push(() => {
			void main.dispose();
		});
		expect(main.state().messages.map((line) => line.id)).toEqual(["#370"]);
		expect(main.search({ id: "#367" }).messages.map((message) => message.text)).toEqual(["issues 都关"]);
		expect(main.search({ query: "issues" }).messages.map((message) => message.id)).toEqual(["#367"]);
		expect(main.search({ aroundId: "#367", limit: 3 }).messages.map((message) => message.id)).toEqual([
			"#370",
			"#367",
			"#366",
		]);
		expect(main.search({ id: "#370" }).messages[0].quotable).toBe(true);
		expect(main.search({ id: "#367" }).messages[0].quotable).toBe(false);
		expect(main.quote({ id: "#367" })).toBeNull();
	});
	it("restores a recent window plus a pinned reply, with originals and same-chat authority on demand", async () => {
		const directory = mkdtempSync(join(tmpdir(), "rally-chat-page-"));
		cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
		const paths = resolveRallyPaths(directory);
		ensureRallyDirs(paths);
		const events = new EventLog(paths.eventsFile, 2048);
		cleanups.push(() => events.close());
		const message = (n: number, role: string, text: string, data = {}) =>
			events.append("chat_message", { n, role, text, at: n, ...data });
		message(1, "assistant", "之前的本地方案");
		message(2, "user", "同意只写本地");
		message(3, "user", "未确定结果", {
			delivery: { status: "done", reply: { status: "unknown", text: "response" } },
		});
		message(4, "user", "不可被读取的已撤回原文", { delivery: { status: "queued" } });
		message(4, "user", "不可被读取的已撤回原文", { delivery: { status: "cancelled" } });
		for (let n = 5; n <= 215; n++) message(n, "assistant", `回复 ${n}`);

		const models = new ModelStore(paths.modelsFile);
		await models.whenReady();
		const main = new MainAgent(paths, events, () => {}, { models });
		cleanups.push(() => {
			void main.dispose();
		});
		const state = main.state();
		expect(state.messages).toHaveLength(163);
		expect(state.messages.find((line) => line.id === "#3")).toMatchObject({
			id: "#3",
			delivery: { reply: { status: "unknown" } },
		});
		const result = main.historyPage({ before: state.historyBefore, conversationId: "main" });
		expect(result.messages[0].id).toBe("#16");
		expect(result.messages.at(-1)?.id).toBe("#55");
		const earlier = main.historyPage({ before: result.next, conversationId: "main" });
		expect(earlier.messages[0].id).toBe("#1");
		expect(earlier.messages.at(-1)?.id).toBe("#15");
		const forward = main.historyPage({ after: 15, conversationId: "main" });
		expect(forward.messages).toEqual(result.messages);
		expect(forward.next).toBe(55);
		expect(main.historyPage({ after: forward.next, conversationId: "main" }).messages[0].id).toBe("#56");
		expect(main.historyPage({ after: 214, conversationId: "main" })).toMatchObject({ messages: [{ id: "#215" }], next: undefined });
		expect(main.historyPage({ after: 215, conversationId: "main" }).messages).toEqual([]);
		expect(() => main.historyPage({ before: 30, after: 15, conversationId: "main" })).toThrow("CHAT_HISTORY_CURSOR_INVALID");
		expect(main.quote({ id: "#2", withProposal: true })?.text).toBe("之前的本地方案\n\n同意只写本地");
		expect(main.search({ query: "只写本地" }).messages).toMatchObject([{ id: "#2", quotable: true }]);
		expect(main.search({ id: "#4" }).messages).toEqual([]);
		expect(() => main.historyPage({ before: result.next, conversationId: "a prior conversation" })).toThrow(
			"CHAT_HISTORY_CURSOR_INVALID",
		);
	});

	it("scopes legacy non-monotonic message IDs by reset sequence, not old numeric maximum", async () => {
		const directory = mkdtempSync(join(tmpdir(), "rally-chat-legacy-"));
		cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
		const paths = resolveRallyPaths(directory);
		ensureRallyDirs(paths);
		const events = new EventLog(paths.eventsFile, 2048);
		cleanups.push(() => events.close());
		const current = "0f8fad5b-d9cb-469f-a165-70867728950e";
		events.append("chat_message", { n: 9000, role: "user", at: 10, text: "旧会话高编号" });
		events.append("chat_reset", { conversationId: current });
		events.append("chat_message", { n: 5, role: "user", at: 20, text: "新会话低编号" });
		const models = new ModelStore(paths.modelsFile);
		await models.whenReady();
		const main = new MainAgent(paths, events, () => {}, { models });
		cleanups.push(() => {
			void main.dispose();
		});
		expect(main.state().messages.map((line) => line.id)).toEqual(["#5"]);
		expect(main.historyPage({ before: 9001, conversationId: current }).messages.map((line) => line.id)).toEqual([
			"#5",
		]);
		expect(main.historyPage({ after: 1, conversationId: current }).messages.map(line => line.id)).toEqual(["#5"]);
		expect(main.quote({ id: "#5" })?.text).toBe("新会话低编号");
		expect(main.quote({ id: "#9000" })).toBeNull();
	});
});
