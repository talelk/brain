import { createMemo, createSignal, For, lazy, Show, Suspense, untrack, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { MemoryProposal, Role, Task, TaskNeed, TaskSummary } from "@brain/contracts";
import { command, useAction, useQuery } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { t } from "../i18n";
import { mayDecide, ofGoal, roleAtLeast } from "../lib/model";
import { Markdown } from "./Markdown";
import { askedText, needText } from "./bits";
import { Reply } from "../interaction/answer";
import type { Pause } from "../interaction/pauses";
import { card, Turns, type Draw } from "../interaction/turns";
import { ASK_INPUT, ASK_PLAY } from "@brain/contracts/setup";
import { Failure, Loading } from "./ui/states";
import { NeedsMark } from "./ui/StateWord";
import { done } from "./ui/toast";

/**
 * The forms of a decision (approve, answer, check, plan, checkpoint, failed sub-task) are a chunk of their own: a goal's page and the Inbox
 * ask for it as soon as a decision is drawn, and the frame, the title and the way to explain it are there at once.
 */
const Body = lazy(() => import("./DecisionBody"));
/** Resolves once the forms can be drawn at once, or cannot be had: a page that waits for it draws the decision and what stands below it together. */
export const formsReady = (): Promise<void> => Body.preload().then(() => undefined, () => undefined);

/** What a person is asked, in words, for Brain to explain: the question, the summary or the findings where the need has one, never only the kind. */
function explainable(need: TaskNeed): string {
  const detail = need.kind === "answer" ? need.question : need.kind === "checkpoint" ? need.summary : need.kind === "check" ? need.findings : "";
  const line = detail.trim().split("\n").find((one) => one.trim() !== "")?.trim() ?? "";
  return line === "" ? needText(need) : `${needText(need)}: ${line.length > 200 ? `${line.slice(0, 199).trimEnd()}…` : line}`;
}

/** The frame of one decision, in the orange that means it needs the person: ink for one who cannot take it. */
export function DecisionFrame(props: { title: string; mine: boolean; /** The task it is asked of. */ task?: string; /** Where it is asked, and the way there. */ where?: JSX.Element; children: JSX.Element }): JSX.Element {
  return (
    <section class={`enter bg-sheet p-4 sm:p-5 ${props.mine ? "confirm-card" : "rounded-card border border-rule"}`} aria-label={props.title} data-testid="decision" data-task={props.task} tabindex="-1">
      <div class="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p class={`inline-flex items-center gap-2 t-text font-semibold ${props.mine ? "text-needs-text" : "text-ink-2"}`}><Show when={props.mine}><NeedsMark /></Show>{props.title}</p>
        {props.where}
      </div>
      {props.children}
    </section>
  );
}

/**
 * A decision stands in a conversation (docs/architecture.md, "The interaction layer"): what waits for a person is a pause the chat library
 * draws as an interrupt it does not own, with the decision's own form in it, and a person may ask Brain to explain it, which adds a turn to
 * the conversation: a question of the Play ask about the goal, read only, answered below the decision. The library never decides anything: a
 * decision is made by a person's press on the form, which is a command of Brain with the role checks and the digest of what was shown.
 */
export function Decided(props: { id: string; pause: Pause; /** The goal the decision is asked in, and what is asked in words: a person may ask Brain to explain it. */ explain?: { readonly goal: string; readonly need: string } | undefined; children: JSX.Element }): JSX.Element {
  const place = usePlace();
  /** The goal that explains this decision, started by the press and by nothing else: drawing the turn again only follows it. */
  const [explained, setExplained] = createSignal<string>();
  const may = (): boolean => props.explain !== undefined && place.can("member") && place.brief.data()?.snapshot.plays[ASK_PLAY] !== undefined;
  const ask = useAction(async () => {
    const about = props.explain;
    if (!about) return;
    const need = about.need;
    const question = t("decision.explain.question", { need });
    // The same goal the conversation of a goal starts (the Play ask about this goal); written here so that the page does not share a module with the library's chunk.
    setExplained((await command("task.create", { workspaceId: place.id(), play: ASK_PLAY, goal: question, title: t("decision.explain.title", { need: need.length > 60 ? `${need.slice(0, 59).trimEnd()}…` : need }), inputs: { [ASK_INPUT]: question, about: about.goal } })).taskId);
  });
  const draw: Draw = {
    bare: true,
    pause: () => props.children,
    part: (data) => <Reply about={(data as { goal: string }).goal} id={(data as { id: string }).id} />,
  };
  /** The turn and the pause keep their identity while the record is read again: a new object per read would remake the form that is being typed in. */
  const messages = createMemo(() => { const id = explained(); const about = untrack(() => props.explain); return id && about ? [card("explain", { goal: about.goal, id })] : []; });
  const pauses = createMemo(() => [props.pause], undefined, { equals: (a, b) => a[0]?.id === b[0]?.id });
  return (
    <div class="flex flex-col gap-3" data-testid="decided">
      <Turns id={`decision:${props.id}`} pausesFirst messages={messages()} pauses={pauses()} draw={draw} />
      <Show when={may() && !explained()}>
        <div>
          <Button type="button" variant="ghost" size="md" iconLeft="lucide-message-circle" data-testid="explain" loading={ask.busy()} onClick={() => void ask.run()}>{t("decision.explain")}</Button>
          <Failure error={ask.error()} class="mt-2" />
        </div>
      </Show>
    </div>
  );
}

/**
 * The decision one task waits for, read from its record: the call to approve, the question, the plan, the result to judge. Nothing once it
 * waits for nothing.
 */
export function TaskDecision(props: { workspaceId: string; role: Role; task: Pick<TaskSummary, "id">; /** The task's record, when the page holds it already. */ record?: Task | undefined; onSelect: (taskId: string) => void; where?: JSX.Element }): JSX.Element {
  /** Everything a decision reads is in the summary, the call whose outcome is asked about included: never the calls of the whole tree. */
  const own = useQuery("task.get", () => (props.record ? undefined : { workspaceId: props.workspaceId, taskId: props.task.id, view: "summary" }));
  const record = { ...own, data: (): Task | undefined => props.record ?? own.data() };
  /** Names what is asked, so what a person typed for one need is not kept for the next. */
  const asked = (): string | undefined => { const read = record.data(); return read?.needs ? `${read.id}:${JSON.stringify(read.needs)}` : undefined; };
  return (
    <Show when={record.data()} fallback={<Show when={record.error()} fallback={<Loading />}><Failure error={record.error()} retry={record.refetch} /></Show>}>
      {(read) => (
        <Show when={asked()} keyed>
          {(key) => {
            const need = (): TaskNeed => read().needs as TaskNeed;
            return (
              <Decided id={props.task.id} pause={{ id: key, reason: need().kind, message: needText(need()) }} explain={{ goal: read().rootId, need: explainable(need()) }}>
                <DecisionFrame task={props.task.id} title={ofGoal(need(), read()) ? t("need.goal.title") : askedText(read(), read().approvals.find((entry) => { const waits = read().needs; return waits?.kind === "approval" && entry.id === waits.approvalId; }))} mine={mayDecide(props.role, need(), read())} where={props.where}>
                  <Suspense fallback={<Loading shape="lines" />}><Body workspaceId={props.workspaceId} role={props.role} record={read()} need={need()} onSelect={props.onSelect} /></Suspense>
                </DecisionFrame>
              </Decided>
            );
          }}
        </Show>
      )}
    </Show>
  );
}

/** A change an agent proposes to the memory, read as the text it will be, for an admin to accept or reject. */
export function MemoryDecision(props: { workspaceId: string; role: Role; proposal: MemoryProposal; /** The goal it was proposed in. */ taskHref?: string | undefined; /** The address of a goal, for the sources that are goals. */ goalTo?: ((id: string) => string) | undefined }): JSX.Element {
  const decide = useAction(async (decision: "accept" | "reject") => { await command("memory.decide", { workspaceId: props.workspaceId, proposalId: props.proposal.id, decision }); done(t(decision === "accept" ? "memory.accepted" : "memory.rejected")); });
  return (
    <>
      <h3 class="t-head text-ink" dir="auto">{props.proposal.title}</h3>
      <p class="t-meta text-ink-3" dir="auto">{props.proposal.type}</p>
      <div class="mt-3 max-h-80 overflow-auto rounded-card bg-paper px-4 py-3" tabindex="0" role="region" aria-label={props.proposal.title}><Markdown page text={props.proposal.body} /></div>
      <Show when={props.proposal.sources.length > 0}>
        <details class="mt-3 t-meta text-ink-2" data-testid="memory-sources">
          <summary class="cursor-pointer">{t("memory.proposal.sources")} ({props.proposal.sources.length})</summary>
          <ul class="mt-1 flex flex-col gap-1">
            <For each={props.proposal.sources}>{(source) => <li class="font-mono break-all"><bdi dir="ltr">{source.startsWith("goal:") && props.goalTo ? <A class="link" href={props.goalTo(source.slice(5))}>{source}</A> : source}</bdi></li>}</For>
          </ul>
        </details>
      </Show>
      <Failure error={decide.error()} class="mt-3" />
      <Show when={roleAtLeast(props.role, "admin")} fallback={<p class="mt-3 t-text text-ink-2">{t("memory.proposal.admin")}</p>}>
        <div class="mt-4 flex flex-wrap items-center gap-2">
          <Button variant="solid" theme="blue" size="md" loading={decide.busy()} disabled={offline()} onClick={() => void decide.run("accept")}>{t("memory.accept")}</Button>
          <Button variant="outline" size="md" disabled={offline() || decide.busy()} onClick={() => void decide.run("reject")}>{t("memory.reject")}</Button>
          <Show when={props.taskHref}>{(href) => <A class="link ms-auto t-text" href={href()}>{t("memory.proposal.task")}</A>}</Show>
        </div>
      </Show>
    </>
  );
}
