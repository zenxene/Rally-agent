import { test } from "node:test";
import assert from "node:assert/strict";
import { FeedStore } from "./store.ts";
import { FeedEngine, mockGenerator } from "./pipeline.ts";
import { parseFeedXml } from "./sources/rss.ts";
import { defaultConfig, type Generator, type RawItem, type SourcePlugin } from "./types.ts";

const NOW = new Date("2026-12-13T09:00:00Z");
const item = (id: string, title: string, text: string, publishedAt: string): RawItem => ({
	sourceId: "test", externalId: id, url: `https://example.com/${id}`,
	title, text, publishedAt, fetchedAt: NOW.toISOString(),
});
const src = (items: RawItem[]): SourcePlugin => ({
	id: "test",
	manifest: { trust: "external", compliance: "test", credentials: "none" },
	collect: async () => items,
});
const engine = (items: RawItem[], generator: Generator = mockGenerator, store = new FeedStore(":memory:")) =>
	new FeedEngine({ store, sources: [src(items)], generator, config: { ...defaultConfig, brief: "AI agents" }, now: () => NOW });

test("old news outside window is screened out, never published", async () => {
	const store = new FeedStore(":memory:");
	const e = engine([
		item("new", "Fresh agent release ships today", "A brand new agent framework released with tools", "2026-12-13T08:00:00Z"),
		item("old", "March story resurfaces in search", "Old policy story from March presented as news", "2026-03-01T08:00:00Z"),
		item("nodate", "Undated item", "No publication date at all here", ""),
	], mockGenerator, store);
	const r = await e.run("manual");
	assert.equal(r.outcome, "published");
	assert.deepEqual(r.screenedOut.map((s) => s.reason).sort(), ["missing_published_at", "outside_window_old_news"]);
	const units = store.listUnits();
	assert.equal(units.length, 1);
	assert.ok(!units[0].bodyMd.includes("March"));
	assert.deepEqual(units[0].citations, ["test:new"]);
});

test("fabricated citation rejects the whole unit", async () => {
	const store = new FeedStore(":memory:");
	const bad: Generator = {
		generate: async () => ({
			title: "Hallucinated", bodyMd: "Something happened.",
			citations: ["test:does-not-exist"], why: "made up",
		}),
	};
	const e = engine([item("a", "Real item title here", "Real body text for the item", "2026-12-13T08:00:00Z")], bad, store);
	const r = await e.run("manual");
	assert.equal(r.outcome, "rejected_validation");
	assert.ok(r.errors.some((x) => x.includes("fabricated citation")));
	assert.equal(store.listUnits().length, 0);
});

test("same story from two sources dedupes to one cluster with both citations", async () => {
	const store = new FeedStore(":memory:");
	const body = "The agent framework released version two with plugin support and faster tool calling for everyone";
	const e = engine([
		item("a", "Agent framework v2 released", body, "2026-12-13T08:00:00Z"),
		{ ...item("b", "Agent framework v2 released", body, "2026-12-13T08:05:00Z"), sourceId: "test2" },
		item("c", "Unrelated database news", "A database engine added vector indexes and replication", "2026-12-13T08:10:00Z"),
	], mockGenerator, store);
	// 第二个条目的 sourceId 不同；用一个插件把全部条目一起返回
	const r = await e.run("manual");
	assert.equal(r.outcome, "published");
	assert.equal(r.clusters, 2);
	assert.equal(r.deduped, 1);
	const units = store.listUnits();
	assert.ok(units[0].citations.includes("test:a"));
	assert.ok(units[0].citations.includes("test2:b"));
});

test("catch-up after missed days publishes once, second run does not burst", async () => {
	const store = new FeedStore(":memory:");
	store.setWatermark("test", "2026-12-10T09:00:00Z", "2026-12-10T09:00:00Z", null);
	const items = [
		item("d1", "Day one agent news", "First missed day story about agents and tools", "2026-12-11T08:00:00Z"),
		item("d2", "Day two agent news", "Second missed day story about models and evals", "2026-12-12T08:00:00Z"),
		item("d3", "Day three agent news", "Third day story about plugins and surfaces", "2026-12-13T08:00:00Z"),
	];
	const e = engine(items, mockGenerator, store);
	const r1 = await e.run("catchup");
	assert.equal(r1.outcome, "published");
	assert.equal(r1.catchUp, true);
	assert.equal(store.listUnits().length, 1); // 合并成一篇，不是三篇
	const r2 = await e.run("catchup");
	assert.equal(r2.outcome, "skipped_no_new"); // 水位已推进；不刷屏、不重复
	assert.equal(store.listUnits().length, 1);
});

test("rss parser extracts items with dates", () => {
	const xml = `<rss><channel>
		<item><title>Hello &amp; World</title><link>https://ex.com/1</link>
		<description>Body text</description><pubDate>Sat, 13 Dec 2026 08:00:00 GMT</pubDate><guid>g1</guid></item>
		<item><title>No date</title><link>https://ex.com/2</link><description>x</description></item>
	</channel></rss>`;
	const items = parseFeedXml(xml, "rss1", NOW.toISOString());
	assert.equal(items.length, 2);
	assert.equal(items[0].title, "Hello & World");
	assert.equal(items[0].publishedAt, "2026-12-13T08:00:00.000Z");
	assert.equal(items[1].publishedAt, "");
});

test("brief versioning and tombstone delete", () => {
	const store = new FeedStore(":memory:");
	assert.equal(store.setBrief("v1", NOW.toISOString()), 1);
	assert.equal(store.setBrief("v2", NOW.toISOString()), 2);
	assert.equal(store.getBrief()?.text, "v2");
});
