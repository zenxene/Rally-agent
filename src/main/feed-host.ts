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
	topicSource,
	type Generator,
	type RunReport,
	type SourcePlugin,
} from "../feed/index.ts";
import { type AgentSession, SessionManager } from "@rally/coding-agent";
import { FEED_REACTIONS, type FeedReaction, type FeedRunReportView, type FeedState, type FeedUnitView } from "../shared/feed.ts";
import type { CoachSettings } from "../shared/coach.ts";
import { createFeedGenerator } from "./feed-generator.ts";
import type { ModelStore } from "./model-store.ts";
import { closeRoleSession, createRoleSession } from "./supervisor/session.ts";

// 数据源配置先写常量，设置界面接上后改从配置读。两者都空时 run 直接跳过并在报告里说明，
// 不硬凑内容。RSS 每项一个源（id 自取、url 是 feed 地址）；GitHub 是关注的 owner/repo 列表。
const FEED_RSS_SOURCES: { id: string; url: string }[] = [
	{ id: "repo-of-the-day", url: "https://zenxene.github.io/repo-of-the-day/feed.xml" },
	{ id: "blog-bilingual", url: "https://zenxene.github.io/repo-of-the-day/blog.xml" },
	{ id: "skills-ranking", url: "https://zenxene.github.io/repo-of-the-day/skills.xml" },
];
// 默认关注仓库的 releases。只放公开仓库：私有仓（rally-novel、liushu 等）在 token
// 经保险库注入之前无凭据拉取会 404，等凭据接上再加。发版太密的仓库也先不放，
// 免得 48 小时窗口里刷满簇上限、挤掉其他源。
const FEED_GITHUB_REPOS: string[] = [
	"zenxene/repo-of-the-day",
	"zenxene/skills-foundry",
	// liushu 内核/知识层选型（方式三）：rig + swiftide 的发版直接影响升级决策。
	"0xPlaygrounds/rig",
	"bosun-ai/swiftide",
];

// topic tracker 的关键词 RSS 模板（{q} 替换为 brief 关键词）。Bing News 的
// format=rss 是非官方端点，随时可能变；单模板失败有源内隔离兜底，不拖垮整轮。
const FEED_TOPIC_RSS_TEMPLATES: string[] = [
	"https://www.bing.com/news/search?q={q}&format=rss",
];

/** 每日定时生成的本地时刻（时）。错过（如关机）时下次启动补跑一轮，合并成一篇。 */
const DAILY_HOUR = 9;
const TICK_MS = 60_000;
/** brief 连改时合并触发：冷却内只跑第一轮。 */
const BRIEF_COOLDOWN_MS = 10 * 60_000;

function defaultSources(briefProvider: () => string): SourcePlugin[] {
	return [
		...FEED_RSS_SOURCES.map(source => rssSource(source.id, source.url)),
		...(FEED_GITHUB_REPOS.length ? [githubReleasesSource("github", FEED_GITHUB_REPOS)] : []),
		// topic tracker 按 brief 关键词找新仓库/新闻；brief 为空时它自己返回空，不发请求。
		topicSource("topic", briefProvider, { rssTemplates: FEED_TOPIC_RSS_TEMPLATES }),
	];
}

/**
 * supervisor 注入的生成能力：选模型 + 无头会话。缺省（测试/无 supervisor 宿主）时
 * 生成器退回确定性 mock，why 里自带「未经模型改写」标注，不冒充正式简报。
 */
export interface FeedHostOptions {
	agentDir: string;
	models: ModelStore;
	coachSettings(): CoachSettings;
	canRun?(): boolean;
}

/** 无头会话无活动上限，与教练一致：模型挂死时 abort，生成器回退 mock，不拖住整轮。 */
const GENERATION_LIMIT_MS = 10 * 60_000;

// TODO(凭据)：GitHub token 应经保险库注入 EngineDeps.credential("github_token")；未接之前只拉公开仓库（无 token 可用）。

export class FeedHost {
	private readonly store: FeedStore;
	private readonly sources: SourcePlugin[];
	private readonly generator: Generator;
	private readonly options?: FeedHostOptions;
	private timer: ReturnType<typeof setInterval> | undefined;
	private running: Promise<FeedRunReportView> | undefined;
	private session: AgentSession | undefined;
	private lastReport: FeedRunReportView | null = null;
	private lastBriefRunAt = 0;
	private disposed = false;

	constructor(stateDir: string, sources?: SourcePlugin[], options?: FeedHostOptions) {
		mkdirSync(stateDir, { recursive: true });
		this.store = new FeedStore(join(stateDir, "feed.db"));
		// 默认源在 store 建好后再组装：topic 源要读最新 brief，每轮 collect 时现取。
		this.sources = sources ?? defaultSources(() => this.store.getBrief()?.text ?? "");
		this.options = options;
		this.generator = options
			? createFeedGenerator({ runSession: (rolePrompt, input) => this.runSession(rolePrompt, input) })
			: mockGenerator;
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
		// 关掉在跑的无头会话，dispose 不等模型；生成器随之回退 mock 收尾这一轮。
		if (this.session) await closeRoleSession(this.session).catch(() => undefined);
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
				errors: ["未配置 Feed 数据源（src/main/feed-host.ts 的默认源为空），本轮跳过"],
				catchUp: false,
			});
		}
		const engine = new FeedEngine({
			store: this.store,
			sources: this.sources,
			generator: this.generator,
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

	/**
	 * 一次性无头会话（同 supervisor/coach.ts 的路子）：in-memory、不落盘、工具集为空
	 * （素材全在输入里，只读到无可读，模型只能回结构化草案）。选模型：教练已启用且
	 * 选了模型时用教练模型（用户为后台任务选的），否则用主模型；都没有则抛错，
	 * 生成器回退 mock 并标注，不静默换模型。
	 */
	private async runSession(rolePrompt: string, input: string): Promise<string> {
		const options = this.options!;
		const runtime = await options.models.whenReady();
		if (!runtime) throw new Error("模型运行时未就绪");
		const coach = options.coachSettings();
		const selection = coach.enabled && coach.model
			? (() => {
				const model = options.models.resolve(coach.model.provider, coach.model.model);
				if (!model) throw new Error(`教练模型 ${coach.model.provider}/${coach.model.model} 不可用，请在设置 → 教练中重新选择`);
				const thinkingLevel = options.models.levelsFor(coach.model.provider, coach.model.model).includes(coach.model.thinkingLevel)
					? coach.model.thinkingLevel
					: "off" as const;
				return { model, thinkingLevel };
			})()
			: options.models.selection();
		if (!selection) throw new Error("未选择模型（教练未启用且主模型未选）");
		const { model, thinkingLevel } = selection;
		if (this.disposed || options.canRun?.() === false) throw new Error("Feed 生成已中断");
		const { session } = await createRoleSession({
			cwd: options.agentDir,
			agentDir: options.agentDir,
			sessionManager: SessionManager.inMemory(options.agentDir),
			modelRuntime: runtime,
			model,
			thinkingLevel,
			rolePrompt,
			tools: [],
			customTools: [],
			canRun: () => !this.disposed && options.canRun?.() !== false,
		});
		this.session = session;
		session.settingsManager.applyOverrides({ retry: { enabled: false } });
		let limit = setTimeout(() => void session.abort(), GENERATION_LIMIT_MS);
		const unsubscribe = session.subscribe(() => {
			clearTimeout(limit);
			limit = setTimeout(() => void session.abort(), GENERATION_LIMIT_MS);
		});
		try {
			if (this.disposed) throw new Error("Feed 生成已中断");
			await session.sendUserMessage(input);
			const last = session.messages.findLast(message => message.role === "assistant");
			if (!last || last.stopReason === "error" || last.stopReason === "aborted") {
				throw new Error(last?.errorMessage ?? "模型没有完成这次生成");
			}
			return last.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n").trim();
		} finally {
			clearTimeout(limit);
			unsubscribe();
			this.session = undefined;
			await closeRoleSession(session);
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
