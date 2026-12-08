import { createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { A, useNavigate, useSearchParams } from "@solidjs/router";
import { Badge, Button, TextInput } from "@talelk/newui-atoms";
import type { ConceptFacts, FileEntry, Language, MemoryItem, MemoryProposal, Snapshot } from "@brain/contracts";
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
import { Failure, Ready, Loading, NoMatch } from "../ui/states";
import { Icon } from "../ui/Icon";
import { Disclosure } from "../ui/Disclosure";
import { lastWords, RunCases, Verdict } from "../Evaluation";
import { Things, ThingPane, type Creation, type Thing } from "../things/Things";
import { OwnFiles } from "../things/OwnFiles";
import { createPaged } from "../../data/paged";
import { Windowed } from "../work/Windowed";

const creation: Creation = { name: slugify, valid: isSlug, path: (name) => paths.memory(name), reserved: isReserved, rule: "workspace.new.name.slug" };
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
const replays = (facts: NonNullable<MemoryItem["evaluation"]>, plays: Snapshot["plays"]): string =>
  (facts.play !== undefined ? t("eval.replays.play", { play: plays[facts.play]?.title ?? facts.play }) : facts.agent !== undefined ? t("eval.replays.agent", { agent: isolate(facts.agent) }) : t("eval.replays.planned"));

/** A case: what it is a test of, what it replays and what its latest run came to, with the way to that run. */
function CaseSummary(props: { facts: NonNullable<MemoryItem["evaluation"]>; plays: Snapshot["plays"] }): JSX.Element {
  const place = usePlace();
  return (
    <div class="flex flex-col gap-3 rounded-card border border-rule-2 bg-wash px-4 py-3" data-testid="case-summary">
      <div class="flex flex-wrap items-center gap-1.5">
        <Badge theme="gray" size="md" label={t(`eval.kind.${props.facts.kind}`)} />
        <span class="t-meta text-ink-2">{[replays(props.facts, props.plays), tn("eval.recorded", props.facts.recorded), ...(props.facts.repeat > 1 ? [t("eval.repeat", { n: props.facts.repeat })] : [])].join(" · ")}</span>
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
function Entry(props: { name: string; isNew: boolean; item: MemoryItem | undefined; plays: Snapshot["plays"]; files: readonly FileEntry[]; back: string }): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const [search] = useSearchParams<{ title?: string }>();
  const readOnly = (): boolean => !place.can("admin");
  const item = (): MemoryItem | undefined => props.item;
  const facts = (): ConceptFacts | undefined => item()?.concept;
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
    <ThingPane title={title()} files={props.files} source={item()?.source ?? ""} isNew={props.isNew} readOnly={readOnly()} back={props.back} packNote={editing()}
      description={facts()?.description} actions={<Show when={!readOnly() && !editing()}>
        <Show when={item()?.evaluation}><RunCases cases={[props.name]} label={t("eval.run")} variant="solid" /></Show>
        <Button variant="outline" size="md" iconLeft="lucide-pencil" onClick={() => setEditing(true)}>{t("action.edit")}</Button>
      </Show>}>
      <Show when={editing()} fallback={
        <div class="flex flex-col gap-4">
          <Show when={facts()}>{(known) => <Facts facts={known()} />}</Show>
          <Show when={item()?.evaluation}>{(held) => <><CaseSummary facts={held()} plays={props.plays} /><Expects facts={held()} /></>}</Show>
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

/** Longest a search is held back after a key. */
const TYPING_MS = 250;
const HEAD = 60;
const PAGE = 100;
/** The heights the windowed list estimates (a row; a kind's heading above it; the cases' heading); rows are measured as they are drawn. */
const ROW = 60, HEADING = 40, CASES = 120;
interface Line { readonly entry: MemoryItem; readonly kind: string; /** The kind's name, said above the first entry of it. */ readonly heading: boolean; readonly cases: boolean }

/** Memory: what the workspace learned, as pages to read: found by typing or by kind and trust, read a page at a time, with what waits for an admin to accept above them. */
export function Memory(props: { name: string; href: (name?: string) => string }): JSX.Element {
  const place = usePlace();
  const [typed, setTyped] = createSignal("");
  const [words, setWords] = createSignal("");
  const [kind, setKind] = createSignal<string>();
  const [trust, setTrust] = createSignal<string>();
  let typing: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(typing));
  const type = (value: string): void => { setTyped(value); clearTimeout(typing); typing = setTimeout(() => setWords(value.trim()), TYPING_MS); };
  const clear = (): void => { clearTimeout(typing); setTyped(""); setWords(""); setKind(undefined); setTrust(undefined); };
  const feed = createPaged("memory.list", () => ({ workspaceId: place.id(), ...(words() ? { search: words() } : {}), ...(kind() ? { kind: kind() as string } : {}), ...(trust() ? { trust: trust() as "unverified" } : {}) }), { head: HEAD, page: PAGE });
  // The first page of the question before stays while another is asked: the screen, its search box included, is not torn down by a keystroke.
  const head = createMemo((held: ReturnType<typeof feed.head> | undefined) => feed.head() ?? held, undefined);
  const proposals = (): MemoryProposal[] => (head()?.proposals ?? []).filter((proposal) => proposal.state === "pending");
  const lines = createMemo((): Line[] => {
    let before: string | undefined;
    return feed.pages().flatMap((page) => page.entries).map((entry): Line => {
      const own = entry.evaluation ? EVALUATION_TYPE : (entry.concept?.type ?? "-");
      const line = { entry, kind: own, heading: own !== before, cases: entry.evaluation !== undefined };
      before = own;
      return line;
    });
  });
  /** The entry that is open, asked by its name: the list holds a page of the entries, and this one may not be on it. */
  const open = useQuery("memory.list", () => (props.name ? { workspaceId: place.id(), name: props.name, limit: 1 } : undefined));
  const things = (): Thing[] => lines().map((line) => ({ name: line.entry.name, source: line.entry.source }));
  const filtered = (): boolean => words() !== "" || kind() !== undefined || trust() !== undefined;
  const kindName = (name: string): string => (name === EVALUATION_TYPE ? t("eval.cases") : name === "-" ? t("memory.kind.other") : name);
  const chips = (): Array<[string, number]> => Object.entries(head()?.kinds ?? {}).sort(([a], [b]) => (a === EVALUATION_TYPE ? 1 : b === EVALUATION_TYPE ? -1 : a.localeCompare(b)));
  const trusts = (): Array<[string, number]> => (["human-reviewed", "machine-confirmed", "unverified"] as const).flatMap((tier): Array<[string, number]> => (head()?.trusts[tier] ? [[tier, head()?.trusts[tier] as number]] : []));
  /** The heading of the cases, with the one way to run them all. */
  const CasesHeading = (): JSX.Element => (
    <div class="flex flex-col gap-2 border-t border-rule px-3 pb-2 pt-4" data-testid="cases-heading">
      <h2 class="t-text font-semibold text-ink">{t("eval.cases")}</h2>
      <p class="t-meta text-ink-3">{t("eval.cases.help")}</p>
      <Show when={place.can("admin")}><RunCases cases={[...(head()?.cases ?? [])]} label={tn("eval.runAll", head()?.cases.length ?? 0)} /></Show>
    </div>
  );
  const height = (line: Line): number => ROW + (line.heading ? (line.cases ? CASES : HEADING) : 0);
  const word = (line: Line): string => (line.heading && !line.cases ? kindName(line.kind) : "");
  const list = (): JSX.Element => (
    <div class={props.name ? "max-lg:hidden" : ""}>
      <div class="mb-2 flex flex-col gap-2" role="search">
        <div class="relative">
          <Icon name="lucide-search" class="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
          <TextInput size="md" type="search" class="[&_input]:ps-8" aria-label={t("memory.search")} placeholder={t("memory.search")} value={typed()} onInput={(event) => type(event.currentTarget.value)} />
        </div>
        <Show when={chips().length > 1 || kind() !== undefined}>
          <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("memory.kinds")}>
            <button type="button" class="chip" aria-pressed={kind() === undefined} onClick={() => setKind(undefined)}>{t("inbox.filter.all")}<span class="tabular text-ink-3">{chips().reduce((sum, [, n]) => sum + n, 0)}</span></button>
            <For each={chips()}>{([name, n]) => <button type="button" class="chip" aria-pressed={kind() === name} onClick={() => setKind(kind() === name ? undefined : name)}>{kindName(name)}<span class="tabular text-ink-3">{n}</span></button>}</For>
          </div>
        </Show>
        <Show when={trusts().length > 1 || trust() !== undefined}>
          <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("memory.trusts")}>
            <For each={trusts()}>{([name, n]) => <button type="button" class="chip" aria-pressed={trust() === name} onClick={() => setTrust(trust() === name ? undefined : name)}>{t(`memory.trust.${name as "unverified"}`)}<span class="tabular text-ink-3">{n}</span></button>}</For>
          </div>
        </Show>
        <p class="t-meta text-ink-3" role="status" aria-live="polite">{t("memory.found", { n: head()?.found ?? lines().length, total: head()?.total ?? lines().length })}</p>
      </div>
      <Show when={lines().length > 0 || feed.stale()} fallback={<NoMatch title={t("memory.noMatch")} description={t("memory.noMatch.text")} {...(filtered() ? { onClear: () => clear(), count: (words() ? 1 : 0) + (kind() ? 1 : 0) + (trust() ? 1 : 0) } : {})} />}>
        <div classList={{ "opacity-60": feed.stale() }} aria-busy={feed.stale()}>
          <Windowed items={lines()} key={(line) => line.entry.name} height={height} measure label={t("workspace.tab.memory")} class="flex flex-col gap-0.5" onNear={(last) => { if (last >= lines().length - 12) feed.loadMore(); }}>
            {(line) => (
              <li>
                <Show when={line().heading}><Show when={line().cases} fallback={<h2 class="mt-3 px-3 pb-1 t-meta font-semibold text-ink-3">{word(line())}</h2>}><CasesHeading /></Show></Show>
                <A href={props.href(line().entry.name)} end aria-current={props.name === line().entry.name ? "page" : undefined} class="row min-h-11 rounded-control hover:bg-wash aria-[current=page]:bg-wash-2 focus-visible:focus-ring">
                  <span class="flex min-w-0 flex-1 flex-col justify-center">
                  <span class="flex items-baseline justify-between gap-2"><span class="min-w-0 truncate t-text font-semibold text-ink" dir="auto">{titleOf(line().entry)}</span><Show when={line().entry.source !== "workspace"}><span class="shrink-0 t-meta text-ink-2">{line().entry.source}</span></Show></span>
                  <span class="flex flex-wrap items-center gap-2 t-meta text-ink-2">
                    <Show when={line().entry.evaluation} fallback={<Show when={line().entry.concept}>{(concept) => <>{t(`memory.trust.${concept().trust}`)}</>}</Show>}>
                      {(evaluation) => <Verdict state={evaluation().last?.state ?? "never"} words={lastWords(evaluation().last)} class="t-meta!" />}
                    </Show>
                  </span>
                  </span>
                </A>
              </li>
            )}
          </Windowed>
          <Show when={feed.busy()}><p class="px-3 py-2 t-meta text-ink-3" role="status">{t("common.loading")}</p></Show>
        </div>
      </Show>
    </div>
  );
  return (
    <Ready shape="split" data={head()} error={feed.error()} retry={feed.refetch}>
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
          <Things kind="memory" items={things()} name={props.name} href={props.href} creation={place.can("admin") ? creation : undefined} list={list()} empty={() => loaded().total === 0} autoOpen={() => !filtered()}
            exists={() => open.data() === undefined || open.data()?.entries.length === 1}>
            {(name, isNew) => <OwnFiles prefix={`memory/${name}.`}>{(files) => <Entry name={name} isNew={isNew} item={open.data()?.entries[0]} plays={place.brief.data()?.snapshot.plays ?? {}} files={files} back={props.href()} />}</OwnFiles>}
          </Things>
        </div>
      )}
    </Ready>
  );
}
