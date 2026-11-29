import { createSignal, Show, type JSX } from "solid-js";
import { Button, TextInput } from "@talelk/newui-atoms";
import { Dialog } from "@talelk/newui-molecules";
import type { SnapshotManifest } from "@brain/contracts";
import { command, useAction } from "../../data/api";
import { offline } from "../../data/live";
import { usePlace } from "../../data/session";
import { t } from "../../i18n";
import { brainOf, brainToml, paths } from "../../lib/files";
import { Failure } from "../ui/states";
import { done } from "../ui/toast";

type Days = SnapshotManifest["retention"];
/** How long the bulk and then the proof are kept, in days; infinite for good. The proof is never forgotten before the rest. */
const bytesFor = (days: Days): number => (days.bytes_days === 0 ? Number.POSITIVE_INFINITY : days.bytes_days);
const proofFor = (days: Days): number => (days.proof_days === 0 || days.bytes_days === 0 ? Number.POSITIVE_INFINITY : Math.max(days.bytes_days, days.proof_days));

/** What a change would delete sooner than before, said before it is saved; nothing when it keeps everything as long or longer. */
function sooner(before: Days, after: Days): string[] {
  return [
    ...(bytesFor(after) < bytesFor(before) ? [t("retention.confirm.bytes", { days: bytesFor(after) })] : []),
    ...(proofFor(after) < proofFor(before) ? [t("retention.confirm.proof", { days: proofFor(after) })] : []),
  ];
}

/** `[retention]` of the workspace, with a question before anything is kept for less time. */
export function Retention(props: { snapshot: SnapshotManifest; readOnly: boolean }): JSX.Element {
  const place = usePlace();
  const current = (): Days => brainOf(props.snapshot).retention;
  const [draft, setDraft] = createSignal<Partial<Record<keyof Days, string>>>({});
  const [asking, setAsking] = createSignal<readonly string[]>();
  const text = (field: keyof Days): string => draft()[field] ?? String(current()[field]);
  const next = (): Days | undefined => {
    const [bytes, proof] = [Number(text("bytes_days")), Number(text("proof_days"))];
    return [bytes, proof].every((value) => Number.isInteger(value) && value >= 0 && value <= 36_500) && text("bytes_days").trim() !== "" && text("proof_days").trim() !== "" ? { bytes_days: bytes, proof_days: proof } : undefined;
  };
  const changed = (): boolean => { const days = next(); return days !== undefined && (days.bytes_days !== current().bytes_days || days.proof_days !== current().proof_days); };
  const save = useAction(async (days: Days) => {
    await command("file.write", { workspaceId: place.id(), files: [{ path: paths.brain, content: brainToml({ ...brainOf(props.snapshot), retention: days }) }], message: "Change how long results are kept" });
    setDraft({});
    done(t("workspace.saved"));
  });
  const submit = (): void => {
    const days = next();
    if (!days) return;
    const deleted = sooner(current(), days);
    if (deleted.length > 0) setAsking(deleted);
    else void save.run(days);
  };
  return (
    <section class="mt-6 rounded-card border border-rule bg-sheet p-4 sm:p-6" aria-labelledby="retention-title" data-testid="retention">
      <h2 id="retention-title" class="t-head text-ink">{t("retention.title")}</h2>
      <p class="mt-1 max-w-[62ch] t-text text-ink-2">{t("retention.text")}</p>
      <form class="mt-4 flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <div class="grid gap-4 sm:grid-cols-2">
          <TextInput size="md" type="number" min={0} max={36500} step={1} required label={t("retention.bytes")} value={text("bytes_days")} disabled={props.readOnly} onInput={(event) => { const value = event.currentTarget.value; setDraft((all) => ({ ...all, bytes_days: value })); }} />
          <TextInput size="md" type="number" min={0} max={36500} step={1} required label={t("retention.proof")} value={text("proof_days")} disabled={props.readOnly} onInput={(event) => { const value = event.currentTarget.value; setDraft((all) => ({ ...all, proof_days: value })); }} />
        </div>
        <p class="t-meta text-ink-3">{t("retention.zero")}</p>
        <Failure error={save.error()} />
        <Show when={!props.readOnly}><div><Button type="submit" variant="solid" theme="blue" size="md" loading={save.busy()} disabled={offline() || !changed()}>{t("retention.save")}</Button></div></Show>
      </form>
      <Dialog.Root open={asking() !== undefined} onOpenChange={(open) => { if (!open) setAsking(undefined); }}>
        <Dialog.Content size="sm">
          <Dialog.Header><Dialog.Title>{t("retention.confirm.title")}</Dialog.Title><Dialog.Description>{[...(asking() ?? []), t("retention.confirm.final")].join(" ")}</Dialog.Description></Dialog.Header>
          <Dialog.Footer actions={[{ label: t("action.cancel"), variant: "ghost" }, { label: t("retention.confirm.do"), variant: "solid", theme: "red", onClick: ({ close }) => { const days = next(); close(); if (days) void save.run(days); } }]} />
        </Dialog.Content>
      </Dialog.Root>
    </section>
  );
}
