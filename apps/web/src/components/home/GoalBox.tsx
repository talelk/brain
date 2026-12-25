import { createEffect, createMemo, createSignal, on, onCleanup, onMount, For, Show, untrack, type JSX } from "solid-js";
import { A, useNavigate, useSearchParams } from "@solidjs/router";
import { Dynamic } from "solid-js/web";
import { Button, Switch, TextInput } from "@talelk/newui-atoms";
import type { CommandRequest, InputSpec, JsonValue, PlayFile } from "@brain/contracts";
import { ASK_INPUT, ASK_PLAY, SET_UP_PLAY } from "@brain/contracts/setup";
import { command, useAction } from "../../data/api";
import { usePlace } from "../../data/session";
import { human, t, type MessageKey } from "../../i18n";
import { Failure } from "../ui/states";
import { offline } from "../../data/live";
import { keepDraft, readDraft } from "../../lib/draft";
import { Icon } from "../ui/Icon";
import { TabButtons } from "@talelk/newui-molecules";
import type { Known, Mode, Understood } from "../../lib/intent";
import { words } from "../../lib/schedule";
import { ScheduleDialog } from "../Schedule";
import { lineOf, startSetUp } from "./setup";
import { Reply } from "../../interaction/answer";
import { card, Turns, type Draw } from "../../interaction/turns";
import { isolate } from "../../lib/format";
import type { Attachments } from "../Attach";

type Plays = Readonly<Record<string, PlayFile>>;

/** A typed value as the Play input it is for: text stays text, a number becomes a number, a list or an object is read as JSON. */
function inputValue(spec: InputSpec, text: string): JsonValue {
  if (spec.type === "string") return text;
  if (spec.type === "number" || spec.type === "integer") return Number(text);
  if (spec.type === "boolean") return text === "true";
  return JSON.parse(text) as JsonValue;
}

/**
 * The goal box: type what you want, see what Brain understood of it (docs/model.md, "The composer"), and start it. A chosen Play turns the box
 * into that Play's inputs; a Play with one text input uses the big field for it, so starting "Fix an issue" is still just typing the issue.
 * The card under the words says what they were taken for, why, and what the button does; the person may take them for another mode in one
 * click, and nothing starts before the button.
 */
export function GoalBox(props: {
  plays: Plays; play?: string | undefined; onClear: () => void; autofocus?: boolean;
  /** The box may start a set-up: for an admin of a workspace that has it. */
  setup?: boolean;
  /** The box starts as a change of the workspace, as `?setup` says. */
  startSetup?: boolean;
  onPick?: (play: string) => void;
  /** The box only changes how the workspace works (docs/model.md, "Setting up in plain words"): what should change, in words, and one button. */
  only?: "change";
  /** What the words start with. */
  initial?: string;
  /** Where the goal starts and what its projects allow: between the box and the thread under it. */
  chips?: JSX.Element;
}): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams<{ ask?: string }>();
  const [goal, setTyped] = createSignal(untrack(() => props.initial ?? (props.only ? "" : readDraft(place.id()))));
  const setGoal = (text: string): void => { setTyped(text); if (!props.only) keepDraft(place.id(), text); };
  /** The question that was put here and is answered below the box: kept in the address, so that a refresh draws the same answer from Brain's record. */
  const asked = (): string | undefined => (props.only || typeof search.ask !== "string" || search.ask === "" ? undefined : search.ask);
  /** A question that was put by a press now (not one read again from the address) takes the keyboard to its answer. */
  let justAsked = false;
  let answer: HTMLElement | undefined;
  createEffect(() => { if (asked() !== undefined && justAsked) { justAsked = false; requestAnimationFrame(() => { answer?.focus(); answer?.scrollIntoView({ block: "start" }); }); } });
  const [values, setValues] = createSignal<Record<string, string>>({});
  /** What the person took the words for, instead of what Brain did: until the box is emptied or the workspace changes. `?play=set-up` is the same choice. */
  const [pinned, setPinned] = createSignal<Mode | undefined>(untrack(() => (props.setup && (props.startSetup || props.play === SET_UP_PLAY) ? "change" : undefined)));
  const [scheduling, setScheduling] = createSignal(false);
  /** The documents handed to the goal (docs/model.md, "Documents on a goal"), and how far sending them has got. */
  /** The part that attaches documents is a chunk of its own, read as the box is shown: a drop or a paste that comes before it has arrived is the browser's own. */
  const [attach, setAttach] = createSignal<Attachments>();
  const [kit, setKit] = createSignal<typeof import("../Attach")>();
  // After the first paint and when the browser is idle (the box and the page's own parts come first); the chunk weighs about 9 KB of brotli on top of the figure of the page's budget.
  onMount(() => {
    const load = (): void => void import("../Attach").then((chunk) => { setAttach(chunk.createAttachments()); setKit(chunk); }, () => undefined);
    const idle = (globalThis as { requestIdleCallback?: (run: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
    const handle = idle ? idle(load, { timeout: 1500 }) : (setTimeout(load, 300) as unknown as number);
    onCleanup(() => { if (idle) (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(handle); else clearTimeout(handle); });
  });
  let form: HTMLFormElement | undefined;
  /** Puts the cursor where the person types next, once the box shows what it was asked to. */
  const focus = (): void => void requestAnimationFrame(() => form?.querySelector<HTMLElement>("textarea, input")?.focus());
  /** A goal typed for one workspace is not carried into another. */
  createEffect(on(place.id, (id) => { if (!props.only) setTyped(readDraft(id)); setValues({}); setPinned(undefined); attach()?.clear(); start.clear(); if (search.ask !== undefined) setSearch({ ask: undefined }, { replace: true, scroll: false }); }, { defer: true }));
  createEffect(on(() => props.play, () => { setValues({}); start.clear(); }, { defer: true }));
  createEffect(() => { if (props.autofocus || props.play) focus(); });
  createEffect(() => { const parts = kit(); const held = attach(); if (parts && held && form) onCleanup(parts.wire(form, held, () => attachable())); });

  const chosen = (): PlayFile | undefined => (props.play && props.play !== SET_UP_PLAY ? props.plays[props.play] : undefined);
  const inputs = (name = props.play): Array<[string, InputSpec]> => Object.entries((name ? props.plays[name] : undefined)?.inputs ?? {});
  const inputText = (name: string, spec: InputSpec): string => human(chosen()?.translations, ["inputs", name, "description"], spec.description);
  /** The one text input the big field stands for, if a Play has exactly one. */
  const mainOf = (name: string | undefined): string | undefined => { const all = inputs(name); return all.length === 1 && all[0]?.[1].type === "string" ? all[0][0] : undefined; };
  const main = (): string | undefined => mainOf(props.play);
  const titleOf = (name: string): string => { const file = props.plays[name]; return human(file?.translations, ["title"], file?.title ?? name); };

  /** What the words are taken for: the rules of lib/intent over the Plays in the languages of the page and in English. */
  const known = createMemo((): Known => ({
    plays: Object.entries(props.plays).flatMap(([name, play]) => [{ name, title: human(play.translations, ["title"], play.title), description: human(play.translations, ["description"], play.description) }, { name, title: play.title, description: play.description }]),
    admin: place.can("admin"), change: props.setup === true, ask: props.plays[ASK_PLAY] !== undefined,
  }));
  const carded = (): boolean => !props.only && !chosen() && props.onPick !== undefined;
  /** The rules come in a chunk of their own, read as the box is shown; a read that failed (offline) is made again as the words change, and the box is a plain goal box until then. */
  const [rules, setRules] = createSignal<typeof import("../../lib/intent")>();
  createEffect(() => { void goal(); if (carded() && !rules()) void import("../../lib/intent").then(setRules, () => undefined); });
  const read = createMemo((): Understood | undefined => (carded() && goal().trim() !== "" ? rules()?.understand(goal(), known()) : undefined));
  /** The modes offered: what the words could be, and what a person chose even before words. */
  const options = (): readonly Mode[] => read()?.options ?? ["goal", ...(props.setup ? ["change" as const] : []), ...(known().ask ? ["ask" as const] : [])];
  const mode = (): Mode => {
    if (props.only) return "change";
    if (chosen()) return "play";
    const wanted = pinned();
    return wanted !== undefined && options().includes(wanted) ? wanted : read()?.mode ?? "goal";
  };
  const setup = (): boolean => mode() === "change";
  /** The Play a `play` or `schedule` reading is of. */
  const found = (): string | undefined => read()?.play;
  /** A Play found that needs no more than the words (none or one text input) is started from the card; any other has its inputs opened. */
  const direct = (name: string | undefined): boolean => name !== undefined && (inputs(name).length === 0 || mainOf(name) !== undefined);
  createEffect(() => { if (goal().trim() === "") setPinned((was) => (was === "change" && (props.startSetup || props.play === SET_UP_PLAY) ? was : undefined)); });

  /** Documents go with a goal or a Play; a set-up, a question and a schedule take none. */
  const attachable = (): boolean => !props.only && (!!chosen() || mode() === "goal" || mode() === "play" || mode() === "ask");
  const ready = (): boolean => {
    if (attach()?.stops() !== undefined && attachable()) return false;
    if (!chosen()) return goal().trim() !== "";
    if (main()) return goal().trim() !== "" || !inputs()[0]?.[1].required;
    return inputs().every(([name, spec]) => !spec.required || (values()[name] ?? "").trim() !== "" || spec.type === "boolean");
  };
  const start = useAction(async () => {
    const request = goal().trim();
    const m = mode();
    const name = chosen() ? props.play : m === "play" ? found() : undefined;
    const single = mainOf(name);
    const playInputs: Record<string, JsonValue> = {};
    if (name && single) playInputs[single] = request;
    else if (name && chosen()) for (const [input, spec] of inputs(name)) { const text = (values()[input] ?? "").trim(); if (text !== "" || spec.type === "boolean") playInputs[input] = inputValue(spec, text); }
    // The documents are read (as base64) as it is sent; one that cannot be read stops the start and says which.
    const documents = attachable() ? await attach()?.request() : undefined;
    const withDocuments = documents ? { documents } : {};
    if (m === "ask") {
      // A question is answered where it was put: the goal that answers it is followed below the box, and the address names it.
      const { taskId: question } = await command("task.create", { workspaceId: place.id(), play: ASK_PLAY, goal: request, title: lineOf(request), inputs: { [ASK_INPUT]: request }, ...withDocuments });
      setGoal("");
      attach()?.clear();
      setPinned(undefined);
      justAsked = true;
      setSearch({ ask: question }, { replace: true, scroll: false });
      return;
    }
    const taskId = m === "change" ? await startSetUp(place.id(), request) : (await command("task.create", name ? { workspaceId: place.id(), play: name, inputs: playInputs as CommandRequest<"task.create">["inputs"], ...withDocuments } : { workspaceId: place.id(), goal: request, ...withDocuments })).taskId;
    setGoal("");
    attach()?.clear();
    setPinned(undefined);
    navigate(place.to(`/tasks/${taskId}`));
  });
  /** The button: a schedule opens its form, a Play that needs more opens its inputs, the rest start. */
  const submit = (): void => {
    if (!ready() || offline()) return;
    if (!chosen() && mode() === "schedule") setScheduling(true);
    else if (!chosen() && mode() === "play" && !direct(found())) props.onPick?.(found() as string);
    else void start.run();
  };
  const label = (): MessageKey => {
    if (chosen()) return "goal.start";
    const m = mode();
    return m === "change" ? "goal.setup.start" : m === "ask" ? "goal.start.ask" : m === "schedule" ? "goal.start.schedule" : m === "play" ? (direct(found()) ? "goal.start.play" : "goal.start.inputs") : "goal.start";
  };
  const timezone = (): string => place.brief.data()?.snapshot.timezone ?? "UTC";
  /** The one line of why, and the one of what the button does, for the card. */
  const why = (): string => {
    const r = read();
    if (!r) return t("goal.hint");
    const title = r.play ? isolate(titleOf(r.play)) : "";
    if (mode() !== r.mode) return t("goal.why.chosen");
    return t(`goal.why.${r.reason}` as MessageKey, { title, when: r.cron ? isolate(words(r.cron, timezone())) : "" });
  };
  const next = (): string | undefined => {
    const m = mode();
    if (!read()) return undefined;
    const name = found();
    if (m === "play" && name && !direct(name)) return t("goal.next.inputs", { inputs: inputs(name).filter(([, spec]) => spec.required).map(([input]) => input).join(", ") });
    return t(`goal.next.${m}` as MessageKey);
  };

  /** The turn is one card for good: the card reads the box's live values itself, so that a keystroke or a choice never remakes it (its live region, the focus on a mode button). */
  const understood = [card("understood", null)];
  /** What Brain understood of the words, as the part of its turn: what they were taken for and why, what the button does, and the choice of another reading in one click. */
  const modes = (): JSX.Element => (
    <Show when={options().length > 1}>
      <TabButtons wrap class="goal-mode justify-start self-start" label={t("goal.mode")} value={mode()} onValueChange={(value) => { setPinned(value as Mode); start.clear(); }}
        options={options().map((value) => ({ value, label: t(value === "change" ? "goal.setup.describe" : (`goal.is.${value}` as MessageKey)) }))} />
    </Show>
  );
  const draw: Draw = {
    part: () => (
      <section class="understood flex min-h-[15rem] flex-col gap-2 rounded-card border border-rule bg-wash px-4 py-2.5 sm:min-h-[8.5rem]" aria-labelledby="understood-title" data-testid="understood" data-mode={mode()}>
        <p id="understood-title" class="t-meta font-semibold text-ink-3">{t("goal.understood")}</p>
        <div role="status" class="flex flex-col gap-0.5" data-testid="understood-reading">
          <Show when={read()} fallback={<p class="t-text text-ink-2">{t("goal.hint")}</p>}>
            <p class="t-text text-ink" dir="auto"><span class="font-semibold">{t(mode() === "change" ? "goal.mode.setup" : (`goal.is.${mode()}` as MessageKey))}</span> · {why()}</p>
            <p class="t-meta text-ink-2" dir="auto">{next()}</p>
          </Show>
        </div>
        {modes()}
      </section>
    ),
    pause: () => null,
  };
  return (
    <div class="flex flex-col gap-4">
      <form ref={form} class="goal-box px-5 pb-4 pt-5 sm:px-7 sm:pt-6" classList={{ "drop-active": attach()?.dragging() === true && attachable() }} data-testid="goal-form" onSubmit={(event) => { event.preventDefault(); submit(); }}>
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
            aria-label={main() ?? t(props.only ? "goal.setup.label" : "goal.label")} placeholder={main() ? inputText(inputs()[0]?.[0] ?? "", inputs()[0]?.[1] as InputSpec) || t("goal.play.placeholder", { name: main() ?? "" }) : t(setup() ? "goal.setup.placeholder" : "goal.placeholder")}
            onInput={(event) => setGoal(event.currentTarget.value)}
            onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submit(); } }} />
        </Show>
        {/* The module is already read when `attach` is set, so this renders at once: a lazy component here would suspend the page and lose what was typed. */}
        {/* Its button's place is kept until then, so that the box does not grow under the reader. */}
        <Show when={kit()} fallback={<Show when={attachable()}><div class="mt-2 h-21 sm:h-10" /></Show>}>
          {(parts) => <Dynamic component={parts().GoalAttachments} attach={attach() as Attachments} attachable={attachable()} wordless={goal().trim() === "" && !chosen()} busy={start.busy()} onUseAsText={(text: string) => { setGoal(goal().trim() === "" ? text : `${goal().trimEnd()}\n\n${text}`); return true; }} />}
        </Show>
        <div class="mt-2 flex items-center justify-between gap-3">
          <p class="t-meta text-ink-3">{t(props.only ? "goal.setup.hint" : chosen() ? "goal.hint.play" : "goal.hint.keys")}</p>
          <Button type="submit" variant="solid" theme="blue" size="lg" class="shrink-0" loading={start.busy()} disabled={offline() || !ready()}>{t(label())}</Button>
        </div>
      </form>
      {props.chips}
      <Show when={carded()}>
        {/* What Brain understood is its turn in the thread under the box, a structured part drawn by the page's own card; it holds the room of its longest reading, so the thread does not move while typing. */}
        {/* Before there are words nothing was understood: only the choice stands there. */}
        <Show when={goal().trim() !== ""} fallback={modes()}>
          <Turns id={`composer:${place.id()}`} class="mt-2 flex flex-col gap-3" messages={understood} pauses={[]} draw={draw} testid="composer-turns" />
        </Show>
      </Show>
      <Failure error={start.error()} class="mt-3" />
      {/* Keyed: a second question is a new answer, never the first one left on the screen. */}
      <Show when={asked()} keyed>
        {(question) => (
          <section ref={answer} tabindex="-1" class="flex scroll-mt-4 flex-col gap-2 outline-none" aria-label={t("goal.is.ask")} data-testid="home-answer">
            <Reply id={question} onInvalid={() => setSearch({ ask: undefined }, { replace: true, scroll: false })} fallback={() => <A class="link t-text" href={place.to(`/tasks/${question}`)}>{t("inbox.openGoal")}</A>} />
            <div><Button type="button" variant="ghost" size="md" onClick={() => setSearch({ ask: undefined }, { replace: true, scroll: false })}>{t("action.close")}</Button></div>
          </section>
        )}
      </Show>
      <Show when={carded() && read()?.cron !== undefined && found() !== undefined && place.can("admin")}>
        <ScheduleDialog open={scheduling()} onOpenChange={setScheduling} workspaceId={place.id()} play={found() as string} cron={read()?.cron as string} />
      </Show>
    </div>
  );
}

