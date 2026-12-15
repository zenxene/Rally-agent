// Feed 的共享视图类型：主进程组装、渲染进程只读展示。引擎内部类型在 src/feed，不进这里。

/** 用户对一篇 unit 的显式反应。阅读不算反应；delete 走墓碑，不在这里。 */
export type FeedReaction = "love" | "dismiss" | "discuss";

export const FEED_REACTIONS: readonly FeedReaction[] = ["love", "dismiss", "discuss"];

/** 一条引用：id 是引擎的引用标识，标题与链接供界面展示和打开原文。 */
export interface FeedCitationView {
	id: string;
	sourceId: string;
	title: string;
	url: string;
}

/** 一篇已发布的 Feed unit（不可变；删除后不再出现在列表里）。 */
export interface FeedUnitView {
	id: string;
	title: string;
	kicker: string | null;
	bodyMd: string;
	citations: FeedCitationView[];
	/** 一句「为什么生成这篇」，界面 Why 展开用。 */
	why: string;
	createdAt: string;
	briefVersion: number;
	reactions: FeedReaction[];
}

/** 一轮 run 的结果概况，手动生成后回给界面，状态行也读它。 */
export interface FeedRunReportView {
	runId: string;
	trigger: string;
	outcome: "published" | "skipped_no_new" | "rejected_validation" | "failed";
	collected: number;
	deduped: number;
	clusters: number;
	screenedOut: { item: string; reason: string }[];
	unitId?: string;
	errors: string[];
	/** 本轮把漏掉的几天合并成了一篇。 */
	catchUp: boolean;
}

/** Feed 页的全部状态，一次取齐。 */
export interface FeedState {
	/** 现行 brief（用户写的覆盖意图）与版本号；从没写过为 null。 */
	brief: { version: number; text: string } | null;
	units: FeedUnitView[];
	/** 是否有一轮正在跑（手动/定时/brief 触发共用一把锁）。 */
	running: boolean;
	/** 已配置的数据源 id 列表；为空时 run 直接跳过并在报告里说明。 */
	sources: string[];
	lastRun: { trigger: string; finishedAt: string; outcome: string } | null;
	/** 本进程内最近一轮的完整报告；重启后为 null，概况看 lastRun。 */
	lastReport: FeedRunReportView | null;
}
