import { createSignal, Show, untrack, type JSX } from "solid-js";
import type { WorkspaceBrief } from "@brain/contracts";
import { usePlace } from "../../data/session";
import { t } from "../../i18n";
import { SettingsForm } from "./SettingsForm";
import { LimitsPanel } from "../Limits";
import { BaselineChanges, PackUpdates } from "../Packs";
import { Disclosure } from "../ui/Disclosure";
import { FileEditor } from "../things/FileEditor";
import { Retention } from "./Retention";
import { Learned } from "./Learned";

/** General: what the workspace is, what it may use and what it is connected to. */
export function General(props: { workspace: WorkspaceBrief }): JSX.Element {
  const place = usePlace();
  const readOnly = (): boolean => !place.can("admin");
  /** The file is read once its disclosure is open. */
  const [file, setFile] = createSignal(false);
  return (
    <div class="max-w-[52rem]">
      <PackUpdates snapshot={props.workspace.snapshot} updates={props.workspace.updates} admin={place.can("admin")} />
      <BaselineChanges changes={props.workspace.baselines} />
      <Show when={readOnly()}><p class="mb-5 rounded-control bg-wash px-4 py-3 t-text text-ink-2">{t("workspace.readOnly")}</p></Show>
      <div class="rounded-card border border-rule bg-sheet p-4 sm:p-6">
        <Show when={props.workspace.commit} keyed><SettingsForm snapshot={untrack(() => props.workspace.snapshot)} readOnly={readOnly()} /></Show>
      </div>
      <Show when={props.workspace.commit} keyed><Retention snapshot={untrack(() => props.workspace.snapshot)} readOnly={readOnly()} /></Show>
      <LimitsPanel snapshot={props.workspace.snapshot} readOnly={readOnly()} />
      <Learned items={props.workspace.learned} />
      <Disclosure class="mt-4" summary={t("settings.file")} onOpen={() => setFile(true)}>
        <Show when={file()}><FileEditor files={[{ path: "brain.toml", bytes: 0, source: "workspace" }]} readOnly={readOnly()} /></Show>
      </Disclosure>
    </div>
  );
}
