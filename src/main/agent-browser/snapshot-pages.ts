import { randomUUID } from "node:crypto";
import type { BrowserObservation } from "../../shared/agent-browser.ts";
import type { WebsiteAccount } from "../../shared/credentials.ts";
import { MODEL_RESULT_BYTES } from "../supervisor/payload-budget.ts";

type Section = "snapshot" | "tabs" | "downloads" | "accounts";
export interface SnapshotCursor { snapshotId: string; offset: number }
type Observation = BrowserObservation & { accounts: WebsiteAccount[] };

/** Only the latest, already-redacted observation is retained per window, never written to disk. */
export class SnapshotPages {
	readonly id = randomUUID();
	private readonly sections: { name: Section; start: number; text: string }[] = [];
	private readonly length: number;

	constructor(observation: Observation) {
		let start = 0;
		for (const name of ["snapshot", "tabs", "downloads", "accounts"] as const) {
			const text = name === "snapshot" ? observation.snapshot : observation[name]?.map(item => JSON.stringify(item)).join("\n");
			if (!text) continue;
			this.sections.push({ name, start, text });
			start += text.length;
		}
		this.length = start;
	}

	page(windowId: string, epoch: number, document: number, offset: number) {
		const section = this.sections.find(item => offset >= item.start && offset < item.start + item.text.length);
		if (!Number.isSafeInteger(offset) || !section) throw Error("无效快照位置，请使用返回的续页参数");
		const local = offset - section.start;
		if (insidePair(section.text, local)) throw Error("无效快照位置，请使用返回的续页参数");
		// Measure escaped JSON, not characters: quotes, controls and non-ASCII text all differ.
		let size = Math.min(MODEL_RESULT_BYTES, section.text.length - local);
		while (true) {
			const end = local + size;
			if (insidePair(section.text, end)) size--;
			// Prefer whole ARIA rows without wasting most of a page on one very long line.
			let snapshot = section.text.slice(local, local + size);
			if (local + size < section.text.length) {
				const newline = snapshot.lastIndexOf("\n");
				if (newline >= size / 2) { size = newline + 1; snapshot = snapshot.slice(0, size); }
			}
			const nextOffset = offset + size;
			const next = nextOffset < this.length ? { windowId, snapshotId: this.id, offset: nextOffset } : undefined;
			const output = { windowId, epoch, document, snapshot, paging: {
				section: section.name, offset, totalChars: this.length,
				...(offset === 0 ? { sectionOffsets: Object.fromEntries(this.sections.map(item => [item.name, item.start])) } : {}), ...(next ? { next } : {}),
				note: "Observation exceeds the tool budget. This is one section fragment; metadata sections contain JSON lines. Call browser_snapshot with next for the remaining text, or replace its offset with a sectionOffsets value to jump. Use just windowId to refresh.",
			} };
			if (Buffer.byteLength(JSON.stringify(output)) <= MODEL_RESULT_BYTES) return output;
			size = Math.floor(size / 2);
		}
	}
}

function insidePair(text: string, offset: number): boolean {
	const before = text.charCodeAt(offset - 1), after = text.charCodeAt(offset);
	return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}
