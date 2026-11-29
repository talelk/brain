import { For, Show, type JSX } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import { Menu } from "@talelk/newui-molecules";
import type { WorkspaceSummary } from "@brain/contracts";
import { useSession } from "../data/session";
import { t } from "../i18n";
import { roleAtLeast } from "../lib/model";

/** The workspaces a person can start a goal in: active ones where they are at least a member. */
export const startable = (workspaces: readonly WorkspaceSummary[]): WorkspaceSummary[] =>
  workspaces.filter((workspace) => workspace.status === "active" && roleAtLeast(workspace.role, "member"));
/** The address of a workspace's goal box, with the box focused. */
export const newGoalHref = (slug: string): string => `/w/${slug}?new=1`;

/**
 * "New goal": the goal box of the workspace the page is in; across all workspaces, of the only one the person can start goals in, or of
 * the one they choose. Nothing for a person who can start none.
 */
export function NewGoal(props: { slug: string | undefined }): JSX.Element {
  const session = useSession();
  const navigate = useNavigate();
  const choices = (): WorkspaceSummary[] => startable(session.workspaces()).filter((workspace) => props.slug === undefined || workspace.slug === props.slug);
  return (
    <Show when={choices().length > 0}>
      <Show when={choices().length > 1} fallback={<Button variant="solid" theme="blue" size="md" iconLeft="lucide-plus" route={newGoalHref(choices()[0]?.slug ?? "")}>{t("work.newGoal")}</Button>}>
        <Menu.Root onSelect={(slug) => navigate(newGoalHref(slug))}>
          <Menu.Trigger class="inline-flex h-8 items-center gap-1.5 rounded-control bg-accent px-3 text-interface-medium text-white hover:opacity-90 dark:text-paper">
            <span class="lucide-plus size-4" aria-hidden="true" />{t("work.newGoal")}<span class="lucide-chevron-down size-3.5" aria-hidden="true" />
          </Menu.Trigger>
          <Menu.Content>
            <Menu.ItemGroup>
              <Menu.Label>{t("work.newGoal.in")}</Menu.Label>
              <For each={choices()}>{(workspace) => <Menu.Item value={workspace.slug}>{workspace.name}</Menu.Item>}</For>
            </Menu.ItemGroup>
          </Menu.Content>
        </Menu.Root>
      </Show>
    </Show>
  );
}
