/**
 * The size limit of the model-facing text of MCP results. Longer text keeps its start and end with the
 * middle cut out, like Codex does, and the caller may save the full text where the model can read it.
 */

import type { LlmContent } from "./protocol/content.ts";

/** Model-facing text of an MCP result beyond this is cut in the middle. */
export const MCP_OUTPUT_MAX_BYTES = 20 * 1024;

/**
 * Saves data the model cannot get in full, such as the full text of a truncated result, and returns
 * where it was saved (a path the model can read). `extension` includes the dot, for example `.txt`.
 */
export type McpOutputSaver = (data: string | Uint8Array, extension: string) => Promise<string>;

/** Model-facing content within the limit, and where the full text went when it was saved. */
export interface LimitedMcpContent {
	content: LlmContent[];
	fullOutputPath?: string;
}

const MAX_INLINE_IMAGES = 2;
const MAX_INLINE_IMAGE_BYTES = 1024 * 1024;
// Four 2 KiB recovery paths still leave room for a text preview and its own archive path.
const MAX_DIRECT_OMISSIONS = 4;
const imageExtensions: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/webp": ".webp",
	"image/gif": ".gif",
	"image/bmp": ".bmp",
};

async function saveReference(save: McpOutputSaver, bytes: string | Uint8Array, extension: string): Promise<string> {
	const path = await save(bytes, extension);
	// Never truncate a path and then advertise it as a working reference.
	if (!path || Buffer.byteLength(JSON.stringify(path)) > 2048) throw Error("no usable recovery path");
	return path;
}

async function limitImages(
	content: LlmContent[],
	receipts: Set<LlmContent>,
	save?: McpOutputSaver,
): Promise<LlmContent[]> {
	const images = content.filter((block) => block.type === "image");
	if (!images.length) return content;
	const kept = new Set<number>();
	let bytes = 0;
	for (const [index, image] of images.entries()) {
		const size = Buffer.byteLength(image.data, "base64");
		if (
			kept.size < MAX_INLINE_IMAGES &&
			size <= MAX_INLINE_IMAGE_BYTES - bytes &&
			Object.hasOwn(imageExtensions, image.mimeType)
		) {
			bytes += size;
			kept.add(index + 1);
		}
	}
	if (kept.size === images.length) return content;

	// A large batch of tiny images needs only ONE file and ONE notice, not a file per image.
	let batchNotice: string | undefined;
	if (images.length - kept.size > MAX_DIRECT_OMISSIONS) {
		const shown = [...kept].join(", ") || "none";
		batchNotice = `[MCP image budget: showing ${shown} of ${images.length} (1-based image numbers); all other images omitted.`;
		try {
			if (!save) throw Error();
			const path = await saveReference(
				save,
				images.map(({ mimeType, data }) => JSON.stringify({ mimeType, data })).join("\n"),
				".ndjson",
			);
			batchNotice += ` Original images: ${JSON.stringify(path)}. Each line N contains image #N as {mimeType,data}. Read one line with read(path,offset=N,limit=1). For visual inspection use the local shell to select line N, parse JSON, decode data from base64 to a task output file, then read that file. Do not print the base64.]`;
		} catch {
			batchNotice +=
				" Original image archive unavailable. Request a smaller read-only resource or ask for the needed image; do not repeat the originating action.]";
		}
	}
	const limited: LlmContent[] = [];
	let ordinal = 0;
	for (const block of content) {
		if (block.type !== "image") {
			limited.push(block);
			continue;
		}
		ordinal++;
		if (kept.has(ordinal)) {
			limited.push(block);
			continue;
		}
		if (batchNotice !== undefined) {
			if (batchNotice) {
				const notice: LlmContent = { type: "text", text: batchNotice };
				receipts.add(notice);
				limited.push(notice);
			}
			batchNotice = "";
			continue;
		}
		const extension = Object.hasOwn(imageExtensions, block.mimeType) ? imageExtensions[block.mimeType] : ".bin";
		const reason =
			extension === ".bin" ? "unsupported inline image format" : "inline image budget (max 2 images / 1 MiB total)";
		let text = `[MCP image #${ordinal} omitted: ${reason}; ${Buffer.byteLength(block.data, "base64")} original bytes.`;
		try {
			if (!save) throw Error();
			const path = await saveReference(save, Buffer.from(block.data, "base64"), extension);
			text +=
				extension === ".bin"
					? ` Original saved at ${JSON.stringify(path)}; convert it locally to a supported image, then read the converted file.]`
					: ` Inspect it separately with read(${JSON.stringify({ path })}).]`;
		} catch {
			text +=
				" Original unavailable. Request a smaller read-only resource or ask for this image; do not repeat the originating action.]";
		}
		const notice: LlmContent = { type: "text", text };
		receipts.add(notice);
		limited.push(notice);
	}
	return limited;
}

/** Preserve originals of omitted images, then bound the combined text including recovery receipts. */
export async function limitMcpContent(content: LlmContent[], saveOutput?: McpOutputSaver): Promise<LimitedMcpContent> {
	const receipts = new Set<LlmContent>();
	const limited = await limitImages(content, receipts, saveOutput);
	const combined = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	const bytes = Buffer.byteLength(combined);
	// Reserve image references first: losing the long text archive must never hide a saved image.
	const receiptBytes = [...receipts].reduce(
		(size, block) => size + (block.type === "text" ? Buffer.byteLength(block.text) + 1 : 0),
		0,
	);
	const textBudget = MCP_OUTPUT_MAX_BYTES - receiptBytes;
	if (bytes <= textBudget) return { content: limited };
	let fullOutputPath: string | undefined;
	let where = "";
	if (saveOutput) {
		try {
			fullOutputPath = await saveReference(saveOutput, combined, ".txt");
			where = `\n\n[Full output: ${fullOutputPath} (read it with offset/limit)]`;
		} catch (error) {
			where = `\n\n[Could not save the full output: ${error instanceof Error ? error.message.slice(0, 180) : "unknown error"}]`;
		}
	}
	const tokens = Math.ceil(bytes / 4);
	// Reserve room for the counted-lines prefix, truncation marker and the complete recovery path.
	const truncation = truncateMiddle(combined, textBudget - Buffer.byteLength(where) - 220)!;
	const text = `Warning: truncated output (original token count: ${tokens})\nTotal output lines: ${truncation.totalLines}\n\n${truncation.content}${where}`;
	return {
		content: [{ type: "text", text }, ...limited.filter((block) => block.type === "image" || receipts.has(block))],
		...(fullOutputPath ? { fullOutputPath } : {}),
	};
}

/** Text cut in the middle, with the size of the whole text. */
interface MiddleTruncation {
	/** The start and the end of the text with a `…N chars truncated…` marker between them. */
	content: string;
	totalBytes: number;
	totalLines: number;
}

/**
 * Keep the start and the end of `text`, half of `maxBytes` each, and replace the middle with a
 * `…N chars truncated…` marker. Cuts only at character boundaries. Undefined when `text` fits.
 */
function truncateMiddle(text: string, maxBytes: number): MiddleTruncation | undefined {
	const buf = Buffer.from(text, "utf-8");
	if (buf.length <= maxBytes) return undefined;
	// Continuation bytes (10xxxxxx) are not character starts.
	const isBoundary = (index: number) => index >= buf.length || (buf[index] & 0xc0) !== 0x80;
	let headEnd = Math.floor(maxBytes / 2);
	while (headEnd > 0 && !isBoundary(headEnd)) headEnd--;
	let tailStart = buf.length - (maxBytes - Math.floor(maxBytes / 2));
	while (tailStart < buf.length && !isBoundary(tailStart)) tailStart++;
	const head = buf.subarray(0, headEnd).toString("utf-8");
	const tail = buf.subarray(tailStart).toString("utf-8");
	let removedChars = 0;
	for (let index = headEnd; index < tailStart; index++) if (isBoundary(index)) removedChars++;
	// A final newline ends the last line instead of starting another.
	const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
	return { content: `${head}…${removedChars} chars truncated…${tail}`, totalBytes: buf.length, totalLines: lines };
}
