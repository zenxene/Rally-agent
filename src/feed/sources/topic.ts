// Topic tracker 数据源插件：按 brief 关键词主动找新东西，而不是等固定源更新。
// 两条路：GitHub 仓库搜索（pushed 时间落在窗口内才算新动态）+ 可选的关键词 RSS 模板
// （模板里的 {q} 替换为编码后的关键词，如 Bing News 的 format=rss）。
//
// 旧闻硬门兼容：publishedAt 只用原文真实时间（仓库 pushed_at / RSS pubDate），
// 绝不用 fetchedAt 冒充；缺失或落在窗口 (from, to] 外的条目在本源内先滤掉，
// 不让搜索结果里的旧闻去污染管线的甄别账（管线硬门仍是最后一道）。
// brief 为空或抽不出关键词时返回空数组、不发请求——没定主题就不硬凑。
import type { CollectCtx, CoverageWindow, RawItem, SourcePlugin } from "../types.ts";
import { parseFeedXml } from "./rss.ts";

export interface TopicSourceOptions {
	/** 最多用几个关键词（每个关键词各查一次 GitHub + 各 RSS 模板）。默认 4。 */
	maxKeywords?: number;
	/** 每个关键词 GitHub 搜索取几条。默认 10。 */
	perKeyword?: number;
	/** 本源一轮最多交回几条（按发布时间倒序截断）。默认 30。 */
	maxItems?: number;
	/** 关键词 RSS 模板，{q} 处替换为 encodeURIComponent(关键词)。默认无。 */
	rssTemplates?: string[];
}

/** brief 里的虚词/套话，抽关键词时剔除。只放高频无信息量的词，宁可多留。 */
const STOPWORDS = new Set([
	"the", "and", "for", "with", "about", "from", "that", "this", "what", "when",
	"news", "latest", "update", "updates", "today", "daily", "weekly",
	"关注", "最新", "进展", "动态", "相关", "关于", "以及", "或者", "还有",
	"的", "了", "与", "和", "及", "在", "是", "我", "想", "看", "请", "帮",
]);

/**
 * 从 brief 抽搜索关键词：引号短语优先（用户特意圈的词组），其余用 Intl.Segmenter
 * 分词（中英文混排都能切），剔虚词、去重、按出现顺序截断。
 */
export function extractBriefKeywords(brief: string, maxKeywords = 4): string[] {
	const keywords: string[] = [];
	const seen = new Set<string>();
	const push = (raw: string) => {
		const word = raw.trim();
		const key = word.toLowerCase();
		if (!word || seen.has(key) || STOPWORDS.has(key)) return;
		seen.add(key);
		keywords.push(word);
	};

	// 引号短语整段保留（如 "agent framework"、「知识库」），并从正文里摘掉避免重复分词。
	const rest = brief.replace(/["“「]([^"”」]{2,40})["”」]/g, (_m, phrase: string) => {
		push(phrase);
		return " ";
	});

	const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
	for (const part of segmenter.segment(rest)) {
		if (!part.isWordLike) continue;
		const word = part.segment.trim();
		// 单字中文/单字母英文信息量太低；"AI" 这类两字母缩写要留。
		if (word.length < 2) continue;
		push(word);
		if (keywords.length >= maxKeywords) break;
	}
	return keywords.slice(0, maxKeywords);
}

interface GhSearchRepo {
	full_name: string;
	html_url: string;
	description: string | null;
	pushed_at: string | null;
	stargazers_count: number;
	language: string | null;
	topics?: string[];
	archived: boolean;
	fork: boolean;
}

/** 窗口判定与管线甄别一致：(from, to]，无有效时间一律不算。 */
function inWindow(publishedAt: string, window: CoverageWindow): boolean {
	const pub = publishedAt ? new Date(publishedAt).getTime() : NaN;
	return !Number.isNaN(pub) && pub > new Date(window.from).getTime() && pub <= new Date(window.to).getTime();
}

/** Bing News RSS 的 link 是 apiclick 跳转包装，真实地址在 url 参数里；解开才好引用与去重。 */
function unwrapRssUrl(url: string): string {
	try {
		const parsed = new URL(url);
		if (parsed.hostname.endsWith("bing.com") && parsed.pathname.includes("apiclick")) {
			return parsed.searchParams.get("url") ?? url;
		}
	} catch {
		// 不是合法 URL 就原样交回，管线那边还有引用校验兜底。
	}
	return url;
}

async function searchGithub(
	id: string, keyword: string, window: CoverageWindow, ctx: CollectCtx, perKeyword: number,
): Promise<RawItem[]> {
	const token = ctx.credential?.("github_token");
	// pushed:>=窗口起始日 先在服务端粗筛，精确到时刻的窗口判定在下面 inWindow 做。
	const query = `${keyword} pushed:>=${window.from.slice(0, 10)} archived:false fork:false`;
	const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=updated&order=desc&per_page=${perKeyword}`;
	const res = await ctx.fetchFn(url, {
		headers: {
			accept: "application/vnd.github+json",
			...(token ? { authorization: `Bearer ${token}` } : {}),
		},
	});
	if (!res.ok) throw new Error(`topic github "${keyword}": HTTP ${res.status}`);
	const body = (await res.json()) as { items?: GhSearchRepo[] };
	const items: RawItem[] = [];
	for (const repo of body.items ?? []) {
		if (!repo.pushed_at) continue;
		const publishedAt = new Date(repo.pushed_at).toISOString();
		if (!inWindow(publishedAt, window)) continue;
		const meta = [
			`★${repo.stargazers_count}`,
			repo.language ?? "",
			repo.topics?.length ? `topics: ${repo.topics.join(", ")}` : "",
			`命中关键词「${keyword}」`,
		].filter(Boolean).join(" · ");
		items.push({
			sourceId: id,
			// 带上 pushed 日期：同一仓库隔天再有新动态可以再报，同一天内重复命中靠它去重。
			externalId: `gh:${repo.full_name}@${publishedAt.slice(0, 10)}`,
			url: repo.html_url,
			title: repo.full_name,
			text: `${repo.description ?? repo.full_name}\n${meta}`.slice(0, 4000),
			publishedAt,
			fetchedAt: ctx.now().toISOString(),
		});
	}
	return items;
}

async function searchRss(
	id: string, keyword: string, template: string, window: CoverageWindow, ctx: CollectCtx,
): Promise<RawItem[]> {
	const url = template.replaceAll("{q}", encodeURIComponent(keyword));
	const res = await ctx.fetchFn(url, {
		headers: { accept: "application/rss+xml, application/atom+xml, text/xml" },
	});
	if (!res.ok) throw new Error(`topic rss "${keyword}": HTTP ${res.status}`);
	const xml = await res.text();
	return parseFeedXml(xml, id, ctx.now().toISOString())
		.filter(item => inWindow(item.publishedAt, window))
		.map(item => {
			const realUrl = unwrapRssUrl(item.url);
			return {
				...item,
				url: realUrl,
				externalId: `rss:${realUrl}`,
				text: `${item.text}\n命中关键词「${keyword}」`.slice(0, 4000),
			};
		});
}

/**
 * brief 传字符串或取值函数：宿主传函数，每轮 collect 时读最新 brief，
 * 用户改完 brief 下一轮就按新主题找，不用重建数据源。
 */
export function topicSource(
	id: string,
	brief: string | (() => string),
	options: TopicSourceOptions = {},
): SourcePlugin {
	const maxKeywords = options.maxKeywords ?? 4;
	const perKeyword = options.perKeyword ?? 10;
	const maxItems = options.maxItems ?? 30;
	const rssTemplates = options.rssTemplates ?? [];
	return {
		id,
		manifest: {
			trust: "external",
			compliance: "GitHub Search API + public keyword RSS templates; optional token from vault.",
			credentials: "vault",
		},
		async collect(window: CoverageWindow, ctx: CollectCtx): Promise<RawItem[]> {
			const keywords = extractBriefKeywords(typeof brief === "function" ? brief() : brief, maxKeywords);
			if (!keywords.length) return [];

			// 单个关键词/模板失败不拖垮整源；全部失败才抛，让管线记账且不推进水位。
			const collected: RawItem[] = [];
			const errors: string[] = [];
			let requests = 0;
			for (const keyword of keywords) {
				const jobs: Promise<RawItem[]>[] = [
					searchGithub(id, keyword, window, ctx, perKeyword),
					...rssTemplates.map(template => searchRss(id, keyword, template, window, ctx)),
				];
				for (const job of jobs) {
					requests++;
					try {
						collected.push(...(await job));
					} catch (error) {
						errors.push(error instanceof Error ? error.message : String(error));
					}
				}
			}
			if (requests > 0 && errors.length === requests) {
				throw new Error(errors.join("; "));
			}

			// 同一仓库/文章被多个关键词命中只留一条；按发布时间倒序截断到上限。
			const byExternalId = new Map<string, RawItem>();
			for (const item of collected) {
				if (!byExternalId.has(item.externalId)) byExternalId.set(item.externalId, item);
			}
			return [...byExternalId.values()]
				.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
				.slice(0, maxItems);
		},
	};
}
