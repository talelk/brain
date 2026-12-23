import { Show, untrack, type JSX } from "solid-js";
import type { WorkspaceBrief } from "@brain/contracts";
import { usePlace } from "../../data/session";
import { t } from "../../i18n";
import { ProjectsForm } from "./ProjectsForm";
import { Disclosure } from "../ui/Disclosure";
import { FileEditor } from "../things/FileEditor";

/** Projects: the git repositories agents work on. */
export function Projects(props: { workspace: WorkspaceBrief }): JSX.Element {
  const place = usePlace();
  return (
    <div class="flex max-w-[52rem] flex-col gap-4">
      <p class="t-text text-ink-2">{t("projects.text")}</p>
      <Show when={props.workspace.commit} keyed><ProjectsForm snapshot={untrack(() => props.workspace.snapshot)} readOnly={!place.can("admin")} /></Show>
      <Disclosure summary={t("settings.file")}><FileEditor files={[{ path: "brain.toml", bytes: 0, source: "workspace" }]} readOnly={!place.can("admin")} /></Disclosure>
    </div>
  );
}
