import { createEffect, createSignal, on, For, Show, untrack, type JSX } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { Button, Switch, TextInput } from "@talelk/newui-atoms";
import type { CommandRequest, InputSpec, JsonValue, PlayFile, SnapshotManifest } from "@brain/contracts";
import { SET_UP_AGENT, SET_UP_INPUT, SET_UP_PLAY } from "@brain/contracts/setup";
import { command, useAction } from "../../data/api";
import { usePlace } from "../../data/session";
import { human, t } from "../../i18n";
import { Failure } from "../ui/states";
import { offline } from "../../data/live";
import { keepDraft, readDraft } from "../../lib/draft";
import { Icon } from "../ui/Icon";
import { TabButtons } from "@talelk/newui-molecules";
import { playFor } from "../../lib/home";
import { Disclosure } from "../ui/Disclosure";
import { connected } from "./FirstRun";
import { isolate } from "../../lib/format";

type Plays = Readonly<Record<string, PlayFile>>;

/** A typed value as the Play input it is for: text stays text, a number becomes a number, a list or an object is read as JSON. */
function inputValue(spec: InputSpec, text: string): JsonValue {
  if (spec.type === "string") return text;
  if (spec.type === "number" || spec.type === "integer") return Number(text);
  if (spec.type === "boolean") return text === "true";
  return JSON.parse(text) as JsonValue;
}

/** The first line of a request, cut to a title's length. */
const lineOf = (text: string): string => { const line = text.split("\n")[0]?.trim() || text.trim(); return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line; };

/** Whether a workspace can be set up in plain words: it has the Play and the agent that do it. */
export const canSetUp = (snapshot: Pick<SnapshotManifest, "plays" | "agents">): boolean => snapshot.plays[SET_UP_PLAY]?.step.some((step) => step.agent === SET_UP_AGENT) === true && snapshot.agents[SET_UP_AGENT] !== undefined;

/** What the box starts: some work, or a change of how the workspace works. */
type Mode = "work" | "setup";

/**
 * The goal box: type what you want done and start it. A chosen Play turns the box into that Play's inputs; a Play with one text input
 * uses the big field for it, so starting "Fix an issue" is still just typing the issue. An admin switches it to change how the workspace
 * works, which starts a set-up; while a goal is typed, a Play that already does it is offered.
 */
export function GoalBox(props: {
  plays: Plays; play?: string | undefined; onClear: () => void; autofocus?: boolean;
  /** The box may start a set-up: for an admin of a workspace that has it. */
  setup?: boolean;
  /** The box starts set-up, and nothing else when `only` is set; then `initial` is what it says at first, and no draft is kept. */
  startSetup?: boolean; only?: boolean; initial?: string;
  onPick?: (play: string) => void;
}): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const [goal, setTyped] = createSignal(untrack(() => (props.only ? (props.initial ?? "") : readDraft(place.id()))));
  const setGoal = (text: string): void => { setTyped(text); if (!props.only) keepDraft(place.id(), text); };
  const [values, setValues] = createSignal<Record<string, string>>({});
  const [switched, setSwitched] = createSignal<Mode>();
  /** `?play=set-up` is the switch too. */
  const mode = (): Mode => (props.setup && (props.only || (switched() ?? (props.startSetup || props.play === SET_UP_PLAY ? "setup" : "work")) === "setup") ? "setup" : "work");
  const setup = (): boolean => mode() === "setup";
  let form: HTMLFormElement | undefined;
  /** Puts the cursor where the person types next, once the box shows what it was asked to. */
  const focus = (): void => void requestAnimationFrame(() => form?.querySelector<HTMLElement>("textarea, input")?.focus());
  /** A goal typed for one workspace is not carried into another. */
  createEffect(on(place.id, (id) => { setTyped(readDraft(id)); setValues({}); setSwitched(undefined); start.clear(); }, { defer: true }));
  createEffect(on(() => props.play, () => { setValues({}); start.clear(); }, { defer: true }));
  createEffect(() => { if (props.autofocus || props.play) focus(); });

  const chosen = (): PlayFile | undefined => (!setup() && props.play && props.play !== SET_UP_PLAY ? props.plays[props.play] : undefined);
  const inputs = (): Array<[string, InputSpec]> => Object.entries(chosen()?.inputs ?? {});
  const inputText = (name: string, spec: InputSpec): string => human(chosen()?.translations, ["inputs", name, "description"], spec.description);
  /** The one text input the big field stands for, if the Play has exactly one. */
  const main = (): string | undefined => { const all = inputs(); return all.length === 1 && all[0]?.[1].type === "string" ? all[0][0] : undefined; };
  /** A Play that does what is being typed, said in the page's language. */
  const offered = (): { name: string; title: string } | undefined => {
    if (setup() || chosen() || !props.onPick) return undefined;
    const said = Object.entries(props.plays).flatMap(([name, play]) => {
      const words = { name, title: human(play.translations, ["title"], play.title), description: human(play.translations, ["description"], play.description) };
      return [words, { name, title: play.title, description: play.description }];
    });
    const found = playFor(goal(), said);
    return found ? { name: found, title: said.find((play) => play.name === found)?.title ?? found } : undefined;
  };
  const ready = (): boolean => {
    if (!chosen()) return goal().trim() !== "";
    if (main()) return goal().trim() !== "" || !inputs()[0]?.[1].required;
    return inputs().every(([name, spec]) => !spec.required || (values()[name] ?? "").trim() !== "" || spec.type === "boolean");
  };
  const start = useAction(async () => {
    const name = chosen() ? props.play : undefined;
    const single = main();
    const playInputs: Record<string, JsonValue> = {};
    if (name && single) playInputs[single] = goal().trim();
    else if (name) for (const [input, spec] of inputs()) { const text = (values()[input] ?? "").trim(); if (text !== "" || spec.type === "boolean") playInputs[input] = inputValue(spec, text); }
    const request = goal().trim();
    const { taskId } = await command("task.create", setup() ? { workspaceId: place.id(), play: SET_UP_PLAY, title: lineOf(request), goal: request, inputs: { [SET_UP_INPUT]: request } }
      : name ? { workspaceId: place.id(), play: name, inputs: playInputs as CommandRequest<"task.create">["inputs"] } : { workspaceId: place.id(), goal: request });
    setGoal("");
    navigate(place.to(`/tasks/${taskId}`));
  });
  const submit = (): void => { if (ready() && !offline()) void start.run(); };

  return (
    <div class="flex flex-col gap-2">
      <Show when={props.setup && !props.only}>
        {/* On a narrow screen the two ways are halves of one control, their words over two lines where needed: neither is cut off. */}
        <TabButtons wrap class="goal-mode justify-start self-start" label={t("goal.mode")} value={mode()} onValueChange={(value) => { setSwitched(value as Mode); if (props.play) props.onClear(); start.clear(); focus(); }}
          options={[{ value: "work", label: t("goal.mode.work") }, { value: "setup", label: t("goal.mode.setup") }]} />
      </Show>
      <form ref={form} class="goal-box px-4 pb-4 pt-4 sm:px-6 sm:pt-5" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <Show when={chosen()}>
          {(file) => (
            <div class="mb-3 flex items-start gap-3" data-testid="chosen-play">
              <div class="min-w-0 flex-1">
                <p class="t-text font-semibold text-ink" dir="auto">{human(file().translations, ["title"], file().title)}</p>
                <p class="t-text text-ink-2" dir="auto">{human(file().translations, ["description"], file().description)}</p>
              </div>
              <button type="button" class="grid size-9 shrink-0 place-items-center rounded-full text-ink-3 hover:bg-wash hover:text-ink" aria-label={t("goal.play.clear")} onClick={() => props.onClear()}><Icon name="lucide-x" /></button>
            </div>
          )}
        </Show>
        <Show when={!chosen() || main()} fallback={
          <div class="flex flex-col gap-3 pb-2">
            <For each={inputs()}>
              {([name, spec]) => (
                <Show when={spec.type === "boolean"} fallback={
                  <TextInput size="md" label={name} description={inputText(name, spec) || (spec.type === "array" || spec.type === "object" ? t("goal.input.json") : undefined)} required={spec.required} type={spec.type === "number" || spec.type === "integer" ? "number" : "text"}
                    value={values()[name] ?? ""} onInput={(event) => setValues({ ...values(), [name]: event.currentTarget.value })} />
                }>
                  <Switch label={name} description={inputText(name, spec)} checked={values()[name] === "true"} onCheckedChange={(on) => setValues({ ...values(), [name]: String(on) })} />
                </Show>
              )}
            </For>
            <Show when={inputs().length === 0}><p class="t-text text-ink-2">{t("goal.play.noInputs")}</p></Show>
          </div>
        }>
          <textarea class="t-read block w-full bg-transparent text-ink" rows={3} dir={goal() === "" ? undefined : "auto"} value={goal()}
            aria-label={main() ?? t(setup() ? "goal.setup.label" : "goal.label")} placeholder={main() ? inputText(inputs()[0]?.[0] ?? "", inputs()[0]?.[1] as InputSpec) || t("goal.play.placeholder", { name: main() ?? "" }) : t(setup() ? "goal.setup.placeholder" : "goal.placeholder")}
            onInput={(event) => setGoal(event.currentTarget.value)}
            onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submit(); } }} />
        </Show>
        <Show when={offered()}>
          {(play) => (
            <p class="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 t-text text-ink-2" role="status" data-testid="play-offer">
              <Icon name="lucide-play" class="size-3.5 shrink-0 text-accent-text rtl:rotate-180" />
              <span>{t("goal.playFor", { title: isolate(play().title) })}</span>
              <button type="button" class="link min-h-6 font-medium" onClick={() => props.onPick?.(play().name)}>{t("goal.playFor.use")}</button>
            </p>
          )}
        </Show>
        <div class="mt-2 flex items-center justify-between gap-3">
          <p class="t-meta text-ink-3">{t(setup() ? "goal.setup.hint" : chosen() ? "goal.hint.play" : "goal.hint")}</p>
          <Button type="submit" variant="solid" theme="blue" size="lg" class="shrink-0" loading={start.busy()} disabled={offline() || !ready()}>{t(setup() ? "goal.setup.start" : "goal.start")}</Button>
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
            <GoalBox plays={workspace().snapshot.plays} onClear={() => undefined} setup only />
          </Disclosure>
        </Show>
      )}
    </Show>
  );
}
