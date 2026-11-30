import type { InboxItem, InboxKind, TaskSummary } from "@brain/contracts";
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
