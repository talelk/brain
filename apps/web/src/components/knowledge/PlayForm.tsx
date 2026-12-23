import { createSignal, For, Show, untrack, type JSX } from "solid-js";
import { createStore, unwrap } from "solid-js/store";
import { Button, Switch, Textarea, TextInput } from "@talelk/newui-atoms";
import { Select } from "@talelk/newui-molecules";
import type { PlayFile, Snapshot, StepSpec, VerifySpec } from "@brain/contracts";
import { LIMIT_DEFAULTS } from "@brain/contracts/limits";
import { t } from "../../i18n";
import { paths, playToml } from "../../lib/files";
import { slugify } from "../../lib/model";
import { Choice, ListField, NumberField, PickMany } from "../fields";
import { OutcomeFields, type OutcomeDraft } from "../Outcome";
import { linesOf } from "../../lib/lines";
import { VerifyRows } from "../VerifyRows";
import { ScheduleEditor } from "../Schedule";
import { Disclosure } from "../ui/Disclosure";
import { Group, InputRows, Problems, SaveBar, fromRows, names, problemsOf, strip, toRows, useChanged, useWrite } from "../forms";

const blankStep = (agent: string): StepSpec => ({ id: "", agent, goal: "", after: [], requires: [], max_rounds: LIMIT_DEFAULTS.max_rounds, approve: false });

/** A Play: its title, inputs, steps and what starts it. */
export function PlayForm(props: { name: string; initial: PlayFile; isNew: boolean; snapshot: Snapshot; readOnly: boolean; /** The step whose checks and rounds are shown open and brought into view. */ focus?: string | undefined; onSaved: () => void }): JSX.Element {
  const [play, setPlay] = createStore<PlayFile>(structuredClone(strip(props.initial)));
  const [inputs, setInputs] = createSignal(toRows(props.initial.inputs));
  const [trigger, setTrigger] = createSignal<"none" | "schedule" | "webhook">(props.initial.trigger?.schedule ? "schedule" : props.initial.trigger?.webhook ? "webhook" : "none");
  const [when, setWhen] = createSignal(props.initial.trigger?.schedule ?? props.initial.trigger?.webhook ?? "");
  const [paused, setPaused] = createSignal(props.initial.trigger?.paused === true);
  const agents = (): { label: string; value: string }[] => names(props.snapshot.agents);
  const [outcome, setOutcome] = createSignal<OutcomeDraft>({ acceptance: props.initial.outcome?.acceptance ?? [], constraints: props.initial.outcome?.constraints ?? [], deliverables: props.initial.outcome?.deliverables ?? [] });
  /** What done means as the file holds it: left out when nothing is written. */
  const written = (): PlayFile["outcome"] => {
    const lists = { acceptance: linesOf(outcome().acceptance), constraints: linesOf(outcome().constraints), deliverables: linesOf(outcome().deliverables) };
    return Object.values(lists).some((list) => list.length > 0) ? lists : undefined;
  };
  const file = (): PlayFile => ({ ...unwrap(play), outcome: written(), inputs: fromRows(inputs()), trigger: trigger() === "none" ? undefined : trigger() === "schedule" ? { schedule: when(), ...(paused() ? { paused: true } : {}) } : { webhook: when() } });
  const form = useChanged(() => JSON.stringify([play, inputs(), outcome(), trigger(), when(), paused()]));
  const write = useWrite(() => { form.saved(); props.onSaved(); });
  const save = (): void => void write.run([{ path: paths.play(props.name), content: playToml(file()) }], `${props.isNew ? "Add" : "Change"} the Play ${props.name}`);
  const step = (index: number, patch: Partial<StepSpec>): void => setPlay("step", index, patch);
  /** A step's id is made from its agent (`developer`, then `developer-2`) until the person names it. A step already saved keeps its id: other steps and goals refer to it. */
  const saved = new Set(props.isNew ? [] : props.initial.step.map((one) => one.id));
  const [named, setNamed] = createSignal<ReadonlySet<string>>(new Set());
  const [renaming, setRenaming] = createSignal<ReadonlySet<number>>(new Set());
  const unique = (base: string, index: number): string => {
    const used = new Set(unwrap(play).step.filter((_, at) => at !== index).map((other) => other.id));
    let id = base;
    for (let n = 2; used.has(id); n += 1) id = `${base}-${n}`;
    return id;
  };
  const inferred = (index: number): boolean => { const id = (play.step[index] as StepSpec).id; return id === "" || (!saved.has(id) && !named().has(id)); };
  /** Gives the step the id its agent suggests, and the steps that wait for it follow the new id. */
  const infer = (index: number, agent: string | undefined): void => {
    const before = (play.step[index] as StepSpec).id;
    const id = unique(slugify(agent ?? "") || "step", index);
    setPlay("step", index, { agent, id });
    if (before !== "" && before !== id) setPlay("step", (_, at) => at !== index, "after", (list) => list.map((one) => (one === before ? id : one)));
  };
  const rename = (index: number, id: string): void => {
    const before = (play.step[index] as StepSpec).id;
    setNamed(new Set([...named(), id]));
    setPlay("step", index, { id });
    setPlay("step", (_, at) => at !== index, "after", (list) => list.map((one) => (one === before ? id : one)));
  };
  const move = (index: number, by: number): void => { const steps = [...unwrap(play).step]; const [moved] = steps.splice(index, 1); if (moved) { steps.splice(index + by, 0, moved); setPlay("step", steps); } };
  return (
    <form onSubmit={(event) => { event.preventDefault(); save(); }}>
      <Group title={t("play.what")}>
        <Problems items={problemsOf(write, paths.play(props.name))} />
        <TextInput size="md" label={t("field.title")} value={play.title} onInput={(event) => setPlay("title", event.currentTarget.value)} required maxlength={200} disabled={props.readOnly} />
        <Textarea size="md" label={t("field.description")} rows={2} value={play.description} onInput={(event) => setPlay("description", event.currentTarget.value)} disabled={props.readOnly} />
      </Group>
      <Group title={t("play.steps")} text={t("play.steps.text")}>
        <ol class="chain chain-plain">
          <For each={play.step.map((_, index) => index)}>
            {(index) => {
              const current = (): StepSpec => play.step[index] as StepSpec;
              const earlier = (): string[] => play.step.slice(0, index).map((other) => other.id).filter((id) => id !== "");
              return (
                <li class="chain-item">
                  <span class="chain-link" aria-hidden="true">{index + 1}</span>
                  <div class="min-w-0 pb-5 ps-2">
                    <div class="flex flex-wrap items-end gap-3">
                      <div class="w-48"><Select size="md" label={t("play.step.agent", { n: index + 1 })} options={agents()} value={current().agent ?? null} onValueChange={(value) => { if (inferred(index)) infer(index, value ?? undefined); else step(index, { agent: value ?? undefined }); }} disabled={props.readOnly} /></div>
                      <Show when={renaming().has(index) && !saved.has(current().id)} fallback={
                        <p class="pb-2 t-text text-ink-2" data-testid="step-id">{t("play.step.idAuto")} <code class="t-code code-ltr text-ink">{current().id}</code>
                          <Show when={!props.readOnly && !saved.has(current().id)}> <button type="button" class="link" onClick={() => setRenaming(new Set([...renaming(), index]))}>{t("play.step.rename")}</button></Show>
                        </p>
                      }>
                        <div class="w-40"><TextInput size="md" label={t("play.step.id", { n: index + 1 })} class="t-code" value={current().id} onInput={(event) => rename(index, event.currentTarget.value)} required /></div>
                      </Show>
                      <Show when={!props.readOnly}>
                        <div class="ms-auto flex">
                          <Button variant="ghost" size="md" icon="lucide-arrow-up" aria-label={t("plan.earlier")} disabled={index === 0} onClick={() => move(index, -1)} />
                          <Button variant="ghost" size="md" icon="lucide-arrow-down" aria-label={t("plan.later")} disabled={index === play.step.length - 1} onClick={() => move(index, 1)} />
                          <Button variant="ghost" size="md" icon="lucide-trash-2" aria-label={t("action.remove")} disabled={play.step.length === 1} onClick={() => setPlay("step", play.step.filter((_, at) => at !== index))} />
                        </div>
                      </Show>
                    </div>
                    <div class="mt-3"><Textarea size="md" label={t("play.step.goal")} description={index === 0 ? t("play.step.goal.help") : undefined} rows={3} value={current().goal ?? ""} onInput={(event) => step(index, { goal: event.currentTarget.value })} disabled={props.readOnly} /></div>
                    <Show when={earlier().length > 0}>
                      <div class="mt-3"><PickMany label={t("play.step.after")} options={earlier().map((id) => ({ value: id, label: id }))} value={current().after} onChange={(after) => step(index, { after })} disabled={props.readOnly} /></div>
                    </Show>
                    <div ref={(element) => { if (untrack(() => props.focus === current().id)) requestAnimationFrame(() => element.scrollIntoView({ block: "center" })); }}>
                    <Disclosure class="mt-3" open={untrack(() => props.focus === current().id)} summary={<span>{t("play.step.more")}{[current().verify?.length ? t("play.step.tag.verify") : undefined, current().review_by && t("play.step.tag.review", { agent: current().review_by ?? "" }), current().approve && t("play.step.tag.approve"), current().when && t("play.step.tag.when"), current().for_each && t("play.step.tag.forEach"), current().candidates !== undefined && t("play.step.tag.candidates")].filter(Boolean).map((tag) => ` (${tag})`).join("")}</span>}>
                      <VerifyRows value={current().verify ?? []} onChange={(verify: VerifySpec[]) => step(index, { verify: verify.length > 0 ? verify : undefined })} snapshot={props.snapshot} disabled={props.readOnly} />
                      <div class="grid gap-4 pt-1 sm:grid-cols-2">
                        <Select size="md" label={t("play.step.reviewBy")} description={t(current().verify?.length ? "play.step.reviewBy.verified.help" : "play.step.reviewBy.help")} options={[{ label: t(current().verify?.length ? "play.step.reviewBy.verified" : "play.step.reviewBy.default"), value: "" }, ...agents().filter((agent) => agent.value !== current().agent)]} value={current().review_by ?? ""} onValueChange={(value) => step(index, { review_by: value || undefined })} disabled={props.readOnly} />
                        <NumberField label={t("play.step.maxRounds")} min={1} max={10} step={1} value={current().max_rounds} onChange={(value) => step(index, { max_rounds: value ?? LIMIT_DEFAULTS.max_rounds })} disabled={props.readOnly} />
                        <NumberField label={t("play.step.sample")} description={t("play.step.sample.help")} min={0} max={100} step={5} value={current().sample} onChange={(value) => step(index, { sample: value === undefined || value >= 100 ? undefined : value })} disabled={props.readOnly || current().approve || current().candidates !== undefined || Boolean(current().judge)} />
                        <NumberField label={t("play.step.targetScore")} description={t("play.step.targetScore.help")} min={0} max={1} step={0.05} value={current().target_score} onChange={(value) => step(index, { target_score: value })} disabled={props.readOnly} />
                        <TextInput size="md" label={t("play.step.when")} description={t("play.step.when.help")} class="t-code" value={current().when ?? ""} onInput={(event) => step(index, { when: event.currentTarget.value || undefined })} disabled={props.readOnly} />
                        <TextInput size="md" label={t("play.step.forEach")} description={t("play.step.forEach.help")} class="t-code" value={current().for_each ?? ""} onInput={(event) => step(index, { for_each: event.currentTarget.value || undefined })} disabled={props.readOnly} />
                        <ListField label={t("play.step.candidates")} description={t("play.step.candidates.help")} value={Array.isArray(current().candidates) ? (current().candidates as string[]) : current().candidates !== undefined ? [String(current().candidates)] : []}
                          onChange={(value) => step(index, { candidates: value.length === 0 ? undefined : value.length === 1 && /^\d+$/u.test(value[0] ?? "") ? Number(value[0]) : value })} disabled={props.readOnly} />
                        <TextInput size="md" label={t("play.step.judge")} description={t("play.step.judge.help")} value={current().judge ?? ""} onInput={(event) => step(index, { judge: event.currentTarget.value || undefined })} disabled={props.readOnly} />
                        <div class="self-end"><Switch label={t("play.step.approve")} description={t("play.step.approve.help")} checked={current().approve} onCheckedChange={(approve) => step(index, { approve })} disabled={props.readOnly} /></div>
                      </div>
                    </Disclosure>
                    </div>
                  </div>
                </li>
              );
            }}
          </For>
        </ol>
        <Show when={!props.readOnly}><div><Button variant="ghost" size="md" iconLeft="lucide-plus" onClick={() => { const agent = agents()[0]?.value ?? ""; setPlay("step", [...play.step, { ...blankStep(agent), id: unique(slugify(agent) || "step", play.step.length), after: play.step.at(-1)?.id ? [play.step.at(-1)?.id ?? ""] : [] }]); }}>{t("play.step.add")}</Button></div></Show>
      </Group>
      <Group title={t("outcome.title")} text={t("play.outcome.text")}>
        <Disclosure open={props.initial.outcome !== undefined} summary={t("play.outcome.open")}><OutcomeFields value={outcome()} onChange={setOutcome} disabled={props.readOnly} /></Disclosure>
      </Group>
      <Group title={t("play.inputs")} text={t("play.inputs.text")}>
        <InputRows label={t("play.inputs")} rows={inputs()} onChange={setInputs} readOnly={props.readOnly} />
      </Group>
      <Group title={t("play.trigger")} text={t("play.trigger.text")}>
        <Choice label={t("play.trigger")} value={trigger()} onChange={setTrigger} disabled={props.readOnly} options={[{ value: "none", label: t("play.trigger.none"), help: t("play.trigger.none.help") }, { value: "schedule", label: t("play.trigger.schedule"), help: t("play.trigger.schedule.help") }, { value: "webhook", label: t("play.trigger.webhook"), help: t("play.trigger.webhook.help") }]} />
        <Show when={trigger() === "schedule"}>
          <ScheduleEditor timezone={props.snapshot.timezone} value={when()} onChange={setWhen} disabled={props.readOnly} />
          <Switch label={t("schedule.pause")} description={t("schedule.pause.help")} checked={paused()} onCheckedChange={setPaused} disabled={props.readOnly} />
        </Show>
        <Show when={trigger() === "webhook"}>
          <div class="max-w-sm"><TextInput size="md" class="t-code" label={t("play.trigger.event")} placeholder="github.issues.opened" value={when()} onInput={(event) => setWhen(event.currentTarget.value)} required disabled={props.readOnly} /></div>
        </Show>
      </Group>
      <Show when={!props.readOnly}><SaveBar write={write} onSave={save} shown={[paths.play(props.name)]} disabled={!(props.isNew || form.changed())} /></Show>
    </form>
  );
}
