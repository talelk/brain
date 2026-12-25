import { createEffect, createMemo, createSignal, on, Show, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { Attempt, AttemptEvent, Task, ToolCall } from "@brain/contracts";
import { artifactUrl, query, useAction, useQuery } from "../data/api";
import { usePlace } from "../data/session";
import { t, tn } from "../i18n";
import { dateTime, show } from "../lib/format";
import { resultFiles } from "@brain/contracts/came";
import { ArtifactDiff } from "./Diff";
import { Keyed } from "../lib/keyed";
import { Failure, Loading } from "./ui/states";
import { Outputs } from "./Outputs";
import { Disclosure } from "./ui/Disclosure";
import { GivenRuns } from "./Given";
import { Call, OUTCOME_TONE } from "./Call";
import { Entries } from "./Entries";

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
  return { label: t(`outcome.${call.outcome}`), tone: OUTCOME_TONE[call.outcome] ?? "text-ink-3" };
};

/** How many of the engine's calls of one run are listed before the person asks for earlier ones: a run may hold a thousand. */
const NATIVE_SHOWN = 100;

/** What the engine's own tools did during one run: read, search, edit, shell. Loaded when the person opens it. */
function Activity(props: { attempt: Attempt }): JSX.Element {
  const place = usePlace();
  const events = useQuery("task.events", () => ({ workspaceId: place.id(), taskId: props.attempt.taskId, attemptId: props.attempt.id, limit: 1000 }));
  const calls = createMemo(() => (events.data()?.events ?? []).filter((event: AttemptEvent) => event.kind === "native.call" || event.kind === "native.result"));
  const [limit, setLimit] = createSignal(NATIVE_SHOWN);
  const starts = createMemo(() => calls().filter((event) => event.kind === "native.call"));
  /** The newest `limit` calls, with their answers. */
  const shown = createMemo(() => { const from = starts().at(-limit())?.seq; return from === undefined ? calls() : calls().filter((event) => event.seq >= from); });
  return (
    <Show when={events.data()} fallback={<Show when={events.error()} fallback={<Loading />}><Failure error={events.error()} /></Show>}>
      <Show when={calls().length > 0} fallback={<p class="t-meta text-ink-3">{t("evidence.native.none")}</p>}>
        <Show when={starts().length > limit()}><Button variant="ghost" size="sm" class="mb-1" data-more onClick={() => setLimit(limit() + NATIVE_SHOWN)}>{t("evidence.more", { n: starts().length - limit() })}</Button></Show>
        <Entries attempt={props.attempt.id} events={shown()} draft={undefined} />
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
  /** The calls older than the newest the record lists, read a page at a time (`task.calls`), and the call the next page goes back from. */
  const [older, setOlder] = createSignal<{ readonly calls: readonly ToolCall[]; readonly next: string | null | undefined }>({ calls: [], next: undefined });
  const before = (): string | null | undefined => (older().next === undefined ? props.task.omitted?.callsBefore : older().next);
  const earlier = useAction(async () => {
    const from = before();
    if (!from) return;
    const page = await query("task.calls", { workspaceId: props.task.workspaceId, taskId: props.task.id, before: from, limit: 100 });
    setOlder({ calls: [...page.calls, ...older().calls], next: page.next });
    setCalls(calls() + page.calls.length);
  });
  /** Calls that were in the newest window and slid out of it while the goal ran: kept, so the polled record never leaves a gap between the window and the earlier calls. */
  const [slid, setSlid] = createSignal<readonly ToolCall[]>([]);
  let last: readonly ToolCall[] = props.task.toolCalls;
  createEffect(on(() => props.task.toolCalls, (now) => {
    const here = new Set(now.map((call) => call.id));
    const gone = last.filter((call) => !here.has(call.id) && call.unknown !== true);
    if (gone.length > 0) setSlid([...slid(), ...gone]);
    last = now;
  }, { defer: true }));
  // Another record on the same card starts from its own newest window.
  createEffect(on(() => props.task.id, () => { setOlder({ calls: [], next: undefined }); setSlid([]); last = props.task.toolCalls; }, { defer: true }));
  /** Every call held, once, oldest first: an old call whose outcome is unknown is in the record's window and in the pages before it. */
  const listed = createMemo((): readonly ToolCall[] => {
    const byId = new Map<string, ToolCall>();
    for (const call of [...older().calls, ...slid(), ...props.task.toolCalls]) byId.set(call.id, call);
    return [...byId.values()].sort((a, b) => a.at - b.at);
  });
  /** How many calls the record holds that are not on the page yet. */
  const unread = (): number => props.task.toolCalls.length + (props.task.omitted?.toolCalls ?? 0) - listed().length;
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
            <Show when={unread() > 0 && before()}><Button variant="ghost" size="sm" class="mb-1" data-more loading={earlier.busy()} onClick={() => void earlier.run()}>{t("evidence.earlierCalls", { n: unread() })}</Button></Show>
            <Failure error={earlier.error()} />
            <Keyed each={listed().slice(0, calls())} by={(call) => call.id}>
              {(call) => <Call name={call().tool} tool={call().tool} meta={`${t(`effect.${call().effect}`)}, ${dateTime(call().at)}`} outcome={outcomeOf(call()).label} tone={outcomeOf(call()).tone} note={call().reusedFrom === undefined ? settled(call()) : t("evidence.reusedFrom", { time: dateTime(call().reusedFrom as number) })} input={show(call().input)} output={outputOf(call()) === null ? null : show(outputOf(call()))} />}
            </Keyed>
            <Show when={listed().length > calls()}><Button variant="ghost" size="sm" class="mt-1" data-more onClick={() => setCalls(calls() + CALLS_SHOWN * 5)}>{t("evidence.more", { n: listed().length - calls() })}</Button></Show>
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
