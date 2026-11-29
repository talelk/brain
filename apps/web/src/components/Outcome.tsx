import { createSignal, For, Show, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { CriterionState, Task, TaskOutcome } from "@brain/contracts";
import { MAX_CRITERIA } from "@brain/contracts/outcome";
import { artifactUrl, command, useAction } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { t, tn } from "../i18n";
import { linesOf } from "../lib/lines";
import { LinesField } from "./fields";
import { Failure } from "./ui/states";
import { Icon } from "./ui/Icon";
import { done } from "./ui/toast";

/** What done means for a goal, as a person reads it and writes it (docs/model.md, "What done means"). */

/** A state is an icon and a word; green means checked and met, and nothing else. */
const STATE: Record<CriterionState, { icon: string; tone: string }> = {
  met: { icon: "lucide-circle-check", tone: "text-ok" }, unmet: { icon: "lucide-circle-x", tone: "text-bad" }, unknown: { icon: "lucide-circle-help", tone: "text-ink-2" },
  na: { icon: "lucide-circle-minus", tone: "text-ink-3" }, unchecked: { icon: "lucide-circle-dashed", tone: "text-ink-3" }, waived: { icon: "lucide-circle-slash", tone: "text-ink-2" },
};

function CriterionMark(props: { state: CriterionState }): JSX.Element {
  return <span class={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap t-meta font-semibold ${STATE[props.state].tone}`}><Icon name={STATE[props.state].icon} class="size-4" />{t(`outcome.state.${props.state}`)}</span>;
}

const Heading = (props: { children: JSX.Element }): JSX.Element => <h4 class="mb-1.5 t-meta font-semibold text-ink-3">{props.children}</h4>;
const Lines = (props: { items: readonly string[] }): JSX.Element => <ul class="flex list-disc flex-col gap-1 ps-5 t-text text-ink marker:text-ink-3"><For each={props.items}>{(line) => <li><bdi>{line}</bdi></li>}</For></ul>;

function OutcomeView(props: { outcome: TaskOutcome; /** The goal came to its end, so what is not there will not be. */ ended: boolean; /** Retention has deleted what the goal kept. */ forgotten: boolean }): JSX.Element {
  const outcome = (): TaskOutcome => props.outcome;
  return (
    <div class="flex flex-col gap-4" data-testid="outcome">
      <Show when={outcome().waived}><p class="flex items-start gap-2 rounded-card bg-paper px-4 py-3 t-text text-ink-2" role="note" data-testid="outcome-waived"><Icon name="lucide-circle-slash" class="mt-0.5 size-4" />{t("outcome.waived")}</p></Show>
      <Show when={outcome().acceptance.length > 0}>
        <ol class="flex flex-col" aria-label={t("outcome.acceptance")}>
          <For each={outcome().acceptance}>
            {(criterion) => (
              <li class="flex flex-col gap-x-4 gap-y-1 border-b border-rule py-2.5 last:border-b-0 sm:flex-row-reverse sm:items-start sm:justify-between" data-testid="criterion">
                <CriterionMark state={criterion.state} />
                <div class="min-w-0">
                  <p class="t-text text-ink" dir="auto">{criterion.text}</p>
                  <Show when={criterion.evidence && criterion.state !== "unchecked"}><p class="mt-0.5 break-words t-meta text-ink-3" dir="auto">{criterion.evidence}</p></Show>
                </div>
              </li>
            )}
          </For>
        </ol>
      </Show>
      <Show when={outcome().deliverables.length > 0}>
        <div>
          <Heading>{t("outcome.deliverables")}</Heading>
          <ul class="flex flex-col gap-1">
            <For each={outcome().deliverables}>
              {(entry) => (
                <li class="flex items-center gap-2 t-text" data-testid="deliverable">
                  <Icon name={entry.file ? "lucide-file-check" : "lucide-file"} class={`size-4 ${entry.file ? "text-ok" : "text-ink-3"}`} />
                  <Show when={entry.file} fallback={<code class="t-code code-ltr min-w-0 truncate text-ink" dir="ltr">{entry.path}</code>}>
                    {(file) => <a class="link t-code code-ltr min-w-0 truncate" dir="ltr" href={artifactUrl(file().digest)} download={file().name.split("/").at(-1)}>{entry.path}</a>}
                  </Show>
                  <span class="ms-auto whitespace-nowrap t-meta text-ink-3">{t(entry.file ? "outcome.file.kept" : props.forgotten ? "outcome.file.deleted" : props.ended ? "outcome.file.missing" : "outcome.file.pending")}</span>
                </li>
              )}
            </For>
          </ul>
        </div>
      </Show>
      <Show when={outcome().constraints.length > 0}><div><Heading>{t("outcome.constraints")}</Heading><Lines items={outcome().constraints} /></div></Show>
      <Show when={outcome().uncertainty.length > 0}><div><Heading>{t("outcome.uncertainty")}</Heading><Lines items={outcome().uncertainty} /></div></Show>
    </div>
  );
}

/** The three lists of an outcome as text areas, one line for each entry. Shared by a goal and a Play's form. */
export interface OutcomeDraft { readonly acceptance: readonly string[]; readonly constraints: readonly string[]; readonly deliverables: readonly string[] }
export function OutcomeFields(props: { value: OutcomeDraft; onChange: (value: OutcomeDraft) => void; disabled?: boolean }): JSX.Element {
  const over = (): number => props.value.acceptance.length - MAX_CRITERIA;
  return (
    <div class="flex flex-col gap-4">
      <LinesField label={t("outcome.acceptance")} description={t("outcome.acceptance.help", { n: MAX_CRITERIA })} placeholder={t("outcome.acceptance.placeholder")} rows={4} value={props.value.acceptance} onChange={(acceptance) => props.onChange({ ...props.value, acceptance })} disabled={props.disabled} />
      <Show when={over() > 0}><p class="t-text text-bad" role="alert">{tn("outcome.acceptance.over", over(), { max: MAX_CRITERIA })}</p></Show>
      <LinesField label={t("outcome.constraints")} description={t("outcome.constraints.help")} placeholder={t("outcome.constraints.placeholder")} rows={2} value={props.value.constraints} onChange={(constraints) => props.onChange({ ...props.value, constraints })} disabled={props.disabled} />
      <LinesField label={t("outcome.deliverables")} description={t("outcome.deliverables.help")} placeholder="diagnosis.md" rows={2} code value={props.value.deliverables} onChange={(deliverables) => props.onChange({ ...props.value, deliverables })} disabled={props.disabled} />
    </div>
  );
}

const draftOf = (outcome: TaskOutcome | null): OutcomeDraft => ({ acceptance: outcome?.acceptance.map((criterion) => criterion.text) ?? [], constraints: outcome?.constraints ?? [], deliverables: outcome?.deliverables.map((entry) => entry.path) ?? [] });

function Editor(props: { task: Task; onClose: () => void }): JSX.Element {
  const place = usePlace();
  const [draft, setDraft] = createSignal(draftOf(props.task.outcome));
  const save = useAction(async () => {
    const written = draft();
    await command("task.edit", { workspaceId: place.id(), taskId: props.task.id, changes: [{ op: "outcome", outcome: { acceptance: linesOf(written.acceptance), constraints: linesOf(written.constraints), deliverables: linesOf(written.deliverables) } }] });
    done(t("toast.outcome"));
    props.onClose();
  });
  return (
    <form class="flex flex-col gap-4 rounded-card bg-paper p-4" aria-label={t("outcome.title")} onSubmit={(event) => { event.preventDefault(); void save.run(); }}>
      <OutcomeFields value={draft()} onChange={setDraft} />
      <Failure error={save.error()} />
      <div class="flex flex-wrap gap-2">
        <Button type="submit" variant="outline" size="md" loading={save.busy()} disabled={offline() || linesOf(draft().acceptance).length > MAX_CRITERIA}>{t("outcome.save")}</Button>
        <Button variant="ghost" size="md" onClick={props.onClose}>{t("action.cancel")}</Button>
      </div>
    </form>
  );
}

/** A goal's outcome with the way to say or change it, for whoever may steer it while it has not ended. */
export function OutcomePanel(props: { task: Task; editable: boolean }): JSX.Element {
  const [editing, setEditing] = createSignal<string>();
  const open = (): boolean => editing() === props.task.id && props.editable;
  const ended = (): boolean => ["done", "failed", "stopped"].includes(props.task.state);
  return (
    <Show when={!open()} fallback={<Editor task={props.task} onClose={() => setEditing(undefined)} />}>
      <div class="flex flex-col gap-3">
        <Show when={props.task.outcome} fallback={<p class="t-text text-ink-2">{t("outcome.none")}</p>}>{(outcome) => <OutcomeView outcome={outcome()} ended={ended()} forgotten={props.task.proof?.forgotten === true} />}</Show>
        <Show when={props.editable}>
          <div><Button variant="ghost" size="md" iconLeft={props.task.outcome ? "lucide-pencil" : "lucide-list-checks"} onClick={() => setEditing(props.task.id)}>{t(props.task.outcome ? "outcome.change" : "outcome.say")}</Button></div>
        </Show>
      </div>
    </Show>
  );
}
