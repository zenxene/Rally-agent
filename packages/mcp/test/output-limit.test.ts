import { describe, expect, it } from "vitest";
import { type LlmContent, limitMcpContent, MCP_OUTPUT_MAX_BYTES } from "../src/index.ts";

const image: LlmContent = { type: "image", data: "AAAA", mimeType: "image/png" };

function textOf(content: LlmContent[]): string {
	const [first] = content;
	if (first?.type !== "text") throw new Error("expected a text block first");
	return first.text;
}

describe("limitMcpContent", () => {
	it("returns content within the limit as it is, without saving", async () => {
		const content: LlmContent[] = [{ type: "text", text: "x".repeat(MCP_OUTPUT_MAX_BYTES) }, image];
		let saves = 0;
		const limited = await limitMcpContent(content, async () => {
			saves++;
			return "/tmp/full.txt";
		});
		expect(limited).toEqual({ content });
		expect(limited.content).toBe(content);
		expect(saves).toBe(0);
	});

	it("cuts the middle of longer text, saves the full text and keeps images", async () => {
		const full = Array.from({ length: 3000 }, (_, index) => `line ${index + 1}`).join("\n");
		const saved: [string | Uint8Array, string][] = [];
		const split = full.indexOf("\n", 100);
		const limited = await limitMcpContent(
			[{ type: "text", text: full.slice(0, split) }, image, { type: "text", text: full.slice(split + 1) }],
			async (data, extension) => {
				saved.push([data, extension]);
				return "/tmp/full.txt";
			},
		);
		// Text blocks are joined with newlines before the limit applies.
		expect(saved).toEqual([[full, ".txt"]]);
		expect(limited.fullOutputPath).toBe("/tmp/full.txt");
		expect(limited.content).toHaveLength(2);
		expect(limited.content[1]).toEqual(image);
		const text = textOf(limited.content);
		expect(text).toMatch(
			new RegExp(
				`^Warning: truncated output \\(original token count: ${Math.ceil(full.length / 4)}\\)\nTotal output lines: 3000\n\nline 1\nline 2\n`,
			),
		);
		expect(text).toMatch(/…\d+ chars truncated…/);
		expect(text.endsWith("line 3000\n\n[Full output: /tmp/full.txt (read it with offset/limit)]")).toBe(true);
		expect(Buffer.byteLength(text)).toBeLessThan(MCP_OUTPUT_MAX_BYTES + 1024);
	});

	it("reports a failed save, and names no file without a saver", async () => {
		const content: LlmContent[] = [{ type: "text", text: "y".repeat(MCP_OUTPUT_MAX_BYTES + 1) }];
		const failed = await limitMcpContent(content, async () => {
			throw new Error("disk full");
		});
		expect(failed.fullOutputPath).toBeUndefined();
		expect(textOf(failed.content).endsWith("\n\n[Could not save the full output: disk full]")).toBe(true);

		const unsaved = await limitMcpContent(content);
		expect(unsaved.fullOutputPath).toBeUndefined();
		expect(textOf(unsaved.content)).toMatch(/^Warning: truncated output .*…\d+ chars truncated…y+$/s);
	});

	it("cuts multi-byte text only at character boundaries", async () => {
		// After the one-byte prefix, characters start at odd bytes, and both cuts (byte 10240 and byte
		// 40004 - 10240) are even: each lands inside a two-byte character.
		const text = `a${"é".repeat(20_000)}end`;
		const limited = textOf((await limitMcpContent([{ type: "text", text }])).content);
		expect(limited).not.toContain("\uFFFD");
		expect(limited.endsWith("end")).toBe(true);
		const marker = /…(\d+) chars truncated…/.exec(limited);
		if (!marker) throw new Error("expected the truncation marker");
		const [head, tail] = limited.slice(limited.indexOf("\n\n") + 2).split(marker[0]);
		expect(Buffer.byteLength(head)).toBeLessThanOrEqual(MCP_OUTPUT_MAX_BYTES / 2);
		expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(MCP_OUTPUT_MAX_BYTES / 2);
		expect(Array.from(head).length + Array.from(tail).length + Number(marker[1])).toBe(Array.from(text).length);
	});
});

describe("recoverable MCP image budgets", () => {
	it("preserves order for mixed results, caps count and aggregate, and saves exact original bytes for read", async () => {
		const data = Buffer.alloc(600 * 1024, 0xab);
		const part = { type: "image", mimeType: "image/png", data: data.toString("base64") } as const;
		const saved: [string | Uint8Array, string][] = [];
		const { content } = await limitMcpContent(
			[part, image, part, { type: "text", text: "done" }],
			async (bytes, ext) => {
				saved.push([bytes, ext]);
				return "/local/mcp-original.png";
			},
		);
		expect(content.map((block) => block.type)).toEqual(["image", "image", "text", "text"]);
		expect(saved).toHaveLength(1);
		expect(Buffer.from(saved[0][0])).toEqual(data);
		expect(saved[0][1]).toBe(".png");
		expect(content[2]).toMatchObject({
			type: "text",
			text: expect.stringMatching(/image #3.*budget.*read.*mcp-original\.png/is),
		});
		const aggregate = await limitMcpContent([part, part], async () => "/local/second.png");
		expect(aggregate.content.filter((b) => b.type === "image")).toHaveLength(1);
	});
	it("reports omissions and an unavailable original without suggesting replay or claiming a fake path", async () => {
		const part = { type: "image" as const, mimeType: "image/png", data: "AAAA".repeat(400000) };
		for (const saver of [
			undefined,
			async () => {
				throw Error("disk full");
			},
		]) {
			const { content } = await limitMcpContent([part], saver);
			expect(content[0]).toMatchObject({
				type: "text",
				text: expect.stringMatching(/image #1.*budget.*unavailable/is),
			});
			expect(JSON.stringify(content)).not.toMatch(/"path"|\/tmp\/|base64/);
		}
	});
});

it("keeps image recovery actionable even when the surrounding long text cannot be saved", async () => {
	const many = "长".repeat(20000);
	const result = await limitMcpContent(
		[{ type: "text", text: many }, image, image, image, { type: "text", text: many }],
		async (_, ext) => {
			if (ext === ".txt") throw Error("x".repeat(50000));
			return "/local/read-me.png";
		},
	);
	const text = result.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
	expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MCP_OUTPUT_MAX_BYTES);
	expect(text).toContain("Could not save");
	expect(text).toContain("/local/read-me.png");
});

it("creates one line-indexed archive, keeping every original image without a file storm", async () => {
	const images = Array.from({ length: 300 }, (_, index) => ({
		...image,
		data: Buffer.from(String(index)).toString("base64"),
	}));
	const saves: string[] = [];
	const result = await limitMcpContent(images, async (data, ext) => {
		expect(ext).toBe(".ndjson");
		saves.push(String(data));
		return "/local/batch.ndjson";
	});
	expect(result.content.map((b) => b.type)).toEqual(["image", "image", "text"]);
	expect(saves).toHaveLength(1);
	expect(saves[0].split("\n").map((line) => Buffer.from(JSON.parse(line).data, "base64").toString())).toEqual(
		images.map((_, index) => String(index)),
	);
	expect(JSON.stringify(result.content)).toContain("/local/batch.ndjson");
});
