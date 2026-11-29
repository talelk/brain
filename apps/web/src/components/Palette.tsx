import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, type JSX } from "solid-js";
import { useLocation, useNavigate } from "@solidjs/router";
import { query } from "../data/api";
import { useSession } from "../data/session";
import { t } from "../i18n";
import { DESTINATIONS, hrefOf, whereabouts } from "../lib/destinations";
import { searchCommands, type CommandEntry } from "../lib/commands";
import { newGoalHref, startable } from "./NewGoal";
import { Icon } from "./ui/Icon";

/** The server is asked once the person has stopped typing. */
const SETTLE_MS = 200;
const FOUND = 8;

/**
 * Cmd-K (Ctrl-K): actions, pages and workspaces by name, and goals found by the words of their title or text, on the server, across every
 * workspace the person sees. A combobox: focus stays in the field and the arrows move the highlight.
 */
export function Palette(props: { open: boolean; onOpenChange: (open: boolean) => void }): JSX.Element {
  const session = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  const [typed, setTyped] = createSignal("");
  const [at, setAt] = createSignal(0);
  const [found, setFound] = createSignal<readonly CommandEntry[]>([]);
  let dialog: HTMLDialogElement | undefined;
  let field: HTMLInputElement | undefined;
  let list: HTMLDivElement | undefined;
  const place = (id: string) => session.workspaces().find((workspace) => workspace.id === id);
  const slug = (): string | undefined => whereabouts(location.pathname).slug;

  const fixed = createMemo((): CommandEntry[] => {
    const active = session.workspaces().filter((workspace) => workspace.status === "active");
    const here = active.find((workspace) => workspace.slug === slug());
    const starts = startable(session.workspaces());
    const actions = t("palette.actions");
    const pages = t("palette.pages");
    const goalAction = (workspace: { slug: string; name: string }, named: boolean): CommandEntry => ({ id: `new-goal-${workspace.slug}`, group: actions, icon: "lucide-plus", label: named ? t("palette.newGoal.in", { name: workspace.name }) : t("work.newGoal"), keywords: `goal ${t("work.newGoal")} ${workspace.name}`, href: newGoalHref(workspace.slug) });
    const mine = starts.find((workspace) => workspace.slug === slug());
    const newGoals = mine ? [goalAction(mine, false)] : starts.length === 1 ? [goalAction(starts[0]!, false)] : starts.map((workspace) => goalAction(workspace, true));
    const out: CommandEntry[] = [
      ...newGoals,
      { id: "open-inbox", group: actions, icon: "lucide-inbox", label: t("palette.openInbox"), keywords: "inbox decisions approvals", href: hrefOf("inbox", here?.slug) },
    ];
    const base = here ? `/w/${here.slug}` : "";
    for (const destination of DESTINATIONS) out.push({ id: destination.id, group: pages, icon: destination.icon, label: t(destination.label), href: hrefOf(destination.id, here?.slug) });
    out.push(
      { id: "queue", group: pages, icon: "lucide-list-ordered", label: t("work.tab.queue"), keywords: "queue waiting runners slots", href: `${base}/work/queue` },
      { id: "scheduled", group: pages, icon: "lucide-calendar-clock", label: t("work.tab.scheduled"), keywords: "schedules cron triggers", href: `${base}/work/scheduled` },
      { id: "live", group: pages, icon: "lucide-activity", label: t("nav.live"), keywords: "live wall ambient flow activity", href: `${base}/live` },
      { id: "village", group: pages, icon: "lucide-castle", label: t("nav.village"), keywords: "village game map heroes", href: `${base}/live?view=village` },
      { id: "insights", group: pages, icon: "lucide-chart-no-axes-combined", label: t("nav.insights"), keywords: "insights heatmap statistics cost time failures", href: `${base}/insights` },
      { id: "profile", group: pages, icon: "lucide-user-round", label: t("nav.profile"), keywords: "profile account password sessions", href: "/profile" },
    );
    if (session.user().instanceAdmin) out.push(
      { id: "users", group: pages, icon: "lucide-users-round", label: t("nav.users"), keywords: "users people invite groups accounts", href: "/users" },
      { id: "new-workspace", group: pages, icon: "lucide-plus", label: t("nav.newWorkspace"), href: "/new" },
    );
    if (here) {
      const knowledge = ["memory", "plays", ...(here.platform === "admin" && here.role === "admin" ? ["packs" as const] : [])] as const;
      const settings = ["general", "agents", "team", "tools", "projects", "people", "health", "files"] as const;
      for (const tab of knowledge) out.push({ id: `ws-${tab}`, group: here.name, icon: "lucide-book-open", label: `${t("nav.knowledge")}: ${t(`workspace.tab.${tab as "memory"}`)}`, keywords: here.name, href: `/w/${here.slug}/knowledge/${tab}` });
      for (const tab of settings) out.push({ id: `ws-${tab}`, group: here.name, icon: "lucide-settings", label: `${t("nav.settings")}: ${t(`workspace.tab.${tab}`)}`, keywords: here.name, href: `/w/${here.slug}/settings/${tab}` });
    }
    for (const workspace of active) out.push({ id: `workspace-${workspace.slug}`, group: t("nav.workspaces"), icon: "lucide-folder-git-2", label: workspace.name, href: `/w/${workspace.slug}` });
    return out;
  });

  /** Goals on screen now (waiting and running), offered before the person types. */
  const recent = createMemo((): CommandEntry[] => {
    const view = session.overview.data();
    const seen = new Set<string>();
    return [...(view?.needsYou ?? []), ...(view?.running ?? [])].flatMap((goal): CommandEntry[] => {
      const workspace = place(goal.workspaceId);
      if (!workspace || seen.has(goal.rootId)) return [];
      seen.add(goal.rootId);
      return [{ id: `goal-${goal.rootId}`, group: t("palette.goals"), icon: "lucide-target", label: goal.goalTitle, hint: workspace.name, href: `/w/${workspace.slug}/tasks/${goal.rootId}` }];
    }).slice(0, FOUND);
  });

  /** Goals the server finds by the words typed, in their title or their text. */
  createEffect(on(() => [props.open, typed().trim()] as const, ([open, words]) => {
    setFound([]);
    if (!open || words.length < 2) return;
    let stale = false;
    const timer = setTimeout(() => {
      query("tasks.list", { search: words.slice(0, 200), rootsOnly: true, limit: FOUND }).then((answer) => {
        if (stale) return;
        setFound(answer.tasks.flatMap((task): CommandEntry[] => {
          const workspace = place(task.workspaceId);
          return workspace ? [{ id: `found-${task.id}`, group: t("palette.goals"), icon: "lucide-target", label: task.title, hint: workspace.name, href: `/w/${workspace.slug}/tasks/${task.id}` }] : [];
        }));
      }, () => undefined);
    }, SETTLE_MS);
    onCleanup(() => { stale = true; clearTimeout(timer); });
  }));

  const entries = createMemo((): readonly CommandEntry[] => (typed().trim() === "" ? [...fixed(), ...recent()] : [...searchCommands(fixed(), typed()), ...found()]));
  const groups = createMemo((): string[] => [...new Set(entries().map((entry) => entry.group))]);
  /** The options in the order they are drawn: group by group. */
  const ordered = createMemo((): readonly CommandEntry[] => groups().flatMap((group) => entries().filter((entry) => entry.group === group)));
  createEffect(on(typed, () => setAt(0)));
  createEffect(on(() => props.open, (open) => {
    if (open) { setTyped(""); setAt(0); if (dialog && !dialog.open) dialog.showModal(); queueMicrotask(() => field?.focus()); }
    else if (dialog?.open) dialog.close();
  }));
  const shortcut = (event: KeyboardEvent): void => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); props.onOpenChange(true); } };
  document.addEventListener("keydown", shortcut);
  onCleanup(() => document.removeEventListener("keydown", shortcut));
  const choose = (entry: CommandEntry | undefined): void => { if (!entry) return; props.onOpenChange(false); navigate(entry.href); };
  const move = (event: KeyboardEvent): void => {
    const count = ordered().length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (count > 0) setAt((now) => (now + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
      queueMicrotask(() => list?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }));
    } else if (event.key === "Enter") { event.preventDefault(); choose(ordered()[at()]); }
  };
  const optionId = (entry: CommandEntry): string => `palette-option-${entry.id}`;
  return (
    <dialog ref={dialog} class="palette floating" aria-label={t("palette.label")} onClose={() => props.onOpenChange(false)} onClick={(event) => { if (event.target === dialog) props.onOpenChange(false); }}>
      <Show when={props.open}>
        <div class="flex max-h-[min(70dvh,32rem)] flex-col">
          <div class="flex items-center gap-2 border-b border-rule px-3">
            <Icon name="lucide-search" class="size-4 text-ink-3" />
            <input ref={field} type="text" role="combobox" aria-expanded="true" aria-controls="palette-list" aria-autocomplete="list" aria-activedescendant={ordered()[at()] ? optionId(ordered()[at()]!) : undefined}
              aria-label={t("palette.label")} placeholder={t("palette.placeholder")} class="min-h-12 w-full border-0 bg-transparent t-read text-ink outline-none focus:ring-0" value={typed()} onInput={(event) => setTyped(event.currentTarget.value)} onKeyDown={move} />
            <button type="button" class="grid size-9 shrink-0 place-items-center rounded-control text-ink-3 hover:bg-wash hover:text-ink" aria-label={t("action.close")} onClick={() => props.onOpenChange(false)}><Icon name="lucide-x" /></button>
          </div>
          <div ref={list} id="palette-list" role="listbox" aria-label={t("palette.label")} class="min-h-0 flex-1 overflow-y-auto p-1.5">
            <For each={groups()}>
              {(group) => (
                <div role="group" aria-label={group}>
                  <p class="px-2.5 pb-1 pt-2 t-meta font-semibold text-ink-3" aria-hidden="true">{group}</p>
                  <For each={entries().filter((entry) => entry.group === group)}>
                    {(entry) => {
                      const index = (): number => ordered().findIndex((other) => other.id === entry.id);
                      return (
                        <div id={optionId(entry)} role="option" aria-selected={index() === at()} class="flex min-h-11 cursor-pointer items-center gap-3 rounded-control px-2.5 py-1.5 aria-selected:bg-wash-2" onPointerMove={() => setAt(index())} onClick={() => choose(entry)}>
                          <Icon name={entry.icon} class="size-4 text-ink-3" />
                          <span class="min-w-0 flex-1 truncate t-text text-ink" dir="auto">{entry.label}</span>
                          <Show when={entry.hint}><span class="shrink-0 truncate t-meta text-ink-2">{entry.hint}</span></Show>
                        </div>
                      );
                    }}
                  </For>
                </div>
              )}
            </For>
          </div>
          <Show when={ordered().length === 0}><p class="px-4 pb-4 t-text text-ink-2" role="status">{t("palette.empty")}</p></Show>
        </div>
      </Show>
    </dialog>
  );
}
