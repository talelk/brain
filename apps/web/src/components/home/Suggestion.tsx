import { createMemo, createSignal, Show, type JSX } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import { LIMIT_DEFAULTS } from "@brain/contracts/limits";
import { SET_UP_INPUT, SET_UP_PLAY } from "@brain/contracts/setup";
import { slugify } from "@brain/contracts/slug";
import type { PlayFile, Suggestion, WorkspaceSummary } from "@brain/contracts";
import { command, useAction, useQuery } from "../../data/api";
import { offline } from "../../data/live";
import { useOptionalPlace, type Place } from "../../data/session";
import { t, tn } from "../../i18n";
import { dismiss, isDismissed, keepPlayDraft } from "../../lib/draft";
import { isolate } from "../../lib/format";
import { words } from "../../lib/schedule";
import { ScheduleDialog } from "../Schedule";
import { Failure } from "../ui/states";
import { Icon } from "../ui/Icon";
import { canSetUp } from "./setup";

type MakePlay = Extract<Suggestion, { kind: "make-play" }>;

/** The Play a repeated goal would be: its latest run's steps, to be read and saved as any Play. */
const playOf = (found: MakePlay): PlayFile => ({
  title: found.title.slice(0, 200), description: "", inputs: {},
  step: found.steps.map((step) => ({ id: step.id, agent: step.agent, goal: step.goal, after: [...step.after], requires: [], max_rounds: LIMIT_DEFAULTS.max_rounds, approve: false })),
});
/** What a set-up is asked when Brain is to draft the Play itself: the words people used. */
const requestOf = (found: MakePlay): string => `${t("suggest.draft.request", { n: found.count })}\n\n${found.goals.map((goal) => `- ${goal.split("\n").join(" ")}`).join("\n")}`;

/**
 * One suggestion from the workspace's history (docs/model.md, "Suggestions"), until the person dismisses it: a Play for a goal typed again
 * and again, or a schedule for a Play started at the same time each week.
 */
export function SuggestionCard(props: { suggestions: readonly Suggestion[]; workspaces: readonly WorkspaceSummary[]; /** Said beside it where several workspaces are shown. */ where?: boolean }): JSX.Element {
  const navigate = useNavigate();
  const [dismissed, setDismissed] = createSignal(0);
  const found = createMemo(() => { dismissed(); return props.suggestions.find((one) => !isDismissed(one.id) && props.workspaces.some((workspace) => workspace.id === one.workspaceId)); });
  const home = (): WorkspaceSummary | undefined => props.workspaces.find((workspace) => workspace.id === found()?.workspaceId);
  // The workspace the page stands in has its brief read already (`Place.brief`): the card reads another workspace's only for itself.
  const here = useOptionalPlace();
  const inPlace = (): boolean => found() !== undefined && here?.id() === found()?.workspaceId;
  const workspace = useQuery("workspace.get", () => { const one = found(); return one && !inPlace() ? { workspaceId: one.workspaceId, view: "brief" as const } : undefined; });
  const loaded = () => { const read = inPlace() ? (here as Place).brief : workspace; return read.data()?.id === found()?.workspaceId ? read.data() : undefined; };
  const [scheduling, setScheduling] = createSignal(false);
  const drop = (id: string): void => { dismiss(id); setDismissed((n) => n + 1); };
  const create = (one: MakePlay): void => {
    const taken = loaded()?.snapshot.plays ?? {};
    const base = slugify(one.title).slice(0, 40).replace(/-+$/u, "") || "play";
    let name = base;
    for (let n = 2; taken[name]; n += 1) name = `${base}-${n}`;
    keepPlayDraft(one.workspaceId, name, playOf(one));
    navigate(`/w/${home()?.slug ?? ""}/knowledge/plays/${name}?new=1&from=suggestion&title=${encodeURIComponent(one.title)}`);
  };
  const draft = useAction(async (one: MakePlay) => {
    const request = requestOf(one);
    const { taskId } = await command("task.create", { workspaceId: one.workspaceId, play: SET_UP_PLAY, title: t("suggest.draft.title", { title: one.title }).slice(0, 200), goal: request, inputs: { [SET_UP_INPUT]: request } });
    navigate(`/w/${home()?.slug ?? ""}/tasks/${taskId}`);
  });
  return (
    <Show when={found()} keyed>
      {(one) => (
        <section class="flex gap-3 rounded-card border border-rule-2 bg-sheet p-4" aria-labelledby="suggestion" data-testid="suggestion" data-kind={one.kind}>
          <Icon name={one.kind === "make-play" ? "lucide-repeat" : "lucide-calendar-clock"} class="mt-0.5 size-5 shrink-0 text-accent-text" />
          <div class="flex min-w-0 flex-1 flex-col gap-2">
            <div class="flex items-start gap-2">
              <div class="min-w-0 flex-1">
                <h2 id="suggestion" class="t-text font-semibold text-ink">{one.kind === "make-play" ? tn("suggest.play", one.count) : tn("suggest.schedule", one.count)}</h2>
                <p class="t-text text-ink-2">
                  <bdi class="font-medium text-ink">{one.title}</bdi>
                  <Show when={props.where && home()}> · <bdi>{home()?.name}</bdi></Show>
                </p>
                <p class="t-meta text-ink-3">{one.kind === "make-play" ? t("suggest.play.text") : t("suggest.schedule.text", { when: isolate(words(one.cron, one.timezone)) })}</p>
              </div>
              <button type="button" class="grid size-9 shrink-0 place-items-center rounded-full text-ink-3 hover:bg-wash hover:text-ink" aria-label={t("suggest.dismiss")} title={t("suggest.dismiss")} onClick={() => drop(one.id)}><Icon name="lucide-x" /></button>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <Show when={one.kind === "make-play" ? one : undefined} fallback={
                <Button variant="solid" theme="blue" size="md" iconLeft="lucide-calendar-plus" disabled={offline()} onClick={() => setScheduling(true)}>{t("suggest.schedule.run")}</Button>
              }>
                {(play) => (
                  <>
                    <Button variant="solid" theme="blue" size="md" iconLeft="lucide-plus" disabled={!loaded()} onClick={() => create(play())}>{t("suggest.play.create")}</Button>
                    <Show when={loaded() && canSetUp(loaded()!.snapshot)}><Button variant="outline" size="md" loading={draft.busy()} disabled={offline()} onClick={() => void draft.run(play())}>{t("suggest.play.draft")}</Button></Show>
                  </>
                )}
              </Show>
            </div>
            <Failure error={draft.error()} />
          </div>
          <Show when={one.kind === "schedule" ? one : undefined}>
            {(habit) => <ScheduleDialog open={scheduling()} onOpenChange={setScheduling} workspaceId={habit().workspaceId} play={habit().play} cron={habit().cron} />}
          </Show>
        </section>
      )}
    </Show>
  );
}
