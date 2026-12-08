import { createMemo, Show, type Accessor, type JSX } from "solid-js";
import { t } from "../i18n";
import { finished, GROUPED_FROM, segmentOf, type Segment, type Step } from "../lib/progress";
import { Disclosure } from "./ui/Disclosure";
import { scaled, Windowed } from "./work/Windowed";

/** Where the steps of a goal stand, in the words of the bar, in the order a person reads them: what needs them first, what is finished last. */
const SEGMENTS: readonly Segment[] = ["needs", "failed", "stopped", "working", "waiting", "verified", "done"];
export const segmentCounts = (steps: readonly Pick<Step, "state">[], only: readonly Segment[] = SEGMENTS): { readonly segment: Segment; readonly words: string }[] =>
  only.flatMap((segment) => { const n = steps.filter((step) => segmentOf(step.state) === segment).length; return n > 0 ? [{ segment, words: t(`goal.segment.${segment}`, { n }) }] : []; });
export const segmentWords = (steps: readonly Pick<Step, "state">[], only?: readonly Segment[]): string => segmentCounts(steps, only).map((one) => one.words).join(", ");

/**
 * The steps of a goal as a list (docs/architecture.md, "Long lists"): a short goal lists them as they run; one of GROUPED_FROM steps or more lists
 * what is not finished first, and what is finished as one group named by how it ended (194 checked), closed until it is asked for. Every list is
 * windowed, drawing what is on screen, so that two hundred steps stay a few hundred elements. `children` draws one step as an `li` of `class`.
 */
export function StepGroups(props: { steps: readonly Step[]; label: string; class: string; /** The height of a step before it is drawn. */ estimate: number; children: (step: Accessor<Step>) => JSX.Element }): JSX.Element {
  const grouped = createMemo(() => props.steps.length >= GROUPED_FROM && props.steps.some(finished));
  const now = createMemo(() => (grouped() ? props.steps.filter((step) => !finished(step)) : props.steps));
  const past = createMemo(() => (grouped() ? props.steps.filter(finished) : []));
  const list = (steps: readonly Step[], label: string): JSX.Element => (
    <Windowed items={steps} key={(step) => step.task.id} height={() => scaled(props.estimate)} label={label} class={props.class} measure>{props.children}</Windowed>
  );
  return (
    <>
      <Show when={now().length > 0}>{list(now(), props.label)}</Show>
      <Show when={past().length > 0}>
        <Disclosure lazy open={now().length === 0} summary={<span class="font-medium text-ink" data-testid="steps-finished">{segmentWords(past(), ["verified", "done"])}</span>}>
          {list(past(), segmentWords(past(), ["verified", "done"]))}
        </Disclosure>
      </Show>
    </>
  );
}
