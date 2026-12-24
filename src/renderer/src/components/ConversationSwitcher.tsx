import { SPRING_FAST } from "../md3/springs";
import { ActionButton } from "../md3/interactive";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { SquarePen, History, Check } from "lucide-react";
import type { ConversationSummary } from "../../../shared/ipc";
import { cn } from "../utils/cn";
import { RoundButton, useClickOutside } from "./ui";

function conversationTime(at: number): string {
  if (!at) return "";
  const date = new Date(at);
  const today = new Date();
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  return sameDay
    ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })
    : date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

/** Quiet conversation switcher: a plain list under the header, current one marked, no accent chrome. */
export function ConversationSwitcher({ busy, onList, onSwitch, onNewChat }: {
  busy: boolean;
  onList?: () => Promise<ConversationSummary[]>;
  onSwitch?: (id: string) => Promise<void>;
  onNewChat: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<ConversationSummary[] | null>(null);
  const [error, setError] = useState("");
  const [switching, setSwitching] = useState<string | null>(null);
  const box = useClickOutside<HTMLDivElement>(open, () => setOpen(false));

  const toggle = () => {
    if (open) { setOpen(false); return; }
    setOpen(true);
    setItems(null);
    setError("");
    void (onList ?? (() => window.rally.chat.listConversations()))()
      .then(setItems)
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
  };
  const choose = (item: ConversationSummary) => {
    if (item.isCurrent || switching) return;
    setSwitching(item.id);
    setError("");
    void (onSwitch ?? ((id: string) => window.rally.chat.switchConversation(id).then(() => {})))(item.id)
      .then(() => setOpen(false))
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
      .finally(() => setSwitching(null));
  };

  return (
    <div ref={box} className="relative">
      <RoundButton size={34} title="切换会话" aria-label="切换会话" aria-expanded={open} active={open} onClick={toggle}>
        <History size={15} strokeWidth={1.85} />
      </RoundButton>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={SPRING_FAST}
            className="absolute left-0 top-[calc(100%+8px)] z-30 w-[320px] max-w-[calc(100vw-24px)] rounded-[22px] bg-md-surface-high p-1.5 shadow-pop"
            role="listbox" aria-label="会话列表"
          >
            <div className="px-3 pb-1 pt-2 text-[11px] font-medium text-md-on-surface-variant">会话</div>
            <div className="max-h-[50vh] overflow-y-auto">
              {items === null && !error && <div className="px-3 py-3 text-[13px] text-md-on-surface-variant">正在读取会话…</div>}
              {items?.length === 0 && <div className="px-3 py-3 text-[13px] text-md-on-surface-variant">还没有其他会话</div>}
              {items?.map((item) => (
                <ActionButton
                  key={item.id} role="option" aria-selected={item.isCurrent}
                  disabled={item.isCurrent || switching !== null || (busy && !item.isCurrent)}
                  onClick={() => choose(item)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-2xl px-3 py-2 text-left transition-colors",
                    item.isCurrent ? "bg-md-secondary-container text-md-on-secondary-container" : "text-md-on-surface hover:bg-md-surface-highest",
                    switching === item.id && "opacity-60",
                  )}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] leading-snug">{item.title}</span>
                    <span className={cn("mt-0.5 block text-[11px]", item.isCurrent ? "text-md-on-secondary-container/72" : "text-md-on-surface-variant")}>
                      {conversationTime(item.updatedAt)}{item.messageCount > 0 && ` · ${item.messageCount} 条`}{item.isCurrent && " · 当前"}
                    </span>
                  </span>
                  {item.isCurrent && <Check size={14} className="shrink-0" />}
                </ActionButton>
              ))}
            </div>
            {busy && <div className="px-3 py-1.5 text-[11px] text-md-on-surface-variant">回复结束后可切换会话</div>}
            {error && <div role="alert" className="mx-1.5 my-1.5 rounded-2xl bg-md-error-container px-3 py-2 text-xs text-md-on-error-container">{error}</div>}
            <div className="mt-1 border-t border-md-outline-variant/40 pt-1">
              <ActionButton onClick={() => { setOpen(false); onNewChat(); }} className="flex w-full items-center gap-2 rounded-2xl px-3 py-2 text-left text-[13px] text-md-on-surface transition-colors hover:bg-md-surface-highest">
                <SquarePen size={14} className="shrink-0 text-md-on-surface-variant" />新建会话
              </ActionButton>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
