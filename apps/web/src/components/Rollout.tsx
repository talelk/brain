import { createSignal, For, Show, type JSX } from "solid-js";
import { Button, Checkbox, Textarea } from "@talelk/newui-atoms";
import { Dialog, Select, toast } from "@talelk/newui-molecules";
import type { CommandOutputs, PackHeld, PackInfo } from "@brain/contracts";
import { command, useAction } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { t, tn } from "../i18n";
import { isolate } from "../lib/format";
import { heldBy, scoreOf, ScoreCompare, share, versionName } from "./PackScores";
import { Failure } from "./ui/states";
import { Icon } from "./ui/Icon";

/**
 * Rolling a pack out step by step (docs/model.md, "A release is rolled out step by step"): choose the version and the workspaces, compare,
 * move a few first and then the rest, or put them back. A version that did worse asks why.
 */

/** What a rollout came to, as a toast says it. */
export function rolled(made: CommandOutputs["packs.updateAll"], words: (count: number) => string): void {
  if (made.updated.length > 0) toast.success({ title: words(made.updated.length) });
  else if (made.failed.length === 0 && made.held.length === 0) toast.success({ title: t("packs.roll.nothing") });
  if (made.failed.length > 0) toast.error({ title: t("packs.roll.failed", { names: made.failed.map((one) => `${one.slug} (${one.message})`).join(", ") }) });
}

/** What "Update all workspaces" left out because it did worse. */
export function HeldBack(props: { held: readonly PackHeld[] }): JSX.Element {
  return (
    <Show when={props.held.length > 0}>
      <div class="flex flex-col gap-1.5 rounded-card border border-rule-2 p-4" role="status" data-testid="held-back">
        <p class="inline-flex items-center gap-1.5 t-text font-semibold text-bad"><Icon name="lucide-trending-down" class="size-4 shrink-0" />{t("packs.held.title")}</p>
        <For each={props.held}>
          {(one) => (
            <p class="t-text text-ink">
              {t("packs.held.line", { name: isolate(one.pack), version: versionName(one.release), rate: share(one.verified, one.goals), verified: one.verified, goals: one.goals, previous: versionName(one.previous), previousRate: share(one.previousVerified, one.previousGoals) })}
            </p>
          )}
        </For>
      </div>
    </Show>
  );
}

/** The workspaces listed to choose from before the person asks for more; "the rest" moves every other one at once. */
const LISTED = 30;

export function RolloutDialog(props: { pack: PackInfo; onDone: () => void; onClose: () => void }): JSX.Element {
  const place = usePlace();
  const versions = (): number[] => [...props.pack.released].reverse().concat(props.pack.shipped ? [0] : []);
  const [target, setTarget] = createSignal(props.pack.released.at(-1) ?? 0);
  const [chosen, setChosen] = createSignal<readonly string[]>([]);
  const [drawn, setDrawn] = createSignal(LISTED);
  const [reason, setReason] = createSignal("");
  const users = (): PackInfo["usedBy"] => props.pack.usedBy;
  const pins = (slug: string): number => users().find((one) => one.slug === slug)?.pin ?? 0;
  /** The workspaces still on an earlier version than the one chosen: the rest of a rollout. */
  const rest = (): string[] => users().filter((one) => one.pin < target()).map((one) => one.slug);
  const picked = (): string[] => chosen().filter((slug) => users().some((one) => one.slug === slug && one.pin !== target()));
  const down = (): boolean => picked().length > 0 && picked().every((slug) => pins(slug) > target());
  const score = () => scoreOf(props.pack, target());
  const holds = () => heldBy(props.pack, score());
  /** Compared with the version that holds it back, else with the one most of the others are on. */
  const from = (): number => {
    const behind = score()?.behind;
    if (behind !== undefined) return behind;
    const others = users().map((one) => one.pin).filter((pin) => pin !== target());
    const most = [...new Set(others)].sort((a, b) => others.filter((pin) => pin === b).length - others.filter((pin) => pin === a).length || b - a)[0];
    return most ?? versions().find((version) => version < target()) ?? versions().find((version) => version !== target()) ?? target();
  };
  const roll = useAction(async (workspaces: readonly string[]) => {
    const why = reason().trim();
    const made = await command("packs.updateAll", { workspaceId: place.id(), pack: props.pack.name, to: target(), workspaces: [...workspaces], ...(why === "" ? {} : { override: why }) });
    rolled(made, (n) => tn("packs.roll.done", n, { version: versionName(target()) }));
    setChosen([]);
    props.onDone();
    if (made.failed.length === 0) props.onClose();
  });
  /** Whether moving these workspaces needs a reason: the version did worse and some of them move up onto it. */
  const worse = (workspaces: readonly string[]): boolean => score()?.behind !== undefined && workspaces.some((slug) => pins(slug) < target());
  const refused = (): boolean => roll.error()?.problems.some((problem) => problem.path === "override") === true;
  const asks = (): boolean => refused() || worse(picked()) || worse(rest());
  const blocked = (workspaces: readonly string[]): boolean => offline() || roll.busy() || workspaces.length === 0 || ((worse(workspaces) || refused()) && reason().trim() === "");
  const words = (): string => (picked().length === 0 ? t("packs.roll.move", { version: versionName(target()) }) : tn(down() ? "packs.roll.back" : "packs.roll.chosen", picked().length, { version: versionName(target()) }));
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <Dialog.Content size="lg">
        <form class="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); if (!blocked(picked())) void roll.run(picked()); }} data-testid="rollout">
          <Dialog.Header><Dialog.Title>{t("packs.roll.title", { name: props.pack.name })}</Dialog.Title><Dialog.Description>{t("packs.roll.hint")}</Dialog.Description></Dialog.Header>
          <div class="w-56 max-w-full">
            <Select size="md" label={t("packs.roll.to")} options={versions().map((version) => ({ label: versionName(version), value: String(version) }))} value={String(target())} onValueChange={(value) => { if (value) { setTarget(Number(value)); roll.clear(); } }} />
          </div>
          <Show when={from() !== target()}>
            <ScoreCompare brief pack={props.pack} from={{ name: versionName(from()), score: holds() ?? scoreOf(props.pack, from()) }} to={{ name: versionName(target()), score: score() }} />
          </Show>
          <Show when={holds()}>
            {(previous) => (
              <p class="flex items-start gap-1.5 t-text text-bad" data-testid="rollout-worse">
                <Icon name="lucide-trending-down" class="mt-0.5 size-4 shrink-0" />
                <span>{t("packs.roll.behind", { version: versionName(target()), rate: share(score()?.verified ?? 0, score()?.goals ?? 0), previous: versionName(previous().release), previousRate: share(previous().verified, previous().goals) })}</span>
              </p>
            )}
          </Show>
          <fieldset class="flex flex-col gap-2">
            <legend class="mb-2 t-text font-medium text-ink">{t("packs.roll.workspaces")}</legend>
            <For each={users().slice(0, drawn())}>
              {(use) => (
                <Checkbox
                  size="md" disabled={use.pin === target()} checked={picked().includes(use.slug)}
                  label={<span class="flex min-w-0 flex-wrap items-baseline gap-x-2"><span class="font-medium" dir="auto">{use.name}</span><span class="t-text text-ink-2">{use.pin === target() ? t("packs.roll.there") : use.pin === 0 ? t("packs.roll.on.shipped") : t("packs.roll.on", { version: versionName(use.pin) })}</span></span>}
                  onCheckedChange={(on) => { setChosen(on ? [...chosen(), use.slug] : chosen().filter((slug) => slug !== use.slug)); roll.clear(); }}
                />
              )}
            </For>
            <Show when={users().length > drawn()}>
              <div class="flex flex-wrap items-center justify-between gap-2"><p class="t-meta text-ink-3" role="status">{t("memory.found", { n: drawn(), total: users().length })}</p><Button variant="outline" size="sm" data-more onClick={() => setDrawn(drawn() + LISTED)}>{t("files.more")}</Button></div>
            </Show>
          </fieldset>
          <Show when={asks()}>
            <Textarea size="md" label={t("packs.roll.reason")} description={t("packs.roll.reason.help")} rows={2} maxlength={1000} value={reason()} onInput={(event) => setReason(event.currentTarget.value)} />
          </Show>
          {/* A refusal says the figures it went by, which may be newer than those shown above. */}
          <Failure error={roll.error()} />
          <div class="flex flex-wrap items-center justify-end gap-2">
            <Button variant="ghost" size="md" onClick={props.onClose}>{t("action.cancel")}</Button>
            <Show when={rest().length > 0}>
              <Button variant="outline" size="md" disabled={blocked(rest())} onClick={() => void roll.run(rest())}>{rest().length === users().length ? tn("packs.roll.all", rest().length) : tn("packs.roll.rest", rest().length)}</Button>
            </Show>
            <Button type="submit" variant="solid" theme="blue" size="md" loading={roll.busy()} disabled={blocked(picked())}>{words()}</Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

