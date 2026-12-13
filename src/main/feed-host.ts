// Feed 宿主：主进程里把引擎（src/feed）接上落盘、数据源、定时与 IPC 视图组装。
// 引擎只认接口；这里负责具体实现的选择与生命周期，聊天主干不感知 Feed 内部。

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	FeedEngine,
	FeedStore,
	defaultConfig,
	githubReleasesSource,
	mockGenerator,
	rssSource,
	type Generator,
	type RunReport,
	type SourcePlugin,
} from "../feed/index.ts";
import { FEED_REACTIONS, type FeedReaction, type FeedRunReportView, type FeedState, type FeedUnitView } from "../shared/feed.ts";

// 数据源配置先写常量，设置界面接上后改从配置读。两者都空时 run 直接跳过并在报告里说明，
// 不硬凑内容。RSS 每项一个源（id 自取、url 是 feed 地址）；GitHub 是关注的 owner/repo 列表。
const FEED_RSS_SOURCES: { id: string; url: string }[] = [
	{ id: "repo-of-the-day", url: "https://zenxene.github.io/repo-of-the-day/feed.xml" },
	{ id: "blog-bilingual", url: "https://zenxene.github.io/repo-of-the-day/blog.xml" },
	{ id: "skills-ranking", url: "https://zenxene.github.io/repo-of-the-day/skills.xml" },
];
const FEED_GITHUB_REPOS: string[] = [];

/** 每日定时生成的本地时刻（时）。错过（如关机）时下次启动补跑一轮，合并成一篇。 */
const DAILY_HOUR = 9;
const TICK_MS = 60_000;
/** brief 连改时合并触发：冷却内只跑第一轮。 */
const BRIEF_COOLDOWN_MS = 10 * 60_000;

function defaultSources(): SourcePlugin[] {
	return [
		...FEED_RSS_SOURCES.map(source => rssSource(source.id, source.url)),
		...(FEED_GITHUB_REPOS.length ? [githubReleasesSource("github", FEED_GITHUB_REPOS)] : []),
	];
}

// TODO(接 rally 会话)：生成器先用占位 mock（确定性摘要，管线与校验门都是真的，只是文风不是作者化生成）。
// supervisor 已有无头会话的现成路子（supervisor/coach.ts 的 createRoleSession，只读工具、in-memory session），
// 但它绑着教练的模型选择与提示词；接 Feed 需要 supervisor 注入一个「选模型 + 结构化草案解析」的 Generator，
// 那一步连同 brief/taste 上下文组装一起做。在此之前不要把 mock 摘要当成正式简报对外宣称。
const placeholderGenerator: Generator = mockGenerator;

// TODO(凭据)：GitHub token 应经保险库注入 EngineDeps.credential("github_token")；未接之前只拉公开仓库（无 token 可用）。

export class FeedHost {
	private readonly store: FeedStore;
	private readonly sources: SourcePlugin[];
	private timer: ReturnType<typeof setInterval> | undefined;
	private running: Promise<FeedRunReportView> | undefined;
	private lastReport: FeedRunReportView | null = null;
	private lastBriefRunAt = 0;
	private disposed = false;

	constructor(stateDir: string, sources: SourcePlugin[] = defaultSources()) {
		mkdirSync(stateDir, { recursive: true });
		this.store = new FeedStore(join(stateDir, "feed.db"));
		this.sources = sources;
	}

	/** 启动每日定时；启动时先看一眼今天该跑的那轮是不是漏了（补跑合并，不刷屏）。 */
	start(): void {
		if (this.disposed || this.timer) return;
		this.timer = setInterval(() => void this.tick(), TICK_MS);
		this.timer.unref();
		void this.tick();
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		clearInterval(this.timer);
		await this.running?.catch(() => undefined);
		this.store.close();
	}

	state(): FeedState {
		const units = this.store.listUnits();
		const cited = new Map(this.store.itemsByIds(units.flatMap(unit => unit.citations)).map(item => [item.id, item]));
		const reactions = new Map<string, FeedReaction[]>();
		for (const reaction of this.store.listReactions()) {
			if (!(FEED_REACTIONS as readonly string[]).includes(reaction.kind)) continue;
			const list = reactions.get(reaction.unitId) ?? [];
			list.push(reaction.kind as FeedReaction);
			reactions.set(reaction.unitId, list);
		}
		const views: FeedUnitView[] = units.map(unit => ({
			id: unit.id,
			title: unit.title,
			kicker: unit.kicker,
			bodyMd: unit.bodyMd,
			citations: unit.citations.map(id => cited.get(id) ?? { id, sourceId: id.split(":")[0] ?? "", title: "", url: "" }),
			why: unit.why,
			createdAt: unit.createdAt,
			briefVersion: unit.briefVersion,
			reactions: reactions.get(unit.id) ?? [],
		}));
		return {
			brief: this.store.getBrief(),
			units: views,
			running: Boolean(this.running),
			sources: this.sources.map(source => source.id),
			lastRun: this.store.lastRun(),
			lastReport: this.lastReport,
		};
	}

	/** 跑一轮（手动/定时/brief 共用）；已有在跑的就等同一轮，不并发。 */
	run(trigger = "manual"): Promise<FeedRunReportView> {
		if (this.running) return this.running;
		return (this.running = this.execute(trigger).finally(() => {
			this.running = undefined;
		}));
	}

	react(unitId: unknown, kind: unknown): FeedState {
		if (typeof unitId !== "string" || !unitId) throw new Error("Feed unit 无效");
		if (typeof kind !== "string" || !(FEED_REACTIONS as readonly string[]).includes(kind)) throw new Error("Feed 反应无效");
		this.store.react(unitId, kind, new Date().toISOString());
		return this.state();
	}

	/** 墓碑删除：unit 不再展示，也不会被后续 run 复活。 */
	delete(unitId: unknown): FeedState {
		if (typeof unitId !== "string" || !unitId) throw new Error("Feed unit 无效");
		this.store.deleteUnit(unitId);
		return this.state();
	}

	/** 保存新 brief（版本+1，已发 unit 不回写）；有数据源时顺带触发一轮（冷却内合并）。 */
	updateBrief(text: unknown): FeedState {
		if (typeof text !== "string") throw new Error("brief 须为文本");
		this.store.setBrief(text, new Date().toISOString());
		const now = Date.now();
		if (this.sources.length && !this.running && now - this.lastBriefRunAt >= BRIEF_COOLDOWN_MS) {
			this.lastBriefRunAt = now;
			void this.run("brief").catch(error => console.error("Rally feed brief run failed", error));
		}
		return this.state();
	}

	private async execute(trigger: string): Promise<FeedRunReportView> {
		if (!this.sources.length) {
			// 空源不进引擎：不推进水位、不记 run 账，报告里说清为什么跳过。
			return (this.lastReport = {
				runId: randomUUID(),
				trigger,
				outcome: "skipped_no_new",
				collected: 0,
				deduped: 0,
				clusters: 0,
				screenedOut: [],
				errors: ["未配置 Feed 数据源（src/main/feed-host.ts 的 FEED_RSS_SOURCES / FEED_GITHUB_REPOS 为空），本轮跳过"],
				catchUp: false,
			});
		}
		const engine = new FeedEngine({
			store: this.store,
			sources: this.sources,
			generator: placeholderGenerator,
			config: { ...defaultConfig, brief: this.store.getBrief()?.text ?? "" },
		});
		try {
			return (this.lastReport = reportView(await engine.run(trigger)));
		} catch (error) {
			return (this.lastReport = {
				runId: randomUUID(),
				trigger,
				outcome: "failed",
				collected: 0,
				deduped: 0,
				clusters: 0,
				screenedOut: [],
				errors: [error instanceof Error ? error.message : String(error)],
				catchUp: false,
			});
		}
	}

	private async tick(): Promise<void> {
		if (this.disposed || this.running || !this.sources.length) return;
		const now = new Date();
		if (now.getHours() < DAILY_HOUR) return;
		const last = this.store.lastRun();
		if (last && sameLocalDay(new Date(last.finishedAt), now)) return;
		await this.run("daily").catch(error => console.error("Rally feed daily run failed", error));
	}
}

function reportView(report: RunReport): FeedRunReportView {
	return {
		runId: report.runId,
		trigger: report.trigger,
		outcome: report.outcome,
		collected: report.collected,
		deduped: report.deduped,
		clusters: report.clusters,
		screenedOut: report.screenedOut,
		unitId: report.unitId,
		errors: report.errors,
		catchUp: report.catchUp,
	};
}

function sameLocalDay(a: Date, b: Date): boolean {
	return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
