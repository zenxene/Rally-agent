// 七阶段管线：预检 -> 采集 -> 甄别（日期硬门）-> 去重
// -> 生成（注入）-> 校验门 -> 落盘/回写。
// 补跑：漏掉的几天合并成一轮一篇；水位只推进一次，不刷屏。
import { randomUUID } from "node:crypto";
import type {
	Cluster, CollectCtx, CoverageWindow, FeedConfig, Generator,
	GeneratorInput, RawItem, RunReport, SourcePlugin, UnitDraft,
} from "./types.ts";
import { citationId } from "./types.ts";
import { clusterItems, textHash } from "./dedup.ts";
import type { FeedStore } from "./store.ts";

export interface EngineDeps {
	store: FeedStore;
	sources: SourcePlugin[];
	generator: Generator;
	config: FeedConfig;
	fetchFn?: typeof fetch;
	credential?: (name: string) => string | undefined;
	now?: () => Date;
}

/** 校验门：引用必须在本轮采集集合里；限额强制执行。编造引用整篇拒。 */
export function verifyDraft(
	draft: UnitDraft, allowed: Set<string>, limits: { maxClusters: number; maxChars: number },
): string[] {
	const errors: string[] = [];
	if (!draft.title.trim()) errors.push("empty title");
	if (!draft.bodyMd.trim()) errors.push("empty body");
	if (draft.bodyMd.length > limits.maxChars) errors.push(`body ${draft.bodyMd.length} > maxChars ${limits.maxChars}`);
	if (!draft.citations.length) errors.push("no citations");
	if (draft.citations.length > limits.maxClusters * 4) errors.push("too many citations");
	for (const c of draft.citations) {
		if (!allowed.has(c)) errors.push(`fabricated citation: ${c}`);
	}
	return errors;
}

/** 甄别：旧闻日期硬门 + 已见过剔除（brief 相关性 P0 先不硬筛）。 */
export function screenItems(
	items: RawItem[], window: CoverageWindow, seen: Set<string>, brief: string,
): { kept: RawItem[]; screenedOut: { item: string; reason: string }[] } {
	const kept: RawItem[] = [];
	const screenedOut: { item: string; reason: string }[] = [];
	const from = new Date(window.from).getTime();
	const to = new Date(window.to).getTime();
	const keywords = brief.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3);
	for (const item of items) {
		const id = citationId(item);
		const pub = item.publishedAt ? new Date(item.publishedAt).getTime() : NaN;
		if (Number.isNaN(pub)) { screenedOut.push({ item: id, reason: "missing_published_at" }); continue; }
		if (pub <= from || pub > to) { screenedOut.push({ item: id, reason: "outside_window_old_news" }); continue; }
		if (seen.has(id)) { screenedOut.push({ item: id, reason: "already_seen" }); continue; }
		// brief 相关性暂时不做硬筛：窗口内条目全留，相关性交给生成器判断。
		// 关键词先算出来留作后续预筛的接点。
		void keywords;
		kept.push(item);
	}
	return { kept, screenedOut };
}

export class FeedEngine {
	deps: EngineDeps;
	constructor(deps: EngineDeps) { this.deps = deps; }

	async run(trigger: string): Promise<RunReport> {
		const { store, sources, generator, config } = this.deps;
		const nowFn = this.deps.now ?? (() => new Date());
		const now = nowFn();
		const runId = randomUUID();
		const startedAt = now.toISOString();
		const errors: string[] = [];

		// 1 预检：窗口从最旧水位起；补跑把漏掉的几天并成一轮
		const watermarks = sources.map((s) => store.watermark(s.id)).filter((w): w is string => !!w);
		const from = watermarks.length
			? watermarks.sort()[0]
			: new Date(now.getTime() - config.initialWindowHours * 3600_000).toISOString();
		const window: CoverageWindow = { from, to: now.toISOString() };
		const catchUp = now.getTime() - new Date(from).getTime() > 36 * 3600_000;

		// 2 采集（单源失败隔离，不拖垮整轮）
		const ctx: CollectCtx = {
			fetchFn: this.deps.fetchFn ?? fetch,
			now: nowFn,
			credential: this.deps.credential,
		};
		const collected: RawItem[] = [];
		const sourceErrors = new Map<string, string>();
		for (const src of sources) {
			try {
				collected.push(...(await src.collect(window, ctx)));
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				sourceErrors.set(src.id, msg);
				errors.push(`${src.id}: ${msg}`);
			}
		}

		// 4 甄别（日期硬门在去重之前，旧闻进不了簇）
		const seen = store.seenItemIds();
		const { kept, screenedOut } = screenItems(collected, window, seen, config.brief);

		// 3 去重/聚簇
		const { clusters, deduped } = clusterItems(kept, config.dedupThreshold);
		const limited: Cluster[] = clusters.slice(0, config.maxClusters);

		const finish = (outcome: RunReport["outcome"], unitId?: string): RunReport => {
			// 7 回写：水位只推进一次（补跑也一样，不刷屏），
			// 条目连同处置一起记账，run 也记账。
			for (const src of sources) {
				if (!sourceErrors.has(src.id)) store.setWatermark(src.id, window.to, window.to, null);
				else store.setWatermark(src.id, store.watermark(src.id) ?? window.from, window.to, sourceErrors.get(src.id)!);
			}
			const usedIds = new Set(limited.flatMap((c) => c.items.map(citationId)));
			for (const item of kept) {
				const cluster = limited.find((c) => c.items.includes(item));
				store.recordItem(citationId(item), item.sourceId, item.externalId, item.url, item.title ?? "",
					textHash(`${item.title ?? ""} ${item.text}`), item.publishedAt, item.fetchedAt,
					cluster?.id ?? null, usedIds.has(citationId(item)) ? "used" : "deduped", null);
			}
			for (const s of screenedOut) {
				const item = collected.find((i) => citationId(i) === s.item);
				if (item) store.recordItem(s.item, item.sourceId, item.externalId, item.url, item.title ?? "",
					textHash(`${item.title ?? ""} ${item.text}`), item.publishedAt, item.fetchedAt, null, "screened_out", s.reason);
			}
			const report: RunReport = {
				runId, trigger, window, outcome, collected: collected.length,
				screenedOut, deduped, clusters: limited.length, unitId, errors, catchUp,
			};
			store.addRun(runId, trigger, startedAt, nowFn().toISOString(), window,
				{ collected: collected.length, kept: kept.length, deduped, clusters: limited.length, catchUp }, outcome);
			return report;
		};

		if (!limited.length) return finish("skipped_no_new");

		// 5 生成（注入实现；宿主接 agent 会话，测试用 mock）
		let draft: UnitDraft | null = null;
		try {
			draft = await generator.generate({
				brief: config.brief, window, clusters: limited,
				recentUnitTitles: store.recentUnitTitles(7, now),
				limits: { maxClusters: config.maxClusters, maxChars: config.maxChars },
			});
		} catch (e) {
			errors.push(`generator: ${e instanceof Error ? e.message : String(e)}`);
			return finish("failed");
		}
		if (!draft) return finish("skipped_no_new");

		// 6 校验门：编造引用 => 整篇拒绝
		const allowed = new Set(limited.flatMap((c) => c.items.map(citationId)));
		const vErrors = verifyDraft(draft, allowed, config);
		if (vErrors.length) {
			errors.push(...vErrors);
			return finish("rejected_validation");
		}

		const briefRow = store.getBrief();
		const unitId = randomUUID();
		store.addUnit({
			id: unitId, runId, title: draft.title, kicker: draft.kicker ?? null,
			bodyMd: draft.bodyMd, citations: draft.citations, why: draft.why,
			createdAt: now.toISOString(), briefVersion: briefRow?.version ?? 0, status: "published",
		});
		return finish("published", unitId);
	}
}

/** P0/测试用 mock 生成器：确定性摘要，引用各簇代表条目。 */
export const mockGenerator: Generator = {
	async generate(input) {
		if (!input.clusters.length) return null;
		const lines = input.clusters.map((c) => {
			const r = c.representative;
			const extra = c.items.length > 1 ? `（另有 ${c.items.length - 1} 个来源）` : "";
			return `- ${r.title ?? r.url}${extra}`;
		});
		return {
			title: `Feed 简报 ${input.window.to.slice(0, 10)}`,
			kicker: `${input.clusters.length} 条`,
			bodyMd: lines.join("\n").slice(0, input.limits.maxChars),
			citations: input.clusters.flatMap((c) => c.items.map(citationId)),
			why: mockWhy(input),
		};
	},
};

/** 真实的推荐理由：只用这一轮实际拿到的条目数与来源名，不留占位说明。 */
function mockWhy(input: GeneratorInput): string {
	const itemCount = input.clusters.reduce((total, cluster) => total + cluster.items.length, 0);
	const sources = [...new Set(input.clusters.flatMap((cluster) => cluster.items.map((item) => item.sourceId)))];
	const named = sources.slice(0, 3).join("、");
	const rest = sources.length > 3 ? ` 等 ${sources.length} 个来源` : "";
	const from = input.window.from.slice(0, 10);
	const to = input.window.to.slice(0, 10);
	return `${from} 至 ${to} 之间抓到 ${itemCount} 条，聚成 ${input.clusters.length} 簇，来源 ${named}${rest}；正文按条目标题汇总，未经模型改写。`;
}
