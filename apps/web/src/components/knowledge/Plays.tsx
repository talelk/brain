import { createSignal, For, Show, untrack, type JSX } from "solid-js";
import { useNavigate, useSearchParams } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import { durationMs, LIMIT_DEFAULTS } from "@brain/contracts/limits";
import type { FileEntry, PlayFile, VerifySpec, WorkspaceBrief } from "@brain/contracts";
import { usePlace } from "../../data/session";
import { human, t } from "../../i18n";
import { amount, span } from "../../lib/amounts";
import { titleOf as stepTitle } from "../../lib/format";
import { paths } from "../../lib/files";
import { isSlug, slugify } from "../../lib/model";
import { webhookWords, words } from "../../lib/schedule";
import { PlayForm } from "./PlayForm";
import { SET_UP_PLAY } from "@brain/contracts/setup";
import { readPlayDraft } from "../../lib/draft";
import { Disclosure } from "../ui/Disclosure";
import { Icon } from "../ui/Icon";
import { Things, ThingPane, type Creation, type Thing } from "../things/Things";
import { OwnFiles } from "../things/OwnFiles";
import { FileEditor, ModeSwitch } from "../things/FileEditor";

const creation: Creation = { name: slugify, valid: isSlug, path: paths.play, rule: "workspace.new.name.slug" };
const newPlay = (title: string, agent: string): PlayFile => ({ title, description: "", inputs: {}, step: [{ id: slugify(agent) || "step", agent, goal: "", after: [], requires: [], max_rounds: LIMIT_DEFAULTS.max_rounds, approve: false }] });
const titleOf = (play: PlayFile): string => human(play.translations, ["title"], play.title);

/** What starts a Play, in words: a schedule, an event, or a person. */
function startedBy(play: PlayFile, zone: string): string {
  const trigger = play.trigger;
  const said = trigger?.schedule ? words(trigger.schedule, zone) : trigger?.webhook ? webhookWords(trigger.webhook) : t("plays.by.person");
  return trigger?.paused ? t("plays.paused", { when: said }) : said;
}

/** A list of the outcome or of a step's proof, under its small heading. */
const Listed = (props: { title: string; items: readonly (string | JSX.Element)[] }): JSX.Element => (
  <Show when={props.items.length > 0}>
    <div>
      <p class="mb-1 t-meta font-semibold text-ink-3">{props.title}</p>
      <ul class="flex list-disc flex-col gap-1 ps-5 t-text text-ink marker:text-ink-3"><For each={props.items}>{(item) => <li class="break-words">{item}</li>}</For></ul>
    </div>
  </Show>
);

/** One thing Brain proves of a step's work with code, in a sentence; commands, files and tools read left to right. */
function proofLine(entry: VerifySpec): JSX.Element {
  const code = (text: string): JSX.Element => <code class="t-code code-ltr" dir="ltr">{text}</code>;
  if (entry.file !== undefined) return <>{t("play.read.verify.file")} {code(entry.file)}</>;
  if (entry.command !== undefined) return <>{t("play.read.verify.command")} {code(entry.command)}<Show when={entry.project}>{(project) => <span class="text-ink-3"> ({project()})</span>}</Show></>;
  return <>{t("play.read.verify.tool")} {code(entry.tool ?? "")}<Show when={entry.expect}>{(expect) => <> {code(expect())}</>}</Show></>;
}

/** What a goal of the Play may use, in the interface's words. */
const budgetLines = (budget: NonNullable<PlayFile["budget"]>): string[] => Object.entries(budget).map(([name, value]) => {
  const limit = name.replace("goal_", "goal.") as `goal.${"spend_usd" | "tokens" | "active_time" | "elapsed_time"}`;
  const none = value === 0 || value === "0";
  return `${t(`goal.limit.${limit}`)}: ${none ? t("limits.noCap") : typeof value === "string" ? span(durationMs(value)) : amount(limit, value as number)}`;
});

/** The second level of a step as a page: what it is asked, and how it is run. */
function StepMore(props: { step: PlayFile["step"][number] }): JSX.Element {
  const step = () => props.step;
  const fact = (label: string, value: string | undefined): JSX.Element => <Show when={value}><dt class="text-ink-3">{label}</dt><dd class="min-w-0 break-words text-ink" dir="auto">{value}</dd></Show>;
  const candidates = (): string | undefined => { const value = step().candidates; return value === undefined ? undefined : Array.isArray(value) ? value.join(", ") : String(value); };
  return (
    <Disclosure>
      <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 t-meta">
        {fact(t("play.step.idAuto"), step().id)}
        {fact(t("play.step.maxRounds"), String(step().max_rounds))}
        {fact(t("play.step.targetScore"), step().target_score === undefined ? undefined : String(step().target_score))}
        {fact(t("play.step.sample"), step().sample === undefined ? undefined : String(step().sample))}
        {fact(t("play.step.when"), step().when)}
        {fact(t("play.step.forEach"), step().for_each)}
        {fact(t("play.step.candidates"), candidates())}
        {fact(t("play.step.judge"), step().judge)}
        {fact(t("play.read.requires"), step().requires.join(", ") || undefined)}
        {fact(t("play.read.outputs"), Object.keys(step().outputs ?? {}).join(", ") || undefined)}
      </dl>
    </Disclosure>
  );
}

/** A Play as a page: when it runs, what it asks for, what done means, and its steps in order with what proves each. */
function Reading(props: { play: PlayFile; zone: string }): JSX.Element {
  const inputs = () => Object.entries(props.play.inputs);
  return (
    <div class="flex flex-col gap-6">
      <p class="flex items-start gap-2 t-text text-ink-2"><Icon name={props.play.trigger ? "lucide-calendar-clock" : "lucide-hand"} class="mt-0.5 size-4 text-ink-3" />{startedBy(props.play, props.zone)}</p>
      <Show when={inputs().length > 0}>
        <section aria-labelledby="play-asks">
          <h3 id="play-asks" class="mb-2 t-head text-ink">{t("plays.asks")}</h3>
          <ul class="flex flex-col gap-1.5">
            <For each={inputs()}>
              {([name, spec]) => <li class="t-text text-ink-2"><code class="t-code code-ltr text-ink">{name}</code> <span dir="auto">{human(props.play.translations, ["inputs", name, "description"], spec.description)}</span><Show when={!spec.required}> <span class="text-ink-3">({t("plays.optional")})</span></Show></li>}
            </For>
          </ul>
        </section>
      </Show>
      <Show when={props.play.outcome}>
        {(outcome) => (
          <section aria-labelledby="play-outcome" class="flex flex-col gap-3" data-testid="play-outcome">
            <h3 id="play-outcome" class="t-head text-ink">{t("outcome.title")}</h3>
            <Listed title={t("outcome.acceptance")} items={(outcome().acceptance ?? []).map((line) => <bdi>{line}</bdi>)} />
            <Listed title={t("outcome.constraints")} items={(outcome().constraints ?? []).map((line) => <bdi>{line}</bdi>)} />
            <Listed title={t("outcome.deliverables")} items={(outcome().deliverables ?? []).map((line) => <code class="t-code code-ltr" dir="ltr">{line}</code>)} />
          </section>
        )}
      </Show>
      <section aria-labelledby="play-steps">
        <h3 id="play-steps" class="mb-2 t-head text-ink">{t("play.steps")}</h3>
        <ol class="flex flex-col gap-2">
          <For each={props.play.step}>
            {(step, index) => (
              <li class="flex gap-3 rounded-card border border-rule px-3 py-2.5">
                <span class="grid size-6 shrink-0 place-items-center rounded-full bg-wash t-meta font-semibold text-ink-2">{index() + 1}</span>
                <div class="flex min-w-0 flex-1 flex-col gap-1.5">
                  <p class="page-start t-text font-semibold text-ink [overflow-wrap:anywhere]" dir="auto">{stepTitle({ title: step.id, stepId: step.id })}</p>
                  <p class="flex flex-wrap items-center gap-x-3 gap-y-0.5 t-meta text-ink-2">
                    <code class="t-code code-ltr font-medium">{step.agent}</code>
                    <Show when={step.after.length > 0}><span class="text-ink-3">{t("play.read.after", { names: step.after.map((id) => stepTitle({ title: id, stepId: id })).join(", ") })}</span></Show>
                    <Show when={step.review_by}>{(by) => <span class="t-meta text-ink-3">{t("play.step.tag.review", { agent: by() })}</span>}</Show>
                    <Show when={step.approve}><span class="t-meta text-ink-3">{t("play.step.tag.approve")}</span></Show>
                    <Show when={step.when}><span class="t-meta text-ink-3">{t("play.step.tag.when")}</span></Show>
                    <Show when={step.for_each}><span class="t-meta text-ink-3">{t("play.step.tag.forEach")}</span></Show>
                    <Show when={step.candidates !== undefined}><span class="t-meta text-ink-3">{t("play.step.tag.candidates")}</span></Show>
                  </p>
                  <Show when={step.goal}>{(goal) => <Disclosure summary={<span>{t("plays.step.asked")}</span>}><p class="t-text whitespace-pre-wrap text-ink-2" dir="auto">{goal()}</p></Disclosure>}</Show>
                  <Listed title={t("play.read.verify")} items={(step.verify ?? []).map(proofLine)} />
                  <StepMore step={step} />
                </div>
              </li>
            )}
          </For>
        </ol>
      </section>
      <Show when={props.play.checkpoint || props.play.budget}>
        <Disclosure summary={t("play.read.limits")}>
          <Show when={props.play.checkpoint}>{(every) => <p class="t-text text-ink">{t("play.read.checkpoint")} <code class="t-code code-ltr" dir="ltr">{every()}</code></p>}</Show>
          <Show when={props.play.budget}>{(budget) => <Listed title={t("play.read.budget")} items={budgetLines(budget())} />}</Show>
        </Disclosure>
      </Show>
    </div>
  );
}

function Play(props: { name: string; isNew: boolean; workspace: WorkspaceBrief; files: readonly FileEntry[]; back: string }): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  /** `?edit=<step>` opens the form at that step, as where a step used up its rounds leads. */
  const [search] = useSearchParams<{ title?: string; edit?: string; from?: string }>();
  const readOnly = (): boolean => !place.can("admin");
  const play = () => props.workspace.snapshot.plays[props.name];
  const [editing, setEditing] = createSignal(untrack(() => props.isNew || (search.edit !== undefined && place.can("admin"))));
  const [raw, setRaw] = createSignal(false);
  const files = (): readonly FileEntry[] => props.files;
  const initial = (): PlayFile => play() ?? (search.from === "suggestion" ? readPlayDraft(place.id(), props.name) : undefined) ?? newPlay(search.title || props.name, Object.keys(props.workspace.snapshot.agents)[0] ?? "");
  /** A set-up is started from the goal box, switched to change how the workspace works, by an admin. */
  const startable = (): boolean => place.can(props.name === SET_UP_PLAY ? "admin" : "member");
  const saved = (): void => { setEditing(false); if (props.isNew) navigate(`${props.back}/${props.name}`, { replace: true }); };
  const title = (): string => { const known = play(); return known ? titleOf(known) : search.title || props.name; };
  return (
    <ThingPane title={title()} files={files()} source={play()?.source ?? ""} isNew={props.isNew} readOnly={readOnly()} back={props.back} packNote={editing()}
      description={play() ? human(play()?.translations, ["description"], play()?.description ?? "") : undefined}
      actions={<>
        <Show when={!editing() && startable() && play()}><Button variant="solid" theme="blue" size="md" iconLeft="lucide-play" route={`${place.to()}?play=${props.name}`}>{t("plays.start")}</Button></Show>
        <Show when={!readOnly() && !editing()}><Button variant="outline" size="md" iconLeft="lucide-pencil" onClick={() => setEditing(true)}>{t("action.edit")}</Button></Show>
        <Show when={editing() && !props.isNew}><ModeSwitch raw={raw()} onChange={setRaw} /><Button variant="ghost" size="md" onClick={() => { setRaw(false); setEditing(false); }}>{t("action.done")}</Button></Show>
      </>}>
      <Show when={editing()} fallback={<Show when={play()}>{(known) => <Reading play={known()} zone={props.workspace.snapshot.timezone} />}</Show>}>
        <Show when={!raw()} fallback={<FileEditor files={files()} readOnly={readOnly()} />}>
          <Show when={props.workspace.commit} keyed><PlayForm name={props.name} initial={untrack(initial)} isNew={untrack(() => props.isNew)} snapshot={props.workspace.snapshot} readOnly={readOnly()} focus={search.edit} onSaved={saved} /></Show>
        </Show>
      </Show>
    </ThingPane>
  );
}

/** Plays: the named recipes of the workspace, read as pages, started from here and edited behind Edit. */
export function Plays(props: { name: string; workspace: WorkspaceBrief; href: (name?: string) => string }): JSX.Element {
  const place = usePlace();
  const items = (): Thing[] => Object.entries(props.workspace.snapshot.plays).map(([name, play]) => ({
    name, title: titleOf(play), source: play.source, text: human(play.translations, ["description"], play.description),
    lead: play.trigger ? <><Icon name="lucide-calendar-clock" class="size-4" />{startedBy(play, props.workspace.snapshot.timezone)}</> : undefined,
  }));
  return (
    <Things kind="plays" items={items()} name={props.name} href={props.href} creation={place.can("admin") ? creation : undefined}>
      {(name, isNew) => <OwnFiles prefix={`plays/${name}.`}>{(files) => <Play name={name} isNew={isNew} workspace={props.workspace} files={files} back={props.href()} />}</OwnFiles>}
    </Things>
  );
}
