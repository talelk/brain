import { createMemo, createSignal, For, Show, type Accessor, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import { Dialog } from "@talelk/newui-molecules";
import type { FolderPush, TaskNeed, TaskSummary, Approval } from "@brain/contracts";
import { offline } from "../data/live";
import { t } from "../i18n";
import { ago } from "../lib/format";
import { Icon } from "./ui/Icon";

/** The small pieces many screens are made of. The shared components of the design system are in `ui/`. */

/**
 * A list that live data refreshes: rows are kept by their key, so a row a person is typing in, or has focus on, stays the same row
 * when a newer answer arrives.
 */
export function Keyed<T>(props: { each: readonly T[]; by: (item: T) => string | number; children: (item: Accessor<T>) => JSX.Element }): JSX.Element {
  const keys = createMemo(() => props.each.map(props.by), undefined, { equals: (a, b) => a.length === b.length && a.every((key, index) => key === b[index]) });
  const byKey = createMemo(() => new Map(props.each.map((item) => [props.by(item), item])));
  return (
    <For each={keys()}>
      {(key) => {
        let last = byKey().get(key) as T;
        return props.children(() => (last = byKey().get(key) ?? last));
      }}
    </For>
  );
}

/** Why a task needs a person, as the action it asks for. */
export const needText = (need: TaskNeed): string => t(need.kind === "checkpoint" ? `need.checkpoint.${need.reason}` : need.kind === "confirm-plan" && need.replan ? "need.replan" : need.kind === "check" && need.cause === "unchanged" ? "need.unchanged" : `need.${need.kind}`);

/**
 * What a task asks of a person, said of the task it looks into when it is a heal task, of the goal it learns from, or as the change a set-up
 * or Brain's own improvement proposes (`approval`, the call it asks about). `brief`: where the goal's title stands beside it and names that
 * task already.
 */
export function askedText(task: Pick<TaskSummary, "needs" | "heals" | "learns">, approval?: Pick<Approval, "setup" | "tool" | "subject"> | null, brief?: boolean): string {
  const need = task.needs;
  if (!need) return t("link.needsYou");
  if (need.kind === "approval" && approval?.setup) return t("need.setup");
  if (task.learns && need.kind === "approval") return brief ? t("need.learn.skill.brief") : t("need.learn.skill", { task: task.learns.title });
  if (!task.heals) return need.kind === "approval" && approval?.tool === "workspace.fix" ? t(approval.subject.expected ? "need.improvement" : "need.setup") : needText(need);
  const key = need.kind === "approval" ? "need.heal.fix" : "need.heal.ask";
  return brief ? t(`${key}.brief`) : t(key, { task: task.heals.title });
}

/** A block of real code or file content. */
export const Code = (props: { text: string; class?: string }): JSX.Element => <pre class={`t-code code-ltr max-h-80 overflow-auto rounded-card bg-wash px-3.5 py-3 text-ink ${props.class ?? ""}`} tabindex="0">{props.text}</pre>;

const clip = (text: string): string => (text.length > 140 ? `${text.slice(0, 140)}…` : text);
/** Rows of text as a table that scrolls inside its own box. */
export function Grid(props: { header: readonly string[]; rows: readonly (readonly string[])[] }): JSX.Element {
  return (
    <div class="prose-table max-h-80 overflow-auto"><table><thead><tr><For each={props.header}>{(head) => <th>{head}</th>}</For></tr></thead><tbody><For each={props.rows}>{(row) => <tr><For each={row}>{(item) => <td class="code-ltr" title={item.length > 140 ? item : undefined}>{clip(item)}</td>}</For></tr>}</For></tbody></table></div>
  );
}

/** A confirm-and-cancel dialog for something that cannot be undone. */
export function ConfirmButton(props: { label: string; confirm: string; busy?: boolean; onConfirm: () => void; icon?: string; size?: "sm" | "md" }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  return (
    <>
      <Button variant="ghost" theme="red" size={props.size ?? "md"} iconLeft={props.icon} loading={props.busy} disabled={offline()} onClick={() => setOpen(true)}>{props.label}</Button>
      <Dialog.Root open={open()} onOpenChange={setOpen}>
        <Dialog.Content size="sm">
          <Dialog.Header><Dialog.Title>{props.label}</Dialog.Title><Dialog.Description>{props.confirm}</Dialog.Description></Dialog.Header>
          <Dialog.Footer actions={[{ label: t("action.cancel"), variant: "ghost" }, { label: props.label, variant: "solid", theme: "red", onClick: ({ close }) => { close(); props.onConfirm(); } }]} />
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}

/** Good or not, as a word with its own shape. Verified is green; what is only working or set up is ink. */
export const Sign = (props: { ok: boolean; yes: string; no: string; /** The good answer is a check that passed. */ verified?: boolean }): JSX.Element => (
  <span class={`inline-flex items-center gap-1.5 whitespace-nowrap t-text font-medium ${!props.ok ? "text-bad" : props.verified ? "text-ok" : "text-ink"}`}><Icon name={!props.ok ? "lucide-circle-x" : props.verified ? "lucide-badge-check" : "lucide-circle-check"} />{props.ok ? props.yes : props.no}</span>
);

/** The last push of the workspace folder to its git remote: when, and why not when it failed. */
export function PushStatus(props: { push: FolderPush | null | undefined }): JSX.Element {
  return (
    <Show when={props.push} fallback={<p class="t-text text-ink-2">{t("push.none")}</p>}>
      {(push) => (
        <p class={`inline-flex flex-wrap items-center gap-x-1.5 t-text font-medium ${push().ok ? "text-ink" : "text-bad"}`} role={push().ok ? undefined : "alert"}>
          <Icon name={push().ok ? "lucide-circle-check" : "lucide-circle-x"} />
          {push().ok ? t("push.ok", { when: ago(push().atMs), commit: push().commit.slice(0, 7) }) : t("push.failed", { when: ago(push().atMs) })}
          <Show when={!push().ok && push().message}><span class="font-normal text-ink-2">{push().message}</span></Show>
        </p>
      )}
    </Show>
  );
}
