import { PROFILE_SIZES } from "@brain/contracts/resources";
import type { Wait, RunnerUse } from "@brain/contracts";
import { HOST_CAPABILITY } from "@brain/contracts/launcher";
import { t, tn } from "../i18n";
import { amount, cpus, memory } from "./amounts";
import { dateTime, exactMoney, isolate, levelWord, money, quoted, titleOf } from "./format";

/** The GitHub events a wait usually asks for, said in words; any other is named as GitHub names it. */
const EVENTS = ["check_suite_completed", "check_run_completed", "workflow_run_completed", "pull_request_opened", "pull_request_closed", "pull_request_review_submitted", "issues_opened", "issue_comment_created", "push", "deployment_status"] as const;
function eventWords(name: string): string {
  const known = EVENTS.find((event) => event === name.replace(/^github\./u, "").replaceAll(".", "_"));
  return known ? t(`github.event.${known}`) : t("github.event.other", { name: isolate(name) });
}

/** Why a task is not running yet, in words. */
export function waitText(wait: Wait): string {
  switch (wait.kind) {
    case "slot": return wait.ahead === 0 ? t("queue.wait.next") : tn("queue.wait.ahead", wait.ahead);
    case "resources": return wait.over !== undefined ? t("queue.wait.resources.over", { over: memory(wait.over) }) : wait.needMb > wait.freeMb ? t("queue.wait.resources.memory", { need: memory(wait.needMb), free: memory(wait.freeMb) }) : t("queue.wait.resources.cpu", { need: cpus(wait.needMillicores), free: cpus(wait.freeMillicores) });
    case "running-tasks": return tn("queue.wait.running-tasks", wait.limit, { used: wait.used });
    case "daily-cap": return t("queue.wait.daily-cap", { spent: money(wait.spentMicroUsd), cap: exactMoney(wait.capMicroUsd), time: dateTime(wait.until) });
    case "reconcile": return t("queue.wait.reconcile", { tool: wait.tool });
    case "goal-budget": return wait.limit === "storage" ? t("queue.wait.storage", { used: amount("storage", wait.used), value: amount("storage", wait.value) }) : t("queue.wait.goal-budget", { limit: t(`goal.limit.${wait.limit}`), used: amount(wait.limit, wait.used), value: amount(wait.limit, wait.value) });
    case "person": return wait.need === "reconcile" ? t("queue.wait.person.reconcile") : t("queue.wait.person", { need: t(wait.change ? "need.setup" : `need.${wait.need}`) });
    case "capability": return wait.what === "capability" && wait.missing.startsWith(HOST_CAPABILITY) ? t("queue.wait.capability.host", { name: wait.missing.slice(HOST_CAPABILITY.length) }) : t(`queue.wait.capability.${wait.what}`, { name: wait.missing });
    case "domain": return wait.domain === null ? t("queue.wait.domain.none") : t("queue.wait.domain.named", { name: wait.domain });
    case "no-runner": return t("queue.wait.no-runner");
    case "task": return t("queue.wait.task", { title: isolate(titleOf(wait)) });
    case "paused-workspace": return t("queue.wait.paused-workspace");
    case "paused-task": return t("queue.wait.paused-task");
    case "unready": return t(`queue.wait.unready.${wait.problem}`, { name: wait.problem === "data-class" ? levelWord(wait.name) : wait.name });
    case "replan": return t("queue.wait.replan");
    case "external": return t(`queue.wait.external.${wait.on}`, { why: isolate(quoted(wait.why)), until: dateTime(wait.until), name: wait.on === "event" ? eventWords(wait.name ?? "") : isolate(wait.name ?? ""), next: dateTime(wait.next ?? wait.until) });
    case "backoff": return wait.outage ? t("queue.wait.backoff.outage", { time: dateTime(wait.until) }) : t(wait.cause && wait.cause !== "budget" && wait.cause !== "conflict" && wait.cause !== "stalled" ? `queue.wait.backoff.${wait.cause}` : "queue.wait.backoff", { time: dateTime(wait.until), tries: wait.tries });
  }
}

/** What a runner has too little of left for even the smallest sandbox: its empty slots then take nothing. */
export function noRoom(resources: RunnerUse | null | undefined): "memory" | "cpu" | undefined {
  if (!resources) return undefined;
  if (resources.memoryMb - resources.reservedMemoryMb < PROFILE_SIZES.light.memoryMb) return "memory";
  return resources.cpuMillicores - resources.reservedCpuMillicores < PROFILE_SIZES.light.cpuMillicores ? "cpu" : undefined;
}

/** Where a person raises a limit: the workspace's general settings, or the agent's form. */
export function limitPlace(slug: string, name: string, agent: string | undefined): string {
  return name.startsWith("agent.") && agent !== undefined ? `/w/${slug}/settings/agents/${agent}?limit=${name}` : `/w/${slug}/settings/general?limit=${name}`;
}
