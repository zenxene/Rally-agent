import { SPRING_JELLY } from "../md3/springs";
import { ActionButton } from "../md3/interactive";
import { useState } from "react";
import { ChevronRight, Undo2, RotateCw } from "lucide-react";
import { Critter } from "./brand";
import { IM_SOURCE_LABELS, type ImSource } from "../../../shared/connections";
import type { ChatDelivery } from "../../../shared/ipc";
import type { Task } from "../data";
import { useApp } from "../store";
import { cn } from "../utils/cn";
import { IconButton } from "./ui";
import { RichText } from "./RichText";
import { StatusBadge } from "./status";
import type { ResourceRef } from "../../../shared/resources";
import { AttachmentCards } from "./Attachments";
import { TaskMentionTag, splitTaskMentions } from "./TaskMentions";

export function UserBubble({ text, source, attachments, tasks }: { text: string; source?: ImSource; attachments?: ResourceRef[]; tasks: Task[] }) {
  const [expanded, setExpanded] = useState(false);
  const { openTask } = useApp();
  const { body, ids } = splitTaskMentions(text);
  const long = body.length > 160 || body.split("\n").length > 5;
  return (
    <div className="flex justify-end">
      <div className="bubble-user max-w-[82%] rounded-[24px] rounded-br-[6px] px-4 py-2.5 text-[14px] leading-[1.6]">
        {source && <div className="mb-1 text-[11px] font-medium text-md-on-primary-container/72">来自{IM_SOURCE_LABELS[source.platform]}</div>}
        <AttachmentCards items={attachments} />
        <div
          className={cn("relative overflow-hidden", long && !expanded && "max-h-[7.6em]")}
          style={long && !expanded ? { maskImage: "linear-gradient(to bottom, black 60%, transparent)", WebkitMaskImage: "linear-gradient(to bottom, black 60%, transparent)" } : undefined}
        >
          {body && <RichText text={body} />}
        </div>
        {!!ids.length && <div className="flex flex-wrap gap-1.5 py-1">{ids.map((id, index) => {
          const task = tasks.find(task => task.id.toUpperCase() === id);
          return <TaskMentionTag key={`${id}-${index}`} task={task ?? { id, title: id }} onOpen={task ? () => openTask(task.id) : undefined} />;
        })}</div>}
        {long && (
          <ActionButton onClick={() => setExpanded((v) => !v)} className="mt-1.5 rounded-full px-2 py-0.5 text-[12.5px] font-medium text-md-on-primary-container/80 hover:text-md-on-primary-container">
            {expanded ? "收起" : "展示更多"}
          </ActionButton>
        )}
      </div>
    </div>
  );
}

export function taskSourceLabel(task: Task): string {
  const labels = new Set(task.quotes?.flatMap(quote => quote.source ? [IM_SOURCE_LABELS[quote.source.platform]] : []));
  return labels.size ? ` · 来自${[...labels].join("、")}` : "";
}

export function DeliveryStatus({ id, delivery, act }: { id: string; delivery?: ChatDelivery; act: (operation: Promise<unknown>) => void }) {
  if (!delivery) return null;
  const replyFailed = delivery.reply?.status === "failed" && delivery.reply.notSent;
  const replyUnknown = delivery.reply?.status === "unknown";
  const interrupted = delivery.status === "interrupted";
  const canCancelReply = delivery.reply?.status === "pending" || replyFailed;
  const canWithdraw = !canCancelReply && (delivery.status === "queued" || delivery.status === "failed" || interrupted);
  const canRetry = replyFailed || (!delivery.reply && delivery.status === "failed" && delivery.notStarted);
  if (!canWithdraw && !canRetry && !canCancelReply && !replyUnknown && !interrupted) return null;
  return <div className="mt-1 flex items-center justify-end gap-1">
    {(replyUnknown || interrupted) && <span className="text-[11px] text-md-on-surface-variant" title={delivery.reply?.error ?? delivery.error}>{replyUnknown ? "回复送达不明，请核对原聊天" : "处理结果不明，请核对进展"}</span>}
    {(canWithdraw || canCancelReply) && <IconButton aria-label={canCancelReply ? "取消回传" : interrupted ? "跳过此消息，不重跑" : "撤回"} onClick={() => act(window.rally.chat.inbox({ action: "cancel", id }))}><Undo2 size={14} /></IconButton>}
    {canRetry && <IconButton aria-label={replyFailed ? "重发已有回复" : "重试"} onClick={() => act(window.rally.chat.inbox({ action: "retry", id }))}><RotateCw size={14} /></IconButton>}
  </div>;
}


export function TaskCard({ task }: { task: Task }) {
  const { openTask } = useApp();
  return (
    <ActionButton
      onClick={() => openTask(task.id)}
      initial={false} animate={{ borderRadius: 18, scale: 1, y: 0 }} whileHover={{ scale: 1.02, y: -1.5, borderRadius: 24 }} whileTap={{ scale: 0.95, borderRadius: 12 }} transition={SPRING_JELLY}
      className="group mt-2.5 flex w-full max-w-[420px] items-center gap-3 bg-md-surface-high/92 px-3.5 py-2.5 text-left transition-colors hover:bg-md-surface-highest"
    >
      <Critter seed={task.id} size={36} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-semibold text-md-on-surface">{task.title}</div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-md-on-surface-variant">
          <span className="shrink-0 whitespace-nowrap font-mono font-semibold">{task.id.toUpperCase()}{taskSourceLabel(task)}</span>
          <span className="shrink-0">·</span>
          <span className="truncate">{task.summary}</span>
        </div>
      </div>
      <StatusBadge status={task.status} />
      <ChevronRight size={14} className="shrink-0 text-faint transition-transform duration-200 group-hover:translate-x-0.5" />
    </ActionButton>
  );
}
