// Feed 引擎核心类型（原 rally-feed P0 并入）。设计见 docs 的 Feed 设计稿。
// 五化：数据源/文风/排序都是插件；引擎只认接口，不认具体实现。

export interface CoverageWindow {
	/** ISO 起点（publishedAt 的开区间下界）。 */
	from: string;
	/** ISO 终点（闭区间上界）。 */
	to: string;
}

export interface RawItem {
	sourceId: string;
	externalId: string;
	url: string;
	title?: string;
	text: string;
	/** 原文发布时间 ISO。缺失/无效即被甄别剔除（旧闻门）。 */
	publishedAt: string;
	fetchedAt: string;
	lang?: string;
	raw?: unknown;
}

export interface CollectCtx {
	fetchFn: typeof fetch;
	now: () => Date;
	/** 宿主注入的凭据查询（保险库）。插件永不落盘密钥。 */
	credential?: (name: string) => string | undefined;
}

export interface SourcePlugin {
	id: string;
	manifest: {
		trust: "external";
		compliance: string;
		credentials: "none" | "vault";
	};
	collect(window: CoverageWindow, ctx: CollectCtx): Promise<RawItem[]>;
}

export interface Cluster {
	id: string;
	items: RawItem[];
	representative: RawItem;
}

export interface UnitDraft {
	title: string;
	kicker?: string;
	bodyMd: string;
	/** 引用 id = `${sourceId}:${externalId}`，只能引用本轮采集到的条目。 */
	citations: string[];
	why: string;
}

export interface GeneratorInput {
	brief: string;
	window: CoverageWindow;
	clusters: Cluster[];
	recentUnitTitles: string[];
	limits: { maxClusters: number; maxChars: number };
}

export interface Generator {
	generate(input: GeneratorInput): Promise<UnitDraft | null>;
}

export interface FeedConfig {
	brief: string;
	/** 每篇最多几个簇。 */
	maxClusters: number;
	/** 每篇正文最多字符数。 */
	maxChars: number;
	/** 近重复合并的 Jaccard 阈值。 */
	dedupThreshold: number;
	/** 还没有水位时往回看几小时。 */
	initialWindowHours: number;
}

export const defaultConfig: FeedConfig = {
	brief: "",
	maxClusters: 10,
	maxChars: 4000,
	dedupThreshold: 0.8,
	initialWindowHours: 48,
};

export type RunOutcome =
	| "published"
	| "skipped_no_new"
	| "rejected_validation"
	| "failed";

export interface RunReport {
	runId: string;
	trigger: string;
	window: CoverageWindow;
	outcome: RunOutcome;
	collected: number;
	screenedOut: { item: string; reason: string }[];
	deduped: number;
	clusters: number;
	unitId?: string;
	errors: string[];
	/** 本轮把漏掉的几天合并成了一篇（补跑不刷屏）。 */
	catchUp: boolean;
}

export const citationId = (i: RawItem): string => `${i.sourceId}:${i.externalId}`;
