import { createSignal, Show, type JSX } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { SnapshotManifest } from "@brain/contracts";
import { SET_UP_AGENT, SET_UP_INPUT, SET_UP_PLAY } from "@brain/contracts/setup";
import { command, useAction } from "../../data/api";
import { offline } from "../../data/live";
import { usePlace } from "../../data/session";
import { t } from "../../i18n";
import { Disclosure } from "../ui/Disclosure";
import { Failure } from "../ui/states";
import { connected } from "./FirstRun";

/** The first line of a request, cut to a title's length. */
export const lineOf = (text: string): string => { const line = text.split("\n")[0]?.trim() || text.trim(); return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line; };

/** Whether a workspace can be set up in plain words: it has the Play and the agent that do it. */
export const canSetUp = (snapshot: Pick<SnapshotManifest, "plays" | "agents">): boolean => snapshot.plays[SET_UP_PLAY]?.step.some((step) => step.agent === SET_UP_AGENT) === true && snapshot.agents[SET_UP_AGENT] !== undefined;

/** Starts a set-up with what an admin asked, in their words, and answers the goal's id. */
export async function startSetUp(workspaceId: string, request: string): Promise<string> {
  const { taskId } = await command("task.create", { workspaceId, play: SET_UP_PLAY, title: lineOf(request), goal: request, inputs: { [SET_UP_INPUT]: request } });
  return taskId;
}

/** The box that only changes how a workspace works (docs/model.md, "Setting up in plain words"): what should change, in words, and one button. */
export function ChangeBox(props: { initial?: string }): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const [text, setText] = createSignal(props.initial ?? "");
  const start = useAction(async () => { const taskId = await startSetUp(place.id(), text().trim()); navigate(place.to(`/tasks/${taskId}`)); });
  const submit = (): void => { if (text().trim() !== "" && !offline()) void start.run(); };
  return (
    <div class="flex flex-col gap-2">
      <form class="goal-box px-4 pb-4 pt-4 sm:px-6 sm:pt-5" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <textarea class="t-read block w-full bg-transparent text-ink" rows={3} dir={text() === "" ? undefined : "auto"} value={text()} aria-label={t("goal.setup.label")} placeholder={t("goal.setup.placeholder")}
          onInput={(event) => setText(event.currentTarget.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submit(); } }} />
        <div class="mt-2 flex items-center justify-between gap-3">
          <p class="t-meta text-ink-3">{t("goal.setup.hint")}</p>
          <Button type="submit" variant="solid" theme="blue" size="lg" class="shrink-0" loading={start.busy()} disabled={offline() || text().trim() === ""}>{t("goal.setup.start")}</Button>
        </div>
      </form>
      <Failure error={start.error()} class="mt-3" />
    </div>
  );
}

/** "Describe a change", at the top of the pages a change in plain words would touch: closed until an admin asks for it. */
export function DescribeChange(): JSX.Element {
  const place = usePlace();
  return (
    <Show when={place.summary().status === "active" && place.can("admin") ? place.brief.data() : undefined}>
      {(workspace) => (
        <Show when={connected(workspace()) && canSetUp(workspace().snapshot)}>
          <Disclosure class="mb-4" summary={t("goal.setup.describe")}>
            <ChangeBox />
          </Disclosure>
        </Show>
      )}
    </Show>
  );
}
