import { test } from "node:test";
import assert from "node:assert/strict";
import { extractBriefKeywords, topicSource } from "./topic.ts";
import { githubReleasesSource } from "./github.ts";
import type { CollectCtx, CoverageWindow } from "../types.ts";

const WINDOW: CoverageWindow = { from: "2026-12-11T09:00:00Z", to: "2026-12-13T09:00:00Z" };
const NOW = new Date("2026-12-13T09:00:00Z");

const ctxWith = (fetchFn: typeof fetch): CollectCtx => ({ fetchFn, now: () => NOW });
const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const repo = (fullName: string, pushedAt: string) => ({
	full_name: fullName,
	html_url: `https://github.com/${fullName}`,
	description: `${fullName} description`,
	pushed_at: pushedAt,
	stargazers_count: 42,
	language: "Rust",
	topics: ["agents"],
	archived: false,
	fork: false,
});

test("extractBriefKeywords: quoted phrase first, stopwords dropped, AI kept, capped", () => {
	const keywords = extractBriefKeywords('关注 "agent framework" 与 AI 知识库检索的最新进展', 4);
	assert.equal(keywords[0], "agent framework");
	assert.ok(keywords.includes("AI"));
	assert.ok(!keywords.includes("关注"));
	assert.ok(!keywords.includes("最新"));
	assert.ok(keywords.length <= 4);
	assert.deepEqual(extractBriefKeywords(""), []);
	assert.deepEqual(extractBriefKeywords("关注最新动态"), []);
});

test("topic github search: window hard gate, pushed qualifier, dedupe across keywords", async () => {
	const urls: string[] = [];
	const fetchFn = (async (url: string) => {
		urls.push(url);
		return json({
			items: [
				repo("acme/fresh", "2026-12-13T08:00:00Z"),
				repo("acme/old", "2026-03-01T08:00:00Z"), // 旧闻：搜索命中也不能进
				repo("acme/future", "2026-12-14T08:00:00Z"),
				repo("acme/edge", "2026-12-11T09:00:00Z"), // 等于 from，开区间外
			],
		});
	}) as typeof fetch;
	const source = topicSource("topic", "agent rust");
	const items = await source.collect(WINDOW, ctxWith(fetchFn));
	// 两个关键词各查一次，同一仓库只留一条
	assert.equal(urls.length, 2);
	assert.ok(decodeURIComponent(urls[0]).includes("pushed:>=2026-12-11"));
	assert.deepEqual(items.map(item => item.externalId), ["gh:acme/fresh@2026-12-13"]);
	assert.equal(items[0].publishedAt, "2026-12-13T08:00:00.000Z"); // 真实 pushed_at，不冒充 fetchedAt
	assert.ok(items[0].text.includes("命中关键词"));
});

test("topic rss template: bing redirect unwrapped, old and undated items dropped", async () => {
	const xml = `<rss><channel>
		<item><title>Fresh story</title>
		<link>https://www.bing.com/news/apiclick.aspx?ref=FSD&amp;url=https%3A%2F%2Fexample.com%2Ffresh&amp;mkt=en</link>
		<description>Body</description><pubDate>Sat, 13 Dec 2026 08:00:00 GMT</pubDate></item>
		<item><title>Old story</title><link>https://example.com/old</link>
		<description>Body</description><pubDate>Sun, 01 Mar 2026 08:00:00 GMT</pubDate></item>
		<item><title>Undated</title><link>https://example.com/nodate</link><description>x</description></item>
	</channel></rss>`;
	const fetchFn = (async (url: string) => {
		if (url.includes("api.github.com")) return json({ items: [] });
		assert.ok(url.includes("q=agent"));
		return new Response(xml, { status: 200 });
	}) as typeof fetch;
	const source = topicSource("topic", "agent", {
		rssTemplates: ["https://www.bing.com/news/search?q={q}&format=rss"],
	});
	const items = await source.collect(WINDOW, ctxWith(fetchFn));
	assert.equal(items.length, 1);
	assert.equal(items[0].url, "https://example.com/fresh");
	assert.equal(items[0].externalId, "rss:https://example.com/fresh");
});

test("topic with empty brief makes no requests", async () => {
	let calls = 0;
	const fetchFn = (async () => {
		calls++;
		return json({ items: [] });
	}) as typeof fetch;
	const items = await topicSource("topic", () => "").collect(WINDOW, ctxWith(fetchFn));
	assert.deepEqual(items, []);
	assert.equal(calls, 0);
});

test("topic partial failure returns survivors, total failure throws", async () => {
	const rssOnly = (async (url: string) => {
		if (url.includes("api.github.com")) return json({ message: "boom" }, 500);
		return new Response(
			`<rss><channel><item><title>T</title><link>https://example.com/a</link>` +
				`<description>d</description><pubDate>Sat, 13 Dec 2026 08:00:00 GMT</pubDate></item></channel></rss>`,
			{ status: 200 },
		);
	}) as typeof fetch;
	const options = { rssTemplates: ["https://www.bing.com/news/search?q={q}&format=rss"] };
	const items = await topicSource("topic", "agent", options).collect(WINDOW, ctxWith(rssOnly));
	assert.equal(items.length, 1);

	const allFail = (async () => json({ message: "boom" }, 500)) as typeof fetch;
	await assert.rejects(topicSource("topic", "agent", options).collect(WINDOW, ctxWith(allFail)), /HTTP 500/);
});

test("github releases: one bad repo does not kill the source, all bad throws", async () => {
	const fetchFn = (async (url: string) => {
		if (url.includes("gone/repo")) return json({ message: "Not Found" }, 404);
		return json([{
			id: 1, tag_name: "v1.0.0", name: "v1", body: "notes",
			html_url: "https://github.com/acme/ok/releases/v1.0.0",
			published_at: "2026-12-13T08:00:00Z", draft: false, prerelease: false,
		}]);
	}) as typeof fetch;
	const items = await githubReleasesSource("github", ["gone/repo", "acme/ok"]).collect(WINDOW, ctxWith(fetchFn));
	assert.deepEqual(items.map(item => item.externalId), ["acme/ok@v1.0.0"]);

	const allFail = (async () => json({ message: "Not Found" }, 404)) as typeof fetch;
	await assert.rejects(
		githubReleasesSource("github", ["gone/repo"]).collect(WINDOW, ctxWith(allFail)),
		/github gone\/repo: HTTP 404/,
	);
});
