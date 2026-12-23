import { createEffect, createSignal, on, Show, untrack, type JSX } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { BUNDLED_ENGINES } from "@brain/contracts/engines";
import { LIMIT_DEFAULTS } from "@brain/contracts/limits";
import type { AgentFile, FileEntry, WorkspaceBrief } from "@brain/contracts";
import { usePlace } from "../../data/session";
import { human, t } from "../../i18n";
import { translated } from "../../lib/format";
import { paths } from "../../lib/files";
import { isSlug, slugify } from "../../lib/model";
import { AgentForm } from "./AgentForm";
import { LimitsPanel } from "../Limits";
import { Things, ThingPane, type Creation, type Thing } from "../things/Things";
import { FileEditor, ModeSwitch } from "../things/FileEditor";
import { OwnFiles } from "../things/OwnFiles";

const NEW_AGENT: AgentFile = { description: "", engine: [...BUNDLED_ENGINES], native: "read", tools: [], model_in_commands: false, tool_discovery: "auto", limits: { turns: LIMIT_DEFAULTS.turns, tokens: LIMIT_DEFAULTS.tokens, spend_usd: LIMIT_DEFAULTS.spend_usd } };
const creation: Creation = { name: slugify, valid: isSlug, path: paths.agent, rule: "workspace.new.name.slug" };

function Agent(props: { name: string; isNew: boolean; workspace: WorkspaceBrief; files: readonly FileEntry[]; back: string }): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const readOnly = (): boolean => !place.can("admin");
  const agent = () => props.workspace.snapshot.agents[props.name];
  const [raw, setRaw] = createSignal(false);
  createEffect(on(() => props.name, () => setRaw(false), { defer: true }));
  const files = (): readonly FileEntry[] => props.files;
  const saved = (): void => { if (props.isNew) navigate(`${props.back}/${props.name}`, { replace: true }); };
  return (
    <>
      <ThingPane code title={props.name} files={files()} source={agent()?.source ?? ""} isNew={props.isNew} readOnly={readOnly()} back={props.back}
        description={translated(agent()?.translations, agent()?.description ?? "")}
        actions={<Show when={!props.isNew}><ModeSwitch raw={raw()} onChange={setRaw} /></Show>}>
        <Show when={readOnly()}><p class="mb-5 rounded-control bg-wash px-4 py-3 t-text text-ink-2">{t("workspace.readOnly")}</p></Show>
        <Show when={!raw()} fallback={<FileEditor files={files()} readOnly={readOnly()} />}>
          <Show when={props.workspace.commit} keyed><AgentForm name={props.name} initial={untrack(() => agent() ?? NEW_AGENT)} isNew={untrack(() => props.isNew)} snapshot={props.workspace.snapshot} readOnly={readOnly()} onSaved={saved} /></Show>
        </Show>
      </ThingPane>
      <Show when={!props.isNew && !raw()}><LimitsPanel snapshot={props.workspace.snapshot} agent={props.name} readOnly={readOnly()} /></Show>
    </>
  );
}

/** Agents: who does the work, each with what it is for and the tools it may use first. */
export function Agents(props: { name: string; workspace: WorkspaceBrief; href: (name?: string) => string }): JSX.Element {
  const place = usePlace();
  const items = (): Thing[] => Object.entries(props.workspace.snapshot.agents).map(([name, agent]) => ({
    name, source: agent.source, text: human(agent.translations, ["description"], agent.description),
    lead: <span class="line-clamp-1 [overflow-wrap:anywhere]">{agent.tools.length > 0 ? <bdi class="t-code">{agent.tools.join(", ")}</bdi> : t("agent.tools.none")}</span>,
  }));
  return (
    <Things kind="agents" items={items()} name={props.name} href={props.href} creation={place.can("admin") ? creation : undefined}>
      {(name, isNew) => <OwnFiles prefix={`agents/${name}/`}>{(files) => <Agent name={name} isNew={isNew} workspace={props.workspace} files={files} back={props.href()} />}</OwnFiles>}
    </Things>
  );
}
