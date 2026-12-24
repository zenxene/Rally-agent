// GitHub 数据源插件：经 REST API 拉关注仓库的 releases。
// token 可选（宿主经 ctx.credential 从保险库注入）；公开仓库无 token 也能拉。
import type { CollectCtx, CoverageWindow, RawItem, SourcePlugin } from "../types.ts";

interface GhRelease {
	id: number; tag_name: string; name: string | null; body: string | null;
	html_url: string; published_at: string | null; draft: boolean; prerelease: boolean;
}

export function githubReleasesSource(id: string, repos: string[]): SourcePlugin {
	return {
		id,
		manifest: { trust: "external", compliance: "GitHub REST API, public data; optional token from vault.", credentials: "vault" },
		async collect(window: CoverageWindow, ctx: CollectCtx): Promise<RawItem[]> {
			const token = ctx.credential?.("github_token");
			const items: RawItem[] = [];
			// 单个仓库失败（改名/转私有/限流）不拖垮整源；全部失败才抛，
			// 让管线记账且不推进水位，下一轮重试。
			const errors: string[] = [];
			for (const repo of repos) {
				let releases: GhRelease[];
				try {
					const res = await ctx.fetchFn(`https://api.github.com/repos/${repo}/releases?per_page=20`, {
						headers: {
							accept: "application/vnd.github+json",
							...(token ? { authorization: `Bearer ${token}` } : {}),
						},
					});
					if (!res.ok) throw new Error(`github ${repo}: HTTP ${res.status}`);
					releases = (await res.json()) as GhRelease[];
				} catch (error) {
					errors.push(error instanceof Error ? error.message : String(error));
					continue;
				}
				for (const r of releases) {
					if (r.draft || !r.published_at) continue;
					items.push({
						sourceId: id,
						externalId: `${repo}@${r.tag_name}`,
						url: r.html_url,
						title: `${repo} ${r.name || r.tag_name}`,
						text: (r.body ?? "").slice(0, 4000) || `${repo} released ${r.tag_name}`,
						publishedAt: new Date(r.published_at).toISOString(),
						fetchedAt: ctx.now().toISOString(),
					});
				}
			}
			if (repos.length > 0 && errors.length === repos.length) {
				throw new Error(errors.join("; "));
			}
			return items;
		},
	};
}
