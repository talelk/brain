import { createSignal, For, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Badge, Button } from "@talelk/newui-atoms";
import type { WorkspaceSummary } from "@brain/contracts";
import { useSession } from "../data/session";
import { t } from "../i18n";
import { hrefOf } from "../lib/destinations";
import { HealthStrip } from "./HealthStrip";
import { PlatformBadge, VisibilityBadge } from "./ui/Badges";
import { Icon } from "./ui/Icon";
import { Page } from "./ui/Page";
import { Empty } from "./ui/states";

function Card(props: { workspace: WorkspaceSummary; section: "knowledge" | "settings" }): JSX.Element {
  const session = useSession();
  const mine = () => session.overview.data()?.workspaces.find((workspace) => workspace.id === props.workspace.id);
  return (
    <li>
      <A href={hrefOf(props.section, props.workspace.slug)} class="flex h-full flex-col gap-2 rounded-card border border-rule bg-sheet p-4 transition-colors hover:border-accent" data-testid="workspace-card">
        <span class="flex items-start gap-3">
          <span class="grid size-9 shrink-0 place-items-center rounded-control bg-accent-soft t-head text-accent-text" aria-hidden="true">{props.workspace.name.slice(0, 1).toLocaleUpperCase()}</span>
          <span class="min-w-0 flex-1">
            <span class="block truncate t-head text-ink" dir="auto">{props.workspace.name}</span>
            <Show when={props.workspace.description}><span class="line-clamp-2 t-text text-ink-2" dir="auto">{props.workspace.description}</span></Show>
          </span>
          <Icon name="lucide-arrow-right" class="mt-1 size-4 text-ink-3 rtl:rotate-180" />
        </span>
        <span class="mt-auto flex flex-wrap items-center gap-1.5">
          <Badge theme="gray" size="sm" label={t(`role.${props.workspace.role}`)} />
          <VisibilityBadge visibility={props.workspace.visibility} />
          <Show when={props.workspace.platform}><PlatformBadge /></Show>
          <Show when={props.workspace.status === "archived"}><Badge theme="gray" size="sm" label={t("workspace.archived")} /></Show>
          <Show when={(mine()?.updates ?? 0) > 0}><Badge theme="blue" size="sm" label={t("packs.update.badge")} /></Show>
          <Show when={(mine()?.needsYou ?? 0) > 0}><span class="inline-flex items-center gap-1 rounded-full bg-needs-soft px-2 py-0.5 t-meta font-medium text-needs-text"><Icon name="lucide-inbox" class="size-3.5" />{t("live.tile.needs", { n: mine()?.needsYou ?? 0 })}</span></Show>
        </span>
      </A>
    </li>
  );
}

/** The cards drawn before the person asks for more: a person with hundreds of workspaces is not given a wall of them. */
const CARDS = 24;

/** Knowledge and Settings are of one workspace: across all workspaces they first ask which one. */
export function ChooseWorkspace(props: { section: "knowledge" | "settings" }): JSX.Element {
  const session = useSession();
  const list = (): WorkspaceSummary[] => session.workspaces().filter((workspace) => props.section === "settings" || workspace.status === "active");
  const admin = (): boolean => session.user().instanceAdmin;
  const [drawn, setDrawn] = createSignal(CARDS);
  return (
    <Page width="list" title={t(`nav.${props.section}`)} description={t(`${props.section}.choose`)}>
      <div class="flex flex-col gap-8">
        <Show when={list().length > 0} fallback={<Empty bordered icon="lucide-folder-git-2" title={t("chooser.none")} description={admin() ? t("chooser.none.text.admin") : t("chooser.none.text")} />}>
          <div class="flex flex-col gap-3">
            <ul class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-label={t("nav.workspaces")}><For each={list().slice(0, drawn())}>{(workspace) => <Card workspace={workspace} section={props.section} />}</For></ul>
            <Show when={list().length > drawn()}>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <p class="t-meta text-ink-3" role="status">{t("memory.found", { n: drawn(), total: list().length })}</p>
                <Button variant="outline" size="md" data-more onClick={() => setDrawn(drawn() + CARDS)}>{t("files.more")}</Button>
              </div>
            </Show>
          </div>
        </Show>
        <Show when={props.section === "settings" && admin()}>
          <section aria-labelledby="this-brain" class="flex flex-col gap-3">
            <h2 id="this-brain" class="t-head text-ink">{t("nav.instance")}</h2>
            <div class="flex flex-wrap gap-2">
              <Button variant="outline" size="md" iconLeft="lucide-users-round" route="/users">{t("settings.people")}</Button>
              <Button variant="outline" size="md" iconLeft="lucide-plus" route="/new">{t("nav.newWorkspace")}</Button>
            </div>
            <Show when={session.overview.data()?.health}>{(health) => <HealthStrip health={health()} />}</Show>
            <p class="t-meta text-ink-3">{t("settings.health.more")}</p>
          </section>
        </Show>
      </div>
    </Page>
  );
}
