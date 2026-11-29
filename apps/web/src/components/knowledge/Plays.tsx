import { createSignal, For, Show, untrack, type JSX } from "solid-js";
import { useNavigate, useSearchParams } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import { LIMIT_DEFAULTS } from "@brain/contracts/limits";
import type { FileEntry, PlayFile, Workspace } from "@brain/contracts";
import { usePlace } from "../../data/session";
import { human, t } from "../../i18n";
import { paths } from "../../lib/files";
import { isSlug, slugify } from "../../lib/model";
import { webhookWords, words } from "../../lib/schedule";
import { PlayForm } from "../forms";
import { Disclosure } from "../ui/Disclosure";
import { Icon } from "../ui/Icon";
import { Things, ThingPane, type Creation, type Thing } from "../things/Things";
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

/** A Play as a page: when it runs, what it asks for, and its steps in order. */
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
      <section aria-labelledby="play-steps">
        <h3 id="play-steps" class="mb-2 t-head text-ink">{t("play.steps")}</h3>
        <ol class="flex flex-col gap-2">
          <For each={props.play.step}>
            {(step, index) => (
              <li class="flex gap-3 rounded-card border border-rule px-3 py-2.5">
                <span class="grid size-6 shrink-0 place-items-center rounded-full bg-wash t-meta font-semibold text-ink-2">{index() + 1}</span>
                <div class="min-w-0 flex-1">
                  <p class="flex flex-wrap items-center gap-x-3 gap-y-0.5 t-text text-ink">
                    <code class="t-code code-ltr font-medium">{step.agent}</code>
                    <Show when={step.review_by}>{(by) => <span class="t-meta text-ink-3">{t("play.step.tag.review", { agent: by() })}</span>}</Show>
                    <Show when={step.approve}><span class="t-meta text-ink-3">{t("play.step.tag.approve")}</span></Show>
                    <Show when={step.when}><span class="t-meta text-ink-3">{t("play.step.tag.when")}</span></Show>
                    <Show when={step.for_each}><span class="t-meta text-ink-3">{t("play.step.tag.forEach")}</span></Show>
                    <Show when={step.candidates !== undefined}><span class="t-meta text-ink-3">{t("play.step.tag.candidates")}</span></Show>
                  </p>
                  <Show when={step.goal}>{(goal) => <Disclosure summary={<span>{t("plays.step.asked")}</span>}><p class="t-text whitespace-pre-wrap text-ink-2" dir="auto">{goal()}</p></Disclosure>}</Show>
                </div>
              </li>
            )}
          </For>
        </ol>
      </section>
    </div>
  );
}

function Play(props: { name: string; isNew: boolean; workspace: Workspace; files: readonly FileEntry[]; back: string }): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const [search] = useSearchParams<{ title?: string }>();
  const readOnly = (): boolean => !place.can("admin");
  const play = () => props.workspace.snapshot.plays[props.name];
  const [editing, setEditing] = createSignal(props.isNew);
  const [raw, setRaw] = createSignal(false);
  const files = (): readonly FileEntry[] => props.files.filter((file) => file.path === paths.play(props.name));
  const initial = (): PlayFile => play() ?? newPlay(search.title || props.name, Object.keys(props.workspace.snapshot.agents)[0] ?? "");
  const saved = (): void => { setEditing(false); if (props.isNew) navigate(`${props.back}/${props.name}`, { replace: true }); };
  const title = (): string => { const known = play(); return known ? titleOf(known) : search.title || props.name; };
  return (
    <ThingPane title={title()} files={files()} source={play()?.source ?? ""} isNew={props.isNew} readOnly={readOnly()} back={props.back} packNote={editing()}
      description={play() ? human(play()?.translations, ["description"], play()?.description ?? "") : undefined}
      actions={<>
        <Show when={!editing() && place.can("member") && play()}><Button variant="solid" theme="blue" size="md" iconLeft="lucide-play" route={`${place.to()}?play=${props.name}`}>{t("plays.start")}</Button></Show>
        <Show when={!readOnly() && !editing()}><Button variant="outline" size="md" iconLeft="lucide-pencil" onClick={() => setEditing(true)}>{t("action.edit")}</Button></Show>
        <Show when={editing() && !props.isNew}><ModeSwitch raw={raw()} onChange={setRaw} /><Button variant="ghost" size="md" onClick={() => { setRaw(false); setEditing(false); }}>{t("action.done")}</Button></Show>
      </>}>
      <Show when={editing()} fallback={<Show when={play()}>{(known) => <Reading play={known()} zone={props.workspace.snapshot.timezone} />}</Show>}>
        <Show when={!raw()} fallback={<FileEditor files={files()} readOnly={readOnly()} />}>
          <Show when={props.workspace.commit} keyed><PlayForm name={props.name} initial={untrack(initial)} isNew={untrack(() => props.isNew)} snapshot={props.workspace.snapshot} readOnly={readOnly()} onSaved={saved} /></Show>
        </Show>
      </Show>
    </ThingPane>
  );
}

/** Plays: the named recipes of the workspace, read as pages, started from here and edited behind Edit. */
export function Plays(props: { name: string; workspace: Workspace; files: readonly FileEntry[]; href: (name?: string) => string }): JSX.Element {
  const place = usePlace();
  const items = (): Thing[] => Object.entries(props.workspace.snapshot.plays).map(([name, play]) => ({
    name, title: titleOf(play), source: play.source, text: human(play.translations, ["description"], play.description),
    lead: play.trigger ? <><Icon name="lucide-calendar-clock" class="size-3.5" />{startedBy(play, props.workspace.snapshot.timezone)}</> : undefined,
  }));
  return (
    <Things kind="plays" items={items()} name={props.name} href={props.href} creation={place.can("admin") ? creation : undefined}>
      {(name, isNew) => <Play name={name} isNew={isNew} workspace={props.workspace} files={props.files} back={props.href()} />}
    </Things>
  );
}
