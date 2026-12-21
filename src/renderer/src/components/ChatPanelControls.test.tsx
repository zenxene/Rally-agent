// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPanel } from "./ChatPanel";
import { useChat } from "../chat";
import type { ChatEvent, ChatLine, ChatPage, ChatState } from "../../../shared/ipc";

vi.mock("../store", () => ({ useApp: () => ({ config: { name: "Rally" }, openTab: vi.fn(), openTask: vi.fn(), openSettings: vi.fn() }) }));
vi.mock("../credentials", () => ({ useCredentials: () => ({ state: { requests: [] }, setState: vi.fn() }) }));
vi.mock("../agent-browser", () => ({ useAgentBrowsers: () => [] }));
vi.mock("./AgentAvatar", () => ({ AgentAvatar: () => null }));
vi.mock("./PresenceCapsule", () => ({ PresenceCapsule: () => null }));

let host: HTMLDivElement;
let root: Root;
const inbox = vi.fn(async () => {});
const props: ComponentProps<typeof ChatPanel> = {
  messages: [{ id: "m1", role: "user", text: "请求", delivery: { status: "queued" } }], tasks: [],
  header: { activity: null, showCompact: false, showNewConversation: false },
  busy: false, inboxPaused: true, onSend: vi.fn(), onStop: vi.fn(), onNewChat: vi.fn(), onCompactChat: vi.fn(),
  rightOpen: true, onToggleRight: vi.fn(),
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("rally", { chat: { inbox } });
  vi.stubGlobal("runtime", { mode: "local", platform: "desktop" });
  Element.prototype.scrollTo = vi.fn();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  inbox.mockClear();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("composer and delivery icon actions", () => {
  it("resumes a paused queue through the composer icon without a text status strip", async () => {
    await act(async () => root.render(<ChatPanel {...props} />));
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="继续队列（1 条待处理）"]')!;
    expect(button.disabled).toBe(false);
    expect(button.querySelector("svg.lucide-pause")).not.toBeNull();
    expect(host.textContent).not.toContain("消息队列已暂停");
    expect(host.textContent).not.toContain("继续队列");
    await act(async () => button.click());
    expect(inbox).toHaveBeenCalledWith({ action: "resume" });
  });

  it("keeps a single stop action when the agent is busy", async () => {
    await act(async () => root.render(<ChatPanel {...props} busy />));
    expect(host.querySelector('button[aria-label="停止回复并暂停队列"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label^="继续队列"]')).toBeNull();
  });

  it("never offers replay of a failure with no proof of non-execution", async () => {
    await act(async () => root.render(<ChatPanel {...props} messages={[{ id: "#2", role: "user", text: "请求", delivery: { status: "failed" } }]} />));
    expect(host.querySelector('button[aria-label="重试"]')).toBeNull();
  });

  it("renders failed delivery as two icons and preserves cancel/retry requests", async () => {
    await act(async () => root.render(<ChatPanel {...props} messages={[{ id: "m2", role: "user", text: "请求", delivery: { status: "failed", notStarted: true, error: "已停止处理；如需继续，请重试这条消息。" } }]} />));
    expect(host.textContent).not.toContain("处理未完成");
    expect(host.textContent).not.toContain("已停止处理");
    const cancel = host.querySelector<HTMLButtonElement>('button[aria-label="撤回"]')!;
    const retry = host.querySelector<HTMLButtonElement>('button[aria-label="重试"]')!;
    expect(cancel.textContent).toBe(""); expect(retry.textContent).toBe("");
    await act(async () => cancel.click());
    await act(async () => retry.click());
    expect(inbox.mock.calls).toEqual([[{ action: "cancel", id: "m2" }], [{ action: "retry", id: "m2" }]]);
  });
});

describe("backscroll through the chat panel", () => {
  const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => i + from);
  const line = (n: number): ChatLine => ({ id: `#${n}`, at: n, role: "system", streaming: false, text: `notice ${n}` });
  const pending: ChatLine = { ...line(2), role: "user", delivery: { status: "queued" } };
  const snapshot = (last: number): ChatState => ({
    header: props.header, busy: false, model: null, thinkingLevel: null, thinkingLevels: [], notice: null,
    messages: [pending, ...ids(last - 159, last).map(line)], historyBefore: last - 159,
  });
  function Panel() {
    const chat = useChat();
    return <ChatPanel {...props} messages={chat.messages} pinnedIds={chat.pinnedIds} historyGap={chat.historyGap}
      onLoadOlder={chat.moreHistory ? chat.loadHistory : undefined} onClearOlder={chat.clearHistory} />;
  }
  const rows = () => [...host.querySelectorAll<HTMLElement>("[data-chat-line]")].map(node => Number(node.dataset.chatLine!.slice(1)));
  const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name);
  const click = async (name: string) => {
    const found = button(name); expect(found, name).toBeDefined(); await act(async () => found!.click());
  };
  it("marks the seventh-page gap and fills it in both directions across a live burst, without losing the pinned inbox row", async () => {
    let last = 600, notify!: (event: ChatEvent) => void;
    let late: ((page: ChatPage) => void) | undefined;
    let delayNext = false;
    const history = vi.fn(async ({ before, after }: { before?: number; after?: number }): Promise<ChatPage> => {
      if (delayNext) return new Promise(resolve => { late = resolve; });
      const list = before ? ids(Math.max(1, before - 40), before - 1) : ids(after! + 1, Math.min(last, after! + 40));
      return { conversationId: "main", messages: list.map(n => n === 2 ? pending : line(n)),
        next: before ? (list[0] > 1 ? list[0] : undefined) : (list.at(-1)! < last ? list.at(-1)! : undefined) };
    });
    vi.stubGlobal("rally", { chat: { inbox, history, getState: async () => snapshot(last),
      onEvent: (f: typeof notify) => { notify = f; return () => {}; } } });
    await act(async () => root.render(<Panel />));
    expect(rows()).toEqual([2, ...ids(441, 600)]);
    expect(host.querySelector("[data-history-section=pins]")?.textContent).toContain("非连续记录");
    for (let n = 0; n < 6; n++) await click("加载更早消息");
    expect(rows()).toEqual([2, ...ids(201, 600)]);
    expect(button("加载较新消息")).toBeUndefined();
    await click("加载更早消息");
    expect(rows()).toEqual([2, ...ids(161, 400), ...ids(441, 600)]);
    const gap = host.querySelector<HTMLElement>("[data-history-section=gap]")!;
    expect(gap.previousElementSibling?.getAttribute("data-chat-line")).toBe("#400");
    expect(gap.nextElementSibling?.getAttribute("data-chat-line")).toBe("#441");
    await click("加载较新消息");
    expect(rows()).toEqual([2, ...ids(201, 600)]);
    await click("加载更早消息");
    expect(rows()).toEqual([2, ...ids(161, 400), ...ids(441, 600)]);
    last = 800;
    await act(async () => {
      notify({ type: "message", message: { ...line(7), text: "已归档的工具刚结束" } });
      for (const n of ids(601, last)) notify({ type: "message", message: line(n) });
    });
    expect(rows()).toEqual([2, ...ids(161, 400), ...ids(641, 800)]);
    expect(host.querySelector("[data-history-section=gap]")?.nextElementSibling?.getAttribute("data-chat-line")).toBe("#641");
    for (let cursor = 400; cursor < 640; cursor += 40) {
      await click("加载较新消息");
      expect(history.mock.lastCall?.[0]).toEqual({ conversationId: "main", after: cursor });
      expect(rows().length).toBeLessThanOrEqual(401);
    }
    expect(rows()).toEqual([2, ...ids(401, 800)]);
    expect(button("加载较新消息")).toBeUndefined();
    // A request that returns after the user chose latest must not reopen history.
    delayNext = true;
    await click("加载更早消息");
    await click("回到最新");
    await act(async () => late!({ conversationId: "main", messages: ids(361, 400).map(line), next: 361 }));
    expect(rows()).toEqual([2, ...ids(641, 800)]);
    expect(button("回到最新")).toBeUndefined();
    await click("加载更早消息");
    await act(async () => notify({ type: "snapshot", state: {
      ...snapshot(800), conversation: { id: "other", at: 801 }, messages: [line(801)], historyBefore: undefined,
    } }));
    await act(async () => late!({ conversationId: "main", messages: ids(601, 640).map(line), next: 601 }));
    expect(rows()).toEqual([801]);
    expect(button("回到最新")).toBeUndefined();
  }, 25_000);
});
