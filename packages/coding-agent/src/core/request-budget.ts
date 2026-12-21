import {
	type Api,
	getCurrentSystemMessage,
	getSystemMessageText,
	type ImageContent,
	type Message,
	type Model,
	renderSystemMessageUpdate,
	type TextContent,
} from "@rally/ai";

export const REQUEST_BUDGET_ERROR = "CONTEXT_BUDGET_EXCEEDED";

// These are local allowances, not the provider's tokenizer or image tariff. Keep protocol framing
// and vision inputs separate from text, especially when an image is encoded as megabytes of base64.
const REQUEST_FRAMING = 64;
const MESSAGE_FRAMING = 8;
const BLOCK_FRAMING = 4;
const UNKNOWN_IMAGE_ALLOWANCE = 2048;
const IMAGE_HEADER_BYTES = 64 * 1024;

function imageDimensions(data: Uint8Array): [number, number] | undefined {
	const bytes = Buffer.from(data.buffer, data.byteOffset, Math.min(data.byteLength, IMAGE_HEADER_BYTES));
	if (
		bytes.length >= 24 &&
		bytes.toString("hex", 0, 8) === "89504e470d0a1a0a" &&
		bytes.toString("ascii", 12, 16) === "IHDR"
	) {
		return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
	}
	if (bytes.length >= 10 && /^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) {
		return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)];
	}
	if (bytes.length >= 30 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
		const chunk = bytes.toString("ascii", 12, 16);
		if (chunk === "VP8X") return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
		if (chunk === "VP8L" && bytes[20] === 0x2f) {
			const packed = bytes.readUInt32LE(21);
			return [(packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1];
		}
		if (chunk === "VP8 " && bytes.toString("hex", 23, 26) === "9d012a") {
			return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
		}
	}
	if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
	// JPEG SOF segments can follow application metadata. Stop at the bounded prefix, not at pixels.
	for (let index = 2; index + 4 < bytes.length && bytes[index] === 0xff; ) {
		while (index < bytes.length && bytes[index] === 0xff) index++;
		const marker = bytes[index++];
		if (marker === 0xd9 || marker === 0xda || index + 2 > bytes.length) break;
		const length = bytes.readUInt16BE(index);
		if (length < 2 || index + length > bytes.length) break;
		if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 7) {
			return [bytes.readUInt16BE(index + 5), bytes.readUInt16BE(index + 3)];
		}
		index += length;
	}
}

function imageTokens(data?: string | Uint8Array, detail?: unknown): number {
	if (detail === "low") return 384;
	const prefix =
		typeof data === "string" ? Buffer.from(data.slice(0, Math.ceil(IMAGE_HEADER_BYTES / 3) * 4), "base64") : data;
	const size = prefix && imageDimensions(prefix);
	if (!size || !size[0] || !size[1]) return UNKNOWN_IMAGE_ALLOWANCE;
	const [width, height] = size;
	return Math.min(8192, 256 + 256 * Math.ceil(width / 512) * Math.ceil(height / 512));
}

function textTokens(text: string): number {
	if (!/[^\x00-\x7f]/.test(text)) return Math.ceil(text.length / 3);
	let weight = 0;
	for (const character of text) {
		const point = character.codePointAt(0) ?? 0;
		weight += point <= 0x7f ? 2 : point <= 0x7ff ? 6 : point <= 0xffff ? 9 : 12;
	}
	return Math.ceil(weight / 6);
}

export { textTokens as estimateRequestText };

function jsonTokens(value: unknown): number {
	return textTokens(JSON.stringify(value) ?? "");
}

function contentTokens(content: string | readonly (TextContent | ImageContent)[]): number {
	return typeof content === "string"
		? textTokens(content)
		: content.reduce(
				(sum, block) =>
					sum + BLOCK_FRAMING + (block.type === "image" ? imageTokens(block.data) : textTokens(block.text)),
				0,
			);
}

/** Estimate the current model projection, not stale usage from an earlier provider response. */
export function estimateRequestInput(messages: readonly Message[], model: Model<Api>): number {
	const compat = model.compat;
	const useUpdates =
		model.api === "pi-messages" ||
		(compat !== undefined &&
			"supportsMidConvoSystemMessages" in compat &&
			compat.supportsMidConvoSystemMessages === true);
	const currentSystem = useUpdates ? undefined : getCurrentSystemMessage(messages);
	let tokens = REQUEST_FRAMING;
	if (currentSystem) {
		tokens +=
			MESSAGE_FRAMING + textTokens(getSystemMessageText(currentSystem)) + jsonTokens(currentSystem.toolsAdded);
	}
	for (const [index, message] of messages.entries()) {
		if (message.role === "system" && !useUpdates) continue;
		tokens += MESSAGE_FRAMING;
		if (message.role === "system") {
			const prompt = index === 0 ? getSystemMessageText(message) : renderSystemMessageUpdate(message);
			tokens += textTokens(prompt) + jsonTokens(message.toolsAdded) + jsonTokens(message.toolsRemoved);
		} else if (message.role === "assistant") {
			for (const block of message.content) {
				tokens += BLOCK_FRAMING;
				if (block.type === "text") tokens += textTokens(block.text);
				else if (block.type === "thinking") tokens += textTokens(block.thinking);
				else tokens += textTokens(block.id + block.name + (block.namespace ?? "")) + jsonTokens(block.arguments);
			}
		} else {
			tokens += contentTokens(message.content);
			if (message.role === "toolResult") tokens += textTokens(message.toolCallId + message.toolName);
		}
	}
	return tokens;
}

/** Estimate the adapter's full request after any payload replacement, before transport. */
export function estimateProviderInput(payload: unknown): number {
	let images = 0;
	const schemaTrees = new WeakSet<object>();
	const schemaFields = new Set([
		"tools",
		"toolConfig",
		"toolChoices",
		"parameters",
		"input_schema",
		"schema",
		"arguments",
		"args",
		"responseSchema",
		"response_format",
	]);
	const withoutImageUrl = (url: string, detail?: unknown) => {
		const prefix = /^data:image\/[\w.+-]+;base64,/.exec(url)?.[0];
		images += imageTokens(
			prefix ? url.slice(prefix.length, prefix.length + Math.ceil(IMAGE_HEADER_BYTES / 3) * 4) : undefined,
			detail,
		);
		return prefix ? "[image]" : url;
	};
	const serialized = JSON.stringify(payload, function (this: Record<string, unknown>, key, value: unknown) {
		if (schemaTrees.has(this) || schemaFields.has(key) || (key === "input" && this.type === "tool_use")) {
			if (value !== null && typeof value === "object") schemaTrees.add(value);
			return value;
		}
		if (this.type === "image_url" || this.type === "input_image") {
			if ((key === "image_url" || key === "imageUrl") && typeof value === "string") {
				return withoutImageUrl(value, this.detail);
			}
			if (
				key === "image_url" &&
				value &&
				typeof value === "object" &&
				"url" in value &&
				typeof value.url === "string"
			) {
				return { ...value, url: withoutImageUrl(value.url, field(value, "detail")) };
			}
		}
		if ((key === "inlineData" || (key === "source" && this.type === "image")) && value && typeof value === "object") {
			const mime = field(value, key === "inlineData" ? "mimeType" : "media_type");
			const data = field(value, "data");
			if (typeof mime === "string" && mime.startsWith("image/") && typeof data === "string") {
				images += imageTokens(data);
				return { ...value, data: "[image]" };
			}
		}
		if (
			key === "data" &&
			this.type === "image" &&
			typeof value === "string" &&
			typeof this.mimeType === "string" &&
			this.mimeType.startsWith("image/")
		) {
			images += imageTokens(value);
			return "[image]";
		}
		if (key === "image" && value && typeof value === "object" && typeof field(value, "format") === "string") {
			const source = field(value, "source");
			const bytes = field(source, "bytes");
			if (bytes instanceof Uint8Array) {
				images += imageTokens(bytes);
				return { ...value, source: { ...(source as object), bytes: "[image]" } };
			}
		}
		return value;
	});
	return REQUEST_FRAMING + textTokens(serialized ?? "") + images;
}

function field(value: unknown, name: string): unknown {
	return value !== null && typeof value === "object" && name in value
		? (value as Record<string, unknown>)[name]
		: undefined;
}

function positive(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.ceil(value) : undefined;
}

/** Wire names used by chat adapters. Reasoning under a shared max is not counted twice. */
function providerOutputFields(payload: unknown) {
	const google = field(payload, "config") === undefined ? "generationConfig" : "config";
	const config = field(payload, google);
	return [
		...(["max_tokens", "max_completion_tokens", "max_output_tokens", "maxTokens"] as const).map((key) => ({
			parent: undefined,
			key,
			cap: positive(field(payload, key)),
			thinking: 0,
		})),
		...(["inferenceConfig", "options"] as const).map((parent) => ({
			parent,
			key: "maxTokens",
			cap: positive(field(field(payload, parent), "maxTokens")),
			thinking: 0,
		})),
		{
			parent: google,
			key: "maxOutputTokens",
			cap: positive(field(config, "maxOutputTokens")),
			thinking: positive(field(field(config, "thinkingConfig"), "thinkingBudget")) ?? 0,
		},
	];
}

export function providerOutputLimit(payload: unknown): number | undefined {
	return Math.max(...providerOutputFields(payload).map(({ cap, thinking }) => (cap ?? 0) + thinking)) || undefined;
}

/** Fit the adapter's own, unambiguous output control to the final serialized input. */
export function capProviderOutput(payload: unknown, room: number): object | undefined {
	if (!payload || typeof payload !== "object") return undefined;
	const limiting = providerOutputFields(payload).filter(({ cap, thinking }) => (cap ?? 0) + thinking > room);
	if (limiting.length !== 1) return undefined;
	const { parent, key, cap, thinking } = limiting[0];
	const answer = Math.floor(room - thinking);
	// These reasoning budgets share the existing token cap. Do not sum them twice, but don't
	// make a request whose cap no longer leaves room for the already-selected reasoning budget.
	const sharedThinking = Math.max(
		positive(field(field(payload, "thinking"), "budget_tokens")) ?? 0,
		positive(field(field(field(payload, "additionalModelRequestFields"), "thinking"), "budget_tokens")) ?? 0,
		...["thinking_token_budget", "thinking_budget", "thinking_budget_tokens"].map(
			(name) => positive(field(payload, name)) ?? 0,
		),
	);
	if (cap === undefined || answer < (key === "max_output_tokens" ? 16 : 1) || answer <= sharedThinking)
		return undefined;
	return parent
		? { ...payload, [parent]: { ...(field(payload, parent) as object), [key]: answer } }
		: { ...payload, [key]: answer };
}

export function requestOutputReserve(model: Model<Api>, reserveTokens: number): number {
	return Math.max(1, Math.min(reserveTokens, model.maxTokens || reserveTokens, Math.floor(model.contextWindow / 2)));
}

export function requestBudgetError(input: number, output: number, window: number): Error {
	return new Error(
		`${REQUEST_BUDGET_ERROR}: 请求估算输入${input}tok、预留输出${output}tok，模型窗口${window}tok。未发送；请缩小输入、工具结果或动态快照，减少启用工具，或切换更大上下文的模型。历史记录未删除。`,
	);
}
