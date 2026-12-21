import { MascotStateContext, useMascotState } from "./mascot/state";
import { SPRING_FAST, SPRING_PANEL } from "./md3/springs";
import { MdSnackbar } from "./md3/components";
import { useBrowserOverlay } from "./browser-overlays";
import { useAppearance } from "./appearance";
import { motion, MotionConfig } from "motion/react";
import type { NotificationTarget } from "../../shared/notifications";
import type { IdentityState } from "../../shared/identity";
import type { ResourceRef } from "../../shared/resources";
import { Cable, Flower2, Glasses, Globe, IdCard, Info, Moon, Newspaper, Palette, PanelRight, PanelsTopLeft, PencilLine, Plug, ListRestart, Settings as SettingsIcon, SquarePen, SquareTerminal, Sun, Wand2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChat } from "./chat";
import { titleFor } from "./components/BrowserView";
import { ChatPanel } from "./components/ChatPanel";
import { type Cmd, CommandPalette } from "./components/CommandPalette";
import { Onboarding } from "./components/Onboarding";
import { RightPanel } from "./components/RightPanel";
import { Settings } from "./components/Settings";
import { type Menu, TitleBar } from "./components/TitleBar";
import { type AppCtx, type Config, Ctx, loadConfig, loadOnboarded, saveConfig, saveOnboarded, type Tab, type TabKind, uid } from "./store";
import { useTasks } from "./tasks";
import type { Task } from "./data";
import { cn } from "./utils/cn";
import { ChatSessionDialog, type ChatSessionOperation, type ChatSessionPhase } from "./components/ChatSessionDialog";
import { cloudRead } from "./cloud-cache";
import { IpcChannel } from "../../shared/ipc";



const KIND_TITLE: Record<Exclude<TabKind, "task" | "resource" | "agent-browser">, string> = { workstation: "Rally 的工位", browser: "新标签页", terminal: "终端", connections: "连接", feed: "Feed" };

export default function App() {
  useEffect(() => {
    const seen = () => { void window.rally.userSeen().catch(error => console.error("用户在线信号失败", error)); };
    seen(); window.addEventListener("focus", seen);
    return () => window.removeEventListener("focus", seen);
  }, []);
  const winApi=window.rally.window, cloud=window.runtime.mode==="cloud";
  const [config, setConfigState] = useState<Config>(loadConfig);
  const [identityReady, setIdentityReady] = useState(() => Boolean(cloudRead(IpcChannel.identityState)));
  const [identityError, setIdentityError] = useState("");
  const [identityAttempt, setIdentityAttempt] = useState(0);
  const reloadIdentity = useCallback(() => setIdentityAttempt(value => value + 1), []);
  useEffect(() => {
    let alive = true;
    const apply = (identity: IdentityState) => {
      if (!alive) return;
      setConfigState(current => { const next = { ...current, ...identity }; saveConfig(next); return next; });
      setIdentityReady(true); setIdentityError("");
    };
    const off = window.rally.identity.onChange(apply);
    const { name, personality, workstyle } = loadConfig();
    void window.rally.identity.initialize({ name, personality, workstyle }).then(apply).catch(reason => { if (alive) setIdentityError(String(reason)); });
    return () => { alive = false; off(); };
  }, [identityAttempt]);
  useEffect(() => {
    const reload = () => { void window.rally.memory.getState().then((state) => setConfigState((current) => ({ ...current, memoryPath: state.dir }))).catch(() => {}); };
    const changed = (event: Event) => { if ((event as CustomEvent<string>).detail === "memory") reload(); };
    reload(); window.addEventListener("rally-configuration", changed);
    return () => window.removeEventListener("rally-configuration", changed);
  }, []);
  const [onboarded, setOnboarded] = useState(loadOnboarded);
  const [view, setView] = useState<"main" | "settings">("main");
  const [section, setSection] = useState("general");
  const [maximized, setMaximized] = useState(false);
  const [palette, setPalette] = useState(false);

  const [rightOpen, setRightOpen] = useState(false);
  const [narrow, setNarrow] = useState(() => matchMedia("(max-width: 767px)").matches);
  const [panelAnimating, setPanelAnimating] = useState(false);
  useEffect(() => {
    const query = matchMedia("(max-width: 767px)");
    const update = () => setNarrow(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const [notice, setNotice] = useState<{ message: string; taskId?: string } | null>(null);
  useBrowserOverlay(notice !== null);
  useEffect(() => {
    const notify = (event: Event) => setNotice((event as CustomEvent<{ message: string; taskId?: string }>).detail);
    window.addEventListener("rally-snackbar", notify);
    return () => window.removeEventListener("rally-snackbar", notify);
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 7000);
    return () => clearTimeout(timer);
  }, [notice]);
  const [ratio, setRatio] = useState(0.55);
  const [dragging, setDragging] = useState(false);
  const container = useRef<HTMLDivElement>(null);

  const [tabs, setTabs] = useState<Tab[]>([{ id: "w0", kind: "workstation", title: "Rally 的工位" }]);
  const [active, setActive] = useState<string | null>("w0");
  const { tasks, board, setAutoApprove } = useTasks();
  const [notificationFocus, setNotificationFocus] = useState<{ target: NotificationTarget; n: number }>();
  const [inject, setInject] = useState<{ task: Task; n: number }>();

  /* ---------------- config / theme ---------------- */
  const setConfig = useCallback((patch: Partial<Config>) => {
    setConfigState((c) => {
      const n = { ...c, ...patch };
      saveConfig(n);
      return n;
    });
  }, []);

  const dark = useAppearance(config);

  /* ---------------- tabs ---------------- */
  useEffect(() => window.rally.tasks.onEvent(event => {
    if (event.type !== "deleted") return;
    setTabs(current => {
      const removed = new Set(current.filter(tab => tab.kind === "task" && tab.taskId === event.taskId).map(tab => tab.id));
      const remaining = current.filter(tab => !removed.has(tab.id));
      setActive(id => id && removed.has(id) ? remaining.at(-1)?.id ?? null : id);
      return remaining;
    });
  }), []);
  const addTab = useCallback((t: Tab) => {
    setTabs((ts) => [...ts, t]);
    setActive(t.id);
  }, []);

  const openTab = useCallback(
    (kind: Exclude<TabKind, "task" | "resource" | "agent-browser">, opts?: { url?: string; taskId?: string }) => {
      if(cloud && kind==="terminal")return;
      if(kind === "browser" && window.runtime.platform === "android") {
        if (opts?.url) void window.rally.terminal.openLink(opts.url).catch(error => console.error("打开链接失败", error));
        return;
      }
      setView("main");
      setRightOpen(true);
      if (kind === "workstation" || kind === "connections" || kind === "feed") {
        const ex = tabs.find((t) => t.kind === kind);
        if (ex) return setActive(ex.id);
      }
      addTab({ id: uid(), kind, title: kind === "browser" && opts?.url ? titleFor(opts.url) : KIND_TITLE[kind], url: opts?.url, taskId: opts?.taskId });
    },
    [tabs, addTab],
  );

  const openResource = useCallback((resource: ResourceRef) => {
    setView("main"); setRightOpen(true);
    const existing = tabs.find(tab => tab.kind === "resource" && tab.resource?.id === resource.id);
    if (existing) { setActive(existing.id); return; }
    addTab({ id: uid(), kind: "resource", title: resource.name, resource });
  }, [tabs, addTab]);

  const openAgentBrowser = useCallback((id: string, taskId: string) => {
    setView("main"); setRightOpen(true);
    const existing = tabs.find(tab => tab.kind === "agent-browser" && tab.browserId === id);
    if (existing) { setActive(existing.id); return; }
    addTab({ id: uid(), kind: "agent-browser", title: "任务浏览器", taskId, browserId: id });
  }, [tabs, addTab]);

  const openTask = useCallback(
    (taskId: string) => {
      setView("main");
      setRightOpen(true);
      const ex = tabs.find((t) => t.kind === "task" && t.taskId === taskId);
      if (ex) return setActive(ex.id);
      const task = tasks.find((t) => t.id === taskId);
      addTab({ id: uid(), kind: "task", title: task?.title || taskId, taskId });
    },
    [tabs, tasks, addTab],
  );

  const notificationOpenTask = useRef(openTask);
  const notificationMounted = useRef(false);
  notificationOpenTask.current = openTask;
  useEffect(() => {
    notificationMounted.current = true;
    const consume = () => { void window.rally.notifications.takeTarget().then(target => {
      if (!notificationMounted.current || !target) return;
      setView("main"); setPalette(false);
      if (!target.cardId) notificationOpenTask.current(target.taskId);
      setNotificationFocus(current => ({ target, n: (current?.n ?? 0) + 1 }));
    }).catch(error => console.error("Notification navigation failed", error)); };
    const off = window.rally.notifications.onClick(consume); consume();
    return () => { notificationMounted.current = false; off(); };
  }, []);

  useEffect(() => window.rally.browser.onEvent(event => {
    if (event.type === "open") openTab("browser", { url: event.url });
    else if (event.type === "closed") setTabs(current => { const remaining = current.filter(tab => tab.id !== event.id); setActive(active => active === event.id ? remaining.at(-1)?.id ?? null : active); return remaining; });
    else if (event.type === "shortcut" && event.key !== "l") window.dispatchEvent(new KeyboardEvent("keydown", { key: event.key, ctrlKey: true }));
  }), [openTab]);

  const closeTab = (id: string) => {
	if (tabs.find(tab => tab.id === id)?.kind === "terminal") { void window.rally.terminal.close(id).then(() => removeTab(id)).catch(error => console.error("Terminal close failed", error)); return; }
	if (tabs.find(tab => tab.id === id)?.kind === "browser") void window.rally.browser.close(id).catch(error => console.error("Browser close failed", error));
    removeTab(id);
  };
  const removeTab = (id: string) => {
    setTabs((ts) => {
      const i = ts.findIndex((t) => t.id === id);
      const n = ts.filter((t) => t.id !== id);
      if (active === id) setActive(n[Math.min(i, n.length - 1)]?.id ?? null);
      return n;
    });
  };

  const openSettings = useCallback((s?: string) => {
    if (s) setSection(s);
    setView("settings");
  }, []);

  const rerunOnboarding = useCallback(() => {
    saveOnboarded(false);
    setOnboarded(false);
    setView("main");
  }, []);

  /* ---------------- chat ---------------- */
  const chat = useChat();
  const mascotState = useMascotState(chat.header);
  const stop = () => void chat.abort();
  const [phase, setPhase] = useState<ChatSessionPhase | null>(null);
  const [operation, setOperation] = useState<ChatSessionOperation>("compact");
  const [dialogError, setDialogError] = useState("");
  const compactBoundary = useRef<{ id: string; at: number } | null>(null);
  const [hiddenHistory, setHiddenHistory] = useState<{ id: string; at: number } | null>(() => {
    try {
      const value = JSON.parse(localStorage.getItem("rally.hiddenHistory") ?? "null");
      return value && typeof value.id === "string" && typeof value.at === "number" ? value : null;
    } catch { return null; }
  });
  const hideHistory = (boundary: { id: string; at: number } | null) => {
    setHiddenHistory(boundary);
    if (boundary) localStorage.setItem("rally.hiddenHistory", JSON.stringify(boundary));
    else localStorage.removeItem("rally.hiddenHistory");
  };
  const openSessionDialog = (next: ChatSessionOperation) => {
    if (phase) return;
    setPalette(false);
    setOperation(next);
    setPhase("confirm");
  };
  const newChat = () => openSessionDialog("new");
  const switchChat = async (id: string) => {
    await chat.switchConversation(id);
    hideHistory(null);
    setNotificationFocus(undefined);
    setView("main");
  };
  const compactChat = () => openSessionDialog("compact");
  const confirmSessionAction = async () => {
    if (phase !== "confirm") return;
    if (chat.busy) {
      setDialogError(operation === "new" ? "请等待当前回复结束后再新建会话。" : "请等待当前回复结束后再整理上下文。");
      setPhase("error");
      return;
    }
    setPhase("busy");
    try {
      if (operation === "new") {
        await chat.newConversation();
        hideHistory(null);
        setNotificationFocus(undefined);
        setView("main");
        setPhase(null);
        return;
      }
      const last = chat.messages.at(-1);
      compactBoundary.current = last ? { id: last.id, at: Date.now() } : null;
      const completed = await chat.reset();
      setDialogError("未完成整理，请查看主对话中的提示。原有历史保持显示。");
      setPhase(completed ? "done" : "error");
    } catch (error) { setDialogError(error instanceof Error ? error.message : String(error)); setPhase("error"); }
  };
  const hiddenIndex = hiddenHistory ? chat.messages.findIndex(message => message.id === hiddenHistory.id) : -1;
  const historyBefore = hiddenIndex >= 0 ? hiddenHistory?.at : chat.conversation?.at;
  const visibleMessages = hiddenIndex >= 0 ? chat.messages.slice(hiddenIndex + 1) : chat.messages;
  const visibleQuestions = board.questions?.filter(({ question }) => historyBefore === undefined || (!question.answer && !question.closed) || (question.answer?.at ?? question.closed?.at ?? 0) > historyBefore);

  /* ---------------- resize ---------------- */
  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    setDragging(true);
    const move = (ev: PointerEvent) => {
      const r = container.current!.getBoundingClientRect();
      const w = r.right - ev.clientX;
      const min = 340;
      const clamped = Math.max(min, Math.min(r.width - 360, w));
      setRatio(clamped / r.width);
    };
    const up = () => {
      setDragging(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  /* ---------------- window ---------------- */
  useEffect(() => {
    void winApi.isMaximized().then(setMaximized);
    return winApi.onMaximizedChange(setMaximized);
  }, []);
  const toggleMax = () => winApi.toggleMaximize();
  const minimize = () => winApi.minimize();
  const close = () => winApi.close();

  /* ---------------- shortcuts ---------------- */
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!onboarded || phase) return;
      if (mod && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setRightOpen((v) => !v);
      } else if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((v) => !v);
      } else if (mod && e.key === ",") {
        e.preventDefault();
        openSettings();
      } else if (mod && e.key.toLowerCase() === "n") {
        e.preventDefault();
        if (e.shiftKey) compactChat();
        else newChat();
      } else if (mod && ["1", "2", "3", "4", "5"].includes(e.key)) {
        e.preventDefault();
        openTab((["workstation", "browser", "terminal", "connections", "feed"] as const)[+e.key - 1]);
      } else if (e.key === "Escape" && view === "settings" && !palette) {
        setView("main");
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  });

  /* ---------------- menus ---------------- */
  const exec = (c: string) => () => document.execCommand(c);
  const menus: Menu[] = [
    {
      key: "window",
      label: "窗口",
      icon: PanelsTopLeft,
      groups: [
        [
          { label: "新建会话", shortcut: "Ctrl+N", action: newChat },
          { label: "整理上下文", shortcut: "Ctrl+Shift+N", action: compactChat },
          { label: "显示右侧栏", shortcut: "Ctrl+B", checked: rightOpen, action: () => setRightOpen((v) => !v) },
          { label: "命令面板", shortcut: "Ctrl+K", action: () => setPalette(true) },
        ],
        [
          { label: "最小化", action: minimize },
          { label: maximized ? "还原窗口" : "最大化", action: toggleMax },
        ],
        [{ label: "重新运行首次引导", action: rerunOnboarding }],
      ],
    },
    {
      key: "edit",
      label: "编辑",
      icon: PencilLine,
      groups: [
        [
          { label: "撤销", shortcut: "Ctrl+Z", action: exec("undo") },
          { label: "重做", shortcut: "Ctrl+Y", action: exec("redo") },
        ],
        [
          { label: "剪切", shortcut: "Ctrl+X", action: exec("cut") },
          { label: "复制", shortcut: "Ctrl+C", action: exec("copy") },
          { label: "粘贴", shortcut: "Ctrl+V", action: exec("paste") },
        ],
        [{ label: "全选", shortcut: "Ctrl+A", action: exec("selectAll") }],
      ],
    },
    {
      key: "view",
      label: "查看",
      icon: Glasses,
      groups: [
        [
          { label: "Rally 的工位", shortcut: "Ctrl+1", action: () => openTab("workstation") },
          { label: "连接", shortcut: "Ctrl+4", action: () => openTab("connections") },
          { label: "Feed", shortcut: "Ctrl+5", action: () => openTab("feed") },
          { label: "浏览器", shortcut: "Ctrl+2", action: () => openTab("browser") },
          { label: "终端", shortcut: "Ctrl+3", action: () => openTab("terminal") },
        ],
        [
          { label: "浅色", checked: config.theme === "light", action: () => setConfig({ theme: "light" }) },
          { label: "深色", checked: config.theme === "dark", action: () => setConfig({ theme: "dark" }) },
          { label: "跟随系统", checked: config.theme === "system", action: () => setConfig({ theme: "system" }) },
        ],
        [
          { label: "放大", shortcut: "Ctrl+=", disabled: config.fontSize === "lg", action: () => setConfig({ fontSize: config.fontSize === "sm" ? "md" : "lg" }) },
          { label: "缩小", shortcut: "Ctrl+-", disabled: config.fontSize === "sm", action: () => setConfig({ fontSize: config.fontSize === "lg" ? "md" : "sm" }) },
          { label: "重置缩放", shortcut: "Ctrl+0", action: () => setConfig({ fontSize: "md" }) },
        ],
      ],
    },
    { key: "settings", label: "设置", icon: Flower2, action: () => openSettings() },
  ];

  const commands: Cmd[] = useMemo(
    () => [
      { id: "new", label: "新建会话", group: "操作", icon: <SquarePen size={14} />, hint: "Ctrl+N", run: newChat },
      { id: "compact", label: "整理上下文", group: "操作", icon: <ListRestart size={14} />, hint: "Ctrl+Shift+N", run: compactChat },
      { id: "toggle", label: "切换右侧栏", group: "操作", icon: <PanelRight size={14} />, hint: "Ctrl+B", run: () => setRightOpen((v) => !v) },
      { id: "connections", label: "打开连接", group: "操作", icon: <Cable size={14} />, hint: "Ctrl+4", run: () => openTab("connections") },
      { id: "feed", label: "打开 Feed", group: "操作", icon: <Newspaper size={14} />, hint: "Ctrl+5", run: () => openTab("feed") },
      { id: "ws", label: "打开 Rally 的工位", group: "操作", icon: <IdCard size={14} />, hint: "Ctrl+1", run: () => openTab("workstation") },
      { id: "br", label: "打开浏览器", group: "操作", icon: <Globe size={14} />, hint: "Ctrl+2", run: () => openTab("browser") },
      { id: "tm", label: "打开终端", group: "操作", icon: <SquareTerminal size={14} />, hint: "Ctrl+3", run: () => openTab("terminal") },
      { id: "theme", label: dark ? "切换到浅色主题" : "切换到深色主题", group: "操作", icon: dark ? <Sun size={14} /> : <Moon size={14} />, run: () => setConfig({ theme: dark ? "light" : "dark" }) },
      { id: "s-gen", label: "设置：身份", group: "设置", icon: <SettingsIcon size={14} />, hint: "Ctrl+,", run: () => openSettings("general") },
      { id: "s-role-workers", label: "设置：角色 Workers", group: "设置", icon: <IdCard size={14} />, run: () => openSettings("role-workers") },
      { id: "s-mcp", label: "设置：MCP 服务器", group: "设置", icon: <Plug size={14} />, run: () => openSettings("mcp") },
      { id: "s-sk", label: "设置：Skills", group: "设置", icon: <Wand2 size={14} />, run: () => openSettings("skills") },
      { id: "s-ap", label: "设置：外观", group: "设置", icon: <Palette size={14} />, run: () => openSettings("appearance") },
      { id: "s-ab", label: "设置：关于与更新", group: "设置", icon: <Info size={14} />, run: () => openSettings("about") },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dark, tabs, phase],
  );

  useEffect(()=>{const back=(e:Event)=>{if(e.defaultPrevented)return;if(palette){setPalette(false);}else if(phase){setPhase(null);}else if(view==="settings"){setView("main");}else if(rightOpen){setRightOpen(false);}else return;e.preventDefault();};window.addEventListener('rally-back',back);return()=>window.removeEventListener('rally-back',back);},[view,palette,phase,rightOpen]);
  const ctx: AppCtx = { config, setConfig, identityReady, identityError, reloadIdentity, openTab, openAgentBrowser, openResource, openTask, openSettings, rerunOnboarding };

  return (
    <MotionConfig reducedMotion={config.reduceMotion ? "always" : "user"}><Ctx.Provider value={ctx}><MascotStateContext.Provider value={mascotState}>
      <div data-platform={window.runtime.platform} className="relative flex h-full w-full flex-col overflow-hidden bg-app">
          <div className="desktop-bar"><TitleBar menus={cloud?menus.map(m=>({...m,groups:m.groups?.map(g=>g.filter(i=>i.label!=="终端"))})):menus} onSearch={() => setPalette(true)} maximized={maximized} onMin={minimize} onMax={toggleMax} onClose={close} onDoubleClick={toggleMax} /></div>

          {chat.inactivity?.pausedAt !== undefined && (
            <div role="status" className="mx-2 mt-1 flex shrink-0 items-center gap-2 rounded-2xl bg-md-secondary-container px-4 py-2 text-sm text-md-on-secondary-container">
              <Moon size={15} className="shrink-0 text-md-primary" />
              <span>已连续 3 天未发言，闲置保护已暂停 Agent 活动。发送一条消息即可恢复。</span>
            </div>
          )}

          {view === "settings" && (
            <div className="min-h-0 flex-1">
              <Settings section={section} setSection={setSection} onBack={() => setView("main")} tasks={tasks} autoApprove={board.autoApprove} onAutoApprove={setAutoApprove} />
            </div>
          )}
            <div ref={container} className={cn("rally-panes relative min-h-0 flex-1 p-2", view === "settings" ? "hidden" : "flex")}>
              <div className="rally-panel-frame min-w-0 flex-1 overflow-hidden rounded-[26px]">
                <ChatPanel
                  notificationFocus={notificationFocus}
                  questions={visibleQuestions}
                  messages={visibleMessages}
                  onLoadOlder={chat.moreHistory && hiddenIndex < 0 ? chat.loadHistory : undefined}
                  onClearOlder={chat.clearHistory}
                  historyGap={hiddenIndex < 0 ? chat.historyGap : undefined}
                  pinnedIds={chat.pinnedIds}
                  onShowHistory={hiddenIndex >= 0 ? () => hideHistory(null) : undefined}
                  historyBefore={historyBefore}
                  header={chat.header}
                  conversationId={chat.conversation?.id}
                  tasks={tasks}
                  busy={chat.busy}
                  inboxPaused={chat.inboxPaused}
                  modelReady={Boolean(chat.model)}
                  onSend={chat.send}
                  onStop={stop}
                  onNewChat={newChat}
                  onCompactChat={compactChat}
                  onListConversations={chat.listConversations}
                  onSwitchConversation={switchChat}
                  rightOpen={rightOpen}
                  onToggleRight={() => setRightOpen((v) => !v)}
                  inject={inject}
                />
              </div>

              <motion.div
                className={cn("rally-side relative flex shrink-0", !rightOpen && "pointer-events-none")}
                initial={false}
                animate={{ width: narrow ? "100%" : rightOpen ? `${ratio * 100}%` : "0%", x: narrow && !rightOpen ? "100%" : "0%", opacity: rightOpen ? 1 : 0 }}
                transition={dragging ? { duration: 0 } : SPRING_PANEL}
                onAnimationStart={() => setPanelAnimating(true)}
                onAnimationComplete={() => setPanelAnimating(false)}
                inert={!rightOpen}
              >
                {/* drag handle (the gap itself) */}
                <div onPointerDown={startDrag} onDoubleClick={() => setRatio(0.55)} className="side-divider group relative z-10 flex w-2 shrink-0 cursor-col-resize items-center justify-center" title="拖拽调整宽度，双击恢复等分">
                  <motion.div
                    initial={false}
                    animate={{ height: dragging ? 60 : 38, scaleX: dragging ? 1.25 : 1 }}
                    transition={SPRING_FAST}
                    className={cn("w-[3px] rounded-full transition-colors", dragging ? "bg-md-primary" : "bg-transparent group-hover:bg-md-outline-variant")}
                  />
                </div>
                <div className="rally-panel-frame min-w-0 flex-1 overflow-hidden rounded-[26px]">
                  <div className="h-full" style={{ minWidth: "min(330px, 100%)" }}>
                    <RightPanel
                      taskVisible={view === "main" && rightOpen && onboarded}
                      onCollapse={() => setRightOpen(false)}
					  visible={view === "main" && rightOpen && !palette && !dragging && !panelAnimating && onboarded}
                      tabs={tabs}
                      active={active}
                      setActive={setActive}
                      closeTab={closeTab}
                      newTab={(k) => openTab(k)}
                      tasks={tasks}
                      renameTab={(id, title) => setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, title } : t)))}
                      onMention={(t) => {setInject((s) => ({ task: t, n: (s?.n ?? 0) + 1 })); if(matchMedia("(max-width: 767px)").matches)setRightOpen(false)}}
                    />
                  </div>
                </div>
              </motion.div>
            </div>
          {dragging && <div className="fixed inset-0 z-[200] cursor-col-resize" />}

          <MdSnackbar message={notice?.message ?? null} actionLabel={notice?.taskId ? "撤销" : undefined} onDismiss={() => setNotice(null)} onAction={notice?.taskId ? () => { void window.rally.tasks.archive(notice.taskId!, false).catch(error => setNotice({ message: String(error) })); } : undefined} />
          <CommandPalette open={palette} onClose={() => setPalette(false)} commands={commands.filter(c => !(cloud && c.id === "tm") && !(window.runtime.platform === "android" && c.id === "br"))} tasks={tasks.filter(task => task.archivedAt === undefined)} onTask={openTask} />
          <ChatSessionDialog operation={operation} phase={phase} error={dialogError} onConfirm={() => void confirmSessionAction()} onClose={() => setPhase(null)} onHide={() => { hideHistory(compactBoundary.current); setPhase(null); }} />

          {!onboarded && (
            <Onboarding
              maximized={maximized}
              onMin={minimize}
              onMax={toggleMax}
              onClose={close}
              onDone={() => {
                saveOnboarded(true);
                setOnboarded(true);
              }}
            />
          )}
      </div>
    </MascotStateContext.Provider></Ctx.Provider></MotionConfig>
  );
}
