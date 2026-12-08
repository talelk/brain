import { createEffect, createSignal, For, lazy, onCleanup, onMount, Show, Suspense, type JSX } from "solid-js";
import { A, useLocation, useNavigate } from "@solidjs/router";
import { Avatar, createMediaQuery } from "@talelk/newui-atoms";
import { Menu } from "@talelk/newui-molecules";
import type { WorkspaceSummary } from "@brain/contracts";
import { command } from "../data/api";
import { link, updatedAt } from "../data/live";
import { useSession } from "../data/session";
import { LOCALES, locale, setLocale, t, type Locale } from "../i18n";
import { DESTINATIONS, hrefOf, inScope, whereabouts, type Destination } from "../lib/destinations";
import { ago } from "../lib/format";
import { density, setDensity, type Density } from "../lib/density";
import { setTheme, theme } from "../lib/theme";
import { Mark } from "./Mark";
import { PlatformBadge } from "./ui/Badges";
import { Icon } from "./ui/Icon";
import { NeedsCount } from "./ui/StateWord";

/** Search, whose code comes when it is first reached for. */
const searchPage = () => import("./Palette");
const Palette = lazy(async () => ({ default: (await searchPage()).Palette }));

/** What stands in the palette's place while its code comes: its field, which takes the keys at once, so nothing typed lands elsewhere. */
function SearchComing(props: { typed: string; onType: (words: string) => void; onClose: () => void }): JSX.Element {
  let dialog: HTMLDialogElement | undefined;
  let field: HTMLInputElement | undefined;
  onMount(() => queueMicrotask(() => { if (!dialog?.isConnected) return; if (!dialog.open) dialog.showModal(); field?.focus(); }));
  return (
    <dialog ref={dialog} class="palette" aria-label={t("palette.label")} onClose={() => props.onClose()}>
      <div class="flex items-center gap-2 border-b border-rule px-3">
        <Icon name="lucide-search" class="size-4 text-ink-3" />
        <input ref={field} type="text" aria-label={t("palette.label")} placeholder={t("palette.placeholder")} class="min-h-12 w-full border-0 bg-transparent t-read text-ink outline-none focus:ring-0" value={props.typed} onInput={(event) => props.onType(event.currentTarget.value)} />
        <button type="button" class="grid size-9 shrink-0 place-items-center rounded-control text-ink-3 hover:bg-wash hover:text-ink" aria-label={t("action.close")} onClick={() => dialog?.close()}><Icon name="lucide-x" /></button>
      </div>
      <p class="px-4 py-3 t-text text-ink-2" role="status">{t("common.loading")}</p>
    </dialog>
  );
}

const DENSITIES = ["comfortable", "compact"] as const;
const THEMES = [["light", "theme.light"], ["dark", "theme.dark"], ["system", "theme.system"]] as const;
const COLLAPSED_KEY = "brain.sidebar";
const readCollapsed = (): boolean => { try { return localStorage.getItem(COLLAPSED_KEY) === "1"; } catch { return false; } };
const writeCollapsed = (value: boolean): void => { try { localStorage.setItem(COLLAPSED_KEY, value ? "1" : "0"); } catch { /* a per-browser convenience only */ } };
const ALL = "*";
const NEW = "+new";
const FIND = "+find";
/** The workspaces the switcher lists before it sends the person to search: a menu of hundreds cannot be read, and Cmd-K finds one by its name. */
const LISTED = 12;
/** Long enough for a closing menu to have handed focus back to its button: the palette opens after that. */
const MENU_CLOSE_MS = 80;

/** The counts the navigation shows: what waits for the person, and what waits in the queue, of one workspace or all of them. */
function useCounts() {
  const session = useSession();
  const workspaces = (slug: string | undefined) => (session.overview.data()?.workspaces ?? []).filter((workspace) => slug === undefined || workspace.slug === slug);
  return {
    needs: (slug: string | undefined): number => workspaces(slug).reduce((sum, workspace) => sum + workspace.needsYou, 0),
    waiting: (slug: string | undefined): number => workspaces(slug).reduce((sum, workspace) => sum + workspace.attemptsWaiting, 0),
    updates: (id: string): number => session.overview.data()?.workspaces.find((workspace) => workspace.id === id)?.updates ?? 0,
  };
}

/** A workspace as a square with its initial. */
const Initial = (props: { name: string }): JSX.Element => <span class="grid size-6 shrink-0 place-items-center rounded-control bg-accent-soft t-meta font-semibold text-accent-text" aria-hidden="true">{props.name.slice(0, 1).toLocaleUpperCase()}</span>;

/**
 * Which workspace the app shows: one, or all of them. Choosing keeps the page where that makes sense. The person's workspaces are grouped
 * as theirs, shared with them and public, each with what waits there; an instance admin makes a new one here too.
 */
function Switcher(props: { compact?: boolean; icon?: boolean; onFind: () => void }): JSX.Element {
  const session = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  const counts = useCounts();
  const slug = (): string | undefined => whereabouts(location.pathname).slug;
  const everyone = (): readonly WorkspaceSummary[] => session.workspaces().filter((workspace) => workspace.status === "active" || workspace.slug === slug());
  /** Up to `LISTED` of them: the one open, then those that wait for the person, then the others as the person has them. */
  const active = (): readonly WorkspaceSummary[] => {
    const all = everyone();
    if (all.length <= LISTED) return all;
    const rank = (workspace: WorkspaceSummary): number => (workspace.slug === slug() ? -2 : counts.needs(workspace.slug) > 0 ? -1 : 0);
    const chosen = new Set([...all].sort((a, b) => rank(a) - rank(b)).slice(0, LISTED).map((workspace) => workspace.id));
    return all.filter((workspace) => chosen.has(workspace.id));
  };
  const current = (): WorkspaceSummary | undefined => session.workspaces().find((workspace) => workspace.slug === slug());
  const name = (): string => current()?.name ?? t("switcher.all");
  const groups = (): ReadonlyArray<{ label: "nav.workspaces.mine" | "nav.workspaces.shared" | "nav.workspaces.public"; list: readonly WorkspaceSummary[] }> => [
    { label: "nav.workspaces.mine" as const, list: active().filter((workspace) => !workspace.viaPublic && workspace.role === "admin") },
    { label: "nav.workspaces.shared" as const, list: active().filter((workspace) => !workspace.viaPublic && workspace.role !== "admin") },
    { label: "nav.workspaces.public" as const, list: active().filter((workspace) => workspace.viaPublic) },
  ].filter((group) => group.list.length > 0);
  /** Something waits in a workspace other than the one shown. */
  const elsewhere = (): boolean => current() !== undefined && counts.needs(undefined) - counts.needs(slug()) > 0;
  const select = (value: string): void => {
    if (value === NEW) navigate("/new");
    // The menu hands focus back to its button as it closes: the palette opens after that, or its field would lose focus to it.
    else if (value === FIND) setTimeout(props.onFind, MENU_CLOSE_MS);
    else navigate(inScope(location.pathname, value === ALL ? undefined : value));
  };
  const check = (on: boolean): JSX.Element => <Show when={on}><Icon name="lucide-check" class="size-4 text-accent-text" /></Show>;
  return (
    <Menu.Root onSelect={select}>
      <Menu.Trigger class={`relative flex min-w-0 items-center gap-2 rounded-control border border-rule bg-sheet text-start hover:border-rule-2 ${props.icon ? "size-10 justify-center" : props.compact ? "h-9 max-w-full px-1.5" : "h-11 w-full px-2"}`} aria-label={t("switcher.label", { name: name() })}>
        <Show when={current()} fallback={<span class="grid size-6 shrink-0 place-items-center rounded-control bg-wash-2 text-ink-2" aria-hidden="true"><Icon name="lucide-layers" class="size-4" /></span>}>{(workspace) => <Initial name={workspace().name} />}</Show>
        <Show when={!props.icon}>
          <span class="min-w-0 flex-1 truncate t-text font-medium text-ink" dir="auto">{name()}</span>
          <Icon name="lucide-chevrons-up-down" class="size-4 text-ink-3" />
        </Show>
        <Show when={elsewhere()}><span class="absolute -end-1 -top-1 size-2.5 rounded-full bg-needs ring-2 ring-paper"><span class="sr-only">{t("switcher.elsewhere")}</span></span></Show>
      </Menu.Trigger>
      <Menu.Content class="max-h-[min(70dvh,32rem)] min-w-60 overflow-y-auto">
        <Show when={everyone().length > LISTED}><Menu.Item value={FIND}><Icon name="lucide-search" class="size-4 text-ink-3" /><span class="flex-1">{t("switcher.find", { n: everyone().length })}</span></Menu.Item><Menu.Separator /></Show>
        <Menu.Item value={ALL}><Icon name="lucide-layers" class="size-4 text-ink-3" /><span class="flex-1">{t("switcher.all")}</span><NeedsCount n={counts.needs(undefined)} />{check(current() === undefined)}</Menu.Item>
        <For each={groups()}>
          {(group) => (<>
            <Menu.Separator />
            <Menu.ItemGroup>
              <Menu.Label>{t(group.label)}</Menu.Label>
              <For each={group.list}>
                {(workspace) => (
                  <Menu.Item value={workspace.slug}>
                    <Initial name={workspace.name} />
                    <span class="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"><span class="truncate" dir="auto">{workspace.name}</span><Show when={workspace.platform}><PlatformBadge /></Show><Show when={counts.updates(workspace.id) > 0}><span class="rounded-full border border-rule-2 px-1.5 t-meta text-ink-2">{t("packs.update.badge")}</span></Show></span>
                    <NeedsCount n={counts.needs(workspace.slug)} />
                    {check(slug() === workspace.slug)}
                  </Menu.Item>
                )}
              </For>
            </Menu.ItemGroup>
          </>)}
        </For>
                <Show when={session.user().instanceAdmin}><Menu.Separator /><Menu.Item value={NEW}><Icon name="lucide-plus" class="size-4" />{t("nav.newWorkspace")}</Menu.Item></Show>
      </Menu.Content>
    </Menu.Root>
  );
}

/** The five destinations, drawn from `DESTINATIONS` for the sidebar and the phone's bottom bar alike. */
function Destinations(props: { bar?: boolean; icons?: boolean }): JSX.Element {
  const location = useLocation();
  const counts = useCounts();
  const slug = (): string | undefined => whereabouts(location.pathname).slug;
  const here = (destination: Destination): boolean => whereabouts(location.pathname).destination === destination.id;
  /** What waits: for the person on Inbox, in the queue on Work. */
  const count = (destination: Destination): number => (destination.id === "inbox" ? counts.needs(slug()) : destination.id === "work" ? counts.waiting(slug()) : 0);
  const badge = (destination: Destination): JSX.Element => (
    <Show when={count(destination) > 0}>
      <Show when={destination.id === "inbox"} fallback={<span class="rounded-full bg-wash-2 px-1.5 t-meta tabular text-ink-2"><span class="sr-only">{t("queue.waiting")} </span>{count(destination)}</span>}>
        <NeedsCount n={count(destination)} />
      </Show>
    </Show>
  );
  return (
    <For each={DESTINATIONS}>
      {(destination) => (
        <A href={hrefOf(destination.id, slug())} class={props.bar ? "bottom-link" : `nav-link ${props.icons ? "justify-center !px-0" : ""}`} aria-current={here(destination) ? "page" : undefined} title={props.icons ? t(destination.label) : undefined} end>
          <Icon name={destination.icon} class="nav-icon size-5" />
          <span class={props.icons ? "sr-only" : props.bar ? "bottom-label" : "min-w-0 flex-1 truncate"}>{t(destination.label)}</span>
          <span class={props.bar ? "absolute top-1 start-1/2 ms-1" : props.icons ? "absolute -end-0.5 -top-0.5 scale-90" : ""}>{badge(destination)}</span>
        </A>
      )}
    </For>
  );
}

function Account(props: { compact?: boolean }): JSX.Element {
  const session = useSession();
  const navigate = useNavigate();
  const select = (value: string): void => {
    const [kind, choice] = value.split(":");
    if (kind === "lang") setLocale(choice as Locale);
    else if (kind === "theme") setTheme(choice as "light" | "dark" | "system");
    else if (kind === "density") setDensity(choice as Density);
    else if (kind === "profile") navigate("/profile");
    else void command("session.revoke", { sessionId: session.user().sessionId }).catch(() => undefined).finally(() => { session.refetch(); navigate("/"); });
  };
  const choice = (value: string, label: string, on: boolean): JSX.Element => (
    <Menu.Item value={value}><span class="flex-1">{label}</span><Show when={on}><Icon name="lucide-check" class="size-4 text-accent-text" /></Show></Menu.Item>
  );
  return (
    <Menu.Root onSelect={select}>
      <Menu.Trigger class={`flex items-center gap-2 rounded-control text-start hover:bg-wash-2 ${props.compact ? "size-10 justify-center" : "h-12 w-full px-1.5"}`} aria-label={t("nav.account", { name: session.user().name })}>
        <Avatar size={props.compact ? "md" : "lg"} theme="gray" label={session.user().name} />
        <Show when={!props.compact}>
          <span class="min-w-0 flex-1"><span class="block truncate t-text font-medium text-ink">{session.user().name}</span><span class="block truncate t-meta text-ink-3">{session.user().email}</span></span>
          <Icon name="lucide-chevrons-up-down" class="size-4 text-ink-3" />
        </Show>
      </Menu.Trigger>
      <Menu.Content>
        <Menu.Item value="profile:"><Icon name="lucide-user-round" class="size-4" />{t("nav.profile")}</Menu.Item>
        <Menu.Separator />
        <Menu.ItemGroup>
          <Menu.Label>{t("nav.language")}</Menu.Label>
          <For each={LOCALES}>{(entry) => choice(`lang:${entry.id}`, entry.label, locale() === entry.id)}</For>
        </Menu.ItemGroup>
        <Menu.Separator />
        <Menu.ItemGroup>
          <Menu.Label>{t("nav.theme")}</Menu.Label>
          <For each={THEMES}>{([id, label]) => choice(`theme:${id}`, t(label), theme() === id)}</For>
        </Menu.ItemGroup>
        <Menu.Separator />
        <Menu.ItemGroup>
          <Menu.Label>{t("nav.density")}</Menu.Label>
          <For each={DENSITIES}>{(id) => choice(`density:${id}`, t(`density.${id}`), density() === id)}</For>
        </Menu.ItemGroup>
        <Menu.Separator />
        <Menu.Item value="signout"><Icon name="lucide-log-out" class="size-4 rtl:rotate-180" />{t("nav.signOut")}</Menu.Item>
      </Menu.Content>
    </Menu.Root>
  );
}

/** Whether the page is current: live while the stream of changes is heard, reconnecting while it is not, offline when Brain cannot be reached. */
function Indicator(): JSX.Element {
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), 10_000);
  onCleanup(() => clearInterval(timer));
  return (
    <span class="inline-flex items-center gap-1.5 whitespace-nowrap t-meta text-ink-2" role="status" data-link={link()}>
      <Show when={link() !== "offline"} fallback={<Icon name="lucide-wifi-off" class="size-4 text-ink-3" />}>
        <span class={`size-2 rounded-full ${link() === "live" ? "bg-accent" : "working bg-ink-3"}`} aria-hidden="true" />
      </Show>
      <span>{t(`live.link.${link()}`)}</span>
      <span class="text-ink-3 max-lg:hidden">· {t("live.updated", { when: ago(updatedAt(), now()) })}</span>
    </span>
  );
}

const Brand = (props: { icon?: boolean }): JSX.Element => (
  <A href="/" class={`flex items-center gap-2 rounded-control text-ink ${props.icon ? "size-10 justify-center" : "px-1.5 py-1"}`} aria-label={t("nav.brand")} end>
    <Mark /><Show when={!props.icon}><span class="t-title tracking-tight">Brain</span></Show>
  </A>
);

/** The frame of every signed-in page: the navigation, the top bar with search and the live indicator, and the page under it. */
export function Shell(props: { children: JSX.Element }): JSX.Element {
  const location = useLocation();
  const phone = createMediaQuery("(max-width: 767px)");
  const narrow = createMediaQuery("(max-width: 1023px)");
  const [collapsed, setCollapsed] = createSignal(readCollapsed());
  const [searching, setSearching] = createSignal(false);
  /** Search is made the first time it is opened, and stays. */
  const [searched, setSearched] = createSignal(false);
  /** What was typed while the palette's code was still coming. */
  const [early, setEarly] = createSignal("");
  const search = (): void => { if (!searching()) setEarly(""); setSearching(true); setSearched(true); };
  const reachSearch = (): void => void searchPage().catch(() => undefined);
  const shortcut = (event: KeyboardEvent): void => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); search(); } };
  document.addEventListener("keydown", shortcut);
  onCleanup(() => document.removeEventListener("keydown", shortcut));
  const icons = (): boolean => narrow() || collapsed();
  let main: HTMLElement | undefined;
  /** A new page starts at its top; a filter or a tab of the same page keeps its place. */
  createEffect((before: string | undefined) => { const path = location.pathname; if (before !== undefined && before !== path) main?.scrollTo({ top: 0 }); return path; });
  return (
    <>
      <a class="skip-link" href="#app-shell-content" onClick={(event) => { event.preventDefault(); main?.focus(); }}>{t("shell.skip")}</a>
      <div class="flex h-dvh min-h-0 overflow-hidden bg-paper text-ink" data-slot="app-shell">
        <Show when={!phone()}>
          <aside class={`flex h-full shrink-0 flex-col gap-3 border-e border-rule bg-surface-sidebar p-2 ${icons() ? "w-14 items-center" : "w-60"}`} data-slot="app-shell-sidebar">
            <div class={`flex items-center ${icons() ? "flex-col gap-1" : "justify-between"}`}>
              <Brand icon={icons()} />
              <Show when={!narrow()}>
                <button type="button" class="grid size-8 place-items-center rounded-control text-ink-3 hover:bg-wash-2 hover:text-ink" aria-label={t(collapsed() ? "shell.expand" : "shell.collapse")} aria-pressed={collapsed()} onClick={() => { setCollapsed(!collapsed()); writeCollapsed(collapsed()); }}>
                  <Icon name={collapsed() ? "lucide-panel-left-open" : "lucide-panel-left-close"} class="size-4 rtl:-scale-x-100" />
                </button>
              </Show>
            </div>
            <Switcher icon={icons()} onFind={search} />
            <nav aria-label={t("nav.main")} class="flex min-h-0 w-full flex-1 flex-col gap-1 overflow-y-auto"><Destinations icons={icons()} /></nav>
            <Account compact={icons()} />
          </aside>
        </Show>
        <div class="flex min-w-0 flex-1 flex-col">
          <header class="flex min-h-13 shrink-0 items-center gap-2 border-b border-rule bg-paper px-4 sm:px-6" data-slot="app-shell-header">
            <Show when={phone()}>
              <Brand icon />
              <div class="min-w-0 max-w-[11rem]"><Switcher compact onFind={search} /></div>
            </Show>
            <span class="ms-auto flex shrink-0 items-center gap-2 sm:gap-3">
              <Indicator />
              <button type="button" class="flex h-9 min-w-9 items-center justify-center gap-2 rounded-control border border-rule bg-sheet px-2 t-text text-ink-2 hover:border-rule-2 hover:text-ink" aria-label={t("palette.open")} aria-keyshortcuts="Control+K Meta+K" onClick={search} onPointerEnter={reachSearch} onFocus={reachSearch}>
                <Icon name="lucide-search" class="size-4" /><span class="max-lg:hidden">{t("palette.search")}</span><kbd class="rounded-[4px] bg-wash-2 px-1 t-meta text-ink-2 max-md:hidden" dir="ltr">{navigator.platform.startsWith("Mac") ? "⌘K" : "Ctrl K"}</kbd>
              </button>
              <Show when={phone()}><Account compact /></Show>
            </span>
          </header>
          <Show when={link() === "offline"}>
            <p class="enter flex items-center gap-2 border-b border-dashed border-rule-2 bg-wash-2 px-4 py-2 t-text text-ink sm:px-6" role="alert" data-testid="offline-banner"><Icon name="lucide-wifi-off" class="size-4" />{t("offline.banner")}</p>
          </Show>
          <main id="app-shell-content" ref={main} tabindex="-1" class="relative min-h-0 flex-1 overflow-y-auto overflow-x-clip overscroll-contain outline-none" data-slot="app-shell-content">
            <div class="px-4 pb-10 pt-4 sm:px-6 sm:pt-5" style={{ "padding-bottom": "calc(2.5rem + var(--bottom-bar))" }} data-route={location.pathname}>{props.children}</div>
          </main>
        </div>
        <Show when={phone()}>
          <nav aria-label={t("nav.main")} class="fixed inset-x-0 bottom-0 z-40 flex border-t border-rule bg-sheet pb-[env(safe-area-inset-bottom)]" data-slot="app-shell-bottom"><Destinations bar /></nav>
        </Show>
      </div>
      <Show when={searched()}>
        <Suspense fallback={<Show when={searching()}><SearchComing typed={early()} onType={setEarly} onClose={() => setSearching(false)} /></Show>}>
          <Palette open={searching()} onOpenChange={setSearching} begun={early()} />
        </Suspense>
      </Show>
    </>
  );
}
