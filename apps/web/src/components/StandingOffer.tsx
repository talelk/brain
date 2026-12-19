import { createSignal, Show, type JSX } from "solid-js";
import { Button, TextInput } from "@talelk/newui-atoms";
import type { Approval, StandingSuggestion } from "@brain/contracts";
import { command, useAction, useQuery } from "../data/api";
import { invalidate, offline } from "../data/live";
import { t, tn } from "../i18n";
import { isolate } from "../lib/format";
import { withStanding } from "../lib/standing";
import { Failure } from "./ui/states";
import { done } from "./ui/toast";

/**
 * A kind of call people approved again and again (docs/model.md, "A tool"): Brain offers an admin to approve it from now on, as a standing
 * approval filled in for them to read and change. Nothing is saved without the press, and it is saved as any edit of `brain.toml`; the call
 * shown is still decided on its own form.
 */
export function StandingOffer(props: { approval: Approval; workspaceId: string }): JSX.Element {
  // Only an admin is answered an offer.
  const asked = useQuery("approval.get", () => ({ workspaceId: props.workspaceId, approvalId: props.approval.id }));
  // Once saved the call is covered and no more offered: what was saved is still said where it was offered.
  const [saved, setSaved] = createSignal(false);
  return (
    <Show when={!saved()} fallback={<p class="rounded-card border border-rule bg-wash px-3.5 py-3 t-text text-ok" data-testid="standing-offer">{t("standing.saved")}</p>}>
      <Show when={asked.data()?.suggested}>{(offer) => <Offer offer={offer()} workspaceId={props.workspaceId} onSaved={() => setSaved(true)} />}</Show>
    </Show>
  );
}

function Offer(props: { offer: StandingSuggestion; workspaceId: string; onSaved: () => void }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const [targets, setTargets] = createSignal<string[]>([...props.offer.targets]);
  const [perDay, setPerDay] = createSignal<number | undefined>(props.offer.per_day);
  const [until, setUntil] = createSignal(props.offer.until);
  /** The file as the admin wrote it, read when the form opens: the standing approval is written into it, every other line kept. */
  const file = useQuery("file.read", () => (open() ? { workspaceId: props.workspaceId, path: "brain.toml" } : undefined));
  const save = useAction(async () => {
    const held = file.data();
    if (!held) return;
    const rule = { targets: targets(), per_day: perDay() ?? 1, until: until() };
    const content = withStanding(held.content, props.offer.tool, rule);
    if (content === undefined) throw new Error(t("standing.inline"));
    await command("file.write", { workspaceId: props.workspaceId, files: [{ path: "brain.toml", content }], message: `Approve ${props.offer.tool} from now on` });
    props.onSaved();
    invalidate(true, props.workspaceId);
    done(t("standing.saved"));
  });
  return (
    <div class="flex flex-col gap-3 rounded-card border border-rule bg-wash px-3.5 py-3" data-testid="standing-offer">
      <p class="t-text text-ink-2">{tn("standing.offer", props.offer.approved, { tool: isolate(props.offer.tool) })} <bdi class="t-code code-ltr text-ink">{props.offer.targets.join(", ")}</bdi></p>
      <Show when={open()} fallback={<div><Button variant="outline" size="md" iconLeft="lucide-repeat" disabled={offline()} onClick={() => setOpen(true)}>{t("standing.button")}</Button></div>}>
        <form class="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); void save.run(); }}>
          <p class="t-meta text-ink-3">{t("standing.help")}</p>
          <div class="grid gap-3 sm:grid-cols-3">
            <TextInput size="md" label={t("settings.approvals.targets")} description={t("settings.approvals.targets.help")} value={targets().join(", ")} onChange={(event) => setTargets(event.currentTarget.value.split(",").map((part) => part.trim()).filter((part) => part !== ""))} />
            <TextInput size="md" type="number" label={t("settings.approvals.perDay")} min={1} step={1} value={perDay() === undefined ? "" : String(perDay())} onInput={(event) => setPerDay(event.currentTarget.value === "" ? undefined : Number(event.currentTarget.value))} />
            <TextInput size="md" type="date" label={t("settings.approvals.until")} value={until()} onInput={(event) => setUntil(event.currentTarget.value)} />
          </div>
          <Failure error={save.error() ?? file.error()} />
          <div class="flex flex-wrap gap-2">
            <Button type="submit" variant="solid" theme="blue" size="md" loading={save.busy()} disabled={offline() || !file.data() || targets().length === 0 || (perDay() ?? 0) < 1 || until() === ""}>{t("standing.save")}</Button>
            <Button variant="ghost" size="md" disabled={save.busy()} onClick={() => setOpen(false)}>{t("action.cancel")}</Button>
          </div>
        </form>
      </Show>
    </div>
  );
}
