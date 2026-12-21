import type { AgentTool } from "@rally/agent-core";
import { fauxAssistantMessage, type ImageContent, type Message } from "@rally/ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
	capProviderOutput,
	estimateProviderInput,
	estimateRequestInput,
	providerOutputLimit,
} from "../../src/core/request-budget.ts";
import { createHarness, getUserTexts, type Harness } from "./harness.ts";

function pngHeader(width: number, height: number): ImageContent {
	// Size-only fixture for the estimator: PNG signature and dimensions, no pixel decode.
	const header = Buffer.from("89504e470d0a1a0a0000000d494844520000000000000000", "hex");
	header.writeUInt32BE(width, 16);
	header.writeUInt32BE(height, 20);
	return { type: "image", mimeType: "image/png", data: header.toString("base64") };
}

describe("final conversation request budget (offline)", () => {
	let harness: Harness | undefined;
	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	async function setup(tools?: AgentTool[]): Promise<Harness> {
		harness = await createHarness({
			models: [{ id: "budget-fixture", contextWindow: 4096, maxTokens: 1024 }],
			settings: { compaction: { enabled: false, reserveTokens: 512 }, retry: { enabled: true } },
			initialActiveToolNames: tools?.map((tool) => tool.name) ?? [],
			tools,
		});
		return harness;
	}

	it("keeps intact user text and dynamic context in a normal request", async () => {
		const { session, setResponses, getPendingResponseCount } = await setup();
		session.agent.transformContext = async (messages) => [
			...messages,
			{ role: "custom", customType: "fixture", display: false, content: "动态快照", timestamp: 0 },
		];
		setResponses([
			(context) => {
				const transcript = JSON.stringify(context);
				expect(transcript).toContain("原始问题末尾");
				expect(transcript).toContain("动态快照");
				return fauxAssistantMessage("ok");
			},
		]);
		await session.sendUserMessage("原始问题末尾");
		expect(getPendingResponseCount()).toBe(0);
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("rejects CJK-heavy late snapshots before faux dispatch without removing the user turn", async () => {
		const fixture = await setup();
		const { session, setResponses, getPendingResponseCount } = fixture;
		session.agent.transformContext = async (messages) => [
			...messages,
			{ role: "custom", customType: "fixture", display: false, content: "复杂上下文状态".repeat(400), timestamp: 0 },
		];
		setResponses([fauxAssistantMessage("must not run")]);
		await session.sendUserMessage("retain original");
		expect(getPendingResponseCount()).toBe(1);
		expect(getUserTexts(fixture)).toContain("retain original");
		expect(session.messages.at(-1)).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("CONTEXT_BUDGET_EXCEEDED"),
		});
		expect(fixture.eventsOfType("auto_retry_start")).toHaveLength(0);
	});

	it("counts the active tool parameter schema before faux dispatch", async () => {
		const fixture = await setup([
			{
				name: "fixture_tool",
				label: "Fixture",
				description: "Return a fixture",
				parameters: Type.Object({ input: Type.String({ description: "字段说明".repeat(1000) }) }),
				execute: async () => {
					throw new Error("Unexpected tool execution");
				},
			},
		]);
		fixture.setResponses([fauxAssistantMessage("must not run")]);
		await fixture.session.sendUserMessage("plain request");
		expect(fixture.getPendingResponseCount()).toBe(1);
		expect(fixture.session.messages.at(-1)).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("CONTEXT_BUDGET_EXCEEDED"),
		});
	});

	it("leaves room for output near the local window without changing the user message", async () => {
		harness = await createHarness({
			models: [{ id: "reserve-fixture", contextWindow: 4096, maxTokens: 2048 }],
			settings: { compaction: { enabled: false, reserveTokens: 512 } },
			initialActiveToolNames: [],
		});
		const prompt = "large prose ".repeat(600) + "retain the end";
		harness.setResponses([
			(context, options, _state, model) => {
				const output = options?.maxTokens ?? 0;
				expect(output).toBeGreaterThanOrEqual(512);
				expect(output).toBeLessThan(2048);
				expect(estimateRequestInput(context.messages, model) + output).toBeLessThanOrEqual(model.contextWindow);
				expect(JSON.stringify(context)).toContain(prompt);
				return fauxAssistantMessage("ok");
			},
		]);
		await harness.session.sendUserMessage(prompt);
		expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("counts intermediate system instructions when the adapter replays them", async () => {
		const { getModel } = await setup();
		const model = getModel();
		const transcript: Message[] = [
			{ role: "system", content: "base", sections: { status: "状态信息".repeat(1000) }, timestamp: 0 },
			{ role: "user", content: "user", timestamp: 1 },
			{ role: "system", content: "", sections: { status: "short" }, timestamp: 2 },
		];
		expect(estimateRequestInput(transcript, model)).toBeLessThan(200);
		expect(estimateRequestInput(transcript, { ...model, api: "pi-messages" })).toBeGreaterThan(4096);
	});

	it("estimates actual image dimensions but charges base64 copied into model-visible text or schema as text", async () => {
		const { getModel } = await setup();
		const small = pngHeader(128, 128);
		const large = pngHeader(2048, 2048);
		const estimate = (image: ImageContent) =>
			estimateRequestInput([{ role: "user", content: [image], timestamp: 1 }], getModel());
		expect(estimate(large)).toBeGreaterThan(estimate(small));
		const url = `data:${small.mimeType};base64,${small.data}${"a".repeat(12000)}`;
		const image = { type: "image_url", imageUrl: url };
		const wire = { messages: [{ role: "user", content: [image] }] };
		expect(estimateProviderInput(wire)).toBeLessThan(1000);
		expect(estimateProviderInput({ tools: [{ parameters: { example: image } }] })).toBeGreaterThan(4000);
		expect(estimateProviderInput({ messages: [{ role: "user", content: url }] })).toBeGreaterThan(4000);
	});

	it("accounts for adapter-specific output fields and independent thinking allowance", () => {
		expect(providerOutputLimit({ max_completion_tokens: 128, max_tokens: 90 })).toBe(128);
		expect(providerOutputLimit({ maxTokens: 128 })).toBe(128); // Mistral hook precedes name conversion.
		expect(providerOutputLimit({ options: { maxTokens: 256 } })).toBe(256);
		expect(providerOutputLimit({ inferenceConfig: { maxTokens: 256 } })).toBe(256);
		expect(providerOutputLimit({ config: { maxOutputTokens: 128, thinkingConfig: { thinkingBudget: 256 } } })).toBe(
			384,
		);
		expect(providerOutputLimit({ max_tokens: 1024, thinking: { budget_tokens: 512 } })).toBe(1024);
	});

	it("fits the reported 32K boundary without changing messages or spending the output reserve", () => {
		const messages = [{ role: "user", content: "kept in full" }];
		const payload = { messages, max_completion_tokens: 14696 };
		const payloadRoom = 32768 - (18072 + 24);
		const adjusted = capProviderOutput(payload, payloadRoom);
		expect(adjusted).toEqual({ messages, max_completion_tokens: 14672 });
		expect(payload.max_completion_tokens).toBe(14696);
		expect(providerOutputLimit(adjusted)).toBe(14672);
		expect(capProviderOutput({ input: messages }, payloadRoom)).toBeUndefined();
		expect(capProviderOutput({ max_output_tokens: 14696 }, 15)).toBeUndefined();
		expect(
			capProviderOutput({ config: { maxOutputTokens: 100, thinkingConfig: { thinkingBudget: 1024 } } }, 1040),
		).toEqual({ config: { maxOutputTokens: 16, thinkingConfig: { thinkingBudget: 1024 } } });
		expect(capProviderOutput({ max_tokens: 2048, thinking: { budget_tokens: 1024 } }, 1024)).toBeUndefined();
		expect(
			capProviderOutput(
				{
					inferenceConfig: { maxTokens: 2048 },
					additionalModelRequestFields: { thinking: { budget_tokens: 1024 } },
				},
				900,
			),
		).toBeUndefined();
	});
});
