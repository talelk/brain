import { For, Show, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { OutsideEffect, Replan, ReplanStep, Task } from "@brain/contracts";
import { command, useAction } from "../data/api";
import { offline } from "../data/live";
import { t, tn } from "../i18n";
import { titleOf } from "../lib/format";
import { said } from "../lib/said";
import { GoalText } from "./GoalText";
import { Disclosure } from "./ui/Disclosure";
import { Failure } from "./ui/states";
import { Icon } from "./ui/Icon";
import { done } from "./ui/toast";

/**
 * A proposed change of a goal's plan (docs/model.md, "Steering a goal"): the directions it answers, what is done again, dropped, added and
 * kept, what was already done outside and is not undone, and the word that makes it or sets it aside.
 */

/** Whether a proposal changes no task: the direction is only given to the work, once allowed. */
const changesNothing = (replan: Replan): boolean => replan.redo.length + replan.drop.length + replan.add.length === 0;

const name = (step: Pick<ReplanStep, "title" | "stepId">): string => titleOf(step);

/** One group of the proposal under a heading with its sign: never green, which means checked. */
function Group(props: { title: string; icon: string; count: number; children: JSX.Element; testid: string }): JSX.Element {
  return (
    <Show when={props.count > 0}>
      <section aria-label={props.title} data-testid={props.testid}>
        <h3 class="mb-1.5 flex items-center gap-2 t-text font-semibold text-ink"><Icon name={props.icon} class="size-4 shrink-0 text-ink-3" />{props.title}<span class="t-meta font-normal tabular-nums text-ink-3">{props.count}</span></h3>
        {props.children}
      </section>
    </Show>
  );
}

/** One thing a step did outside Brain, said as a sentence: the tool it used and on what, or the pull request it opened. */
function Outside(props: { step: string; effect: OutsideEffect }): JSX.Element {
  const call = () => ("tool" in props.effect ? props.effect : undefined);
  const pull = () => ("pull" in props.effect ? props.effect.pull : undefined);
  const more = () => ("more" in props.effect ? props.effect.more : undefined);
  return (
    <li class="page-start t-meta text-ink-2 [overflow-wrap:anywhere]">
      <bdi class="font-semibold text-ink">{props.step}</bdi>{" · "}
      <Show when={call()}>
        {(one) => (
          <>
            {t("replan.effect.used")} <code dir="ltr">{one().tool}</code> <q><bdi>{one().on}</bdi></q>
            <Show when={one().times > 1}> ({tn("replan.effect.times", one().times)})</Show>
            <Show when={one().unsure}> ({t("replan.effect.unsure")})</Show>
          </>
        )}
      </Show>
      <Show when={pull()}>{(url) => <>{t("replan.effect.pull")} <a class="link" href={url()} target="_blank" rel="noreferrer noopener" dir="ltr">{url()}</a></>}</Show>
      <Show when={more()}>{(count) => tn("replan.effect.more", count())}</Show>
    </li>
  );
}

/** A task that is done again or dropped: why, and what changes of it. */
function Changed(props: { step: ReplanStep; named: (title: string) => string }): JSX.Element {
  const why = (): string => (props.step.why ? props.step.why : props.step.because ? t("replan.because", { title: props.named(props.step.because) }) : "");
  return (
    <li class="rounded-card bg-paper px-3 py-2">
      <p class="page-start t-text font-semibold text-ink [overflow-wrap:anywhere]" dir="auto">{name(props.step)}</p>
      <Show when={why()}><p class="page-start t-text text-ink-2" dir="auto">{why()}</p></Show>
      <Show when={props.step.to}><p class="t-meta text-ink-3">{t("replan.to", { from: props.step.agent ?? "", to: props.step.to ?? "" })}</p></Show>
      <Show when={props.step.goal}>{(goal) => <Disclosure class="mt-1" summary={t("replan.newWords")}><GoalText text={goal()} /></Disclosure>}</Show>
    </li>
  );
}

export function ReplanDecision(props: { workspaceId: string; record: Task; replan: Replan }): JSX.Element {
  const decide = useAction(async (discard: boolean) => {
    const proposal = props.record.needs?.kind === "confirm-plan" ? props.record.needs.proposal : undefined;
    await command("task.confirm", { workspaceId: props.workspaceId, taskId: props.record.id, ...(proposal ? { proposal } : {}), ...(discard ? { discard: true as const } : {}) });
    done(t(discard ? "toast.setAside" : "toast.changed"));
  });
  const replan = (): Replan => props.replan;
  /** A goal with no tasks has no plan: what is decided is only whether its work is given the direction. */
  const alone = (): boolean => props.record.subtasks.length === 0 && changesNothing(replan()) && replan().keep.length === 0;
  const directions = () => props.record.notes.filter((note) => replan().directions.includes(note.id));
  /** A step another builds on is named as its own line names it. */
  const named = (title: string): string => { const step = [...replan().redo, ...replan().drop].find((one) => one.title === title); return step ? name(step) : title; };
  /** A step that never started has nothing to do again: only its words or its agent change. */
  const again = (): ReplanStep[] => replan().redo.filter((step) => step.started);
  const reworded = (): ReplanStep[] => replan().redo.filter((step) => !step.started);
  const effects = (): Array<{ step: string; effect: OutsideEffect }> => [...replan().redo, ...replan().drop].flatMap((step) => step.effects.map((effect) => ({ step: name(step), effect })));
  const intro = (): string => t(alone() ? "replan.text.alone" : replan().reason === "stalled" ? "replan.text.stalled" : "replan.text.direction");
  const accept = (): string => t(alone() ? "replan.give" : replan().initial ? "replan.confirm.initial" : changesNothing(replan()) ? "replan.keepGoing" : "replan.confirm");
  return (
    <div class="flex flex-col gap-4" data-testid="replan">
      <p class="t-text text-ink-2">{intro()}</p>
      <Show when={directions().length > 0}>
        <ul class="flex flex-col gap-2">
          <For each={directions()}>
            {(note) => (
              <li class="rounded-card border border-accent bg-accent-soft px-3 py-2">
                <p class="flex items-center gap-1.5 t-meta font-semibold text-accent-text"><Icon name="lucide-navigation" class="size-3" /><bdi>{note.author}</bdi></p>
                <p class="whitespace-pre-wrap break-words t-text text-ink" dir="auto">{note.text}</p>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={replan().byToken}><p class="flex gap-2 t-text text-ink-2" data-testid="replan-token"><Icon name="lucide-key-round" class="mt-0.5 size-4 shrink-0 text-ink-3" />{t("replan.token")}</p></Show>
      <Show when={replan().summary}><p class="page-start t-text text-ink" dir="auto">{said(replan().summary)}</p></Show>
      <Show when={!alone()}>
        <Show when={!changesNothing(replan())} fallback={<p class="t-text text-ink-2">{t("replan.none")}</p>}>
          <Group title={t("replan.redo")} icon="lucide-rotate-ccw" count={again().length} testid="replan-redo"><ul class="flex flex-col gap-2"><For each={again()}>{(step) => <Changed step={step} named={named} />}</For></ul></Group>
          <Group title={t("replan.reword")} icon="lucide-pencil" count={reworded().length} testid="replan-reword"><ul class="flex flex-col gap-2"><For each={reworded()}>{(step) => <Changed step={step} named={named} />}</For></ul></Group>
          <Group title={t("replan.drop")} icon="lucide-circle-slash-2" count={replan().drop.length} testid="replan-drop"><ul class="flex flex-col gap-2"><For each={replan().drop}>{(step) => <Changed step={step} named={named} />}</For></ul></Group>
          <Group title={t("replan.add")} icon="lucide-plus" count={replan().add.length} testid="replan-add">
            <ul class="flex flex-col gap-2">
              <For each={replan().add}>
                {(task) => (
                  <li class="rounded-card border border-rule-2 px-3 py-2">
                    <p class="page-start t-text font-semibold text-ink [overflow-wrap:anywhere]" dir="auto">{task.title}</p>
                    <p class="t-meta text-ink-3"><bdi>{task.agent}</bdi><Show when={task.after.length > 0}> · {t("plan.after", { names: task.after.join(", ") })}</Show></p>
                    <div class="mt-2"><GoalText text={task.goal} /></div>
                  </li>
                )}
              </For>
            </ul>
          </Group>
        </Show>
        <Group title={t("replan.keep")} icon="lucide-circle-check" count={replan().keep.length} testid="replan-keep">
          <p class="t-text text-ink-2" dir="auto">{replan().keep.map(name).join(", ")}</p>
        </Group>
        <Show when={replan().moved.length > 0}><ul class="list-disc ps-5 t-meta text-ink-3"><For each={replan().moved}>{(line) => <li><bdi>{said(line)}</bdi></li>}</For></ul></Show>
        <Show when={replan().redo.length + replan().drop.length > 0}>
          <section aria-label={t("replan.effects")} class="rounded-card border border-rule-2 px-3 py-2" data-testid="replan-effects">
            <h3 class="flex items-center gap-2 t-text font-semibold text-ink"><Icon name="lucide-lock" class="size-4 shrink-0 text-ink-3" />{t("replan.effects")}</h3>
            <Show when={effects().length > 0} fallback={<p class="t-text text-ink-2">{t("replan.effects.none")}</p>}>
              <ul class="mt-1 flex flex-col gap-1.5"><For each={effects()}>{(one) => <Outside step={one.step} effect={one.effect} />}</For></ul>
              <p class="mt-1 t-meta text-ink-3">{tn("replan.effects.note", effects().length)}</p>
            </Show>
          </section>
        </Show>
      </Show>
      <Failure error={decide.error()} />
      <div class="flex flex-wrap gap-2">
        <Button variant="solid" theme="blue" size="md" loading={decide.busy()} disabled={offline()} onClick={() => void decide.run(false)}>{accept()}</Button>
        <Button variant="outline" size="md" disabled={offline() || decide.busy()} onClick={() => void decide.run(true)}>{t(alone() ? "replan.setAside" : "replan.discard")}</Button>
      </div>
    </div>
  );
}
