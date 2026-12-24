// FeedStore：node:sqlite 上的只追加账本（零依赖）。
// unit 不可变；删除=墓碑标记。run 账本与 unit 分开记。
import { DatabaseSync } from "node:sqlite";

export interface StoredUnit {
	id: string;
	runId: string;
	title: string;
	kicker: string | null;
	bodyMd: string;
	citations: string[];
	why: string;
	createdAt: string;
	briefVersion: number;
	status: "published" | "deleted";
}

export class FeedStore {
	db: DatabaseSync;
	constructor(path: string) {
		this.db = new DatabaseSync(path);
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS feed_brief (version INTEGER PRIMARY KEY, text TEXT, updated_at TEXT);
			CREATE TABLE IF NOT EXISTS feed_sources (id TEXT PRIMARY KEY, watermark TEXT, last_run_at TEXT, last_error TEXT);
			CREATE TABLE IF NOT EXISTS feed_items (id TEXT PRIMARY KEY, source_id TEXT, external_id TEXT, url TEXT, title TEXT, text_hash TEXT, published_at TEXT, fetched_at TEXT, cluster_id TEXT, disposition TEXT, reason TEXT);
			CREATE TABLE IF NOT EXISTS feed_units (id TEXT PRIMARY KEY, run_id TEXT, title TEXT, kicker TEXT, body_md TEXT, citations_json TEXT, why TEXT, created_at TEXT, brief_version INTEGER, status TEXT);
			CREATE TABLE IF NOT EXISTS feed_runs (id TEXT PRIMARY KEY, trigger_kind TEXT, started_at TEXT, finished_at TEXT, window_json TEXT, stats_json TEXT, outcome TEXT);
			CREATE TABLE IF NOT EXISTS feed_reactions (unit_id TEXT, kind TEXT, at TEXT);
		`);
	}
	close(): void { this.db.close(); }

	setBrief(text: string, at: string): number {
		const row = this.db.prepare("SELECT COALESCE(MAX(version),0)+1 AS v FROM feed_brief").get() as { v: number };
		this.db.prepare("INSERT INTO feed_brief VALUES (?,?,?)").run(row.v, text, at);
		return row.v;
	}
	getBrief(): { version: number; text: string } | null {
		const r = this.db.prepare("SELECT version, text FROM feed_brief ORDER BY version DESC LIMIT 1").get() as { version: number; text: string } | undefined;
		return r ?? null;
	}
	watermark(sourceId: string): string | null {
		const r = this.db.prepare("SELECT watermark FROM feed_sources WHERE id=?").get(sourceId) as { watermark: string | null } | undefined;
		return r?.watermark ?? null;
	}
	setWatermark(sourceId: string, wm: string, at: string, error: string | null): void {
		this.db.prepare(`INSERT INTO feed_sources VALUES (?,?,?,?)
			ON CONFLICT(id) DO UPDATE SET watermark=excluded.watermark, last_run_at=excluded.last_run_at, last_error=excluded.last_error`)
			.run(sourceId, wm, at, error);
	}
	seenItemIds(): Set<string> {
		const rows = this.db.prepare("SELECT id FROM feed_items").all() as { id: string }[];
		return new Set(rows.map((r) => r.id));
	}
	recordItem(id: string, sourceId: string, externalId: string, url: string, title: string, hash: string,
						 publishedAt: string, fetchedAt: string, clusterId: string | null, disposition: string, reason: string | null): void {
		this.db.prepare("INSERT OR IGNORE INTO feed_items VALUES (?,?,?,?,?,?,?,?,?,?,?)")
			.run(id, sourceId, externalId, url, title, hash, publishedAt, fetchedAt, clusterId, disposition, reason);
	}
	addUnit(u: StoredUnit): void {
		this.db.prepare("INSERT INTO feed_units VALUES (?,?,?,?,?,?,?,?,?,?)")
			.run(u.id, u.runId, u.title, u.kicker, u.bodyMd, JSON.stringify(u.citations), u.why, u.createdAt, u.briefVersion, u.status);
	}
	listUnits(limit = 50): StoredUnit[] {
		const rows = this.db.prepare("SELECT * FROM feed_units WHERE status='published' ORDER BY created_at DESC LIMIT ?").all(limit) as Record<string, unknown>[];
		return rows.map((r) => ({
			id: r.id as string, runId: r.run_id as string, title: r.title as string,
			kicker: r.kicker as string | null, bodyMd: r.body_md as string,
			citations: JSON.parse(r.citations_json as string) as string[],
			why: r.why as string, createdAt: r.created_at as string,
			briefVersion: r.brief_version as number, status: r.status as "published",
		}));
	}
	deleteUnit(id: string): void {
		this.db.prepare("UPDATE feed_units SET status='deleted' WHERE id=?").run(id);
	}
	recentUnitTitles(days: number, now: Date): string[] {
		const since = new Date(now.getTime() - days * 86400_000).toISOString();
		const rows = this.db.prepare("SELECT title FROM feed_units WHERE created_at>=? ORDER BY created_at DESC").all(since) as { title: string }[];
		return rows.map((r) => r.title);
	}
	addRun(id: string, trigger: string, startedAt: string, finishedAt: string, window: unknown, stats: unknown, outcome: string): void {
		this.db.prepare("INSERT INTO feed_runs VALUES (?,?,?,?,?,?,?)")
			.run(id, trigger, startedAt, finishedAt, JSON.stringify(window), JSON.stringify(stats), outcome);
	}
	lastRunAt(): string | null {
		const r = this.db.prepare("SELECT MAX(finished_at) AS t FROM feed_runs").get() as { t: string | null };
		return r.t;
	}
	react(unitId: string, kind: string, at: string): void {
		this.db.prepare("INSERT INTO feed_reactions VALUES (?,?,?)").run(unitId, kind, at);
	}
	/** 全部反应（宿主按 unit 分组展示；阅读不算反应，不在这里记）。 */
	listReactions(): { unitId: string; kind: string; at: string }[] {
		const rows = this.db.prepare("SELECT unit_id, kind, at FROM feed_reactions ORDER BY at").all() as { unit_id: string; kind: string; at: string }[];
		return rows.map((r) => ({ unitId: r.unit_id, kind: r.kind, at: r.at }));
	}
	/** 按引用 id 查条目的标题与原文链接，供界面展示引用清单。查不到的 id 不在结果里。 */
	itemsByIds(ids: string[]): { id: string; sourceId: string; title: string; url: string }[] {
		if (!ids.length) return [];
		const marks = ids.map(() => "?").join(",");
		const rows = this.db.prepare(`SELECT id, source_id, title, url FROM feed_items WHERE id IN (${marks})`).all(...ids) as { id: string; source_id: string; title: string; url: string }[];
		return rows.map((r) => ({ id: r.id, sourceId: r.source_id, title: r.title, url: r.url }));
	}
	/** 最近一轮 run 的概况；从没跑过返回 null。 */
	lastRun(): { trigger: string; finishedAt: string; outcome: string } | null {
		const r = this.db.prepare("SELECT trigger_kind, finished_at, outcome FROM feed_runs ORDER BY finished_at DESC LIMIT 1").get() as { trigger_kind: string; finished_at: string; outcome: string } | undefined;
		return r ? { trigger: r.trigger_kind, finishedAt: r.finished_at, outcome: r.outcome } : null;
	}
}
