import type { ResourceStore } from "../resource-store.ts";
import type { ResourceRef } from "../../shared/resources.ts";
import type { EventLog } from "./event-log.ts";
import type { TaskStore } from "./task-store.ts";

/** Old main conversations remain searchable; deleted task history does not retain private outputs. */
export function recoverResourceReferences(resources: ResourceStore, events: EventLog, tasks: TaskStore): number {
  const owners = new Map<string, Set<string>>();
  const add = (owner: string, refs: readonly ResourceRef[]) => {
    const ids = owners.get(owner) ?? new Set<string>();
    for (const ref of refs) if (typeof ref?.id === "string") ids.add(ref.id);
    owners.set(owner, ids);
  };
  for (const {keys} of events.scanRows({kinds:["chat_message"],key:"chat:resources"})) {
    const chat = keys.find(key => /^chat:\d+$/.test(key));
    if (!chat) continue;
    const owner = `message:#${chat.slice(5)}`;
    const ids = owners.get(owner) ?? new Set<string>();
    for (const key of keys) if(key.startsWith("resource-ref:")) ids.add(key.slice(13));
    owners.set(owner, ids);
  }
  for (const task of tasks.list()) {
    const owner = `task:${task.id}`;
    add(owner, [
    ...[...task.quotes, ...task.inputs.flatMap(input => input.quotes ?? [])].flatMap(quote => quote.attachments ?? []),
    ...task.inputs.flatMap(input => input.attachments ?? []),
    ...task.runs.flatMap(run => run.lastReport?.attachments ?? []),
    ]);
    for(const id of tasks.attachedToolRefIds(task.id)) owners.get(owner)!.add(id);
  }
  // A damaged event might contain the only surviving reference. Preserve existing references then.
  return resources.restoreReferences(owners, events.warnings.length === 0);
}
