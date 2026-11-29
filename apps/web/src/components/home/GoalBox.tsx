import { createEffect, createSignal, on, For, Show, type JSX } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { Button, Switch, TextInput } from "@talelk/newui-atoms";
import type { CommandRequest, InputSpec, JsonValue, PlayFile } from "@brain/contracts";
import { command, useAction } from "../../data/api";
import { usePlace } from "../../data/session";
import { human, t } from "../../i18n";
import { Failure } from "../ui/states";
import { offline } from "../../data/live";
import { keepDraft, readDraft } from "../../lib/draft";
import { Icon } from "../ui/Icon";

type Plays = Readonly<Record<string, PlayFile>>;

/** A typed value as the Play input it is for: text stays text, a number becomes a number, a list or an object is read as JSON. */
function inputValue(spec: InputSpec, text: string): JsonValue {
  if (spec.type === "string") return text;
  if (spec.type === "number" || spec.type === "integer") return Number(text);
  if (spec.type === "boolean") return text === "true";
  return JSON.parse(text) as JsonValue;
}

/**
 * The goal box: type what you want done and start it. A chosen Play turns the box into that Play's inputs; a Play with one text input
 * uses the big field for it, so starting "Fix an issue" is still just typing the issue.
 */
export function GoalBox(props: { plays: Plays; play?: string | undefined; onClear: () => void; autofocus?: boolean }): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const [goal, setTyped] = createSignal(readDraft(place.id()));
  const setGoal = (text: string): void => { setTyped(text); keepDraft(place.id(), text); };
  const [values, setValues] = createSignal<Record<string, string>>({});
  let form: HTMLFormElement | undefined;
  /** Puts the cursor where the person types next, once the box shows what it was asked to. */
  const focus = (): void => void requestAnimationFrame(() => form?.querySelector<HTMLElement>("textarea, input")?.focus());
  /** A goal typed for one workspace is not carried into another. */
  createEffect(on(place.id, (id) => { setTyped(readDraft(id)); setValues({}); start.clear(); }, { defer: true }));
  createEffect(on(() => props.play, () => { setValues({}); start.clear(); }, { defer: true }));
  createEffect(() => { if (props.autofocus || props.play) focus(); });

  const chosen = (): PlayFile | undefined => (props.play ? props.plays[props.play] : undefined);
  const inputs = (): Array<[string, InputSpec]> => Object.entries(chosen()?.inputs ?? {});
  const inputText = (name: string, spec: InputSpec): string => human(chosen()?.translations, ["inputs", name, "description"], spec.description);
  /** The one text input the big field stands for, if the Play has exactly one. */
  const main = (): string | undefined => { const all = inputs(); return all.length === 1 && all[0]?.[1].type === "string" ? all[0][0] : undefined; };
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
    const { taskId } = await command("task.create", name ? { workspaceId: place.id(), play: name, inputs: playInputs as CommandRequest<"task.create">["inputs"] } : { workspaceId: place.id(), goal: goal().trim() });
    setGoal("");
    navigate(place.to(`/tasks/${taskId}`));
  });
  const submit = (): void => { if (ready() && !offline()) void start.run(); };

  return (
    <div>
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
            aria-label={main() ?? t("goal.label")} placeholder={main() ? inputText(inputs()[0]?.[0] ?? "", inputs()[0]?.[1] as InputSpec) || t("goal.play.placeholder", { name: main() ?? "" }) : t("goal.placeholder")}
            onInput={(event) => setGoal(event.currentTarget.value)}
            onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submit(); } }} />
        </Show>
        <div class="mt-2 flex items-center justify-between gap-3">
          <p class="t-meta text-ink-3">{chosen() ? t("goal.hint.play") : t("goal.hint")}</p>
          <Button type="submit" variant="solid" theme="blue" size="lg" loading={start.busy()} disabled={offline() || !ready()}>{t("goal.start")}</Button>
        </div>
      </form>
      <Failure error={start.error()} class="mt-3" />
    </div>
  );
}
