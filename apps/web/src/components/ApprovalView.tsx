import { createMemo, createSignal, For, lazy, Match, Show, Suspense, Switch, type JSX } from "solid-js";
import { Button, Textarea } from "@talelk/newui-atoms";
import type { Approval, JsonValue, ProposalVerdict } from "@brain/contracts";
import { command, useAction } from "../data/api";
import { invalidate, offline } from "../data/live";
import { t, tn } from "../i18n";
import { ago, dateTime, isolate, shortHash, show } from "../lib/format";
import { ArtifactDiff } from "./Diff";
import { Failure } from "./ui/states";
import { Disclosure } from "./ui/Disclosure";
import { Icon } from "./ui/Icon";
import { ProposalEvidence, ProposalWord } from "./ProposalEvidence";
import { findingWords } from "../lib/strategy";
import { done } from "./ui/toast";
import { ChangePreview } from "./ChangePreview";
import { card, said as spoken, Turns, type Draw } from "../interaction/turns";

/** What an admin is offered after calls of a kind were approved again and again: loaded only where a call waits. */
const StandingOffer = lazy(async () => ({ default: (await import("./StandingOffer")).StandingOffer }));

const fields = (input: JsonValue): Array<[string, JsonValue]> => (input !== null && typeof input === "object" && !Array.isArray(input) ? Object.entries(input) : [["input", input]]);

/**
 * One approval, showing exactly what the API says the approver is shown: the tool, its inputs, the task it is for and, for a pull request,
 * the diff that would be opened. The decision is sent with the digest of that subject, so a changed call cannot be approved by mistake.
 */
export function ApprovalView(props: { approval: Approval; workspaceId: string; canDecide: boolean; /** What an admin asked for in plain words, when the change is the answer to it: the preview is Brain's turn after it. */ request?: string | undefined }): JSX.Element {
  /** Rejecting asks first; asking for changes of a set-up asks what should differ. */
  const [rejecting, setRejecting] = createSignal(false);
  const [asking, setAsking] = createSignal(false);
  const [reason, setReason] = createSignal("");
  /** Why a change that did worse is approved all the same: its own words, apart from why it is rejected. */
  const [despite, setDespite] = createSignal("");
  /** The keyboard stays where the person is: it goes to what the mode asks, and back to the button that opened it. */
  let actions: HTMLDivElement | undefined;
  const focusOn = (act: string): void => queueMicrotask(() => actions?.querySelector<HTMLElement>(`[data-act="${act}"]`)?.focus());
  const open = (mode: "reject" | "ask"): void => {
    (mode === "reject" ? setRejecting : setAsking)(true);
    // A question to answer takes the keyboard to its field; one that only confirms, to the button that confirms.
    queueMicrotask(() => (actions?.querySelector<HTMLElement>("textarea") ?? actions?.querySelector<HTMLElement>('[data-act="confirm"]'))?.focus());
  };
  const cancel = (mode: "reject" | "ask"): void => {
    if (mode === "reject") setRejecting(false);
    else { setAsking(false); setReason(""); }
    focusOn(mode);
  };
  const decide = useAction(async (decision: "approve" | "reject") => {
    try {
      const why = decision === "approve" ? (worse() ? despite() : "") : setup() && !asking() ? "" : reason();
      await command("approval.decide", { workspaceId: props.workspaceId, approvalId: props.approval.id, decision, subjectDigest: props.approval.subjectDigest, reason: why });
      done(t(decision === "approve" ? "toast.approved" : asking() ? "toast.changesAsked" : "toast.rejected"));
    } catch (error) {
      invalidate(true);
      throw error;
    }
  });
  const approval = (): Approval => props.approval;
  /** A change of the workspace's own files, proposed by a healer, a distiller or the platform. */
  const fix = (): boolean => approval().tool === "workspace.fix";
  const paths = (): string[] => ((approval().subject.input as { files?: Array<{ path?: string }> } | null)?.files ?? []).flatMap((file) => (typeof file.path === "string" ? [file.path] : []));
  /** The platform workspace changing its own pack sources: nothing is run again afterwards. */
  const packs = (): boolean => fix() && paths().every((path) => path.startsWith("packs/"));
  /** A skill learned from a goal that succeeded: nothing is run again either. */
  const skill = (): boolean => fix() && paths().some((path) => path.startsWith("skills/")) && paths().every((path) => path.startsWith("skills/") || path.startsWith("agents/"));
  /** Approval waits while the change is tried on past work, and takes a reason where it did worse. */
  const verdict = (): ProposalVerdict | undefined => approval().evaluation?.verdict;
  /** A tool whose test did not pass: nothing is to be approved, only rejected. */
  const blocked = (): readonly string[] => approval().evaluation?.blocked ?? [];
  const worse = (): boolean => verdict() === "regressed" && blocked().length === 0;
  /** Nothing did worse, and a reason is asked all the same: the change rewrites the test that judges it. */
  const retested = (): boolean => approval().evaluation?.causes.every((cause) => cause === "test") === true;
  /** A change an admin asked for in plain words: they may ask for changes of it, a few times. */
  const setup = (): Approval["setup"] => approval().setup;
  const approveWords = (): string => {
    if (worse()) return t("approval.approve.worse");
    if (!fix()) return t(approval().subject.patchDigest ? "approval.approve.pr" : "approval.approve");
    const tuning = approval().tuning;
    if (tuning) return t(`approval.approve.${tuning}`);
    return t(setup() ? "approval.approve.setup" : packs() ? "approval.approve.packs" : skill() ? "approval.approve.skill" : "approval.approve.fix");
  };
  /** What the proposer says of a change, in its own words. */
  const said = (name: "message" | "why"): string => { const held = (approval().subject.input as { [key: string]: JsonValue } | null)?.[name]; return typeof held === "string" ? held : ""; };
  /** A change that is said as what it adds, changes and removes is read so first, its diff one step further. */
  /** The preview of what a change adds, changes and removes is a structured part of Brain's turn, drawn by the page's own card. */
  /** The conversation of the preview keeps its identity while the approval is read again (its open rows and its scroll stay). */
  const turns = createMemo(() => [...(setup() && props.request ? [spoken("request", props.request)] : []), card("preview", null)], undefined, { equals: (a, b) => a.length === b.length });
  const previewDraw: Draw = { part: () => <ChangePreview approval={approval()} />, pause: () => null };
  const previewed = (): boolean => fix() && approval().subject.preview !== undefined;
  return (
    <div class="flex flex-col gap-3">
      <Show when={previewed()} fallback={<>
        <p class="t-text text-ink">
          {t("approval.asks", { agent: approval().agent })} <code class="t-code code-ltr rounded-control bg-wash px-1.5 py-0.5 font-medium">{approval().tool}</code>
          <span class="text-ink-2"> {t(`approval.effect.${approval().effect}`)}</span>
        </p>
        {/* The inputs are the call's own data, so they read left to right like code, whatever the language of the page. */}
        <dl class="code-ltr grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-card bg-paper px-3.5 py-3 t-text">
          <For each={fields(approval().subject.input)}>
            {([name, value]) => (<><dt class="text-ink-3">{name}</dt><dd class="min-w-0 whitespace-pre-wrap break-words text-ink">{show(value)}</dd></>)}
          </For>
        </dl>
        <Show when={approval().subject.patchDigest}>
          {(digest) => <div><p class="mb-2 t-text font-medium text-ink-2">{t("approval.diff.title")}</p><ArtifactDiff digest={digest()} /></div>}
        </Show>
      </>}>
        <div class="flex flex-col gap-1.5">
          <p class="t-meta text-ink-3">{t("approval.proposes", { agent: approval().agent })}</p>
          <p class="t-head break-words text-ink" dir="auto">{said("message")}</p>
          <p class="t-text whitespace-pre-wrap break-words text-ink-2" dir="auto">{said("why")}</p>
        </div>
        {/* What the optimizer's change is expected to do, as Brain found it in the record, never in the agent's words. */}
        <Show when={approval().subject.expected}>
          {(expected) => (
            <div class="rounded-card border border-rule bg-wash px-3.5 py-3" data-testid="expected-effect">
              <p class="mb-1 t-meta font-semibold text-ink-3">{t("improve.expected")}</p>
              <ul class="flex flex-col gap-1"><For each={expected().flatMap(findingWords)}>{(line) => <li class="t-text text-ink">{line}</li>}</For></ul>
            </div>
          )}
        </Show>
        <Turns id={`preview:${approval().id}`} messages={turns()} pauses={[]} draw={previewDraw} testid="setup-turns" />
        <Show when={approval().subject.patchDigest}>
          {(digest) => <Disclosure id="changes" summary={t("changes.exact")}><ArtifactDiff digest={digest()} /></Disclosure>}
        </Show>
      </Show>
      <Show when={approval().evaluation}>
        {(evaluation) => (
          <Show when={approval().state === "pending"} fallback={<Disclosure id="proposal" summary={<span class="t-text font-medium">{t("proposal.was")} <ProposalWord evaluation={evaluation()} class="ms-1 t-text" /></span>}><ProposalEvidence evaluation={evaluation()} workspaceId={props.workspaceId} pending={false} titled /></Disclosure>}>
            <ProposalEvidence evaluation={evaluation()} workspaceId={props.workspaceId} pending cases={approval().tuning !== undefined} />
          </Show>
        )}
      </Show>
      <Show when={approval().fixed}>
        {(fixed) => <p class={`inline-flex items-start gap-2 t-text ${fixed().outcome === "verified" ? "text-ok" : "text-bad"}`} data-testid="fix-outcome"><Icon name={fixed().outcome === "verified" ? "lucide-badge-check" : "lucide-circle-x"} class="mt-0.5 size-4 shrink-0" /><span>{t(`proposal.fixed.${fixed().outcome}`, { when: dateTime(fixed().at) })}</span></p>}
      </Show>
      <Show when={approval().state === "pending"} fallback={
        <p class="t-text text-ink-2">
          <Show when={approval().rule} fallback={<>
            {approval().standing ? t("approval.standing") : t(`approval.was.${approval().state}`, { name: approval().decidedBy?.name ?? "", when: approval().decidedAt ? dateTime(approval().decidedAt ?? 0) : "" })}
            <Show when={approval().reason}> {t("approval.reason", { reason: approval().reason ?? "" })}</Show>
          </>}>
            {(rule) => <span data-testid="approval-rule">{t("approval.byRule", { verdict: t(`proposal.verdict.${rule().verdict}`), when: dateTime(approval().decidedAt ?? 0) })}</span>}
          </Show>
        </p>
      }>
        <Show when={approval().subject.safe}><p class="t-meta text-ink-3" data-testid="approval-safe">{t("approval.safe")}</p></Show>
        <Show when={props.canDecide} fallback={<p class="t-text text-ink-2">{t(fix() ? "approval.viewer.fix" : "approval.viewer")}</p>}>
          <div ref={actions} class="flex flex-col gap-3">
          <Show when={rejecting() && !setup()}>
            <Textarea size="md" label={t("approval.reject.reason")} description={t("approval.reject.help")} value={reason()} onInput={(event) => setReason(event.currentTarget.value)} rows={2} autofocus />
          </Show>
          <Show when={rejecting() && setup()}><p class="t-text text-ink" data-testid="reject-ends">{t("approval.setup.ends")}</p></Show>
          <Show when={asking()}>
            <Textarea size="md" label={t("approval.setup.ask.label")} description={tn("approval.setup.left", setup()?.revisionsLeft ?? 0)} value={reason()} onInput={(event) => setReason(event.currentTarget.value)} rows={3} autofocus />
          </Show>
          <Show when={!rejecting() && !asking() && worse()}>
            <Textarea size="md" label={t(retested() ? "approval.worse.reason.test" : "approval.worse.reason")} description={t("approval.worse.help")} value={despite()} onInput={(event) => setDespite(event.currentTarget.value)} rows={2} required />
          </Show>
          <Failure error={decide.error()} />
          <Show when={setup() && setup()?.revisionsLeft === 0}><p class="t-meta text-ink-2">{t("approval.setup.noMore")}</p></Show>
          <Show when={blocked().length > 0}>
            <p class="flex items-start gap-1.5 t-text text-bad" data-testid="approval-blocked"><Icon name="lucide-circle-x" class="mt-0.5 size-4 shrink-0" /><span>{t("approval.blocked", { tools: blocked().map(isolate).join(", ") })}</span></p>
          </Show>
          <div class="flex flex-wrap items-center gap-2">
            <Switch fallback={<>
              <Show when={blocked().length === 0}>
                <Button variant="solid" theme="blue" size="md" loading={decide.busy()} disabled={offline() || verdict() === "running" || (worse() && despite().trim() === "")} onClick={() => void decide.run("approve")}>{approveWords()}</Button>
              </Show>
              <Show when={(setup()?.revisionsLeft ?? 0) > 0}><Button data-act="ask" variant="outline" size="md" disabled={offline() || decide.busy()} onClick={() => open("ask")}>{t("approval.setup.ask")}</Button></Show>
              <Button data-act="reject" variant="outline" size="md" disabled={offline() || decide.busy()} onClick={() => open("reject")}>{t("approval.reject")}</Button>
            </>}>
              <Match when={rejecting()}>
                <Button data-act="confirm" variant="solid" theme="red" size="md" loading={decide.busy()} disabled={offline()} onClick={() => void decide.run("reject")}>{t(setup() ? "approval.setup.reject.confirm" : "approval.reject.confirm")}</Button>
                <Button variant="ghost" size="md" disabled={decide.busy()} onClick={() => cancel("reject")}>{t("action.cancel")}</Button>
              </Match>
              <Match when={asking()}>
                <Button variant="solid" theme="blue" size="md" loading={decide.busy()} disabled={offline() || reason().trim() === ""} onClick={() => void decide.run("reject")}>{t("approval.setup.ask.send")}</Button>
                <Button variant="ghost" size="md" disabled={decide.busy()} onClick={() => cancel("ask")}>{t("action.cancel")}</Button>
              </Match>
            </Switch>
            <span class="ms-auto t-meta text-ink-3">{t("approval.requested", { when: ago(approval().requestedAt) })}<Show when={approval().expiresAt}>{(at) => <> {t("approval.expires", { when: dateTime(at()) })}</>}</Show></span>
          </div>
          <Show when={!fix()}><Suspense fallback={null}><StandingOffer approval={approval()} workspaceId={props.workspaceId} /></Suspense></Show>
          </div>
        </Show>
      </Show>
      <Disclosure id="approval">
        <p class="t-meta text-ink-3">{t("approval.bound")}</p>
        <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 t-meta text-ink-2">
          <dt>{t("approval.bound.subject")}</dt><dd class="t-code code-ltr">{shortHash(approval().subjectDigest)}</dd>
          <dt>{t("approval.bound.tool")}</dt><dd class="t-code code-ltr">{shortHash(approval().subject.toolDigest)}</dd>
          <dt>{t("approval.bound.input")}</dt><dd class="t-code code-ltr">{shortHash(approval().subject.inputDigest)}</dd>
          <dt>{t("approval.bound.workspace")}</dt><dd class="t-code code-ltr">{shortHash(approval().subject.snapshotDigest)}</dd>
          <Show when={approval().subject.patchDigest}>{(digest) => <><dt>{t("approval.bound.patch")}</dt><dd class="t-code code-ltr">{shortHash(digest())}</dd></>}</Show>
          <Show when={approval().subject.stateCommit}>{(commit) => <><dt>{t("approval.bound.state")}</dt><dd class="t-code code-ltr">{commit().slice(0, 12)}</dd></>}</Show>
        </dl>
      </Disclosure>
    </div>
  );
}
