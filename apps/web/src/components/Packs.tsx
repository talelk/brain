import { createSignal, For, Show, type JSX } from "solid-js";
import { unwrap } from "solid-js/store";
import { A } from "@solidjs/router";
import { Badge, Button, Textarea, TextInput } from "@talelk/newui-atoms";
import { Dialog, Select, toast } from "@talelk/newui-molecules";
import type { PackHeld, PackImport, PackInfo, PackUpdate, Snapshot, Workspace } from "@brain/contracts";
import { packPath, withPins } from "@brain/contracts/packs";
import { command, query, useAction, useLive, useQuery, type ApiFailure } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { intlLocale, t, tn } from "../i18n";
import { ago, isolate } from "../lib/format";
import { brainOf, brainToml, paths } from "../lib/files";
import { packDiff } from "../lib/packdiff";
import { Failure, Loading } from "./ui/states";
import { Diff } from "./Diff";
import { Disclosure } from "./ui/Disclosure";
import { useEvaluate, Verdict } from "./Evaluation";
import { PackScorecard, ScoreCompare, scoreOf, versionName, type Side } from "./PackScores";
import { HeldBack, rolled, RolloutDialog } from "./Rollout";
import { intl } from "../lib/intl";

/** What differs between two versions of a pack: 0 is the shipped baseline, a number a release, `working` the platform workspace's copy, `none` nothing. */
type Version = number | "working" | "none";
const label = (version: Version): string => (version === "working" ? t("packs.version.working") : version === "none" ? t("packs.version.none") : versionName(version));

function VersionDiff(props: { name: string; from: Version; to: Version }): JSX.Element {
  const place = usePlace();
  const text = useLive(() => `${place.id()}|${props.name}|${props.from}|${props.to}`, async () => {
    const [before, after] = await Promise.all([props.from, props.to].map((version) => (version === "none" ? Promise.resolve({ files: [] }) : query("pack.files", { workspaceId: place.id(), name: props.name, version }))));
    return packDiff(before?.files ?? [], after?.files ?? []);
  });
  return <Show when={text.data() !== undefined} fallback={<Show when={text.error()} fallback={<Loading />}><Failure error={text.error()} /></Show>}><Diff text={text.data() ?? ""} open /></Show>;
}

const hosts = (network: readonly string[]): string => (network.length === 0 ? t("packs.import.noNetwork") : network.includes("*") ? t("packs.import.anyHost") : network.join(", "));

/** Bringing a pack from a git repository into the admin workspace's copy, and what it may do, read before it is released. */
function ImportPack(props: { onImported: () => void; onRelease: (name: string) => void; releasing: boolean; /** Whether the pack's copy is what its last release holds. */ released: (name: string) => boolean }): JSX.Element {
  const place = usePlace();
  const [repo, setRepo] = createSignal("");
  const [ref, setRef] = createSignal("");
  const [path, setPath] = createSignal("");
  const [credential, setCredential] = createSignal("");
  const [found, setFound] = createSignal<PackImport>();
  const bring = useAction(async () => {
    setFound(undefined);
    const given = (value: string): string | undefined => (value.trim() === "" ? undefined : value.trim());
    const refGiven = given(ref());
    const secret = given(credential());
    setFound(await command("pack.import", { workspaceId: place.id(), repo: repo().trim(), path: path().trim(), ...(refGiven ? { ref: refGiven } : {}), ...(secret ? { credential: secret } : {}) }));
    props.onImported();
  });
  return (
    <Disclosure summary={<span>{t("packs.import.title")}</span>}>
      <form class="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); void bring.run(); }}>
        <TextInput size="md" class="t-code" label={t("packs.import.repo")} placeholder="https://github.com/acme/packs.git" value={repo()} onInput={(event) => setRepo(event.currentTarget.value)} required />
        <div class="grid gap-3 sm:grid-cols-3">
          <TextInput size="md" class="t-code" label={t("packs.import.path")} placeholder="packs/billing" value={path()} onInput={(event) => setPath(event.currentTarget.value)} />
          <TextInput size="md" class="t-code" label={t("packs.import.ref")} placeholder="main" value={ref()} onInput={(event) => setRef(event.currentTarget.value)} />
          <TextInput size="md" class="t-code" label={t("packs.import.credential")} placeholder="github" value={credential()} onInput={(event) => setCredential(event.currentTarget.value)} />
        </div>
        <div><Button variant="outline" size="md" type="submit" loading={bring.busy()} disabled={repo().trim() === ""}>{t("packs.import.action")}</Button></div>
        <Failure error={bring.error()} refused={t("packs.import.refused")} />
      </form>
      <Show when={found()}>
        {(pack) => (
          <section class="mt-4 flex flex-col gap-2 rounded-card border border-rule-2 p-4" data-testid="imported-pack" aria-live="polite">
            <p class="t-text text-ink">{t("packs.import.done", { name: pack().name, commit: pack().commit.slice(0, 12) })}</p>
            <Show when={pack().agents.length > 0}><p class="t-text text-ink-2">{t("packs.import.agents", { names: pack().agents.join(", ") })}</p></Show>
            <Show when={pack().plays.length > 0}><p class="t-text text-ink-2">{t("packs.import.plays", { names: pack().plays.join(", ") })}</p></Show>
            <Show when={pack().skills.length > 0}><p class="t-text text-ink-2">{t("packs.import.skills", { names: pack().skills.join(", ") })}</p></Show>
            <Show when={pack().replaces.length > 0}><p class="t-text text-ink-2">{t("packs.import.replaces", { files: pack().replaces.map((file) => `${file.path} (${file.pack})`).join(", ") })}</p></Show>
            <ul class="flex flex-col gap-1">
              <For each={pack().tools}>
                {(tool) => (
                  <li class="flex flex-wrap items-center gap-2 t-text text-ink-2">
                    <span class="code-ltr text-ink">{tool.name}</span>
                    <Badge theme={tool.effect === "read" ? "gray" : "amber"} size="md" label={t(`effect.${tool.effect}`)} />
                    <span>{t("packs.import.reach", { hosts: hosts(tool.network), secrets: tool.secrets.join(", ") || t("packs.import.noSecret") })}</span>
                    <Show when={tool.raisedFrom}>{(declared) => <Badge theme="red" size="md" label={t("packs.import.raised", { declared: t(`effect.${declared()}`), effect: t(`effect.${tool.effect}`) })} />}</Show>
                    {/* What the file says of a call whose outcome is unknown: Brain makes an idempotent one again by itself. */}
                    <Show when={tool.idempotent}><Badge theme="gray" size="md" label={t("packs.import.idempotent")} /></Show>
                    <Show when={tool.check}>{(check) => <span>{t("packs.import.check", { tool: check() })}</span>}</Show>
                    <Show when={tool.compensate}>{(undo) => <span>{t("packs.import.compensate", { tool: undo() })}</span>}</Show>
                  </li>
                )}
              </For>
            </ul>
            <Show when={pack().commands.length > 0}>
              <div>
                <p class="t-text text-ink-2">{t("packs.import.commands")}</p>
                <ul class="mt-1 flex flex-col gap-1">
                  <For each={pack().commands}>{(entry) => <li class="flex flex-wrap items-baseline gap-x-2 t-text text-ink-2"><span class="code-ltr text-ink">{entry.play}</span><code class="t-code code-ltr min-w-0 break-all rounded-control bg-wash px-1.5 text-ink" dir="ltr">{entry.command}</code></li>}</For>
                </ul>
              </div>
            </Show>
            <div><Button variant="solid" theme="blue" size="md" loading={props.releasing} disabled={props.released(pack().name)} onClick={() => props.onRelease(pack().name)}>{t("packs.release.named", { name: pack().name })}</Button></div>
          </section>
        )}
      </Show>
    </Disclosure>
  );
}

/** Where a pack stands, in words: as Brain ships it, never released, or its latest release. */
const standing = (pack: PackInfo): string => (pack.released.length > 0 ? t("packs.released.latest", { version: pack.released.at(-1) ?? 0 }) : pack.shipped ? t("packs.shipped") : t("packs.unreleased"));
/** Names of the workspaces on a version that are said before the rest are counted. */
const NAMED = 8;
/** Who uses a pack, by the version they use: the one Brain ships, or a release. */
function usedBy(pack: PackInfo): string[] {
  const names = intl(Intl.ListFormat, intlLocale(), { type: "conjunction" });
  return [...new Set(pack.usedBy.map((use) => use.pin))].sort((a, b) => a - b).map((pin) => {
    const users = pack.usedBy.filter((use) => use.pin === pin).map((use) => isolate(use.name));
    // A pack that hundreds of workspaces use names a few of them and counts the rest.
    const who = names.format(users.length > NAMED ? [...users.slice(0, NAMED), tn("packs.usedBy.others", users.length - NAMED)] : users);
    return pin === 0 ? t("packs.usedBy.shipped", { names: who }) : t("packs.usedBy.release", { names: who, version: pin });
  });
}

/** Opens and closes a comparison, and looks it. */
const CompareButton = (props: { open: boolean; onClick: () => void }): JSX.Element =>
  <Button variant={props.open ? "subtle" : "outline"} size="md" iconRight={props.open ? "lucide-chevron-up" : "lucide-chevron-down"} aria-expanded={props.open} onClick={props.onClick}>{t("packs.diff")}</Button>;

/** Why a release of the pack as it is would be refused: its latest test of this content failed, or it holds cases and this content has none. */
const untested = (pack: PackInfo): "failed" | "missing" | undefined => {
  const current = pack.evaluation?.current ? pack.evaluation.state : undefined;
  if (current === "failed") return "failed";
  return (pack.working?.cases ?? 0) > 0 && current !== "passed" ? "missing" : undefined;
};
/** The packs a release of this one waits for: those it requires that have no release yet. */
const releasedFirst = (pack: PackInfo, all: readonly PackInfo[]): string[] => pack.requires.filter((name) => all.find((one) => one.name === name)?.released.length === 0);

/** What the latest test of a pack came to, and whether it tested the pack as it is now, with the way to its report. */
function Tested(props: { pack: PackInfo }): JSX.Element {
  const place = usePlace();
  const cases = (): number => props.pack.working?.cases ?? 0;
  const words = (): string => {
    const test = props.pack.evaluation;
    if (!test) return t("packs.test.never");
    if (test.state === "running") return t("packs.test.running");
    const said = test.state === "passed" ? tn("packs.test.passed", test.passed) : t("packs.test.failed", { failed: test.failed, total: test.passed + test.failed });
    return test.current ? said : t("packs.test.before", { result: said });
  };
  return (
    <div class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1" data-testid="pack-tested">
      <Verdict state={props.pack.evaluation?.current ? props.pack.evaluation.state : "never"} words={words()} />
      <Show when={cases() > 0}><span class="t-meta text-ink-3">{tn("packs.cases", cases())}</span></Show>
      <Show when={props.pack.evaluation}>{(test) => <A class="link t-text" href={place.to(`/tasks/${test().run}`)}>{t("eval.see")}</A>}</Show>
    </div>
  );
}

/** Releasing what was not shown to work: why it is refused, and the reason a person gives to release it all the same, which is recorded. */
function ReleaseAnyway(props: { pack: PackInfo; why: "failed" | "missing"; busy: boolean; error: ApiFailure | undefined; onTest: () => void; onRelease: (reason: string) => void; onClose: () => void }): JSX.Element {
  const [reason, setReason] = createSignal("");
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <Dialog.Content size="md">
        <form class="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); props.onRelease(reason().trim()); }} data-testid="release-anyway">
          <Dialog.Header><Dialog.Title>{t("packs.anyway.title", { name: props.pack.name })}</Dialog.Title><Dialog.Description>{t(`packs.anyway.${props.why}`)}</Dialog.Description></Dialog.Header>
          <div><Button variant="solid" theme="blue" size="md" iconLeft="lucide-flask-conical" onClick={props.onTest}>{t("packs.test.now")}</Button></div>
          <Textarea size="md" label={t("packs.anyway.reason")} description={t("packs.anyway.reason.help")} rows={2} maxlength={1000} value={reason()} onInput={(event) => setReason(event.currentTarget.value)} />
          <Failure error={props.error} />
          <div class="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="md" onClick={props.onClose}>{t("action.cancel")}</Button>
            <Button type="submit" variant="outline" theme="red" size="md" loading={props.busy} disabled={reason().trim() === ""}>{t("packs.anyway.release")}</Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** The platform workspace's packs: each one's releases, who uses what, the difference between two versions, Test and Release. */
export function PacksTab(): JSX.Element {
  const place = usePlace();
  const packs = useQuery("packs.list", () => ({}));
  const [shown, setShown] = createSignal<string>();
  const [from, setFrom] = createSignal<Version>(0);
  const [to, setTo] = createSignal<Version>("working");
  const release = useAction(async (name: string, override?: string) => {
    const made = await command("pack.release", { workspaceId: place.id(), name, ...(override === undefined ? {} : { override }) });
    toast.success({ title: t("packs.released", { name, version: made.version }) });
    setAsked(undefined);
    packs.refetch();
  });
  const evaluate = useEvaluate();
  /** The pack a release of which was asked although its test does not allow it: a person says why, or tests it first. */
  const [asked, setAsked] = createSignal<string>();
  const askedPack = (): PackInfo | undefined => packs.data()?.packs.find((pack) => pack.name === asked());
  const releaseOf = (name: string): void => {
    const pack = packs.data()?.packs.find((one) => one.name === name);
    release.clear();
    if (pack && untested(pack)) setAsked(name);
    else void release.run(name);
  };
  /** What the latest move of every workspace left out because it did worse. */
  const [held, setHeld] = createSignal<readonly PackHeld[]>([]);
  const updateAll = useAction(async () => {
    setHeld([]);
    const made = await command("packs.updateAll", { workspaceId: place.id() });
    rolled(made, (n) => tn("packs.updateAll.done", n));
    setHeld(made.held);
    packs.refetch();
  });
  /** The pack that is being rolled out. */
  const [rolling, setRolling] = createSignal<string>();
  const rollingPack = (): PackInfo | undefined => packs.data()?.packs.find((pack) => pack.name === rolling());
  /**
   * What is compared when nothing else is chosen. With the copy as it was released, the last release against the one before it; else the
   * copy against the last release, or against what the pack ships as.
   */
  const earliest = (pack: PackInfo): Version => (pack.shipped ? 0 : "none");
  const compared = (pack: PackInfo): [Version, Version] => {
    const last = pack.released.at(-1);
    if (last !== undefined && pack.working?.changed !== true) return [pack.released.at(-2) ?? earliest(pack), last];
    return [last ?? earliest(pack), "working"];
  };
  const options = (pack: PackInfo): { label: string; value: string }[] => [earliest(pack), ...pack.released, ...(pack.working ? ["working" as const] : [])].map((version) => ({ label: label(version), value: String(version) }));
  const parse = (value: string): Version => (value === "working" || value === "none" ? value : Number(value));
  /** Whether any two versions of the pack differ in name: a copy changed since, a release, or a pack Brain does not ship. */
  const comparable = (pack: PackInfo): boolean => pack.released.length > 0 || (pack.working !== undefined && (pack.working.changed || !pack.shipped));
  // What is compared is chosen before the comparison is shown: it reads at once.
  const open = (pack: PackInfo): void => { const [before, after] = compared(pack); setFrom(before); setTo(after); setShown(shown() === pack.name ? undefined : pack.name); };
  const side = (pack: PackInfo, version: Version): Side => ({ name: label(version), score: typeof version === "number" ? scoreOf(pack, version) : undefined, ...(version === "working" ? { of: "copy" as const } : version === "none" ? { of: "nothing" as const } : {}) });
  return (
    <div class="flex flex-col gap-4">
      <p class="t-text text-ink-2">{t("packs.hint")}</p>
      <div class="flex flex-wrap items-center gap-3">
        <Button variant="outline" size="md" loading={updateAll.busy()} onClick={() => void updateAll.run()}>{t("packs.updateAll")}</Button>
        <span class="t-text text-ink-2">{t("packs.updateAll.hint")}</span>
      </div>
      <HeldBack held={held()} />
      <ImportPack onImported={() => packs.refetch()} onRelease={releaseOf} releasing={release.busy()} released={(name) => (packs.data()?.packs.find((pack) => pack.name === name)?.working?.changed === false)} />
      <Show when={!asked()}><Failure error={release.error()} refused={t("packs.release.refused")} /></Show>
      <Failure error={evaluate.error()} />
      <Show when={askedPack()}>
        {(pack) => <ReleaseAnyway pack={pack()} why={untested(pack()) ?? "missing"} busy={release.busy()} error={release.error()} onTest={() => { const { name } = pack(); setAsked(undefined); evaluate.start({ pack: name }); }} onRelease={(reason) => void release.run(pack().name, reason)} onClose={() => { setAsked(undefined); release.clear(); }} />}
      </Show>
      <Failure error={updateAll.error()} />
      <Show when={rollingPack()}>
        {(pack) => <RolloutDialog pack={pack()} onDone={() => { setHeld([]); packs.refetch(); }} onClose={() => setRolling(undefined)} />}
      </Show>
      <Show when={packs.data()} fallback={<Show when={packs.error()} fallback={<Loading />}><Failure error={packs.error()} /></Show>}>
        {(loaded) => (
          <ul class="flex flex-col gap-3">
            <For each={loaded().packs}>
              {(pack) => (
                <li class="rounded-card border border-rule bg-sheet p-4">
                  <div class="flex flex-wrap items-center justify-between gap-3">
                    <div class="min-w-0">
                      <h2 class="t-head code-ltr text-ink">{pack.name}</h2>
                      <p class="t-text text-ink-2" data-testid="pack-standing">{standing(pack)}</p>
                    </div>
                    <div class="flex flex-wrap items-center gap-2">
                      <Show when={pack.working?.changed && (pack.shipped || pack.released.length > 0)}><Badge theme="gray" size="md" label={t("packs.changed")} /></Show>
                      <Show when={comparable(pack)}><CompareButton open={shown() === pack.name} onClick={() => open(pack)} /></Show>
                      {/* Where there is a release and someone to give it to, or to take it back from. */}
                      <Show when={pack.released.length > 0 && pack.usedBy.length > 0}>
                        <Button variant="outline" size="md" iconLeft="lucide-send" disabled={offline()} onClick={() => setRolling(pack.name)}>{t("packs.roll.open")}</Button>
                      </Show>
                      <Show when={(pack.working?.tests ?? 0) + (pack.working?.cases ?? 0) > 0 && releasedFirst(pack, loaded().packs).length === 0}>
                        <Button variant="outline" size="md" iconLeft="lucide-flask-conical" loading={evaluate.busy()} disabled={offline() || pack.evaluation?.state === "running"} onClick={() => evaluate.start({ pack: pack.name })}>{t("packs.test")}</Button>
                      </Show>
                      {/* A release names the releases it requires: those without one are released first. Without a change a sentence says why there is no button. */}
                      <Show when={pack.working && releasedFirst(pack, loaded().packs)[0]} fallback={
                        <Show when={pack.working && (pack.working.changed !== false || pack.version === 0)} fallback={<Show when={pack.working && pack.version > 0}><span class="t-meta text-ink-3" data-testid="pack-unchanged">{t("packs.unchanged", { version: `v${pack.version}` })}</span></Show>}>
                          <Button variant="outline" size="md" iconLeft="lucide-tag" loading={release.busy()} disabled={offline()} onClick={() => releaseOf(pack.name)}>{t("packs.release")}</Button>
                        </Show>
                      }>
                        {(first) => <Button variant="outline" size="md" loading={release.busy()} disabled={offline()} onClick={() => releaseOf(first())}>{t("packs.release.first", { name: first() })}</Button>}
                      </Show>
                    </div>
                  </div>
                  <Show when={pack.evaluation || (pack.working?.cases ?? 0) > 0}><Tested pack={pack} /></Show>
                  <Show when={pack.usedBy.length > 0} fallback={<p class="mt-2 t-text text-ink-3">{t("packs.usedBy.none")}</p>}>
                    <ul class="mt-2 flex flex-col gap-0.5 t-text text-ink-2" data-testid="pack-users"><For each={usedBy(pack)}>{(line) => <li>{line}</li>}</For></ul>
                  </Show>
                  <PackScorecard pack={pack} />
                  <Show when={shown() === pack.name}>
                    <div class="mt-4 flex flex-col gap-3 border-t border-rule pt-4">
                      <div class="flex flex-wrap gap-3">
                        <div class="w-44"><Select size="md" label={t("packs.from")} options={options(pack)} value={String(from())} onValueChange={(value) => { if (value) setFrom(parse(value)); }} /></div>
                        <div class="w-44"><Select size="md" label={t("packs.to")} options={options(pack)} value={String(to())} onValueChange={(value) => { if (value) setTo(parse(value)); }} /></div>
                      </div>
                      <Show when={pack.released.length > 0}><ScoreCompare pack={pack} from={side(pack, from())} to={side(pack, to())} /></Show>
                      <VersionDiff name={pack.name} from={from()} to={to()} />
                    </div>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        )}
      </Show>
    </div>
  );
}

/** The files the workspace holds its own copy of that the new release changes: the update does not reach them. */
function KeptCopies(props: { update: PackUpdate }): JSX.Element {
  const place = usePlace();
  const kept = useLive(() => `${place.id()}|${props.update.pack}|${props.update.pinned}|${props.update.latest}`, async () => {
    const [own, before, after] = await Promise.all([
      query("workspace.files", { workspaceId: place.id() }),
      query("pack.files", { workspaceId: place.id(), name: props.update.pack, version: props.update.pinned }),
      query("pack.files", { workspaceId: place.id(), name: props.update.pack, version: props.update.latest }),
    ]);
    const was = new Map(before.files.map((file) => [file.path, file.content]));
    const now = new Map(after.files.map((file) => [file.path, file.content]));
    return own.files.filter((file) => file.source === "workspace" && file.replaces === props.update.pack && was.get(packPath(file.path)) !== now.get(packPath(file.path))).map((file) => file.path);
  });
  return (
    <Show when={(kept.data()?.length ?? 0) > 0}>
      <div data-testid="kept-copies">
        <p class="t-text text-ink-2">{tn("packs.update.kept", kept.data()?.length ?? 0)}</p>
        <Disclosure><ul class="flex flex-col gap-1"><For each={kept.data()}>{(path) => <li class="t-code code-ltr text-ink-2">{path}</li>}</For></ul></Disclosure>
      </div>
    </Show>
  );
}

/** The packs used as Brain ships them that hold something else since a new version of Brain: nobody chose that change, so it is said. */
export function BaselineChanges(props: { changes: Workspace["baselines"] }): JSX.Element {
  return (
    <Show when={props.changes.length > 0}>
      <ul class="mb-6 flex flex-col gap-2 rounded-card border border-rule-2 p-4" data-testid="baseline-changes">
        <For each={props.changes}>
          {(change) => (
            <li class="flex flex-wrap items-center gap-2">
              <Badge theme="gray" size="md" label={t("packs.baseline.badge")} />
              <span class="t-text text-ink">{t("packs.baseline", { name: isolate(change.pack), when: ago(change.at) })}</span>
            </li>
          )}
        </For>
      </ul>
    </Show>
  );
}

/** A workspace whose packs have newer releases: the badge, and for its admin the difference and the button that commits the new pin. */
export function PackUpdates(props: { snapshot: Snapshot; updates: readonly PackUpdate[]; admin: boolean }): JSX.Element {
  const place = usePlace();
  const [shown, setShown] = createSignal<string>();
  const update = useAction(async (change: PackUpdate) => {
    const brain = structuredClone(unwrap(brainOf(props.snapshot)));
    const packs = withPins(brain.packs, [change]);
    await command("file.write", { workspaceId: place.id(), files: [{ path: paths.brain, content: brainToml({ ...brain, packs }) }], message: `Update ${change.pack} to v${change.latest}` });
    toast.success({ title: t("packs.updated", { name: change.pack, version: change.latest }) });
    place.brief.refetch();
  });
  return (
    <Show when={props.updates.length > 0}>
      <div class="mb-6 flex flex-col gap-3 rounded-card border border-rule-2 p-4">
        <div><Badge theme="gray" size="md" label={t("packs.update.badge")} /></div>
        <Failure error={update.error()} />
        <For each={props.updates}>
          {(one) => (
            <div class="flex flex-col gap-3">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="t-text text-ink"><span class="code-ltr font-medium">{one.pack}</span>: {one.pinned === 0 ? t("packs.update.fromShipped") : label(one.pinned)} → {label(one.latest)}</span>
                <div class="flex gap-2">
                  {/* The difference is read from the pack's files, which only an admin may ask for. */}
                  <Show when={props.admin}>
                    <CompareButton open={shown() === one.pack} onClick={() => setShown(shown() === one.pack ? undefined : one.pack)} />
                    <Button variant="solid" theme="blue" size="md" loading={update.busy()} onClick={() => void update.run(one)}>{t("packs.update.to", { version: one.latest })}</Button>
                  </Show>
                </div>
              </div>
              <Show when={props.admin}><KeptCopies update={one} /></Show>
              <Show when={shown() === one.pack}><VersionDiff name={one.pack} from={one.pinned} to={one.latest} /></Show>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}
