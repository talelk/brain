import { Show, type JSX } from "solid-js";
import type { Task } from "@brain/contracts";
import { t } from "../i18n";
import { Icon } from "./ui/Icon";

const RUNNING = new Set(["offered", "running"]);

/** Whether a task worked, added tasks of its own and now waits for them, holding nothing meanwhile. */
function waitsForSteps(task: Task): boolean {
  const mine = task.attempts.filter((attempt) => attempt.taskId === task.id);
  return task.state === "waiting" && task.agent !== null && !mine.some((attempt) => RUNNING.has(attempt.state)) && mine.some((attempt) => attempt.yield === "subtasks");
}

/** Says what lets a task go on that waits for the steps it added. A wait for a person is said by the decision itself. */
export function Waiting(props: { task: Task }): JSX.Element {
  return (
    <Show when={waitsForSteps(props.task)}>
      <p class="flex items-start gap-2 t-text text-ink-2" data-testid="waiting-steps">
        <Icon name="lucide-moon" class="mt-0.5 size-4 text-ink-3" />
        <span>{t("waiting.subtasks")}</span>
      </p>
    </Show>
  );
}
