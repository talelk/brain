import { createMemo, For, lazy, Match, Show, Suspense, Switch, type JSX } from "solid-js";
import { A, useNavigate, useParams } from "@solidjs/router";
import { useQuery } from "../data/api";
import { usePlace } from "../data/session";
import { t } from "../i18n";
import { settingsTabs, type SettingsTab } from "../lib/sections";
import { ChooseWorkspace } from "../components/ChooseWorkspace";
import { DescribeChange } from "../components/home/DescribeChange";
import { WorkspaceActions } from "../components/Share";
import { Agents } from "../components/settings/Agents";
import { General } from "../components/settings/General";
import { Projects } from "../components/settings/Projects";
import { Tools } from "../components/settings/Tools";
import { TeamGraph } from "../components/TeamGraph";
import { Page } from "../components/ui/Page";
import { Icon } from "../components/ui/Icon";
import { Loading, Ready } from "../components/ui/states";

const Files = lazy(async () => ({ default: (await import("../components/FilesTab")).FilesTab }));
const Health = lazy(async () => ({ default: (await import("../components/settings/Health")).Health }));
const People = lazy(async () => ({ default: (await import("../components/settings/People")).People }));

const ICONS: Record<SettingsTab, string> = { general: "lucide-sliders-horizontal", agents: "lucide-bot", team: "lucide-network", tools: "lucide-wrench", projects: "lucide-folder-git-2", people: "lucide-users-round", health: "lucide-activity", files: "lucide-files" };

/** The parts of Settings: a list beside the page, and on a phone one choice above it. */
function Sections(props: { tabs: readonly SettingsTab[]; tab: SettingsTab; href: (tab: SettingsTab) => string }): JSX.Element {
  const navigate = useNavigate();
  return (
    <>
      <nav aria-label={t("settings.tabs")} class="max-md:hidden">
        <ul class="sticky top-0 flex flex-col gap-0.5">
          <For each={props.tabs}>
            {(tab) => <li><A href={props.href(tab)} class="nav-link" aria-current={props.tab === tab ? "page" : undefined} end><Icon name={ICONS[tab]} class="nav-icon size-4" />{t(`workspace.tab.${tab}`)}</A></li>}
          </For>
        </ul>
      </nav>
      <label class="flex items-center gap-3 md:hidden">
        <span class="t-text font-medium text-ink-2">{t("settings.section")}</span>
        <select class="min-h-11 min-w-0 flex-1 rounded-control border border-rule-2 bg-sheet ps-3 pe-9 t-text text-ink" value={props.tab} onChange={(event) => navigate(props.href(event.currentTarget.value as SettingsTab))}>
          <For each={props.tabs}>{(tab) => <option value={tab} selected={tab === props.tab}>{t(`workspace.tab.${tab}`)}</option>}</For>
        </select>
      </label>
    </>
  );
}

function OfWorkspace(): JSX.Element {
  const place = usePlace();
  const params = useParams<{ tab?: string; name?: string }>();
  const tabs = createMemo((): SettingsTab[] => settingsTabs(place.summary()));
  /** People keeps its address for a person who may not manage them: the page says who may. Any other unknown part opens General. */
  const tab = createMemo((): SettingsTab => tabs().find((entry) => entry === params.tab) ?? (params.tab === "people" ? "people" : "general"));
  const files = useQuery("workspace.files", () => ({ workspaceId: place.id() }));
  /** The tasks the Team part reads handoffs from: the most recent ones of the workspace, sub-tasks included. */
  const recent = useQuery("tasks.list", () => (tab() === "team" ? { workspaceId: place.id(), limit: 200 } : undefined));
  const href = (to: SettingsTab) => (name?: string): string => place.to(`/settings/${to}${name ? `/${name}` : ""}`);
  const name = (): string => (params.tab === tab() ? params.name ?? "" : "");
  const wide = (): boolean => tab() === "agents" || tab() === "tools" || tab() === "team" || tab() === "files";
  return (
    <Page width={wide() ? "full" : "list"} title={t("nav.settings")} text={`${t("nav.settings")} · ${place.summary().name}`} description={t("settings.text", { name: place.summary().name })} actions={<WorkspaceActions />}>
      <div class="grid items-start gap-x-6 gap-y-4 md:grid-cols-[12rem_minmax(0,1fr)]">
        <Sections tabs={tabs()} tab={tab()} href={(to) => href(to)()} />
        <div class="min-w-0">
          <h2 class="sr-only">{t(`workspace.tab.${tab()}`)}</h2>
          <Show when={tab() === "agents" || tab() === "tools"}><DescribeChange /></Show>
          <Suspense fallback={<Loading shape="cards" />}>
            <Show when={tab() !== "people" && tab() !== "health"} fallback={<Show when={tab() === "people"} fallback={<Health />}><People /></Show>}>
              <Ready shape="split" data={place.workspace.data()} error={place.workspace.error()} retry={place.workspace.refetch}>
                {(workspace) => (
                  <Switch>
                    <Match when={tab() === "general"}><General workspace={workspace()} /></Match>
                    <Match when={tab() === "projects"}><Projects workspace={workspace()} /></Match>
                    <Match when={tab() === "team"}><TeamGraph snapshot={workspace().snapshot} tasks={recent.data()?.tasks ?? []} href={(agent) => href("agents")(agent)} /></Match>
                    <Match when={true}>
                      <Ready shape="split" data={files.data()} error={files.error()} retry={files.refetch}>
                        {(listed) => (
                          <Switch>
                            <Match when={tab() === "agents"}><Agents name={name()} workspace={workspace()} files={listed().files} href={href("agents")} /></Match>
                            <Match when={tab() === "tools"}><Tools name={name()} workspace={workspace()} files={listed().files} href={href("tools")} /></Match>
                            <Match when={tab() === "files"}><Files files={listed().files} readOnly={!place.can("admin")} /></Match>
                          </Switch>
                        )}
                      </Ready>
                    </Match>
                  </Switch>
                )}
              </Ready>
            </Show>
          </Suspense>
        </div>
      </div>
    </Page>
  );
}

/** Settings: how a workspace is set up, one part at a time. Across all workspaces it first asks which one, and holds what is of this Brain. */
export default function SettingsScreen(): JSX.Element {
  const params = useParams<{ slug?: string }>();
  return <Show when={params.slug} fallback={<ChooseWorkspace section="settings" />}><OfWorkspace /></Show>;
}
