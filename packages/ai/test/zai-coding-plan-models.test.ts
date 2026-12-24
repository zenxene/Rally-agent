import { expect, it } from "vitest";
import { getBuiltinModel, getBuiltinModels } from "../src/providers/all.ts";

it("exposes a vision model on the China Coding Plan catalog", () => {
	const model = getBuiltinModel("zai-coding-cn", "glm-5.3-flash");

	expect(model).toMatchObject({
		id: "glm-5.3-flash",
		provider: "zai-coding-cn",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 131072,
		compat: {
			maxTokensField: "max_tokens",
			thinkingFormat: "zai",
			zaiToolStream: true,
		},
	});
});

it("uses API-equivalent reference costs for Coding Plan models", () => {
	for (const provider of ["zai", "zai-coding-cn"] as const) {
		expect(getBuiltinModel(provider, "glm-5.3").cost).toEqual({
			input: 1.4,
			output: 4.4,
			cacheRead: 0.26,
			cacheWrite: 0,
		});
	}
});

it("carries no zero-cost Coding Plan models in the current catalog", () => {
	// The highspeed variants that used to carry zero costs left the
	// catalog; guard against a zero-cost entry silently reappearing.
	for (const provider of ["zai", "zai-coding-cn"] as const) {
		for (const model of getBuiltinModels(provider)) {
			expect(model.cost.input, `${provider}/${model.id}`).toBeGreaterThan(0);
			expect(model.cost.output, `${provider}/${model.id}`).toBeGreaterThan(0);
		}
	}
});
