import { createEffect, createSignal, on, Show, untrack, type JSX } from "solid-js";
import { useNavigate } from "@solidjs/router";
import type { FileEntry, ToolFile, Workspace } from "@brain/contracts";
import { usePlace } from "../../data/session";
import { human, t } from "../../i18n";
import { firstSentence, translated } from "../../lib/format";
import { paths } from "../../lib/files";
import { isSlug, slugifyTool } from "../../lib/model";
import { ToolForm } from "./ToolForm";
import { AnyHostBadge } from "../Trust";
import { Things, ThingPane, type Creation, type Thing } from "../things/Things";
import { OwnFiles } from "../things/OwnFiles";
import { FileEditor, ModeSwitch } from "../things/FileEditor";

const NEW_TOOL: ToolFile = { description: "", effect: "read", timeout_seconds: 60, needs: ["bash"], network: [], secrets: [], inputs: {} };
/** A tool is named by its folder: slugs joined by dots. */
const creation: Creation = { name: slugifyTool, valid: (name) => name.length <= 80 && name.split(".").every(isSlug), path: paths.tool, rule: "workspace.new.name.tool" };

function Tool(props: { name: string; isNew: boolean; workspace: Workspace; files: readonly FileEntry[]; back: string }): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const readOnly = (): boolean => !place.can("admin");
  const tool = () => props.workspace.snapshot.tools[props.name];
  const [raw, setRaw] = createSignal(false);
  createEffect(on(() => props.name, () => setRaw(false), { defer: true }));
  const files = (): readonly FileEntry[] => props.files;
  const saved = (): void => { if (props.isNew) navigate(`${props.back}/${props.name}`, { replace: true }); };
  return (
    <ThingPane code title={props.name} files={files()} source={tool()?.source ?? ""} isNew={props.isNew} readOnly={readOnly()} back={props.back}
      description={firstSentence(translated(tool()?.translations, tool()?.description ?? "") ?? "") || undefined}
      meta={<AnyHostBadge network={tool()?.network ?? []} />}
      actions={<Show when={!props.isNew}><ModeSwitch raw={raw()} onChange={setRaw} /></Show>}>
      <Show when={readOnly()}><p class="mb-5 rounded-control bg-wash px-4 py-3 t-text text-ink-2">{t("workspace.readOnly")}</p></Show>
      <Show when={!raw()} fallback={<FileEditor files={files()} readOnly={readOnly()} />}>
        <Show when={props.workspace.commit} keyed><ToolForm name={props.name} initial={untrack(() => tool() ?? NEW_TOOL)} isNew={untrack(() => props.isNew)} readOnly={readOnly()} onSaved={saved} /></Show>
      </Show>
    </ThingPane>
  );
}

/** Tools: what agents may do beyond their sandbox, each with what it changes first. */
export function Tools(props: { name: string; workspace: Workspace; href: (name?: string) => string }): JSX.Element {
  const place = usePlace();
  const items = (): Thing[] => Object.entries(props.workspace.snapshot.tools).map(([name, tool]) => ({
    name, source: tool.source, text: firstSentence(human(tool.translations, ["description"], tool.description)), lead: <>{t(`effect.${tool.effect}`)}<AnyHostBadge network={tool.network} /></>,
  }));
  return (
    <Things kind="tools" items={items()} name={props.name} href={props.href} creation={place.can("admin") ? creation : undefined}>
      {(name, isNew) => <OwnFiles prefix={`tools/${name}/`}>{(files) => <Tool name={name} isNew={isNew} workspace={props.workspace} files={files} back={props.href()} />}</OwnFiles>}
    </Things>
  );
}
