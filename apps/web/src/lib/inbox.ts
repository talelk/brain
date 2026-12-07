import type { InboxGroup, InboxItem, InboxKind, TaskSummary } from "@brain/contracts";
import type { MessageKey } from "../i18n";
import { goalName } from "./said";
import { titleOf } from "./format";

/** How the Inbox sorts what waits: the filters a person chooses, and what each item is called. */
export const FILTERS = ["all", "approve", "answer", "review", "plan", "knowledge"] as const;
export type Filter = (typeof FILTERS)[number];

const KINDS: Record<Exclude<Filter, "all">, readonly InboxKind[]> = {
  approve: ["approval"], answer: ["answer", "reconcile"], review: ["check", "sign-off", "judge", "checkpoint", "failed"], plan: ["plan"], knowledge: ["memory"],
};
/** The kinds a filter shows; undefined for all of them. */
export const kindsOf = (filter: Filter): readonly InboxKind[] | undefined => (filter === "all" ? undefined : KINDS[filter]);
export const filterOf = (value: string | undefined): Filter => ((FILTERS as readonly string[]).includes(value ?? "") ? (value as Filter) : "all");

/** The goal an item is asked in, or the entry it proposes. */
export const itemTitle = (item: InboxItem): string => (item.kind === "memory" ? (item.proposal?.title ?? "") : item.task ? goalName({ ...item.task, title: item.task.goalTitle }) : "");
/** The task of its goal that asks, when it is not the goal itself and its title says more than the goal's. */
export const stepOfItem = (item: InboxItem): TaskSummary | undefined => {
  const task = item.kind !== "memory" ? item.task : undefined;
  return task && task.id !== task.rootId && titleOf(task).trim().toLowerCase() !== itemTitle(item).trim().toLowerCase() ? task : undefined;
};

/** How the list is grouped: by urgency (what ends within a day, then the rest), or by what the Governor groups: workspace, goal or kind. */
export const GROUPS = ["urgency", "workspace", "goal", "kind"] as const;
export type Group = (typeof GROUPS)[number];
export const groupOf = (value: string | undefined): Group => ((GROUPS as readonly string[]).includes(value ?? "") ? (value as Group) : "urgency");
/** What `inbox` is asked to group by; urgency is the list's own order. */
export const serverGroup = (group: Group): InboxGroup | undefined => (group === "urgency" ? undefined : group);
/** The group an item stands in, as the Governor groups it. */
export const groupId = (item: InboxItem, group: InboxGroup): string => (group === "workspace" ? item.workspace.id : group === "goal" ? (item.task?.rootId ?? item.key) : item.kind);

/** The word of a kind, for a heading that stands for all of it. */
export const KIND_WORD: Record<InboxKind, MessageKey> = {
  approval: "need.approval", answer: "need.answer", plan: "need.confirm-plan", check: "need.check", "sign-off": "need.sign-off", judge: "need.judge",
  checkpoint: "need.checkpoint", reconcile: "need.reconcile", failed: "need.failed-subtask", memory: "need.memory",
};
