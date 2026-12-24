// 去重：精确 hash + shingle Jaccard 近重复合并（个人规模 O(n^2) 够用）。
import { createHash } from "node:crypto";
import type { Cluster, RawItem } from "./types.ts";
import { citationId } from "./types.ts";

export const normalizeText = (s: string): string =>
	s.toLowerCase().replace(/https?:\/\/\S+/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export const textHash = (s: string): string =>
	createHash("sha256").update(normalizeText(s)).digest("hex");

function shingles(s: string, n = 3): Set<string> {
	const words = normalizeText(s).split(" ").filter(Boolean);
	const out = new Set<string>();
	if (words.length < n) { words.forEach((w) => out.add(w)); return out; }
	for (let i = 0; i + n <= words.length; i++) out.add(words.slice(i, i + n).join(" "));
	// CJK 兜底：词 token 太少时用字符 bigram
	if (out.size < 4) {
		const chars = normalizeText(s).replace(/ /g, "");
		for (let i = 0; i + 2 <= chars.length; i++) out.add(chars.slice(i, i + 2));
	}
	return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
	if (!a.size || !b.size) return 0;
	let inter = 0;
	for (const x of a) if (b.has(x)) inter++;
	return inter / (a.size + b.size - inter);
}

export function clusterItems(items: RawItem[], threshold: number): { clusters: Cluster[]; deduped: number } {
	const clusters: Cluster[] = [];
	const shingleCache = items.map((i) => shingles(`${i.title ?? ""} ${i.text}`));
	const hashes = items.map((i) => textHash(`${i.title ?? ""} ${i.text}`));
	const assigned = new Array<boolean>(items.length).fill(false);
	let deduped = 0;
	for (let i = 0; i < items.length; i++) {
		if (assigned[i]) continue;
		const group = [items[i]];
		assigned[i] = true;
		for (let j = i + 1; j < items.length; j++) {
			if (assigned[j]) continue;
			if (hashes[i] === hashes[j] || jaccard(shingleCache[i], shingleCache[j]) >= threshold) {
				group.push(items[j]);
				assigned[j] = true;
				deduped++;
			}
		}
		clusters.push({ id: citationId(items[i]), items: group, representative: items[i] });
	}
	return { clusters, deduped };
}
