// RSS/Atom 数据源插件。零依赖：最小 XML 抽取（不是通用解析器）。
import type { CollectCtx, CoverageWindow, RawItem, SourcePlugin } from "../types.ts";

const decode = (s: string): string =>
	s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
		.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&")
		.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const tag = (block: string, names: string[]): string => {
	for (const n of names) {
		const m = block.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, "i"));
		if (m) return decode(m[1]);
	}
	return "";
};

const linkOf = (block: string): string => {
	const plain = tag(block, ["link"]);
	if (plain.startsWith("http")) return plain;
	const m = block.match(/<link[^>]*href="([^"]+)"/i);
	return m ? m[1] : plain;
};

export function parseFeedXml(xml: string, sourceId: string, fetchedAt: string): RawItem[] {
	const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) ?? [];
	const items: RawItem[] = [];
	for (const b of blocks) {
		const url = linkOf(b);
		const title = tag(b, ["title"]);
		const text = tag(b, ["content:encoded", "description", "summary", "content"]) || title;
		const dateRaw = tag(b, ["pubDate", "published", "updated", "dc:date"]);
		const parsed = dateRaw ? new Date(dateRaw) : null;
		const guid = tag(b, ["guid", "id"]) || url;
		if (!url || !guid) continue;
		items.push({
			sourceId, externalId: guid, url, title, text,
			publishedAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : "",
			fetchedAt,
		});
	}
	return items;
}

export function rssSource(id: string, feedUrl: string): SourcePlugin {
	return {
		id,
		manifest: { trust: "external", compliance: "Public RSS/Atom feed only; no login, no scraping.", credentials: "none" },
		async collect(window: CoverageWindow, ctx: CollectCtx): Promise<RawItem[]> {
			const res = await ctx.fetchFn(feedUrl, { headers: { accept: "application/rss+xml, application/atom+xml, text/xml" } });
			if (!res.ok) throw new Error(`rss ${id}: HTTP ${res.status}`);
			const xml = await res.text();
			return parseFeedXml(xml, id, ctx.now().toISOString());
		},
	};
}
