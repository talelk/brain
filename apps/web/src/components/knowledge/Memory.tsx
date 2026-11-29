import { createSignal, Show, type JSX } from "solid-js";
import { A, useNavigate, useSearchParams } from "@solidjs/router";
import { Badge, Button } from "@talelk/newui-atoms";
import type { ConceptFacts, FileEntry, Language, MemoryItem, MemoryProposal, Workspace } from "@brain/contracts";
import { conceptText, isReserved, isStale, readConcept } from "@brain/contracts/okf";
import { command, query, useAction, useQuery } from "../../data/api";
import { usePlace } from "../../data/session";
import { locale, t, tn } from "../../i18n";
import { ago } from "../../lib/format";
import { paths } from "../../lib/files";
import { isSlug, slugify } from "../../lib/model";
import { bodyWithout } from "../../lib/documents";
import { MarkdownEditor, problemsOf, SaveBar, useWrite } from "../forms";
import { Markdown } from "../Markdown";
import { Keyed } from "../bits";
import { Failure, Ready, Loading } from "../ui/states";
import { Icon } from "../ui/Icon";
import { done } from "../ui/toast";
import { Things, ThingPane, type Creation, type Thing } from "../things/Things";

const creation: Creation = { name: slugify, valid: isSlug, path: (name) => paths.memory(name), reserved: isReserved, rule: "workspace.new.name.slug" };
const owns = (name: string) => (file: FileEntry): boolean => file.path === paths.memory(name) || file.path === paths.memoryIn(name, "fr") || file.path === paths.memoryIn(name, "ar");
const titleOf = (entry: Pick<MemoryItem, "title" | "titles">): string => (locale() === "en" ? undefined : entry.titles[locale() as Language]) ?? entry.title;

/** What the format says of an entry: its kind, who checked it, and whether it still holds. Green only when a person reviewed it. */
function Facts(props: { facts: ConceptFacts }): JSX.Element {
  const reviewed = (): boolean => props.facts.trust === "human-reviewed" && !isStale(props.facts, Date.now());
  return (
    <p class="flex flex-wrap items-center gap-1.5" data-testid="trust">
      <Badge theme="gray" size="md" label={props.facts.type} />
      <Badge theme={reviewed() ? "green" : "gray"} size="md" prefix={<Icon name={reviewed() ? "lucide-badge-check" : "lucide-circle-dashed"} class="size-3" />} label={t(`memory.trust.${props.facts.trust}`)} />
      <Show when={props.facts.status}>{(status) => <Badge theme="gray" size="md" label={status() === "draft" || status() === "deprecated" ? t(`memory.status.${status() as "draft" | "deprecated"}`) : status()} />}</Show>
      <Show when={isStale(props.facts, Date.now())}><Badge theme="gray" size="md" label={t("memory.stale")} /></Show>
    </p>
  );
}

/** A change an agent proposes to the memory, read as the text it will be, for an admin to accept or reject. */
function Proposal(props: { proposal: MemoryProposal }): JSX.Element {
  const place = usePlace();
  const decide = useAction(async (decision: "accept" | "reject") => { await command("memory.decide", { workspaceId: place.id(), proposalId: props.proposal.id, decision }); done(t(decision === "accept" ? "memory.accepted" : "memory.rejected")); });
  return (
    <li class="rounded-card border border-(--needs-line) bg-sheet p-4">
      <p class="t-text font-semibold text-needs-text">{t("memory.proposal", { by: props.proposal.proposedBy, when: ago(props.proposal.at) })}</p>
      <h3 class="mt-1 t-head text-ink" dir="auto">{props.proposal.title}</h3>
      <p class="t-meta text-ink-3" dir="auto">{props.proposal.type}</p>
      <div class="mt-3 max-h-64 overflow-auto rounded-card bg-paper px-4 py-3" tabindex="0" role="region" aria-label={props.proposal.title}><Markdown page text={props.proposal.body} /></div>
      <Failure error={decide.error()} class="mt-3" />
      <Show when={place.can("admin")} fallback={<p class="mt-3 t-text text-ink-2">{t("memory.proposal.admin")}</p>}>
        <div class="mt-4 flex flex-wrap items-center gap-2">
          <Button variant="solid" theme="blue" size="md" loading={decide.busy()} onClick={() => void decide.run("accept")}>{t("memory.accept")}</Button>
          <Button variant="outline" size="md" disabled={decide.busy()} onClick={() => void decide.run("reject")}>{t("memory.reject")}</Button>
          <Show when={props.proposal.taskId}>{(taskId) => <A class="link ms-auto t-text" href={place.to(`/tasks/${taskId()}`)}>{t("memory.proposal.task")}</A>}</Show>
        </div>
      </Show>
    </li>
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
      description={facts()?.description} actions={<Show when={!readOnly() && !editing()}><Button variant="outline" size="md" iconLeft="lucide-pencil" onClick={() => setEditing(true)}>{t("action.edit")}</Button></Show>}>
      <Show when={editing()} fallback={
        <div class="flex flex-col gap-4">
          <Show when={facts()}>{(known) => <Facts facts={known()} />}</Show>
          <Show when={body() !== undefined} fallback={<Show when={(lang() ? translated : file).error()} fallback={<Loading />}><Failure error={(lang() ? translated : file).error()} /></Show>}>
            <Show when={body()?.trim()} fallback={<p class="t-text text-ink-3">{t("memory.empty.body")}</p>}><Markdown page text={body() ?? ""} /></Show>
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
  const items = (entries: readonly MemoryItem[]): Thing[] => entries.map((entry) => {
    const concept = props.workspace.snapshot.memory.find((one) => one.name === entry.name)?.concept;
    return { name: entry.name, title: titleOf(entry), source: entry.source, lead: concept ? <>{concept.type} · {t(`memory.trust.${concept.trust}`)}</> : undefined };
  });
  return (
    <Ready shape="split" data={memory.data()} error={memory.error()} retry={memory.refetch}>
      {(loaded) => (
        <div class="flex flex-col gap-5">
          <Show when={proposals().length > 0}>
            <section aria-labelledby="proposals" class="flex flex-col gap-3">
              <h2 id="proposals" class="t-head text-ink">{tn("memory.proposals", proposals().length)}</h2>
              <ul class="flex flex-col gap-3"><Keyed each={proposals()} by={(proposal) => proposal.id}>{(proposal) => <Proposal proposal={proposal()} />}</Keyed></ul>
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
