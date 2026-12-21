import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cloudVault } from "../../../../src/main/cloud/vault.ts";
import { WebsiteAccounts } from "../../../../src/main/website-accounts.ts";

it("secret-only credentials never supply an empty browser redaction pattern, including after restart", () => {
	const directory = mkdtempSync(join(tmpdir(), "rally-private-values-"));
	const file = join(directory, "accounts.enc");
	const vault = cloudVault(randomBytes(32));
	try {
		const accounts = new WebsiteAccounts(file, vault);
		accounts.request("account", "https://example.test");
		accounts.submit({ requestId: "account", website: "https://example.test", username: "fixture-user", password: "fixture-password" });
		accounts.request("token", "Fixture API", { kind: "secret" });
		const saved = accounts.submit({ requestId: "token", website: "Fixture API", password: "  fixture-token  " });
		// Disabling use does not remove the value from privacy protection.
		accounts.update(saved.accountId!, false);
		for (const store of [accounts, new WebsiteAccounts(file, vault)]) {
			const values = store.privateValuesForHost();
			expect(values).toEqual(["fixture-user", "fixture-password", "  fixture-token  "]);
			expect(values.some(value => "ordinary page text".includes(value))).toBe(false);
			expect(values.some(value => "echo:   fixture-token  ".includes(value))).toBe(true);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
