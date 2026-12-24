import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CoachStore } from "../../src/main/coach-store.ts";
import { businessHandlers } from "../../src/main/business.ts";
import { cloudCommands } from "../../src/main/cloud/commands.ts";
import { ensureRallyDirs, resolveRallyPaths } from "../../src/main/paths.ts";
import { Supervisor } from "../../src/main/supervisor/index.ts";
import { createApi } from "../../src/shared/client-api.ts";
import { DEFAULT_COACH } from "../../src/shared/coach.ts";

test("old settings retain the phase-7 opt-out, then only coach.json controls handoff", t => {
	const home = mkdtempSync(join(tmpdir(), "coach-migrate-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const { autoHandoff, ...oldCoach } = DEFAULT_COACH;
	const model = { provider: "offline", model: "fixture", thinkingLevel: "high" };
	const file = join(home, "coach.json");
	writeFileSync(file, JSON.stringify({ ...oldCoach, model, quietStart: "23:00" }));
	assert.equal(new CoachStore(home).state().autoHandoff, true);
	mkdirSync(join(home, "agent"));
	writeFileSync(join(home, "agent", "settings.json"), JSON.stringify({ compaction: { handoff: { enabled: false, compactions: 1 } } }));
	const saved = [];
	const store = new CoachStore(home, (_before, after) => saved.push(after.autoHandoff));
	assert.equal(store.state().autoHandoff, false);
	assert.equal(JSON.parse(readFileSync(file, "utf8")).autoHandoff, false);
	assert.deepEqual(saved, [], "migrating is not a live UI save");
	store.update({ autoHandoff, enabled: false });
	store.update({ ...oldCoach, model, quietStart: "23:00" }); // old client, no handoff field
	assert.throws(() => store.update({ autoHandoff: "off" }));
	assert.deepEqual(new CoachStore(home).state(), { ...DEFAULT_COACH, model, quietStart: "23:00" });
	assert.deepEqual(saved, [true, true]);
});

test("desktop IPC and cloud RPC handlers persist independent preferences at their runtime", async t => {
	const home = mkdtempSync(join(tmpdir(), "coach-routes-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	for (const mode of ["local", "cloud"]) {
		const paths = resolveRallyPaths(join(home, mode));
		ensureRallyDirs(paths);
		const options = { emitChat() {}, emitTask() {} };
		const runtime = new Supervisor(paths, options);
		try {
			const business = businessHandlers(paths, runtime, () => {});
			const routes = mode === "local" ? business : cloudCommands(business);
			const client = createApi({ invoke: async (channel, ...args) => routes[channel](...args) });
			assert.equal((await client.coach.getState()).autoHandoff, true);
			const model = { provider: "test", model: "offline", thinkingLevel: "high" };
			await client.coach.update({ model, quietStart: "23:00", autoHandoff: false });
			await client.coach.update({ enabled: true });
			assert.deepEqual(await client.coach.getState(), runtime.coachSettings.state());
		} finally { await runtime.dispose(); }
		const reopened = new Supervisor(paths, options);
		try {
			assert.deepEqual(reopened.coachSettings.state(), { ...DEFAULT_COACH, enabled: true, autoHandoff: false,
				quietStart: "23:00", model: { provider: "test", model: "offline", thinkingLevel: "high" } });
		} finally { await reopened.dispose(); }
	}
});
