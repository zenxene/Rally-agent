import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { newKey } from "../../src/main/cloud/access.ts";
import { setTimeout as delay } from "node:timers/promises";
import { resolveRallyPaths, ensureRallyDirs } from "../../src/main/paths.ts";
import { EventLog } from "../../src/main/supervisor/event-log.ts";
import { TaskStore } from "../../src/main/supervisor/task-store.ts";

// Empty HOME and an allowlisted environment: no inherited provider credentials or paid requests.
test("two devices share the cloud runtime; secrets, conflicts, retries, restart and revocation", { timeout: 90000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "rally-test-")), key = newKey(), children = [];
	writeFileSync(join(dir, "admin.key"), key); writeFileSync(join(dir, "vault.key"), newKey());
	const paths = resolveRallyPaths(dir); ensureRallyDirs(paths);
	const events = new EventLog(paths.eventsFile);
	const store = new TaskStore(events, paths.workspaceDir, () => {});
	const fixture = store.create({ title: "Deferred task", cwd: paths.workspaceDir, quotes: [], scope: [], dependsOn: [], mode: "readonly", autoApprove: false }).task;
	const transcript = "full task transcript ".repeat(5000);
	store.recordAssistant(fixture.id, { id: "assistant-1", runId: "fixture", at: 1, text: transcript, blocks: [{ type: "text", text: transcript }], streaming: false }, true);
	store.recordTool(fixture.id, { id: "tool-1", name: "read", input: "file", output: "complete tool result", status: "ok", startedAt: 1, endedAt: 2 });
	events.close();
	const socket = process.platform === "win32" ? "\\\\.\\pipe\\rally-test-" + randomUUID() : join(dir, "runtime.sock");
	async function start(file, marker) {
		const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, RALLY_SOCKET: socket, RALLY_CONTROL_DIR: dir, RALLY_CREDENTIALS_DIR: dir, RALLY_PORT: "0" };
		const child = spawn(process.env.RALLY_TEST_SERVER ? join(process.env.RALLY_TEST_SERVER, "bin/node") : process.execPath, [resolve(process.env.RALLY_TEST_SERVER ?? "out/server", "src/main/cloud", file)], { env, stdio: ["ignore", "pipe", "pipe"] });
		children.push(child);
		let logs = ""; child.stderr.on("data", b => { logs += b; });
		const match = await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(Error("Server startup timed out: " + logs)), 25000);
			child.once("exit", () => { clearTimeout(timer); reject(Error(logs)); });
			child.stdout.on("data", b => { logs += b; const result = logs.match(marker); if (result) { clearTimeout(timer); resolve(result); } });
		});
		return { child, match };
	}
	async function stop(child) {
		if (child.exitCode === null && child.signalCode === null) {
			const done = once(child, "exit"); child.kill(); await done;
		}
	}
	try {
		let runtime = await start("runtime.ts", /runtime ready/);
		const gateway = await start("server.ts", /port: (\d+)/);
		const base = "http://127.0.0.1:" + gateway.match[1];
		const post = async (route, token, body) => {
			const res = await fetch(base + "/v1/" + route, { method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify(body) });
			return [res.status, await res.json()];
		};
		assert.equal((await fetch(base + "/assets/index.js")).status, 404);
		assert.match(await (await fetch(base)).text(), /部署控制台/);
		assert.equal((await post("rpc", key, {}))[0], 401);
		assert.equal((await post("rpc", "", {}))[0], 401);
		const pair = async name => {
			const [, issue] = await post("admin", key, { action: "issue", name });
			const [status, paired] = await post("pair", issue.key, { protocol: 1 });
			assert.equal(status, 200);
			assert.equal((await post("pair", issue.key, { protocol: 1 }))[0], 401);
			return paired;
		};
		const a = await pair("桌面"), b = await pair("手机");
		const packet = (device, channel, args = [], extra = {}) => ({ instance: device.instance, protocol: 1, channel, args, ...extra });
		const rpc = async (device, channel, ...args) => {
			const [status, result] = await post("rpc", device.token, packet(device, channel, args));
			assert.equal(status, 200, JSON.stringify(result)); return result;
		};
		assert.equal((await post("admin", b.token, { action: "status" }))[0], 401);
		assert.equal((await post("rpc", b.token, packet(b, "terminal:create", [])))[0], 400);
		assert.equal((await post("events", b.token, { instance: "wrong", protocol: 1 }))[0], 409);
		await rpc(a, "identity:update", { name: "测试工位" });
		assert.equal((await rpc(a, "coach:state")).autoHandoff, true);
		await rpc(a, "coach:update", { autoHandoff: false, quietStart: "23:00" });
		await rpc(b, "coach:update", { enabled: true }); // old clients omit the new preference
		const coach = await rpc(b, "coach:state");
		assert.deepEqual([coach.enabled, coach.autoHandoff, coach.quietStart], [true, false, "23:00"]);
		assert.equal((await rpc(b, "identity:state")).name, "测试工位");
		const [, snapshot] = await post("events", b.token, packet(b, undefined));
		assert.ok(snapshot.events.some(event => event.data?.name === "测试工位"));
		assert.equal(snapshot.events.find(event => event.channel === "task:event").data.board.tasks[0].assistantMessages[0].text, transcript);
		const [, light] = await post("events", a.token, packet(a, undefined, [], { taskMode: "summary" }));
		const lightTask = light.events.find(event => event.channel === "task:event").data.board.tasks[0];
		assert.equal(lightTask.detailsDeferred, true);
		assert.equal(lightTask.approval.state, "pending");
		assert.equal(lightTask.assistantMessages, undefined);
		assert.equal(lightTask.toolCalls, undefined);
		assert.ok(JSON.stringify(light).length < JSON.stringify(snapshot).length / 10);
		const [, lightBoard] = await post("rpc", a.token, packet(a, "tasks:state", [], { taskMode: "summary" }));
		assert.equal(lightBoard.tasks[0].assistantMessages, undefined);
		const detail = await rpc(a, "tasks:detail", fixture.id);
		assert.equal(detail.assistantMessages[0].text, transcript);
		assert.equal(detail.toolCalls[0].output, "complete tool result");
		assert.equal(detail.detailsDeferred, undefined);
		assert.equal((await post("rpc", a.token, packet(a, "tasks:detail", ["T-missing"])))[0], 400);
		let settled = false;
		const waiting = post("events", a.token, { ...packet(a), epoch: light.epoch, seq: light.seq, waitMs: 5000, taskMode: "summary" }).then(result => { settled = true; return result; });
		await delay(80);
		assert.equal(settled, false, "an idle client should wait rather than repeatedly poll");
		const [, cancelled] = await post("rpc", b.token, packet(b, "tasks:cancel", [fixture.id], { taskMode: "summary" }));
		assert.equal(cancelled.tasks[0].assistantMessages, undefined);
		const [waitStatus, changed] = await waiting;
		assert.equal(waitStatus, 200);
		assert.equal(changed.waitMs, 5000);
		const taskChange = changed.events.find(event => event.channel === "task:event");
		assert.ok(taskChange);
		assert.equal(taskChange.data.task.detailsDeferred, true);
		assert.equal(taskChange.data.task.assistantMessages, undefined);
		const idleStart = Date.now();
		const [, idle] = await post("events", a.token, { ...packet(a), epoch: changed.epoch, seq: changed.seq, waitMs: 80 });
		assert.ok(Date.now() - idleStart >= 60);
		assert.deepEqual(idle.events, []);
		const mcp = await rpc(a, "mcp:state");
		const stored = await rpc(a, "mcp:save-server", "offline", JSON.stringify({ command: "never-run", env: { TOKEN: "private-example" }, enabled: false }), null, mcp.revision);
		assert.ok(!JSON.stringify(stored).includes("private-example"));
		await rpc(b, "mcp:save", stored.json, stored.revision);
		assert.equal((await post("rpc", a.token, packet(a, "mcp:save", [mcp.json, mcp.revision])))[0], 409);
		const models = await rpc(a, "models:state");
		const provider = { id: "rp_test", name: "Offline", protocol: "messages", baseUrl: "http://127.0.0.1:1", apiKey: "private-provider-example", models: [] };
		const saved = await rpc(a, "models:save", [provider], models.revision);
		assert.ok(!JSON.stringify(saved).includes("private-provider-example"));
		assert.match(saved.providers[0].apiKey, /^已保存:/);
		assert.equal((await post("rpc", b.token, packet(b, "models:save", [[], models.revision])))[0], 409);
		await rpc(b, "models:save", saved.providers, saved.revision);
		assert.equal((await post("rpc", a.token, packet(a, "models:save", [[{ ...saved.providers[0], baseUrl: "http://127.0.0.1:2" }], saved.revision])))[0], 400);
		const tools = await rpc(a, "tool-providers:state");
		const toolUpdate = {
			revision: tools.revision,
			images: [{ id: "fixture", name: "Offline images", baseUrl: "http://127.0.0.1:1/v1", models: ["one", "two"], apiKey: "offline-image-test-key" }],
			preferredImage: { providerId: "fixture", model: "two" },
			search: [{ id: "exa", apiKey: "offline-search-test-key" }],
			preferredSearch: "exa",
		};
		const toolSaved = await rpc(a, "tool-providers:save", toolUpdate);
		assert.doesNotMatch(JSON.stringify(toolSaved), /apiKey|secret|offline-.*-test-key/);
		assert.deepEqual(await rpc(b, "tool-providers:state"), toolSaved);
		assert.equal((await post("rpc", b.token, packet(b, "tool-providers:save", [toolUpdate])))[0], 409);
		const [, delta] = await post("events", b.token, { instance: b.instance, protocol: 1, epoch: snapshot.epoch, seq: snapshot.seq });
		assert.ok(delta.events.some(e => e.channel === "cloud:configuration"));
		const requestId = randomUUID(), text = "offline-message-" + requestId;
		const send = () => post("rpc", a.token, packet(a, "chat:send", [text], { requestId }));
		const sent = await Promise.all([send(), send()]);
		assert.ok(sent.every(([status]) => status === 200));
		assert.equal((await rpc(b, "chat:state")).messages.filter(m => m.role === "user" && m.text === text).length, 1);
		await stop(runtime.child);
		runtime = await start("runtime.ts", /runtime ready/);
		assert.deepEqual(await rpc(a, "coach:state"), coach);
		assert.equal((await send())[0], 200);
		assert.equal((await rpc(b, "chat:state")).messages.filter(m => m.role === "user" && m.text === text).length, 1);
		assert.equal((await rpc(b, "identity:state")).name, "测试工位");
		const [, restored] = await post("events", b.token, { instance: b.instance, protocol: 1, epoch: snapshot.epoch, seq: snapshot.seq });
		assert.notEqual(restored.epoch, snapshot.epoch);
		const toolsRestored = await rpc(b, "tool-providers:state");
		assert.notEqual(toolsRestored.revision, toolSaved.revision);
		assert.deepEqual(toolsRestored, { ...toolSaved, revision: toolsRestored.revision });
		assert.ok(restored.events.some(e => e.channel === "chat:event" && e.data.type === "snapshot"));
		assert.ok(Array.isArray((await rpc(b, "tasks:state")).tasks));
		const [, status] = await post("admin", key, { action: "status" });
		const [, current] = await post("events", b.token, packet(b));
		const revokedWait = post("events", b.token, { ...packet(b), epoch: current.epoch, seq: current.seq, waitMs: 5000 })
			.then(([code]) => code, () => 0);
		await delay(40);
		await post("admin", key, { action: "revoke", id: status.devices.find(d => d.name === "手机").id });
		assert.ok([0, 401].includes(await Promise.race([revokedWait, delay(1500).then(() => "timeout")])), "revocation closes waiting event requests immediately");
		assert.equal((await post("events", b.token, {}))[0], 401);
		assert.equal((await rpc(a, "identity:state")).name, "测试工位");
		await post("admin", key, { action: "pairing", enabled: false });
		const [, invite] = await post("admin", key, { action: "issue", name: "关闭配对测试" });
		assert.equal((await post("pair", invite.key, { protocol: 1 }))[0], 401);
	} finally {
		for (const child of children.reverse()) await stop(child);
		rmSync(dir, { recursive: true, force: true });
	}
});
