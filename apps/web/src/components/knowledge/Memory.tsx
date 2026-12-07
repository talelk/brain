import { createSignal, For, Show, type JSX } from "solid-js";
import { A, useNavigate, useSearchParams } from "@solidjs/router";
import { Badge, Button } from "@talelk/newui-atoms";
import type { ConceptFacts, FileEntry, Language, MemoryItem, MemoryProposal, Workspace } from "@brain/contracts";
import { conceptText, isReserved, isStale, readConcept } from "@brain/contracts/okf";
import { EVALUATION_TYPE } from "@brain/contracts/evaluation";
import { query, useQuery } from "../../data/api";
import { usePlace } from "../../data/session";
import { locale, t, tn } from "../../i18n";
import { ago, count, exactMoney, isolate } from "../../lib/format";
import { paths } from "../../lib/files";
import { isSlug, slugify } from "../../lib/model";
import { bodyWithout } from "../../lib/documents";
import { MarkdownEditor, problemsOf, SaveBar, useWrite } from "../forms";
import { Markdown } from "../Markdown";
import { MemoryDecision } from "../Decision";
import { Keyed } from "../../lib/keyed";
import { Failure, Ready, Loading } from "../ui/states";
import { Icon } from "../ui/Icon";
import { Disclosure } from "../ui/Disclosure";
import { lastWords, RunCases, Verdict } from "../Evaluation";
import { Things, ThingPane, type Creation, type Thing } from "../things/Things";

const creation: Creation = { name: slugify, valid: isSlug, path: (name) => paths.memory(name), reserved: isReserved, rule: "workspace.new.name.slug" };
const owns = (name: string) => (file: FileEntry): boolean => file.path === paths.memory(name) || file.path === paths.memoryIn(name, "fr") || file.path === paths.memoryIn(name, "ar");
const titleOf = (entry: Pick<MemoryItem, "title" | "titles">): string => (locale() === "en" ? undefined : entry.titles[locale() as Language]) ?? entry.title;

/** What the format says of an entry: its kind, who checked it, and whether it still holds. Green only when a person reviewed it. */
function Facts(props: { facts: ConceptFacts }): JSX.Element {
  const reviewed = (): boolean => props.facts.trust === "human-reviewed" && !isStale(props.facts, Date.now());
  return (
    <p class="flex flex-wrap items-center gap-1.5" data-testid="trust">
      <Badge theme="gray" size="md" label={props.facts.type === EVALUATION_TYPE ? t("eval.case") : props.facts.type} />
      <Badge theme={reviewed() ? "green" : "gray"} size="md" prefix={<Icon name={reviewed() ? "lucide-badge-check" : "lucide-circle-dashed"} class="size-3" />} label={t(`memory.trust.${props.facts.trust}`)} />
      <Show when={props.facts.status}>{(status) => <Badge theme="gray" size="md" label={status() === "draft" || status() === "deprecated" ? t(`memory.status.${status() as "draft" | "deprecated"}`) : status()} />}</Show>
      <Show when={isStale(props.facts, Date.now())}><Badge theme="gray" size="md" label={t("memory.stale")} /></Show>
    </p>
  );
}

/** What an evaluation case replays, in words. */
const replays = (facts: NonNullable<MemoryItem["evaluation"]>, workspace: Workspace): string =>
  (facts.play !== undefined ? t("eval.replays.play", { play: workspace.snapshot.plays[facts.play]?.title ?? facts.play }) : facts.agent !== undefined ? t("eval.replays.agent", { agent: isolate(facts.agent) }) : t("eval.replays.planned"));

/** A case: what it is a test of, what it replays and what its latest run came to, with the way to that run. */
function CaseSummary(props: { facts: NonNullable<MemoryItem["evaluation"]>; workspace: Workspace }): JSX.Element {
  const place = usePlace();
  return (
    <div class="flex flex-col gap-3 rounded-card border border-rule-2 bg-wash px-4 py-3" data-testid="case-summary">
      <div class="flex flex-wrap items-center gap-1.5">
        <Badge theme="gray" size="md" label={t(`eval.kind.${props.facts.kind}`)} />
        <span class="t-meta text-ink-2">{[replays(props.facts, props.workspace), tn("eval.recorded", props.facts.recorded), ...(props.facts.repeat > 1 ? [t("eval.repeat", { n: props.facts.repeat })] : [])].join(" · ")}</span>
      </div>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
        <Verdict state={props.facts.last?.state ?? "never"} words={lastWords(props.facts.last)} />
        <Show when={props.facts.last}>{(last) => <A class="link t-text" href={place.to(`/tasks/${last().run}`)}>{t("eval.see")}</A>}</Show>
      </div>
    </div>
  );
}

/** What a replay of the case must meet, in words: its criteria, the files it leaves, what code proves, and what it may use. */
function Expects(props: { facts: NonNullable<MemoryItem["evaluation"]> }): JSX.Element {
  const limits = (): string[] => [...(props.facts.maxTokens > 0 ? [t("eval.max.tokens", { n: count(props.facts.maxTokens) })] : []), ...(props.facts.maxUsd > 0 ? [t("eval.max.cost", { cost: exactMoney(props.facts.maxUsd * 1_000_000) })] : [])];
  const List = (list: { title: string; lines: readonly string[]; code?: boolean }): JSX.Element => (
    <Show when={list.lines.length > 0}>
      <div>
        <h3 class="t-meta font-semibold text-ink-3">{list.title}</h3>
        <ul class="mt-1 flex flex-col gap-1">
          <For each={list.lines}>{(line) => <li class="flex gap-2 t-text text-ink"><Icon name="lucide-dot" class="mt-0.5 size-4 shrink-0 text-ink-3" /><span class={`min-w-0 break-words ${list.code ? "t-code code-ltr" : ""}`} dir={list.code ? "ltr" : "auto"}>{line}</span></li>}</For>
        </ul>
      </div>
    </Show>
  );
  return (
    <section class="flex flex-col gap-3" aria-label={t("eval.expects")} data-testid="case-expects">
      <h2 class="t-head text-ink">{t("eval.expects")}</h2>
      <p class="t-text text-ink-2">{t("eval.expects.done")}</p>
      <List title={t("outcome.title")} lines={props.facts.acceptance} />
      <List title={t("eval.expects.files")} lines={props.facts.deliverables} code />
      <List title={t("eval.expects.checks")} lines={props.facts.checks} code />
      <List title={t("eval.expects.limits")} lines={limits()} />
    </section>
  );
}

/** One entry: what it says, as a page to read, with what is known of it; its source is behind Edit. */
function Entry(props: { name: string; isNew: boolean; workspace: Workspace; files: readonly FileEntry[]; items: readonly MemoryItem[]; back: string }): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const [search] = useSearchParams<{ title?: string }>();
  const readOnly = (): boolean => !place.can("admin");
  const item = (): MemoryItem | undefined => props.items.find((entry) => entry.name === props.name);
  const facts = (): ConceptFacts | undefined => (props.isNew ? undefined : props.workspace.snapshot.memory.find((entry) => entry.name === props.name)?.concept);
  const file = useQuery("file.read", () => (props.isNew ? undefined : { workspaceId: place.id(), path: paths.memory(props.name) }));
  /** The entry as written for people who read this language, when it has one: shown in place of the English text agents read. */
  const lang = (): Language | undefined => (locale() !== "en" && item()?.titles[locale() as Language] !== undefined ? (locale() as Language) : undefined);
  const translated = useQuery("file.read", () => { const at = lang(); return at && !props.isNew ? { workspaceId: place.id(), path: paths.memoryIn(props.name, at) } : undefined; });
  const title = (): string => { const known = item(); return known ? titleOf(known) : search.title || props.name.replaceAll("-", " "); };
  const [editing, setEditing] = createSignal(props.isNew);
  const [draft, setDraft] = createSignal<string | undefined>(props.isNew ? conceptText({ type: "Note", title: title() }, "") : undefined);
  const write = useWrite(() => { if (props.isNew) navigate(`${props.back}/${props.name}`, { replace: true }); });
  const text = (): string | undefined => draft() ?? file.data()?.content;
  const save = async (): Promise<void> => {
    if (!(await write.run([{ path: paths.memory(props.name), content: text() ?? "" }], `${props.isNew ? "Add" : "Change"} the memory entry ${props.name}`)) || props.isNew) return;
    /** Brain may have written who changed the entry into it: reading goes on from the file as it was committed. */
    await query("file.read", { workspaceId: place.id(), path: paths.memory(props.name) });
    file.refetch();
    setDraft(undefined);
    setEditing(false);
  };
  /** The words to read: the translation of this language, else the body of the English entry; the heading is the page's already. */
  const body = (): string | undefined => {
    if (lang()) { const content = translated.data()?.content; return content === undefined ? undefined : bodyWithout(content, title()); }
    const content = file.data()?.content;
    if (content === undefined) return undefined;
    const read = readConcept(content);
    return "problem" in read ? content : bodyWithout(read.body, read.title ?? item()?.title ?? "");
  };
  return (
    <ThingPane title={title()} files={props.files.filter(owns(props.name))} source={item()?.source ?? ""} isNew={props.isNew} readOnly={readOnly()} back={props.back} packNote={editing()}
      description={facts()?.description} actions={<Show when={!readOnly() && !editing()}>
        <Show when={item()?.evaluation}><RunCases cases={[props.name]} label={t("eval.run")} variant="solid" /></Show>
        <Button variant="outline" size="md" iconLeft="lucide-pencil" onClick={() => setEditing(true)}>{t("action.edit")}</Button>
      </Show>}>
      <Show when={editing()} fallback={
        <div class="flex flex-col gap-4">
          <Show when={facts()}>{(known) => <Facts facts={known()} />}</Show>
          <Show when={item()?.evaluation}>{(held) => <><CaseSummary facts={held()} workspace={props.workspace} /><Expects facts={held()} /></>}</Show>
          <Show when={body() !== undefined} fallback={<Show when={(lang() ? translated : file).error()} fallback={<Loading />}><Failure error={(lang() ? translated : file).error()} /></Show>}>
            <Show when={body()?.trim()} fallback={<p class="t-text text-ink-3">{t("memory.empty.body")}</p>}>
              {/* A case is read as what it expects; its file, with the recorded answers, is one step further. */}
              <Show when={item()?.evaluation} fallback={<Markdown page text={body() ?? ""} />}>
                <Disclosure summary={t("eval.keep.whole")}><Markdown page text={body() ?? ""} /></Disclosure>
              </Show>
            </Show>
            <Show when={lang()}><p class="t-meta text-ink-3">{t("memory.translated")}</p></Show>
          </Show>
        </div>
      }>
        <Show when={text() !== undefined} fallback={<Show when={file.error()} fallback={<Loading />}><Failure error={file.error()} /></Show>}>
          <p class="mb-3 t-text text-ink-2">{t("memory.source.help")}</p>
          <MarkdownEditor label={t("memory.source")} value={text() ?? ""} onChange={setDraft} problems={problemsOf(write, paths.memory(props.name))} />
          <SaveBar write={write} onSave={() => void save()} shown={[paths.memory(props.name)]} disabled={draft() === undefined}
            extra={<Show when={!props.isNew}><Button variant="ghost" size="md" onClick={() => { setDraft(undefined); write.clear(); setEditing(false); }}>{t("action.cancel")}</Button></Show>} />
        </Show>
      </Show>
    </ThingPane>
  );
}

/** Memory: what the workspace learned, as pages to read, with what waits for an admin to accept above them. */
export function Memory(props: { name: string; workspace: Workspace; files: readonly FileEntry[]; href: (name?: string) => string }): JSX.Element {
  const place = usePlace();
  const memory = useQuery("memory.list", () => ({ workspaceId: place.id() }));
  const proposals = (): MemoryProposal[] => (memory.data()?.proposals ?? []).filter((proposal) => proposal.state === "pending");
  /** What the workspace learned, then its evaluation cases under their own heading: tests, which no agent reads. */
  const items = (entries: readonly MemoryItem[]): Thing[] => {
    const known = entries.filter((entry) => !entry.evaluation).map((entry) => {
      const concept = props.workspace.snapshot.memory.find((one) => one.name === entry.name)?.concept;
      return { name: entry.name, title: titleOf(entry), source: entry.source, lead: concept ? <>{concept.type} · {t(`memory.trust.${concept.trust}`)}</> : undefined };
    });
    const cases = entries.filter((entry) => entry.evaluation);
    return [...known, ...cases.map((entry, index): Thing => ({
      name: entry.name, title: titleOf(entry), source: entry.source,
      lead: <Verdict state={entry.evaluation!.last?.state ?? "never"} words={lastWords(entry.evaluation!.last)} class="t-meta!" />,
      ...(index === 0 ? { heading: <CasesHeading cases={cases.map((one) => one.name)} /> } : {}),
    }))];
  };
  /** The heading of the cases, with the one way to run them all. */
  const CasesHeading = (heading: { cases: string[] }): JSX.Element => (
    <div class="flex flex-col gap-2 border-t border-rule px-3 pb-2 pt-4" data-testid="cases-heading">
      <h2 class="t-text font-semibold text-ink">{t("eval.cases")}</h2>
      <p class="t-meta text-ink-3">{t("eval.cases.help")}</p>
      <Show when={place.can("admin")}><RunCases cases={heading.cases} label={tn("eval.runAll", heading.cases.length)} /></Show>
    </div>
  );
  return (
    <Ready shape="split" data={memory.data()} error={memory.error()} retry={memory.refetch}>
      {(loaded) => (
        <div class="flex flex-col gap-5">
          <Show when={proposals().length > 0}>
            <section aria-labelledby="proposals" class="flex flex-col gap-3">
              <h2 id="proposals" class="t-head text-ink">{tn("memory.proposals", proposals().length)}</h2>
              <ul class="flex flex-col gap-3">
                <Keyed each={proposals()} by={(proposal) => proposal.id}>
                  {(proposal) => (
                    <li class="rounded-card border border-(--needs-line) bg-sheet p-4">
                      <p class="mb-1 t-text font-semibold text-needs-text">{t("memory.proposal", { by: proposal().proposedBy, when: ago(proposal().at) })}</p>
                      <MemoryDecision workspaceId={place.id()} role={place.summary().role} proposal={proposal()} taskHref={proposal().taskId ? place.to(`/tasks/${proposal().taskId}`) : undefined} goalTo={(id) => place.to(`/tasks/${id}`)} />
                    </li>
                  )}
                </Keyed>
              </ul>
            </section>
          </Show>
          <Things kind="memory" items={items(loaded().entries)} name={props.name} href={props.href} creation={place.can("admin") ? creation : undefined}>
            {(name, isNew) => <Entry name={name} isNew={isNew} workspace={props.workspace} files={props.files} items={loaded().entries} back={props.href()} />}
          </Things>
        </div>
      )}
    </Ready>
  );
}
