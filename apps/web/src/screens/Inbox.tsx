import { createMemo, createSignal, Show, type JSX } from "solid-js";
import { A, useParams } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import { Collapsible } from "@talelk/newui-molecules";
import type { Approval, Role, TaskSummary } from "@brain/contracts";
import { useQuery } from "../data/api";
import { usePlace, useSession } from "../data/session";
import { t, tn } from "../i18n";
import { hrefOf } from "../lib/destinations";
import { ago, show, titleOf } from "../lib/format";
import { Decision } from "../components/Decision";
import { Keyed, needText } from "../components/bits";
import { Page } from "../components/ui/Page";
import { Empty, Ready } from "../components/ui/states";
import { Icon } from "../components/ui/Icon";
import { NeedsMark } from "../components/ui/StateWord";

/** A task that waits for the person, in the workspace it is in. `approval` is the call to decide, for a task that waits on one. */
interface Item {
  readonly task: TaskSummary;
  readonly approval: Approval | null;
  readonly workspaceId: string;
  readonly slug: string;
  readonly workspaceName: string;
  /** What the person is in this workspace: members act, and only an admin decides a change of its files. */
  readonly role: Role;
}

/** How many decisions are listed before the person asks for the rest. */
const SHOWN = 20;

/** A one-line reading of what a call would do: its inputs, as the approver will see them in full below. */
const summaryOf = (approval: Approval): string => {
  const input = approval.subject.input;
  const entries = input !== null && typeof input === "object" && !Array.isArray(input) ? Object.entries(input) : [["input", input] as const];
  return entries.map(([name, value]) => `${name}: ${show(value).replace(/\s+/gu, " ")}`).join(", ");
};

function Row(props: { item: Item; showWorkspace: boolean; open: boolean }): JSX.Element {
  const task = (): TaskSummary => props.item.task;
  const href = (): string => `/w/${props.item.slug}/tasks/${task().rootId}?link=${task().id}`;
  const need = () => task().needs;
  const kind = (): string => { const asked = need(); return task().heals ? t(asked?.kind === "approval" ? "need.heal.fix" : "need.heal.ask", { task: task().heals?.title ?? "" }) : asked ? needText(asked) : t("link.needsYou"); };
  const step = (): string | undefined => (task().id === task().rootId ? undefined : titleOf(task()));
  return (
    <li class="border-b border-rule last:border-b-0">
      <Collapsible.Root defaultOpen={props.open}>
        <div class="flex items-stretch gap-2 pe-2">
          <Collapsible.Trigger class="min-h-11 min-w-0 flex-1 !rounded-none !bg-transparent px-4 py-3 text-start hover:!bg-wash" hideIndicator>
            <span class="flex min-w-0 flex-col gap-1">
              <span class="inline-flex items-center gap-2 t-text font-semibold text-needs-text"><NeedsMark />{kind()}</span>
              <span class="page-start min-w-0 truncate t-read font-medium text-ink" dir="auto">{task().goalTitle}</span>
              <span class="flex min-w-0 flex-wrap gap-x-2 t-meta text-ink-3">
                <Show when={props.showWorkspace}><span>{props.item.workspaceName}</span></Show>
                <Show when={step()}><span>{step()}</span></Show>
                <time datetime={new Date(task().updatedAt).toISOString()}>{ago(task().updatedAt)}</time>
              </span>
              <Show when={props.item.approval}>{(approval) => <span class="block truncate t-meta text-ink-2"><code class="t-code code-ltr">{approval().tool}</code> <code class="t-code code-ltr text-ink-3">{summaryOf(approval())}</code></span>}</Show>
            </span>
          </Collapsible.Trigger>
          <A href={href()} class="my-auto grid size-11 shrink-0 place-items-center rounded-control text-ink-2 hover:bg-wash" aria-label={t("needs.open", { goal: task().goalTitle })}><Icon name="lucide-arrow-up-right" class="size-4 rtl:-scale-x-100" /></A>
        </div>
        <Collapsible.Content>
          <div class="px-4 pb-4 sm:ps-8">
            <Show when={need()} keyed>
              {(asked) => <Decision workspaceId={props.item.workspaceId} role={props.item.role} task={task()} need={asked} approval={props.item.approval} href={href()} />}
            </Show>
          </div>
        </Collapsible.Content>
      </Collapsible.Root>
    </li>
  );
}

/** What waits for the person, as one list: each row names its goal and the action asked, and opens to decide it where it is shown. */
function NeedsList(props: { items: readonly Item[]; total: number; showWorkspace: boolean; workHref: string }): JSX.Element {
  const [all, setAll] = createSignal(false);
  const shown = (): readonly Item[] => (all() ? props.items : props.items.slice(0, SHOWN));
  return (
    <Show when={props.items.length > 0} fallback={<Empty bordered icon="lucide-inbox" title={t("inbox.empty")} description={t("inbox.empty.text")} action={<Button variant="outline" size="md" route={props.workHref}>{t("inbox.empty.action")}</Button>} />}>
      <p class="mb-2 t-meta text-ink-3" role="status">{tn("today.needs.count", props.total)}</p>
      <ul class="overflow-hidden rounded-card border border-(--needs-line) bg-sheet" aria-label={t("today.needs")}>
        <Keyed each={shown()} by={(item) => item.task.id}>
          {(item) => <Row item={item()} showWorkspace={props.showWorkspace} open={props.items.length <= 3 && (item().approval !== null || item().task.needs?.kind === "answer")} />}
        </Keyed>
      </ul>
      <Show when={props.items.length > SHOWN}><Button variant="ghost" size="md" class="mt-2" onClick={() => setAll(!all())}>{all() ? t("overview.needs.fewer") : t("overview.needs.all", { n: props.items.length })}</Button></Show>
      <Show when={(all() || props.items.length <= SHOWN) && props.total > props.items.length}><p class="mt-2 t-meta text-ink-3">{t("overview.needs.more", { shown: props.items.length, total: props.total })}</p></Show>
    </Show>
  );
}

function Everywhere(): JSX.Element {
  const session = useSession();
  const overview = session.overview;
  const items = createMemo((): Item[] => (overview.data()?.needsYou ?? []).map((need) => ({
    task: need, approval: need.approval, workspaceId: need.workspaceId, slug: need.workspaceSlug, workspaceName: need.workspaceName,
    role: overview.data()?.workspaces.find((workspace) => workspace.id === need.workspaceId)?.role ?? "viewer",
  })));
  const total = (): number => (overview.data()?.workspaces ?? []).reduce((sum, workspace) => sum + workspace.needsYou, 0);
  return (
    <Page width="reading" title={t("nav.inbox")} description={t("inbox.text")}>
      <Ready shape="table" data={overview.data()} error={overview.error()} retry={overview.refetch}>
        {() => <NeedsList items={items()} total={Math.max(total(), items().length)} showWorkspace workHref={hrefOf("work")} />}
      </Ready>
    </Page>
  );
}

function InWorkspace(): JSX.Element {
  const place = usePlace();
  const waiting = useQuery("today", () => ({ workspaceId: place.id() }));
  const items = createMemo((): Item[] => {
    const today = waiting.data();
    if (!today) return [];
    const pending = today.approvals.filter((approval) => approval.state === "pending");
    const shared = { workspaceId: place.id(), slug: place.summary().slug, workspaceName: place.summary().name, role: place.summary().role };
    // A call whose task is not listed (it is still being asked) is shown by its own task row.
    return today.needsYou.map((task): Item => ({ ...shared, task, approval: task.needs?.kind === "approval" ? (pending.find((approval) => task.needs?.kind === "approval" && approval.id === task.needs.approvalId) ?? null) : null }));
  });
  return (
    <Page width="reading" title={t("nav.inbox")} text={`${t("nav.inbox")} · ${place.summary().name}`} description={t("inbox.text.workspace", { name: place.summary().name })}>
      <Ready shape="table" data={waiting.data()} error={waiting.error()} retry={waiting.refetch}>
        {() => <NeedsList items={items()} total={items().length} showWorkspace={false} workHref={hrefOf("work", place.summary().slug)} />}
      </Ready>
    </Page>
  );
}

/** Inbox: the decisions that wait for the person, of every workspace they see or of one. */
export default function InboxScreen(): JSX.Element {
  const params = useParams<{ slug?: string }>();
  return <Show when={params.slug} fallback={<Everywhere />}><InWorkspace /></Show>;
}
