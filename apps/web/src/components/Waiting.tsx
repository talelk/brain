import { Show, type JSX } from "solid-js";
import type { Task } from "@brain/contracts";
import { t } from "../i18n";
import { Icon } from "./ui/Icon";

type Reason = "approval" | "answer" | "person" | "subtasks";
const RUNNING = new Set(["offered", "running"]);

/** What a task that holds no runner waits for; undefined while it computes, queues to, or has ended. */
function waitsFor(task: Task): Reason | undefined {
  // A task that groups sub-tasks computes nothing itself: it holds no runner when nothing under it does.
  const mine = task.agent === null ? task.attempts : task.attempts.filter((attempt) => attempt.taskId === task.id);
  if (mine.some((attempt) => RUNNING.has(attempt.state))) return undefined;
  if (task.state === "needs_you") return task.needs?.kind === "approval" ? "approval" : task.needs?.kind === "answer" ? "answer" : task.needs?.kind === "failed-subtask" ? undefined : "person";
  // It worked, and now waits for the sub-tasks it added.
  if (task.state === "waiting" && task.agent !== null && mine.some((attempt) => attempt.yield === "subtasks")) return "subtasks";
  // A goal whose sub-task waits for a person, with nothing of it waiting for a runner: work its limits hold does not wait for one.
  const forRunner = task.attempts.some((attempt) => attempt.state === "queued") && task.queued?.wait.kind !== "goal-budget";
  return task.state === "running" && task.waitingForYou > 0 && !forRunner ? "person" : undefined;
}

/** Says that a task that waits costs no runner, and what lets it go on. */
export function Waiting(props: { task: Task }): JSX.Element {
  return (
    <Show when={waitsFor(props.task)}>
      {(reason) => (
        <p class="mb-4 flex items-start gap-2 t-text text-ink-2" data-testid="waiting-no-runner">
          <Icon name="lucide-moon" class="mt-0.5 size-4 text-ink-3" />
          <span><span class="font-semibold text-ink">{t("waiting.title")}</span> {t(`waiting.${reason()}`)}</span>
        </p>
      )}
    </Show>
  );
}
