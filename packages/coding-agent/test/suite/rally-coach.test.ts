import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxThinking, fauxText, fauxToolCall, getCurrentTools } from "@rally/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureRallyDirs, resolveRallyPaths } from "../../../../src/main/paths.ts";
import { Supervisor } from "../../../../src/main/supervisor/index.ts";
import { CoachStore } from "../../../../src/main/coach-store.ts";
import { parseIdeas } from "../../../../src/main/supervisor/coach.ts";
import { defaultModel } from "../../../../src/shared/models.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("coach production sessions with offline provider", () => {
  const owned: { harness: Harness; supervisor: Supervisor }[] = [];
  afterEach(async () => {
    const sessions = owned.splice(0);
    for (const { supervisor } of sessions) await supervisor.dispose();
    for (const harness of new Set(sessions.map(session => session.harness))) harness.cleanup();
    vi.restoreAllMocks();
  });
  async function setup(maxTokens?: number) {
    let now = new Date(2026, 11, 2, 2, 0, 0).getTime();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const harness = await createHarness({ provider: "coach-test", models: [{ id: "coach", maxTokens }] });
    const paths = resolveRallyPaths(join(harness.tempDir, "home")); ensureRallyDirs(paths);
    writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false }, cacheWarming: "off" }));
    const open = async () => {
      const supervisor = new Supervisor(paths, { emitChat: () => {}, emitTask: () => {}, coachNow: () => now, coachRandom: () => 1 });
      owned.push({ harness, supervisor });
      await supervisor.models.save([{ id: "coach-test", name: "Offline", protocol: "messages", baseUrl: "http://localhost:0", apiKey: "faux", models: [defaultModel("coach")] }]);
      const runtime = (await supervisor.models.whenReady())!;
      runtime.registerProvider("coach-test", { api: harness.faux.api, apiKey: "faux", baseUrl: "http://localhost:0", models: harness.models.map(model => ({ ...model, type: "chat" as const })) });
      supervisor.models.setActive({ provider: "coach-test", model: "coach", thinkingLevel: "off" });
      await supervisor.start();
      return supervisor;
    };
    const supervisor = await open();
    harness.setResponses([fauxAssistantMessage("收到")]);
    await supervisor.main.send("我在做 Rally，想看看界面还能怎样改善");
    await vi.waitFor(() => expect(supervisor.main.state().messages.some(line => line.text === "收到") && !supervisor.main.isBusy()).toBe(true));
    now += 60 * 60000;
    supervisor.coachSettings.update({ enabled: true, model: { provider: "coach-test", model: "coach", thinkingLevel: "off" }, ideasPerDay: 0 });
    return { supervisor, harness, paths, now, open, advance: (ms: number) => { now += ms; } };
  }
  it("ordinary compression keeps the latest correction without waking either Coach", async () => {
    const { supervisor, harness, paths, advance } = await setup(2048);
    advance(48 * 60 * 60_000);
    const latest = "更正：不要发群，只写草稿";
    let compactions = 0;
    for (let round = 1; round <= 4; round++) {
      harness.setResponses([
        fauxAssistantMessage(`收到第 ${round} 轮修订`),
        context => {
          compactions++;
          expect(getCurrentTools(context.messages)).toEqual([]);
          const input = JSON.parse(getMessageText(context.messages.findLast(message => message.role === "user")));
          const refs = input.required.map((source: { ref: string }) => source.ref);
          if (round === 4) expect(input.required.some((item: { text: string }) => item.text === latest)).toBe(true);
          return fauxAssistantMessage(JSON.stringify({
            sections: { focus: [{ text: `第 ${round} 轮工作摘要`, refs }], requirements: [], state: [], decisions: [], open: [], lookup: [] },
          }));
        },
      ]);
      await supervisor.main.send(round === 4 ? latest : `补充要求 ${round}`);
      await vi.waitFor(() => {
        expect(supervisor.main.state().messages.some(line => line.text === `收到第 ${round} 轮修订`)).toBe(true);
        expect(supervisor.main.isBusy()).toBe(false);
        expect(supervisor.main.canReceiveRelay()).toBe(true);
      });
      expect(await supervisor.main.reset(), supervisor.main.state().messages.at(-1)?.text).toBe(true);
    }
    expect(compactions).toBe(4);
    expect(supervisor.events.ofKind("coach_run")).toHaveLength(0);
    expect(supervisor.events.ofKind("router_handoff")).toHaveLength(0);
    const entries = readdirSync(paths.sessionsMainDir).filter(name => name.endsWith(".jsonl"))
      .flatMap(name => readFileSync(join(paths.sessionsMainDir, name), "utf8").trim().split("\n").map(line => JSON.parse(line)));
    const checkpoint = entries.filter(entry => entry.type === "compaction").at(-1);
    expect(checkpoint).toMatchObject({ summary: expect.stringContaining(latest), details: { continuity: { total: 4 } } });
    expect(checkpoint.details.continuity).not.toHaveProperty("depth");
    expect(checkpoint.details.continuity).not.toHaveProperty("coverage");
  });
  it("runs the production scheduling chain after five daytime compressions, with no visible chat change", async () => {
    const { supervisor, harness, advance } = await setup(2048);
    supervisor.coachSettings.update({ quietStart: "22:00", quietEnd: "04:00" });
    async function compact(n: number) {
      const reply = "收到 " + n;
      harness.setResponses([fauxAssistantMessage(reply), ctx => {
        const input = JSON.parse(getMessageText(ctx.messages.findLast(m => m.role === "user")));
        return fauxAssistantMessage(JSON.stringify({ sections: { focus: [{ text: "备份，不发布", refs: input.required.map((r: { ref: string }) => r.ref) }], requirements: [], state: [], decisions: [], open: [], lookup: [] } }));
      }]);
      await supervisor.main.send("备份，不发布：" + n);
      await vi.waitFor(() => expect(!supervisor.main.isBusy() && supervisor.main.state().messages.at(-1)?.text === reply).toBe(true));
      expect(await supervisor.main.reset()).toBe(true);
    }
    advance(9 * 3600000); // local noon
    for (let n = 1; n <= 5; n++) {
      await compact(n);
      await supervisor.coach.tick();
      expect(supervisor.events.ofKind("router_handoff")).toHaveLength(0);
    }
    expect(supervisor.events.latest("router_usage")?.data.compactions).toBe(5);
    const chat = supervisor.main.state();
    advance(10 * 3600000); // quiet start, memory is due
    const order: string[] = [];
    harness.setResponses([
      () => { order.push("memory"); return fauxAssistantMessage("记忆整理完毕"); },
      () => { order.push("handoff"); return fauxAssistantMessage(JSON.stringify({ document: "仅备份，不发布。" })); },
    ]);
    await supervisor.coach.tick();
    expect(order).toEqual(["memory", "handoff"]);
    expect(supervisor.events.latest("router_handoff")?.data.epoch).toBe(1);
    expect(supervisor.main.state()).toMatchObject({ conversation: chat.conversation, messages: chat.messages, model: chat.model, thinkingLevel: chat.thinkingLevel });
    // Five more successful compressions in the new Router must not buy another
    // model call tonight, even if the user moves the configured opening earlier.
    for (let n = 6; n <= 10; n++) await compact(n);
    expect(supervisor.events.latest("router_usage")?.data.compactions).toBe(5);
    const calls = harness.faux.state.callCount;
    supervisor.coachSettings.update({ quietStart: "21:30" });
    await supervisor.coach.tick();
    expect(supervisor.events.ofKind("router_handoff")).toHaveLength(1);
    expect(harness.faux.state.callCount).toBe(calls);
  });

  it("persists validated settings", async () => {
    const { paths, supervisor } = await setup();
    expect(new CoachStore(paths.home).state().enabled).toBe(true);
    expect(() => supervisor.coachSettings.update({ quietStart: "24:00" })).toThrow();
    expect(() => supervisor.coachSettings.update({ quietEnd: "02:00" })).toThrow();
    expect(() => supervisor.coachSettings.update({ ideasPerDay: 3 })).toThrow();
  });
  it("waits while busy, disabled or missing a model", async () => {
    const { supervisor } = await setup();
    supervisor.coachSettings.update({ enabled: false }); await supervisor.coach.tick();
    supervisor.coachSettings.update({ enabled: true, model: null }); await supervisor.coach.tick();
    supervisor.coachSettings.update({ model: { provider: "coach-test", model: "coach", thinkingLevel: "off" } });
    vi.spyOn(supervisor.main, "isBusy").mockReturnValue(true); await supervisor.coach.tick();
    expect(supervisor.events.ofKind("coach_run")).toHaveLength(0);
  });
  it("shares the local crossing-midnight window, not memory's overdue daytime exception", async () => {
    const { supervisor, advance, now } = await setup();
    const attempt = vi.spyOn(supervisor.main, "tryQuietHandoff").mockResolvedValue(true);
    supervisor.coachSettings.update({ quietStart: "22:00", quietEnd: "02:00", ideasPerDay: 0 });
    // Memory is overdue, but 03:00 is outside the handoff window.
    advance(24 * 3600000); await supervisor.coach.tick();
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data).toMatchObject({ kind: "memory", result: "skipped" });
    expect(attempt).not.toHaveBeenCalled();
    supervisor.coachSettings.update({ enabled: false });
    advance(19 * 3600000);
    const opening = now + (24 + 19) * 3600000;
    const busy = vi.spyOn(supervisor.main, "isBusy").mockReturnValue(true);
    await supervisor.coach.tick();
    expect(attempt).not.toHaveBeenCalled();
    // Still busy when the half-open window ends at 02:00. Do not catch up at 02:01.
    advance(4 * 3600000 + 60000); busy.mockReturnValue(false); await supervisor.coach.tick();
    expect(attempt).not.toHaveBeenCalled();
    advance(20 * 3600000 - 60000); busy.mockReturnValue(true); await supervisor.coach.tick();
    busy.mockReturnValue(false); await supervisor.coach.tick();
    const openingDay = new Date(opening + 24 * 3600000).setHours(0, 0, 0, 0);
    expect(attempt.mock.calls.map(call => call[0])).toEqual([openingDay]);
    advance(3 * 3600000); await supervisor.coach.tick();
    expect(attempt.mock.lastCall?.[0]).toBe(openingDay); // 01:00, previous local calendar day
    supervisor.coachSettings.update({ autoHandoff: false }); await supervisor.coach.tick();
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("serializes due memory and ideas ahead of handoff, including rollback and normal skips", async () => {
    const { supervisor, harness, paths, advance } = await setup();
    const attempt = vi.spyOn(supervisor.main, "tryQuietHandoff").mockResolvedValue(true);
    supervisor.coachSettings.update({ ideasPerDay: 1 });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    harness.setResponses([
      async () => { entered.resolve(); await release.promise; return fauxAssistantMessage("整理完成"); },
      fauxAssistantMessage(JSON.stringify({ ideas: [], recap: null })),
    ]);
    const busy = supervisor.coach.tick();
    await entered.promise;
    try {
      expect(supervisor.coach.tick()).toBe(busy);
      expect(attempt).not.toHaveBeenCalled();
    } finally { release.resolve(); }
    await busy;
    expect(supervisor.events.ofKind("coach_run").map(e => [e.data.kind, e.data.result])).toEqual([["memory", "ok"], ["idea", "ok"]]);
    expect(attempt).toHaveBeenCalledTimes(1);
    advance(24 * 3600000);
    supervisor.coachSettings.update({ ideasPerDay: 0 });
    await supervisor.coach.tick();
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data.result).toBe("skipped");
    expect(attempt).toHaveBeenCalledTimes(2);

    harness.setResponses([fauxAssistantMessage("收到")]);
    await supervisor.main.send("整理完再接手");
    await vi.waitFor(() => expect(!supervisor.main.isBusy() && supervisor.main.canReceiveRelay()).toBe(true));
    advance(23 * 3600000);
    writeFileSync(join(paths.memoryDir, "USER.md"), "before\n");
    harness.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: "USER.md", content: "temporary\n" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "fake failure" }),
    ]);
    attempt.mockImplementationOnce(async () => {
      expect(readFileSync(join(paths.memoryDir, "USER.md"), "utf8")).toBe("before\n");
      expect(supervisor.events.ofKind("coach_run").at(-1)?.data.result).toBe("failed");
      return true;
    });
    await supervisor.coach.tick();
    expect(attempt).toHaveBeenCalledTimes(3);
    supervisor.coachSettings.update({ autoHandoff: false }); advance(24 * 3600000);
    await supervisor.coach.tick();
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data.result).toBe("skipped");
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it("does not strand an eligible handoff when memory setup fails before the notebook was changed", async () => {
    const { supervisor } = await setup();
    vi.spyOn(supervisor.memory, "backup").mockImplementationOnce(() => { throw Error("offline backup fixture"); });
    const restore = vi.spyOn(supervisor.memory, "restore");
    const attempt = vi.spyOn(supervisor.main, "tryQuietHandoff").mockResolvedValue(true);
    await supervisor.coach.tick();
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data).toMatchObject({ kind: "memory", result: "failed", error: expect.stringContaining("offline backup fixture") });
    expect(restore).not.toHaveBeenCalled();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("prioritizes a user turn without waiting on a nonresponsive handoff provider", async () => {
    const { supervisor, harness } = await setup();
    supervisor.coachSettings.update({ enabled: false });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let candidateValid = false;
    vi.spyOn(supervisor.main, "tryQuietHandoff").mockImplementation(async (_window, current, signal) => {
      const validAtStart = current(); entered.resolve(); await release.promise;
      candidateValid = validAtStart && !signal?.aborted && current();
      return candidateValid;
    });
    const background = supervisor.coach.tick();
    await entered.promise;
    try {
      harness.setResponses([fauxAssistantMessage("优先处理新消息")]);
      await supervisor.main.send("我临时改了主意");
      await vi.waitFor(() => expect(supervisor.main.state().messages.some(line => line.text === "优先处理新消息")).toBe(true));
    } finally { release.resolve(); }
    await background;
    expect(candidateValid).toBe(false);
    expect(supervisor.events.ofKind("router_handoff")).toHaveLength(0);
  });

  it("invalidates pending candidates on window exit or saved policy change, not idea frequency", async () => {
    const { supervisor, advance } = await setup();
    supervisor.coachSettings.update({ enabled: false });
    const windowDays: number[] = [];
    async function guard(change: () => void, expectAbort: boolean) {
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let valid = true, aborted = false;
      vi.spyOn(supervisor.main, "tryQuietHandoff").mockImplementationOnce(async (windowDay, current, signal) => {
        windowDays.push(windowDay); expect(current()).toBe(true); entered.resolve(); await release.promise;
        valid = current(); aborted = !!signal?.aborted; return false;
      });
      const pending = supervisor.coach.tick(); await entered.promise;
      try { change(); } finally { release.resolve(); }
      await pending;
      expect(aborted).toBe(expectAbort);
      return valid;
    }
    expect(await guard(() => supervisor.coachSettings.update({ ideasPerDay: 1 }), false)).toBe(true);
    expect(await guard(() => {
      supervisor.coachSettings.update({ autoHandoff: false });
      supervisor.coachSettings.update({ autoHandoff: true });
    }, true)).toBe(false);
    expect(await guard(() => supervisor.coachSettings.update({ quietStart: "01:30", quietEnd: "07:00" }), true)).toBe(false);
    expect(await guard(() => advance(4 * 3600000), false)).toBe(false); // 07:00, with delayed timer
    expect(new Set(windowDays).size).toBe(1); // Editing the opening does not reset the durable nightly reservation.
  });
  it("writes memory in a disposable session and makes no task", async () => {
    const { supervisor, harness, paths } = await setup();
    const sessions = readdirSync(paths.sessionsMainDir);
    harness.setResponses([
      context => { expect(getCurrentTools(context.messages).map(tool => tool.name)).toEqual(expect.arrayContaining(["read", "write", "edit", "ls"])); return fauxAssistantMessage(fauxToolCall("write", { path: "USER.md", content: "- 做 Rally (fact, #1, 2026-11-23)\n" }), { stopReason: "toolUse" }); },
      fauxAssistantMessage("记下了项目"),
    ]);
    await supervisor.coach.tick();
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data, JSON.stringify(supervisor.events.ofKind("coach_run"))).toMatchObject({ result: "ok" });
    expect(readFileSync(join(paths.memoryDir, "USER.md"), "utf8")).toContain("Rally");
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data.result).toBe("ok");
    expect(supervisor.store.list()).toEqual([]);
    expect(readdirSync(paths.sessionsMainDir)).toEqual(sessions);
    expect(supervisor.main.state().messages.map(line => line.text)).not.toContain("记下了项目");
    await supervisor.coach.tick();
    expect(supervisor.events.ofKind("coach_run")).toHaveLength(1);
  });
  it("rejects outside and backup paths, restores an over-budget rewrite", async () => {
    const { supervisor, harness, paths } = await setup();
    writeFileSync(join(paths.memoryDir, "USER.md"), "before");
    harness.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: "../outside.txt", content: "bad" }), { stopReason: "toolUse" }),
      context => { expect(getMessageText(context.messages.at(-1))).toContain("COACH_PATH_OUTSIDE_MEMORY"); return fauxAssistantMessage(fauxToolCall("write", { path: ".history/bad", content: "bad" }), { stopReason: "toolUse" }); },
      context => { expect(getMessageText(context.messages.at(-1))).toContain("COACH_PATH_OUTSIDE_MEMORY"); return fauxAssistantMessage(fauxToolCall("write", { path: "USER.md", content: "x".repeat(3001) }), { stopReason: "toolUse" }); },
      fauxAssistantMessage("done"),
    ]);
    await supervisor.coach.tick();
    expect(existsSync(join(paths.home, "outside.txt"))).toBe(false);
    expect(readFileSync(join(paths.memoryDir, "USER.md"), "utf8")).toBe("before");
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data.result).toBe("failed");
  });
  it("delivers one invisible idea and leaves no empty reply", async () => {
    const { supervisor, harness } = await setup();
    supervisor.coachSettings.update({ ideasPerDay: 1 });
    const before = supervisor.main.state().messages;
    harness.setResponses([fauxAssistantMessage("无变更"), context => {
      expect(getCurrentTools(context.messages)).toEqual([]);
      return fauxAssistantMessage(JSON.stringify({ ideas: [{ title: "界面", evidence: [before[0].id], why: "昨天提过", question: "看看布局？", prep: null }], recap: null }));
    }, fauxAssistantMessage("")]);
    await supervisor.coach.tick();
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data, JSON.stringify(supervisor.events.ofKind("coach_run"))).toMatchObject({ result: "ok" });
    await vi.waitFor(() => expect(supervisor.events.ofKind("relay_delivered")).toHaveLength(1), { timeout: 5000 });
    await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
    expect(supervisor.main.state().messages).toEqual(before);
    expect(supervisor.events.ofKind("idea_raised")).toHaveLength(1);
    supervisor.userSeen(); supervisor.userSeen();
    expect(supervisor.events.ofKind("user_seen")).toHaveLength(1);
  });
  it("skips unchanged memory and suppresses ideas while the user is absent", async () => {
    const { supervisor, harness, advance } = await setup();
    supervisor.coachSettings.update({ ideasPerDay: 1 });
    harness.setResponses([fauxAssistantMessage("无变更"), fauxAssistantMessage(JSON.stringify({ ideas: [], recap: "昨天聊了项目" })), fauxAssistantMessage("")]);
    await supervisor.coach.tick();
    await vi.waitFor(() => expect(supervisor.events.ofKind("relay_delivered")).toHaveLength(1), { timeout: 5000 });
    await vi.waitFor(() => expect(supervisor.main.isBusy()).toBe(false));
    advance(86400000);
    await supervisor.coach.tick();
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data).toMatchObject({ kind: "memory", result: "skipped" });
    expect(supervisor.events.ofKind("coach_run").filter(event => event.data.kind === "idea")).toHaveLength(1);
    supervisor.userSeen();
    advance(86400000);
    harness.setResponses([fauxAssistantMessage("bad json")]);
    await supervisor.coach.tick();
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data).toMatchObject({ kind: "idea", result: "failed" });
    await supervisor.coach.tick();
    expect(supervisor.events.ofKind("coach_run").filter(event => event.data.kind === "idea")).toHaveLength(2);
  });
  it("rolls back an interrupted coach before accepting new user work", async () => {
    const { supervisor, harness, paths } = await setup();
    writeFileSync(join(paths.memoryDir, "USER.md"), "before");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    harness.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: "USER.md", content: "temporary" }), { stopReason: "toolUse" }),
      async () => { started.resolve(); await release.promise; return fauxAssistantMessage("整理好了"); },
      fauxAssistantMessage("新消息收到"),
    ]);
    const run = supervisor.coach.tick();
    await started.promise;
    const send = supervisor.main.send("先处理我的新消息");
    release.resolve();
    await Promise.all([run, send]);
    await vi.waitFor(() => expect(supervisor.main.state().messages.some(line => line.text === "新消息收到")).toBe(true));
    expect(readFileSync(join(paths.memoryDir, "USER.md"), "utf8")).toBe("before");
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data.result).toBe("failed");
  });
  it("reviews all conversations in the last 24 hours after reset and restart, but ideas use the current conversation", async () => {
    const { supervisor, harness, paths, now, open, advance } = await setup();
    writeFileSync(join(paths.memoryDir, "USER.md"), "PERSISTED_MEMORY\n");
    const oldLine = supervisor.main.state().messages.find(line => line.role === "user")!;
    supervisor.events.append("chat_message", { n: 9000, role: "user", at: now - 25 * 60 * 60000, text: "OUTSIDE_24_HOURS" });
    supervisor.events.append("chat_message", { n: 9001, role: "user", at: now - 20 * 60000, text: "NOT_ADMITTED_TO_MODEL", delivery: { status: "failed", notStarted: true } });
    await supervisor.main.newConversation();
    harness.setResponses([fauxAssistantMessage("new reply")]);
    await supervisor.main.send("CURRENT_CONVERSATION_ONLY");
    await vi.waitFor(() => expect(!supervisor.main.isBusy() && supervisor.main.state().messages.some(line => line.text === "new reply")).toBe(true));
    advance(31 * 60000);
    await supervisor.dispose();
    const restarted = await open();
    restarted.coachSettings.update({ ideasPerDay: 1 });
    const inputs: string[] = [];
    harness.setResponses([
      context => { inputs.push(context.messages.map(getMessageText).join("\n")); return fauxAssistantMessage("no memory changes"); },
      context => { inputs.push(context.messages.map(getMessageText).join("\n")); return fauxAssistantMessage(JSON.stringify({ ideas: [], recap: null })); },
    ]);
    await restarted.coach.tick();
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toContain(oldLine.text);
    expect(inputs[0]).toContain("CURRENT_CONVERSATION_ONLY");
    expect(inputs[0]).not.toContain("OUTSIDE_24_HOURS");
    expect(inputs[0]).not.toContain("NOT_ADMITTED_TO_MODEL");
    expect(inputs[1]).toContain("CURRENT_CONVERSATION_ONLY");
    expect(inputs[1]).not.toContain(oldLine.text);
    expect(inputs[1]).not.toContain("OUTSIDE_24_HOURS");
    expect(restarted.main.quote({ id: oldLine.id })).toBeNull();
    expect(restarted.main.search({ id: oldLine.id }).messages[0]).toMatchObject({ text: oldLine.text, quotable: false });
    expect(restarted.events.ofKind("coach_run")[0].data).toMatchObject({ result: "ok", inputSince: now + 31 * 60000 - 86400000, inputUntil: now + 31 * 60000, messageCount: 4 });
    expect(readFileSync(join(paths.memoryDir, "USER.md"), "utf8")).toBe("PERSISTED_MEMORY\n");
  });
  it("keeps the full rolling day even when a previous successful pass overlaps it", async () => {
    const { supervisor, harness, advance } = await setup();
    const oldText = supervisor.main.state().messages[0].text;
    supervisor.events.append("coach_run", { kind: "memory", result: "ok" });
    supervisor.coachSettings.update({ quietStart: "04:00" });
    advance(2 * 60 * 60000);
    await supervisor.main.newConversation();
    let input = "";
    harness.setResponses([context => { input = context.messages.map(getMessageText).join("\n"); return fauxAssistantMessage("reconciled"); }]);
    await supervisor.coach.tick();
    expect(input).toContain(oldText);
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data.result).toBe("ok");
  });
  it("preserves the 30 minute settle period across new conversations", async () => {
    const { supervisor, harness, advance } = await setup();
    harness.setResponses([fauxAssistantMessage("received recent input")]);
    await supervisor.main.send("RECENT_INPUT_BEFORE_RESET");
    await vi.waitFor(() => expect(!supervisor.main.isBusy() && supervisor.main.state().messages.some(line => line.text === "received recent input")).toBe(true));
    await supervisor.main.newConversation();
    const calls = harness.faux.state.callCount;
    await supervisor.coach.tick();
    expect(supervisor.events.ofKind("coach_run")).toHaveLength(0);
    expect(harness.faux.state.callCount).toBe(calls);
    advance(31 * 60000);
    let input = "";
    harness.setResponses([context => { input = context.messages.map(getMessageText).join("\n"); return fauxAssistantMessage("reviewed"); }]);
    await supervisor.coach.tick();
    expect(input).toContain("RECENT_INPUT_BEFORE_RESET");
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data.result).toBe("ok");
  });
  it("keeps only visible conversation prose, deduplicates event updates and excludes withdrawn input", async () => {
    const { supervisor, harness, open, now, advance } = await setup();
    harness.setResponses([
      fauxAssistantMessage([fauxThinking("THINKING_NOISE"), fauxText("VISIBLE_COMMENTARY"), fauxToolCall("task_read", { view: "board" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("VISIBLE_FINAL_REPLY"),
    ]);
    await supervisor.main.send("VISIBLE_USER_REQUEST");
    await vi.waitFor(() => expect(!supervisor.main.isBusy() && supervisor.main.state().messages.some(line => line.text === "VISIBLE_FINAL_REPLY")).toBe(true));
    supervisor.main.addSystemLine("HOST_STATUS_NOISE");
    supervisor.events.append("chat_message", { n: 9001, role: "assistant", at: now, text: "OUTDATED_DRAFT_NOISE" });
    supervisor.events.append("chat_message", { n: 9001, role: "assistant", at: now, text: "INCORRECT_FLATTENED_NOISE", blocks: [
      { type: "text", text: "LATEST_VISIBLE_REPLY" }, { type: "thinking", text: "HIDDEN_THINKING_NOISE" }, { type: "tool", toolCallId: "probe" },
    ], toolCalls: [{ id: "probe", name: "TOOL_NAME_NOISE", status: "ok", input: "TOOL_ARGUMENT_NOISE", output: "TOOL_RESULT_NOISE" }], attachments: [{ id: "ATTACHMENT_NOISE" }] });
    supervisor.events.append("chat_message", { n: 9002, role: "user", at: now, text: "WITHDRAWN_INPUT_NOISE", delivery: { status: "queued" } });
    supervisor.events.append("chat_message", { n: 9002, role: "user", at: now, text: "WITHDRAWN_INPUT_NOISE", delivery: { status: "cancelled" } });
    supervisor.events.append("chat_message", { n: 9003, role: "user", at: now, text: "QUEUED_INPUT_NOISE", delivery: { status: "queued" } });
    supervisor.events.append("chat_message", { n: 9004, role: "assistant", at: now, text: "RAW_RELAY_NOISE", relayId: "R-fixture" });
    supervisor.events.append("chat_message", { n: 9005, role: "assistant", at: now, text: "", blocks: [{ type: "thinking", text: "THINKING_ONLY_NOISE" }] });
    supervisor.events.append("chat_message", { n: 9006, role: "user", at: now, text: "ACCEPTED_INPUT_ONCE", delivery: { status: "queued" } });
    supervisor.events.append("chat_message", { n: 9006, role: "user", at: now, text: "ACCEPTED_INPUT_ONCE", delivery: { status: "done" } });
    supervisor.events.append("chat_message", { n: 9007, role: "assistant", at: now, text: "LEGACY_VISIBLE_REPLY", blocks: [] });
    supervisor.events.append("chat_queue_paused", { paused: true });
    await supervisor.dispose();
    const restarted = await open();
    // Keep the synthetic queued message pending while auditing its exclusion from coach input.
    vi.spyOn(restarted.main, "canReceiveRelay").mockReturnValue(true);
    advance(31 * 60000);
    restarted.coachSettings.update({ ideasPerDay: 1 });
    const inputs: string[] = [];
    harness.setResponses([
      context => { inputs.push(context.messages.map(getMessageText).join("\n")); return fauxAssistantMessage("no changes"); },
      context => { inputs.push(context.messages.map(getMessageText).join("\n")); return fauxAssistantMessage(JSON.stringify({ ideas: [], recap: null })); },
    ]);
    await restarted.coach.tick();
    expect(inputs).toHaveLength(2);
    for (const input of inputs) {
      for (const visible of ["VISIBLE_USER_REQUEST", "VISIBLE_COMMENTARY", "VISIBLE_FINAL_REPLY", "LATEST_VISIBLE_REPLY", "ACCEPTED_INPUT_ONCE", "LEGACY_VISIBLE_REPLY"]) expect(input.split(visible)).toHaveLength(2);
      expect(input).not.toContain("_NOISE");
      expect(input).not.toContain('"toolCallId"');
      expect(input).not.toContain('"toolCalls"');
    }
  });
  it("reviews long daily histories in bounded chronological batches without dropping old messages", async () => {
    const { supervisor, harness, now } = await setup();
    const messages = Array.from({ length: 40 }, (_, index) => `DAILY_MESSAGE_${String(index).padStart(2, "0")} ${"x".repeat(3900)}`);
    for (const [index, text] of messages.entries()) supervisor.events.append("chat_message", { n: 9000 + index, role: "user", at: now - 60000 + index, text, delivery: { status: "done" } });
    const inputs: string[] = [];
    harness.setResponses(Array.from({ length: 3 }, () => context => { inputs.push(context.messages.map(getMessageText).join("\n")); return fauxAssistantMessage("part reviewed"); }));
    await supervisor.coach.tick();
    expect(inputs).toHaveLength(2);
    const joined = inputs.join("\n");
    for (let index = 0; index < messages.length; index++) expect(joined.split(`DAILY_MESSAGE_${String(index).padStart(2, "0")}`)).toHaveLength(2);
    expect(inputs[0]).toContain("Part 1 of 2");
    expect(inputs[1]).toContain("Part 2 of 2");
    for (const input of inputs) expect(input.split("## Conversations in the last 24 hours\n")[1].split("\n\n## Tasks")[0].length).toBeLessThanOrEqual(120000);
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data).toMatchObject({ kind: "memory", result: "ok", messageCount: 42, usage: { userMessages: 2 } });
  });
  it("rolls back earlier notebook batches when a later batch fails", async () => {
    const { supervisor, harness, paths, now } = await setup();
    writeFileSync(join(paths.memoryDir, "USER.md"), "before batches\n");
    for (let index = 0; index < 40; index++) supervisor.events.append("chat_message", { n: 9000 + index, role: "user", at: now - 60000 + index, text: `${index} ${"x".repeat(3900)}`, delivery: { status: "done" } });
    harness.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: "USER.md", content: "temporary batch memory\n" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("first part completed"),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "later batch failed" }),
    ]);
    await supervisor.coach.tick();
    expect(readFileSync(join(paths.memoryDir, "USER.md"), "utf8")).toBe("before batches\n");
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data).toMatchObject({ kind: "memory", result: "failed" });
    expect(supervisor.events.ofKind("coach_run").some(event => event.data.result === "ok")).toBe(false);
  });
  it("discards an idea whose conversation was replaced while it was generating", async () => {
    const { supervisor, harness } = await setup();
    const oldLine = supervisor.main.state().messages[0];
    supervisor.coachSettings.update({ ideasPerDay: 1 });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    harness.setResponses([
      fauxAssistantMessage("no memory changes"),
      async () => { entered.resolve(); await release.promise; return fauxAssistantMessage(JSON.stringify({ ideas: [{ title: "old idea", evidence: [oldLine.id], why: "old context", question: "Look into it?", prep: null }], recap: null })); },
    ]);
    const run = supervisor.coach.tick();
    await entered.promise;
    try { await supervisor.main.newConversation(); } finally { release.resolve(); }
    await run;
    expect(supervisor.events.ofKind("coach_run").at(-1)?.data).toMatchObject({ kind: "idea", result: "skipped", reason: "conversation_changed" });
    expect(supervisor.events.ofKind("idea_raised")).toHaveLength(0);
    expect(supervisor.events.ofKind("relay_enqueued")).toHaveLength(0);
  });
  it("rejects malformed JSON and invented message references", () => {
    expect(() => parseIdeas("not json", new Set(), new Set())).toThrow();
    const idea = { title: "x", evidence: ["#99"], why: "x", question: "x?", prep: null };
    expect(parseIdeas(JSON.stringify({ ideas: [idea], recap: null }), new Set(["#1"]), new Set()).idea).toBeUndefined();
    expect(parseIdeas(JSON.stringify({ ideas: [idea, { ...idea, evidence: ["#1"] }] }), new Set(["#1"]), new Set()).idea?.evidence).toEqual(["#1"]);
  });
});
