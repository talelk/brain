import { createEffect, createMemo, createSignal, Show, type JSX } from "solid-js";
import { A, useNavigate, useSearchParams } from "@solidjs/router";
import { Button, TextInput } from "@talelk/newui-atoms";
import { PaneLayout } from "@talelk/newui-templates";
import type { FileEntry } from "@brain/contracts";
import { command, useAction } from "../../data/api";
import { usePlace } from "../../data/session";
import { t, type MessageKey } from "../../i18n";
import { ConfirmButton } from "../bits";
import { Windowed, scaled } from "../work/Windowed";
import { Disclosure } from "../ui/Disclosure";
import { Empty, Failure } from "../ui/states";
import { Icon } from "../ui/Icon";

/**
 * The things of one kind a workspace has (agents, tools, Plays, memory entries, skills): a list, and beside it the one open. A phone
 * shows one of the two. Used by Knowledge and by Settings.
 */
export interface Thing {
  readonly name: string;
  /** Its name for people; the name itself when it has none. */
  readonly title?: string | undefined;
  /** A line above the description: what a tool may do, who uses a skill. */
  readonly lead?: JSX.Element;
  readonly text?: string | undefined;
  /** `workspace`, or the pack whose files it is. */
  readonly source: string;
  /** Said before it in the list: the first of a group of its own. */
  readonly heading?: JSX.Element;
}
export type ThingKind = "agents" | "tools" | "plays" | "memory" | "skills";

/** A list of more things than this can be narrowed by typing. */
const FILTER_FROM = 8;

/** How a thing of one kind is made: the name a person types becomes the name its file takes. */
export interface Creation {
  readonly name: (typed: string) => string;
  readonly valid: (name: string) => boolean;
  readonly path: (name: string) => string;
  /** Names the format keeps for itself. */
  readonly reserved?: (name: string) => boolean;
  /** What to say of a name that cannot be used. */
  readonly rule: MessageKey;
}

function NewThing(props: { kind: ThingKind; creation: Creation; items: readonly Thing[]; onCreate: (name: string, title: string) => void }): JSX.Element {
  const [typed, setTyped] = createSignal<string>();
  const name = (): string => props.creation.name((typed() ?? "").trim());
  const same = (): Thing | undefined => props.items.find((item) => item.name === name());
  const taken = (): boolean => same()?.source === "workspace";
  const reserved = (): boolean => props.creation.reserved?.(name()) === true;
  const valid = (): boolean => (typed() ?? "").trim() === "" || (name() !== "" && !taken() && !reserved());
  const create = (): void => { if (name() !== "" && props.creation.valid(name()) && !taken() && !reserved()) { props.onCreate(name(), (typed() ?? "").trim()); setTyped(undefined); } };
  return (
    <Show when={typed() !== undefined} fallback={<Button variant="ghost" size="md" class="mt-2" iconLeft="lucide-plus" onClick={() => setTyped("")}>{t(`workspace.new.${props.kind}`)}</Button>}>
      <form class="mt-3 flex w-full min-w-64 max-w-full flex-col gap-2 rounded-card border border-rule bg-sheet p-3 text-start" onSubmit={(event) => { event.preventDefault(); create(); }}>
        <TextInput size="md" label={t("workspace.new.name")} description={t("workspace.new.name.help")} error={valid() ? undefined : reserved() ? t("workspace.new.reserved", { name: name() }) : taken() ? t("workspace.new.exists", { name: name() }) : t(props.creation.rule)} value={typed() ?? ""} onInput={(event) => setTyped(event.currentTarget.value)} autofocus />
        <Show when={name() !== ""}>
          <Show when={same() && !taken()}><p class="t-text text-ink-2">{t("workspace.new.replaces", { pack: same()?.source ?? "" })}</p></Show>
          <Disclosure><p class="t-text text-ink-2" data-testid="file-preview">{t("workspace.new.preview")} <code class="t-code code-ltr">{props.creation.path(name())}</code></p></Disclosure>
        </Show>
        <div class="flex gap-2">
          <Button type="submit" variant="solid" theme="blue" size="md" disabled={name() === "" || !valid()}>{t("workspace.new.create")}</Button>
          <Button variant="ghost" size="md" onClick={() => setTyped(undefined)}>{t("action.cancel")}</Button>
        </div>
      </form>
    </Show>
  );
}

export function Things(props: {
  kind: ThingKind;
  items: readonly Thing[];
  /** The one open, by name; empty for none. */
  name: string;
  /** The address of the list, or of one thing in it. */
  href: (name?: string) => string;
  creation?: Creation | undefined;
  /**
   * A list that is its own (searched, grouped and read a page at a time: Memory) in place of the default one, with: whether the open thing
   * exists when it is not among `items`, and whether the kind has nothing at all (a list a search leaves empty is not that).
   */
  list?: JSX.Element | undefined;
  exists?: (() => boolean) | undefined;
  empty?: (() => boolean) | undefined;
  /** Whether the first thing opens by itself on a wide screen; a list that is narrowed by what a person typed does not. */
  autoOpen?: (() => boolean) | undefined;
  /** The open thing. `isNew` is true while it has no file yet. */
  children: (name: string, isNew: boolean) => JSX.Element;
}): JSX.Element {
  const navigate = useNavigate();
  const [search] = useSearchParams<{ new?: string }>();
  const exists = (): boolean => (props.exists ? props.exists() : props.items.some((item) => item.name === props.name));
  const isNew = (): boolean => !exists() && search.new !== undefined;
  /** On a wide screen a list never opens beside an empty panel: its first item is open already. A phone keeps the list first. */
  createEffect(() => {
    const first = props.items[0];
    if (!props.name && first && search.new === undefined && (props.autoOpen?.() ?? true) && window.matchMedia("(min-width: 1024px)").matches) navigate(props.href(first.name), { replace: true });
  });
  const create = (): JSX.Element => <Show when={props.creation}>{(creation) => <NewThing kind={props.kind} creation={creation()} items={props.items} onCreate={(name, title) => navigate(`${props.href(name)}?new=1&title=${encodeURIComponent(title)}`)} />}</Show>;
  const [typed, setTyped] = createSignal("");
  /** A long list can be narrowed by the words of its names, titles and texts. */
  const shown = createMemo((): readonly Thing[] => {
    const words = typed().trim().toLowerCase();
    return words === "" ? props.items : props.items.filter((item) => [item.name, item.title, item.text].some((part) => part?.toLowerCase().includes(words)));
  });
  const list = (): JSX.Element => (
    <div class={props.name ? "max-lg:hidden" : ""}>
      <Show when={props.items.length > FILTER_FROM}>
        <div class="relative mb-2" role="search">
          <Icon name="lucide-search" class="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
          <TextInput size="md" type="search" class="[&_input]:ps-8" aria-label={t("things.search")} placeholder={t("things.search")} value={typed()} onInput={(event) => setTyped(event.currentTarget.value)} />
        </div>
      </Show>
      <Show when={shown().length > 0 || typed().trim() === ""} fallback={<p class="px-3 py-2 t-text text-ink-3" role="status">{t("files.noMatch")}</p>}>
      {/* Drawn a window at a time: a workspace of hundreds of Plays or tools stays a few hundred elements. A row's height is measured once it is drawn. */}
      <Windowed measure items={shown()} key={(item) => item.name} height={(item) => scaled(item.heading ? 104 : 72)} label={t(`workspace.tab.${props.kind}`)}>
          {(item) => (
            <li class={`pb-0.5 ${item().heading ? "pt-3" : ""}`}>
              {item().heading}
              <A href={props.href(item().name)} end aria-current={props.name === item().name ? "page" : undefined} class="flex min-h-11 flex-col justify-center rounded-control px-3 py-2 hover:bg-wash aria-[current=page]:bg-wash-2 focus-visible:focus-ring">
                <span class="flex items-baseline justify-between gap-2"><span class={`min-w-0 truncate t-text font-semibold text-ink ${item().title ? "" : "t-code"}`} dir="auto">{item().title ?? item().name}</span><Show when={item().source !== "workspace"}><span class="shrink-0 t-meta text-ink-2">{item().source}</span></Show></span>
                <Show when={item().lead}><span class="flex flex-wrap items-center gap-2 t-meta text-ink-2">{item().lead}</span></Show>
                <Show when={item().text}><span class="line-clamp-2 t-meta text-ink-2" dir="auto">{item().text}</span></Show>
              </A>
            </li>
          )}
      </Windowed>
      </Show>
      {create()}
    </div>
  );
  return (
    // A list with nothing in it is the page's one empty state, with the one way to put something in it.
    <Show when={!(props.empty ? props.empty() : props.items.length === 0) || props.name !== ""} fallback={<Empty bordered icon="lucide-file-plus" title={t(`workspace.empty.${props.kind}`)} description={t(`workspace.about.${props.kind}`)} action={props.creation ? create() : undefined} />}>
    <PaneLayout active={props.name ? "end" : "start"} defaultSize={30} minStartSize={22} maxStartSize={45} resizeLabel={t("workspace.resize")} start={<div class="lg:pe-5">{props.list ? <div>{props.list}<div class={props.name ? "max-lg:hidden" : ""}>{create()}</div></div> : list()}</div>}
      end={
        <div class="min-w-0 lg:ps-6">
          <Show when={props.name} keyed fallback={<div class="max-lg:hidden"><Empty bordered icon="lucide-mouse-pointer-click" title={t(`workspace.pick.${props.kind}`)} description={t(`workspace.about.${props.kind}`)} /></div>}>
            {(current) => (
              <>
                <A href={props.href()} class="link mb-3 inline-flex min-h-9 items-center gap-1 t-text lg:hidden" end><Icon name="lucide-chevron-left" class="size-4 rtl:rotate-180" />{t(`workspace.tab.${props.kind}`)}</A>
                <Show when={exists() || isNew()} fallback={<Empty bordered title={t("workspace.notFound", { name: current })} />}>{props.children(current, isNew())}</Show>
              </>
            )}
          </Show>
        </div>
      } />
    </Show>
  );
}

/** Where a thing comes from, in words. */
function origin(files: readonly FileEntry[], fallback: string): string {
  const mine = files.filter((file) => file.source === "workspace");
  const replaced = mine.find((file) => file.replaces)?.replaces;
  if (replaced) return t("workspace.source.replaces", { pack: replaced });
  if (mine.length > 0) return t("workspace.source.workspace");
  return t("workspace.source.pack", { pack: files[0]?.source ?? fallback });
}

/**
 * The open thing: its heading, where it comes from, what an admin may do with its files (delete them, or go back to the pack's), and the
 * thing itself.
 */
export function ThingPane(props: { title: string; /** The heading is a name in code, such as an agent's. */ code?: boolean; /** The files that make it. */ files: readonly FileEntry[]; source: string; isNew: boolean; readOnly: boolean; description?: string | undefined; meta?: JSX.Element; actions?: JSX.Element; back: string; /** Said above a pack's thing that an admin may change. */ packNote?: boolean; children: JSX.Element }): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const own = (): readonly FileEntry[] => props.files.filter((file) => file.source === "workspace");
  const remove = useAction(async () => {
    await command("file.delete", { workspaceId: place.id(), paths: own().map((file) => file.path), message: `Remove ${props.title}` });
    navigate(props.back);
  });
  const replaces = (): boolean => own().some((file) => file.replaces);
  return (
    <article class="rounded-card border border-rule bg-sheet p-4 sm:p-6" aria-label={props.title}>
      <header class="mb-5 flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div class="min-w-0 flex-1 basis-56">
          <h2 class={`t-title text-ink [overflow-wrap:anywhere] ${props.code ? "t-code !text-heading" : ""}`} dir="auto">{props.title}</h2>
          <Show when={props.description}><p class="mt-1 t-read text-ink" dir="auto">{props.description}</p></Show>
          <p class="mt-1 flex flex-wrap items-center gap-2 t-meta text-ink-3">{props.isNew ? t("workspace.source.new") : origin(props.files, props.source)}{props.meta}</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          {props.actions}
          <Show when={!props.readOnly && own().length > 0}>
            <ConfirmButton label={replaces() ? t("workspace.revert") : t("action.delete")} confirm={replaces() ? t("workspace.revert.confirm") : t("workspace.delete.confirm", { name: props.title })} busy={remove.busy()} onConfirm={() => void remove.run()} />
          </Show>
        </div>
      </header>
      <Failure error={remove.error()} class="mb-4" />
      <Show when={props.packNote !== false && !props.readOnly && !props.isNew && props.files.length > 0 && own().length === 0}><p class="mb-5 rounded-control bg-wash px-4 py-3 t-text text-ink-2">{t("workspace.packNote")}</p></Show>
      {props.children}
    </article>
  );
}
