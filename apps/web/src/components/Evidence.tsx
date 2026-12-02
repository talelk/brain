import { createMemo, createSignal, For, Match, Show, Switch, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { Attempt, AttemptEvent, Task, ToolCall } from "@brain/contracts";
import { artifactUrl, useQuery } from "../data/api";
import { usePlace } from "../data/session";
import { t, tn } from "../i18n";
import { dateTime, show } from "../lib/format";
import { resultFiles } from "../lib/progress";
import { ArtifactDiff } from "./Diff";
import { tableOf, viewOf, type View } from "../lib/toolview";
import { Code, Grid, Keyed } from "./bits";
import { Failure, Loading } from "./ui/states";
import { Outputs } from "./Outputs";
import { Disclosure } from "./ui/Disclosure";
import { GivenRuns } from "./Given";

const OUTCOME_TONE: Record<ToolCall["outcome"], string> = { succeeded: "text-ink-2", failed: "text-bad", rejected: "text-bad", held: "text-needs-text", pending: "text-ink-3" };

/** For a call that was unknown: who found out, whether it happened, and what they said of it. */
const settled = (call: ToolCall): string | undefined => {
  const found = call.reconciled;
  if (!found) return undefined;
  // Only a repeat that succeeded settles a call, so a repeat has no words for the other end.
  const who = t(found.by === "repeat" ? "reconciled.repeat.yes" : `reconciled.${found.by}.${found.happened ? "yes" : "no"}`, { name: found.name ?? "" });
  return found.happened && found.findings ? `${who}: ${found.findings}` : who;
};
/** A call's output as shown: how it was settled is said in words above it, not repeated as data. */
const outputOf = (call: ToolCall): ToolCall["output"] => {
  const output = call.output;
  if (output === null || typeof output !== "object" || Array.isArray(output) || !("reconciled" in output)) return output;
  const { reconciled: _said, ...rest } = output as { readonly [key: string]: NonNullable<ToolCall["output"]> };
  return Object.keys(rest).length === 0 ? null : rest;
};
/** How a call ended, as one word: unknown, answered from the record, settled as done or not, else its outcome. */
const outcomeOf = (call: ToolCall): { readonly label: string; readonly tone: string } => {
  if (call.unknown) return { label: t("outcome.unknown"), tone: OUTCOME_TONE.held };
  if (call.replayed) return { label: t("outcome.replayed"), tone: "text-ink-3" };
  if (call.reusedFrom !== undefined) return { label: t("outcome.reused"), tone: "text-ink-3" };
  if (call.mocked) return { label: t(call.outcome === "succeeded" ? "outcome.mocked" : "outcome.unrecorded"), tone: "text-ink-3" };
  if (call.reconciled) return call.reconciled.happened ? { label: t("outcome.happened"), tone: "text-ink-2" } : { label: t("outcome.notHappened"), tone: "text-ink-2" };
  return { label: t(`outcome.${call.outcome}`), tone: OUTCOME_TONE[call.outcome] };
};

/** A value inside a card: short text stays inline, a list of objects is a table, a long or multi-line text or anything else nested is a block. */
function Value(props: { value: unknown }): JSX.Element {
  const text = (): string => (typeof props.value === "string" ? props.value : props.value === null || props.value === undefined ? "" : typeof props.value === "object" ? JSON.stringify(props.value, null, 2) : String(props.value));
  const grid = () => { const view = Array.isArray(props.value) ? tableOf(props.value) : null; return view?.kind === "table" ? view : null; };
  return (
    <Show when={grid()} fallback={
      <Show when={text().length > 120 || text().includes("\n") || typeof props.value === "object"} fallback={<span class="break-words">{text()}</span>}>
        <pre class="t-code code-ltr max-h-60 overflow-auto whitespace-pre-wrap rounded-control bg-wash px-2.5 py-2 text-ink" tabindex="0">{text()}</pre>
      </Show>}>
      {(view) => <Grid header={view().header} rows={view().rows} />}
    </Show>
  );
}

function Fields(props: { fields: readonly (readonly [string, unknown])[] }): JSX.Element {
  return (
    <dl class="grid grid-cols-[minmax(6rem,max-content)_1fr] gap-x-4 gap-y-1.5 rounded-card border border-rule px-3.5 py-3 t-text">
      <For each={props.fields}>{([key, value]) => <><dt class="font-medium text-ink-3 code-ltr">{key}</dt><dd class="min-w-0 text-ink"><Value value={value} /></dd></>}</For>
    </dl>
  );
}

/** A tool's output as a person wants to read it: a failure called out, an object as a card, a list as a table; the raw text stays one click away. */
function Output(props: { text: string }): JSX.Element {
  const [raw, setRaw] = createSignal(false);
  const view = createMemo(() => viewOf(props.text));
  return (
    <div class="flex flex-col gap-2">
      <Show when={!raw()} fallback={<Code text={props.text} />}>
        <Switch fallback={<Code text={props.text} />}>
          <Match when={view().kind === "error" ? (view() as Extract<View, { kind: "error" }>) : null}>
            {(v) => <div class="flex flex-col gap-2"><p class="rounded-card bg-bad-soft px-3.5 py-2.5 t-text font-medium text-bad">{v().message}</p><Show when={v().rest.length > 0}><Fields fields={v().rest} /></Show></div>}
          </Match>
          <Match when={view().kind === "fields" ? (view() as Extract<View, { kind: "fields" }>) : null}>{(v) => <Fields fields={v().fields} />}</Match>
          <Match when={view().kind === "table" ? (view() as Extract<View, { kind: "table" }>) : null}>{(v) => <Grid header={v().header} rows={v().rows} />}</Match>
        </Switch>
      </Show>
      <Show when={view().kind !== "text"}><button type="button" class="self-start t-meta text-ink-3 underline-offset-2 hover:text-ink hover:underline" aria-pressed={raw()} onClick={() => setRaw(!raw())}>{raw() ? t("evidence.formatted") : t("evidence.raw")}</button></Show>
    </div>
  );
}

/** A call as one line, its input and output under it once opened: a long record builds the cards of the calls a person looks at, not all. */
export function Call(props: { name: string; meta: string; outcome: string; tone: string; note?: string | undefined; input: string; output: string | null }): JSX.Element {
  const [seen, setSeen] = createSignal(false);
  return (
    <Disclosure class="border-b border-rule py-2 last:border-b-0" onOpen={() => setSeen(true)}
      summary={<><code class="t-code code-ltr shrink-0 font-medium text-ink">{props.name}</code><span class="min-w-0 truncate font-normal text-ink-3 max-sm:hidden">{props.meta}</span><span class={`ms-auto whitespace-nowrap ps-2 ${props.tone}`}>{props.outcome}</span></>}>
      <Show when={seen()}>
        <div class="flex flex-col gap-2 pb-1">
          <Show when={props.note}><p class="t-text font-medium text-ink-2" data-testid="call-settled">{props.note}</p></Show>
          <div><p class="mb-1 t-meta text-ink-3">{t("evidence.input")}</p><Output text={props.input} /></div>
          <Show when={props.output !== null}><div><p class="mb-1 t-meta text-ink-3">{t("evidence.output")}</p><Output text={props.output ?? ""} /></div></Show>
        </div>
      </Show>
    </Disclosure>
  );
}

/** What the engine's own tools did during one run: read, search, edit, shell. Loaded when the person opens it. */
function Activity(props: { attempt: Attempt }): JSX.Element {
  const place = usePlace();
  const events = useQuery("task.events", () => ({ workspaceId: place.id(), taskId: props.attempt.taskId, attemptId: props.attempt.id, limit: 1000 }));
  const calls = createMemo(() => {
    const all = events.data()?.events ?? [];
    const results = new Map(all.flatMap((event) => (event.kind === "native.result" ? [[event.callId, event] as const] : [])));
    return all.flatMap((event: AttemptEvent) => (event.kind === "native.call" ? [{ call: event, result: results.get(event.callId) }] : []));
  });
  return (
    <Show when={events.data()} fallback={<Show when={events.error()} fallback={<Loading />}><Failure error={events.error()} /></Show>}>
      <Show when={calls().length > 0} fallback={<p class="t-meta text-ink-3">{t("evidence.native.none")}</p>}>
        <For each={calls()}>
          {(entry) => <Call name={entry.call.name} meta={show(entry.call.input).replace(/\s+/gu, " ").slice(0, 80)} tone={entry.result ? (entry.result.ok ? "text-ink-2" : "text-bad") : "text-ink-3"}
            outcome={entry.result ? (entry.result.ok ? t("outcome.succeeded") : t("outcome.failed")) : t("outcome.pending")} input={show(entry.call.input)} output={entry.result ? entry.result.output : null} />}
        </For>
      </Show>
    </Show>
  );
}

/** How many calls and runs are listed before the person asks for the rest: a long task has thousands. */
const CALLS_SHOWN = 40;
const ACTIVITY_SHOWN = 10;

const Heading = (props: { children: JSX.Element }): JSX.Element => <h4 class="mb-1 t-meta font-semibold text-ink-3">{props.children}</h4>;

/** What a record holds of what was done: every tool call with its input and output, what the agents' own tools did, the files kept and the diff. */
export function Evidence(props: { task: Task; /** The files are shown elsewhere on the same page. */ withoutFiles?: boolean }): JSX.Element {
  const [opened, setOpened] = createSignal<readonly string[]>([]);
  const [calls, setCalls] = createSignal(CALLS_SHOWN);
  const [activity, setActivity] = createSignal(ACTIVITY_SHOWN);
  const runs = (): Attempt[] => props.task.attempts.filter((attempt) => attempt.kind === "work" || attempt.kind === "plan");
  /** The runs of a long record that are not listed, which came before those that are. */
  const unlisted = (): number => Object.values(props.task.omitted?.runsOf ?? {}).reduce((sum, of) => sum + of.work, 0);
  const files = () => resultFiles(props.task);
  // A proposed change of the workspace's own files is no change of a project: it is read with the approval that decides it.
  const patch = () => props.task.artifacts.filter((artifact) => artifact.kind === "patch" && artifact.name !== "workspace-fix.patch").at(-1);
  const empty = (): boolean => props.task.toolCalls.length === 0 && runs().length === 0 && files().length === 0 && !patch() && props.task.attempts.every((attempt) => attempt.context === undefined);
  return (
    <Show when={!empty()} fallback={<p class="t-meta text-ink-3">{t("evidence.none")}</p>}>
      <div class="flex flex-col gap-5">
        <Show when={files().length > 0 && !props.withoutFiles}>
          <div>
            <Heading>{t("evidence.files")}</Heading>
            <Outputs files={files().map((file) => ({ name: file.name, bytes: file.bytes, url: artifactUrl(file.digest) }))} />
          </div>
        </Show>
        <Show when={files().length === 0 && !patch() && props.task.attempts.some((attempt) => attempt.kind === "work" && attempt.state === "succeeded")}>
          <p class="t-meta text-ink-3">{t("evidence.nothingKept")}</p>
        </Show>
        <Show when={patch()}>
          {(artifact) => <div><Heading>{t("evidence.diff")}</Heading><ArtifactDiff digest={artifact().digest} /></div>}
        </Show>
        <Show when={props.task.toolCalls.length > 0}>
          <div>
            <Heading>{tn("evidence.calls", props.task.toolCalls.length + (props.task.omitted?.toolCalls ?? 0))}</Heading>
            <Keyed each={props.task.toolCalls.slice(0, calls())} by={(call) => call.id}>
              {(call) => <Call name={call().tool} meta={`${t(`effect.${call().effect}`)}, ${dateTime(call().at)}`} outcome={outcomeOf(call()).label} tone={outcomeOf(call()).tone} note={call().reusedFrom === undefined ? settled(call()) : t("evidence.reusedFrom", { time: dateTime(call().reusedFrom as number) })} input={show(call().input)} output={outputOf(call()) === null ? null : show(outputOf(call()))} />}
            </Keyed>
            <Show when={props.task.toolCalls.length > calls()}><Button variant="ghost" size="sm" class="mt-1" onClick={() => setCalls(calls() + CALLS_SHOWN * 5)}>{t("evidence.more", { n: props.task.toolCalls.length - calls() })}</Button></Show>
          </div>
        </Show>
        <Show when={runs().length > 0}>
          <div>
            <Heading>{t("evidence.native")}</Heading>
            <Show when={runs().length > activity()}><Button variant="ghost" size="sm" class="mb-1" onClick={() => setActivity(runs().length)}>{t("evidence.earlier", { n: runs().length - activity() })}</Button></Show>
            <Keyed each={runs().slice(-activity())} by={(attempt) => attempt.id}>
              {(attempt) => (
                <Disclosure class="border-b border-rule py-2 last:border-b-0" open={attempt().state === "running"} onOpen={() => setOpened([...opened(), attempt().id])} summary={<span class="font-normal text-ink">{t("evidence.native.run", { n: unlisted() + runs().findIndex((run) => run.id === attempt().id) + 1, agent: attempt().agent })}</span>}>
                  <Show when={opened().includes(attempt().id)}><Activity attempt={attempt()} /></Show>
                </Disclosure>
              )}
            </Keyed>
          </div>
        </Show>
        <GivenRuns attempts={props.task.attempts} />
      </div>
    </Show>
  );
}
