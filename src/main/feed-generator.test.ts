import { test } from "node:test";
import assert from "node:assert/strict";
import { buildFeedInput, createFeedGenerator, parseFeedDraft } from "./feed-generator.ts";
import type { GeneratorInput, RawItem } from "../feed/index.ts";

const item = (id: string, title: string): RawItem => ({
	sourceId: "test", externalId: id, url: `https://example.com/${id}`,
	title, text: `${title} 的正文`, publishedAt: "2026-12-15T08:00:00Z", fetchedAt: "2026-12-15T09:00:00Z",
});

const input = (): GeneratorInput => {
	const a = item("a", "Agent framework v2 released");
	const b = item("b", "Database adds vector indexes");
	return {
		brief: "关注 AI agent 框架",
		window: { from: "2026-12-14T09:00:00Z", to: "2026-12-15T09:00:00Z" },
		clusters: [
			{ id: "c1", items: [a], representative: a },
			{ id: "c2", items: [b], representative: b },
		],
		recentUnitTitles: ["昨天的简报"],
		limits: { maxClusters: 10, maxChars: 4000 },
	};
};

test("buildFeedInput carries brief, citation ids and recent titles", () => {
	const text = buildFeedInput(input());
	assert.ok(text.includes("关注 AI agent 框架"));
	assert.ok(text.includes("引用 id：test:a"));
	assert.ok(text.includes("引用 id：test:b"));
	assert.ok(text.includes("昨天的简报"));
	assert.ok(text.includes("4000"));
});

test("parseFeedDraft accepts fenced JSON and dedupes citations", () => {
	const draft = parseFeedDraft(
		`\`\`\`json\n${JSON.stringify({ title: "标题", kicker: "今日", bodyMd: "正文", citations: ["test:a", "test:a"], why: "与 brief 相关" })}\n\`\`\``,
		input(),
	);
	assert.equal(draft?.title, "标题");
	assert.deepEqual(draft?.citations, ["test:a"]);
});

test("parseFeedDraft returns null on skip and throws on fabricated citation", () => {
	assert.equal(parseFeedDraft('{"skip":true,"reason":"无关"}', input()), null);
	assert.throws(
		() => parseFeedDraft(JSON.stringify({ title: "t", bodyMd: "b", citations: ["test:nope"], why: "w" }), input()),
		/不存在的条目/,
	);
	assert.throws(() => parseFeedDraft("没有 JSON", input()), /没有 JSON/);
});

test("generator returns model draft when session output is valid", async () => {
	const generator = createFeedGenerator({
		runSession: async () => JSON.stringify({ title: "模型标题", bodyMd: "模型正文", citations: ["test:a"], why: "命中 brief" }),
	});
	const draft = await generator.generate(input());
	assert.equal(draft?.title, "模型标题");
	assert.deepEqual(draft?.citations, ["test:a"]);
});

test("generator falls back to labelled mock on session failure", async () => {
	const generator = createFeedGenerator({
		runSession: async () => { throw new Error("未选择模型"); },
	});
	const draft = await generator.generate(input());
	assert.ok(draft);
	assert.ok(draft.why.includes("已回退为确定性摘要"));
	assert.ok(draft.why.includes("未选择模型"));
	assert.deepEqual(draft.citations.sort(), ["test:a", "test:b"]);
});

test("generator falls back when draft fails the validation gate", async () => {
	const generator = createFeedGenerator({
		// 正文超限：verifyDraft 预检不过，不进管线被整篇拒。
		runSession: async () => JSON.stringify({ title: "t", bodyMd: "x".repeat(4001), citations: ["test:a"], why: "w" }),
	});
	const draft = await generator.generate(input());
	assert.ok(draft?.why.includes("未过校验门"));
});

test("generator propagates model skip as null without fallback", async () => {
	const generator = createFeedGenerator({
		runSession: async () => '{"skip":true,"reason":"都与 brief 无关"}',
	});
	assert.equal(await generator.generate(input()), null);
});
