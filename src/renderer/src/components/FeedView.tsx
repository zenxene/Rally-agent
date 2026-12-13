import { AnimatePresence, motion } from "motion/react";
import { Heart, MessageCircle, Pencil, Play, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FeedReaction, FeedState, FeedUnitView } from "../../../shared/feed";
import { SPRING_LAYOUT } from "../md3/springs";
import { setComposerQuote } from "../composer-quote";
import { useApp } from "../store";
import { cn } from "../utils/cn";
import { RichText } from "./RichText";
import { Button, Textarea } from "./ui";

// Feed tab: brief + published units from window.rally.feed. Quiet by
// design — flat surface cards (same tokens as Workstation), hierarchy by
// type size and grey level, no accent borders or decoration.
function timeText(value: string): string {
  const at = Date.parse(value);
  if (Number.isNaN(at)) return value;
  const diff = Date.now() - at;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const date = new Date(at);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

function citationLabel(title: string, url: string): string {
  if (title.trim()) return title.trim();
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

const OUTCOME_TEXT: Record<string, string> = {
  published: "已生成新的一篇",
  skipped_no_new: "没有新的值得看的内容",
  rejected_validation: "本轮内容未通过校验，未发布",
  failed: "本轮生成失败",
};

/**
 * 把一条 Feed 内容拼成引用块（markdown 引用），放进输入框当上下文；
 * 用户自己写的那句话跟在后面，成为真正的提问。
 */
function discussPrompt(unit: FeedUnitView): string {
  const lines = [`> 来自 Feed：${unit.title}`, ">"];
  for (const line of unit.bodyMd.trim().split("\n")) lines.push(`> ${line}`);
  if (unit.citations.length > 0) {
    lines.push(">", "> 来源：");
    for (const citation of unit.citations) lines.push(`> - ${citationLabel(citation.title, citation.url)} ${citation.url}`);
  }
  return lines.join("\n");
}

/**
 * 旧版本落库的 why 是内部占位说明（「占位生成器：…」），已经写进 sqlite。
 * 那是不该给用户看的实现细节，渲染时直接不显示，而不是原样透出。
 */
function visibleWhy(why: string): string {
  return why.startsWith("占位生成器") ? "" : why;
}

export function FeedView({ visible = true }: { visible?: boolean }) {
  const { openTab } = useApp();
  const [state, setState] = useState<FeedState | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [running, setRunning] = useState(false);
  const [editingBrief, setEditingBrief] = useState(false);
  const [briefDraft, setBriefDraft] = useState("");
  const loaded = useRef(false);

  const apply = useCallback((next: FeedState) => {
    setState(next);
    setBriefDraft(next.brief?.text ?? "");
    setError("");
  }, []);

  const load = useCallback(async () => {
    try {
      apply(await window.rally.feed.getState());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }, [apply]);

  useEffect(() => {
    if (!visible || loaded.current) return;
    loaded.current = true;
    void load();
  }, [visible, load]);

  const run = async () => {
    if (running || state?.running) return;
    setRunning(true);
    setNotice("");
    try {
      const report = await window.rally.feed.run();
      setNotice(
        report.errors.length > 0
          ? report.errors.join("；")
          : (OUTCOME_TEXT[report.outcome] ?? report.outcome) + (report.catchUp ? "（已合并漏掉的几天）" : ""),
      );
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRunning(false);
    }
  };

  const react = async (unit: FeedUnitView, kind: FeedReaction) => {
    // Optimistic: mark locally, then take the authoritative state back.
    setState((current) =>
      current
        ? { ...current, units: current.units.map((item) => (item.id === unit.id && !item.reactions.includes(kind) ? { ...item, reactions: [...item.reactions, kind] } : item)) }
        : current,
    );
    try {
      apply(await window.rally.feed.react(unit.id, kind));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      void load();
    }
  };

  const remove = async (id: string) => {
    setState((current) => (current ? { ...current, units: current.units.filter((unit) => unit.id !== id) } : current));
    try {
      apply(await window.rally.feed.delete(id));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      void load();
    }
  };

  const saveBrief = async () => {
    setEditingBrief(false);
    try {
      apply(await window.rally.feed.updateBrief(briefDraft.trim()));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  // 「和 Rally 讨论这条」不是替用户发言：把这条作为引用 pill 放进输入框，
  // 由用户补上自己的问题再发送。所以这里既不建会话、也不直接 send。
  const discuss = (unit: FeedUnitView) => {
    setError("");
    setComposerQuote({ id: unit.id, title: unit.title, text: discussPrompt(unit) });
    openTab("workstation");
    setNotice("已放进输入框，补上你的问题再发送。");
  };

  const busy = running || Boolean(state?.running);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[620px] px-5 pb-24 pt-2">
        <div className="flex items-center justify-between gap-3">
          <div className="font-display text-[19px] font-semibold">
            Feed
            {state?.lastRun && (
              <span className="ml-2 text-[12px] font-normal text-faint">上次更新 {timeText(state.lastRun.finishedAt)}</span>
            )}
          </div>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void run()}>
            <Play size={13} />
            {busy ? "正在整理…" : "立即更新"}
          </Button>
        </div>

        {/* Brief: what the user cares about; quiet, editable in place. */}
        <div className="mt-4 rounded-[24px] bg-md-surface-lowest/92 p-4 dark:bg-md-surface-high/88">
          <div className="flex items-center justify-between">
            <div className="text-[11px] font-medium text-faint">
              关注简报{state?.brief ? <span className="ml-1.5 font-normal">v{state.brief.version}</span> : null}
            </div>
            {!editingBrief && (
              <button type="button" onClick={() => setEditingBrief(true)} className="flex items-center gap-1 text-[12px] text-muted transition-colors hover:text-fg">
                <Pencil size={12} /> 编辑
              </button>
            )}
          </div>
          {editingBrief ? (
            <div className="mt-2">
              <Textarea
                autoFocus
                rows={4}
                value={briefDraft}
                onChange={(event) => setBriefDraft(event.target.value)}
                placeholder="例如：关注 AI agent 框架与本地优先工具的实质更新，忽略营销稿与重复转载。"
              />
              <div className="mt-2.5 flex justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={() => { setBriefDraft(state?.brief?.text ?? ""); setEditingBrief(false); }}>取消</Button>
                <Button variant="primary" size="sm" onClick={() => void saveBrief()}>保存简报</Button>
              </div>
            </div>
          ) : (
            <p className="mt-1.5 whitespace-pre-wrap text-[13px] leading-relaxed text-muted">
              {state?.brief?.text || "还没有简报。写下你真正关心的主题，Feed 只按这个来筛选。"}
            </p>
          )}
          {state !== null && state.sources.length === 0 && (
            <p className="mt-2 text-[12px] text-faint">尚未配置数据源，更新会直接跳过。</p>
          )}
        </div>

        {error && (
          <div role="status" className="mt-3 rounded-2xl bg-md-error-container px-4 py-2.5 text-[12.5px] text-md-on-error-container">
            {error}
          </div>
        )}
        {notice && !error && <p className="mt-3 px-1 text-[12.5px] text-faint">{notice}</p>}

        {state === null && !error && <p className="mt-8 text-center text-[13px] text-faint">正在读取…</p>}

        {state !== null && state.units.length === 0 && (
          <p className="mt-10 text-center text-[13px] leading-relaxed text-faint">
            还没有内容。点「立即更新」，或等下一次定时整理。
          </p>
        )}

        <div className="mt-4 flex flex-col gap-2.5">
          <AnimatePresence mode="popLayout" initial={false}>
            {state?.units.map((unit) => (
              <motion.article
                key={unit.id}
                layout
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.98 }}
                transition={SPRING_LAYOUT}
                className="group rounded-[24px] bg-md-surface-lowest/92 p-4 dark:bg-md-surface-high/88"
              >
                <div className="flex items-baseline justify-between gap-3">
                  <div className="text-[11px] font-medium text-faint">{unit.kicker || "Feed"}</div>
                  <div className="shrink-0 text-[11px] text-faint">{timeText(unit.createdAt)}</div>
                </div>
                <h2 className="mt-1 text-[15.5px] font-semibold leading-snug">{unit.title}</h2>
                <RichText text={unit.bodyMd} className="mt-1.5 text-[13.5px] leading-relaxed" />
                {visibleWhy(unit.why) && <p className="mt-2.5 text-[12px] leading-relaxed text-faint">为什么推给你：{visibleWhy(unit.why)}</p>}
                {unit.citations.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {unit.citations.map((citation) => (
                      <button
                        key={citation.id}
                        type="button"
                        title={citation.url}
                        onClick={() => openTab("browser", { url: citation.url })}
                        className="max-w-full truncate rounded-full bg-md-surface-high px-2.5 py-1 text-[11.5px] text-muted transition-colors hover:text-fg dark:bg-md-surface-highest"
                      >
                        {citationLabel(citation.title, citation.url)}
                      </button>
                    ))}
                  </div>
                )}
                <div className="mt-3 flex items-center gap-1">
                  <button
                    type="button"
                    title="喜欢，多推这类"
                    onClick={() => void react(unit, "love")}
                    className={cn("flex h-7 w-7 items-center justify-center rounded-full text-faint transition-colors hover:bg-hover hover:text-fg", unit.reactions.includes("love") && "text-accent")}
                  >
                    <Heart size={14} fill={unit.reactions.includes("love") ? "currentColor" : "none"} />
                  </button>
                  <button
                    type="button"
                    title="不感兴趣，少推这类"
                    onClick={() => void react(unit, "dismiss")}
                    className={cn("flex h-7 w-7 items-center justify-center rounded-full text-faint transition-colors hover:bg-hover hover:text-fg", unit.reactions.includes("dismiss") && "text-fg")}
                  >
                    <X size={14} />
                  </button>
                  <button
                    type="button"
                    title="和 Rally 讨论这条"
                    aria-label={`和 Rally 讨论：${unit.title}`}
                    onClick={() => void discuss(unit)}
                    className={cn("flex h-7 w-7 items-center justify-center rounded-full text-faint transition-colors hover:bg-hover hover:text-fg", unit.reactions.includes("discuss") && "text-accent")}
                  >
                    <MessageCircle size={14} />
                  </button>
                  <span className="flex-1" />
                  <button
                    type="button"
                    title="删除这条"
                    onClick={() => void remove(unit.id)}
                    className="flex h-7 w-7 items-center justify-center rounded-full text-faint opacity-0 transition-opacity hover:bg-hover hover:text-fg group-hover:opacity-100"
                  >
                    <Trash2 size={13.5} />
                  </button>
                </div>
              </motion.article>
            ))}
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}
