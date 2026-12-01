import { For, Show, type JSX } from "solid-js";
import { A, useNavigate } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { Improvement, Insights } from "@brain/contracts";
import { OPTIMIZE_PLAY, WATCH_GOALS } from "@brain/contracts/strategy";
import { command, useAction } from "../data/api";
import { useSession } from "../data/session";
import { t } from "../i18n";
import { ago, dateTime } from "../lib/format";
import { roleAtLeast } from "../lib/model";
import { findingWords, measureWords } from "../lib/strategy";
import { Icon } from "./ui/Icon";
import { done } from "./ui/toast";

/** Improvements (docs/model.md, "Improving how work is done"): what Brain proposed about how work is done, and what came of it. */
const LOOK = {
  proposed: { icon: "lucide-circle-alert", tone: "text-needs" }, watching: { icon: "lucide-eye", tone: "text-ink-2" },
  kept: { icon: "lucide-badge-check", tone: "text-ok" }, regressed: { icon: "lucide-trending-down", tone: "text-bad" },
} as const;

function Row(props: { item: Improvement; shared: boolean }): JSX.Element {
  const item = (): Improvement => props.item;
  const session = useSession();
  const workspace = () => session.workspaces().find((one) => one.id === item().workspaceId);
  const href = (taskId: string): string => `/w/${item().workspaceSlug}/tasks/${taskId}`;
  return (
    <li class="flex flex-col gap-2 px-4 py-3" data-testid="improvement" data-state={item().state}>
      <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <A href={href(item().taskId)} class="min-w-0 flex-1 basis-60 break-words t-text font-medium text-ink hover:underline" dir="auto"><bdi>{item().message}</bdi></A>
        <span class="inline-flex items-center gap-1.5 whitespace-nowrap t-text font-medium text-ink">
          <Icon name={LOOK[item().state].icon} class={`size-4 ${LOOK[item().state].tone}`} />
          {item().state === "watching" ? t("improve.state.watching", { n: item().after?.goals ?? 0, of: WATCH_GOALS }) : t(`improve.state.${item().state}`)}
        </span>
      </div>
      <ul class="flex flex-col gap-0.5"><For each={item().expected.flatMap(findingWords)}>{(line) => <li class="t-text text-ink-2">{line}</li>}</For></ul>
      <Show when={item().before}>
        {(before) => (
          <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-0.5 t-meta text-ink-2 tabular-nums">
            <dt class="text-ink-3">{t("improve.before")}</dt><dd>{measureWords(before())}</dd>
            <Show when={item().state !== "watching" ? item().after : undefined}>{(after) => <><dt class="text-ink-3">{t("improve.after")}</dt><dd>{measureWords(after())}</dd></>}</Show>
          </dl>
        )}
      </Show>
      <p class="flex flex-wrap gap-x-4 gap-y-1 t-meta text-ink-3">
        <time datetime={new Date(item().at).toISOString()} title={dateTime(item().at)}>{ago(item().at)}</time>
        <Show when={props.shared}><bdi>{workspace()?.name ?? item().workspaceSlug}</bdi></Show>
        {/* Only an admin of its workspace decides it; anyone else may read it. */}
        <Show when={item().state === "proposed"}><A class="link" href={href(item().taskId)}>{t(roleAtLeast(workspace()?.role ?? "viewer", "admin") ? "improve.decide" : "improve.see")}</A></Show>
        <Show when={item().revertTaskId}>{(taskId) => <A class="link" href={href(taskId())}>{t("improve.revert")}</A>}</Show>
      </p>
    </li>
  );
}

/** The list, and for a person who may start work in one workspace the button that has Brain look now. */
export function Improvements(props: { data: Insights; /** The workspace looked at; none for all of them. */ slug: string | undefined }): JSX.Element {
  const session = useSession();
  const navigate = useNavigate();
  const workspace = () => session.workspaces().find((one) => one.slug === props.slug);
  const may = (): boolean => { const found = workspace(); return found !== undefined && (found.role === "admin" || found.role === "member"); };
  const look = useAction(async () => {
    const { taskId } = await command("task.create", { workspaceId: workspace()!.id, play: OPTIMIZE_PLAY });
    done(t("improve.looking"));
    navigate(`/w/${props.slug}/tasks/${taskId}`);
  });
  return (
    <div class="flex flex-col items-start gap-3">
      <Show when={props.data.improvements.length > 0} fallback={<p class="t-text text-ink-3">{t("improve.none")}</p>}>
        <ul class="w-full divide-y divide-rule rounded-card border border-rule bg-sheet" data-testid="improvements">
          <For each={props.data.improvements}>{(item) => <Row item={item} shared={props.slug === undefined} />}</For>
        </ul>
      </Show>
      <Show when={may()}><Button variant="outline" size="md" iconLeft="lucide-search" loading={look.busy()} onClick={() => void look.run()}>{t("improve.look")}</Button></Show>
    </div>
  );
}
