import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	getBuiltinClassifierModels,
	getBuiltinImageModels,
	getBuiltinModels,
	getBuiltinProviders,
} from "../src/providers/all.ts";

/**
 * Anti-drift guard for model ids hard-coded in package tests.
 *
 * The generated catalog drops old models over time. Typed `getModel`
 * literals fail typecheck when that happens, but untyped call sites
 * (instance `getModel`, `MODELS[...]` indexing, string tables routed
 * through variables) silently return `undefined` instead. This scan
 * covers the literal forms across all package tests and fails with the
 * full list of stale references, so a catalog refresh surfaces every
 * test that needs a successor model in one run.
 *
 * Fixture providers defined inside a test (unknown provider ids) are
 * skipped. The allowlist below is only for ids a test defines itself
 * under a real provider name.
 */
const FIXTURE_IDS = new Set([
	// radius-provider.test.ts defines these in a fake gateway config.
	"radius/balanced",
	"radius/organization-only",
	// identity.test.ts wraps a fake model under a real provider name.
	"openrouter/test-model",
	// model-registry.test.ts defines these in custom provider configs.
	"openrouter/fake-provider/fake-model",
	"opencode-go/minimax-m2.5",
	"opencode-go/glm-5",
	"anthropic/custom-claude",
]);

const testFile = fileURLToPath(import.meta.url);
const packagesRoot = resolve(dirname(testFile), "..", "..");

function collectTestFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...collectTestFiles(path));
		} else if (entry.name.endsWith(".ts")) {
			files.push(path);
		}
	}
	return files;
}

describe("model catalog drift in package tests", () => {
	it("every literal provider/model reference exists in the current catalog", () => {
		const catalog = new Map<string, Set<string>>(
			getBuiltinProviders().map((provider) => [
				provider,
				new Set([
					...getBuiltinModels(provider).map((model) => model.id),
					...getBuiltinImageModels(provider).map((model) => model.id),
					...getBuiltinClassifierModels(provider).map((model) => model.id),
				]),
			]),
		);

		const patterns = [
			/\bget(?:Builtin)?Model\("([^"]+)",\s*"([^"]+)"\)/g,
			/\bMODELS\.([a-z0-9-]+)\["([^"]+)"\]/g,
			/\.find\("([^"]+)",\s*"([^"]+)"\)/g,
		];

		const stale: string[] = [];
		let checked = 0;
		for (const pkg of readdirSync(packagesRoot, { withFileTypes: true })) {
			if (!pkg.isDirectory()) continue;
			const testDir = join(packagesRoot, pkg.name, "test");
			let files: string[];
			try {
				files = collectTestFiles(testDir);
			} catch {
				continue;
			}
			for (const file of files) {
				if (file === testFile) continue;
				const source = readFileSync(file, "utf8");
				for (const pattern of patterns) {
					for (const match of source.matchAll(pattern)) {
						const [, provider, modelId] = match;
						const ids = catalog.get(provider);
						if (!ids) continue; // fixture provider defined in the test
						if (FIXTURE_IDS.has(`${provider}/${modelId}`)) continue;
						checked++;
						if (!ids.has(modelId)) {
							stale.push(`${relative(packagesRoot, file)}: ${provider}/${modelId}`);
						}
					}
				}
			}
		}

		expect(checked).toBeGreaterThan(100);
		expect(stale).toEqual([]);
	});
});
