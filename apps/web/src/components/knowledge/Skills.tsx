import { createSignal, For, Show, type JSX } from "solid-js";
import { A, useNavigate } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { FileEntry, WorkspaceBrief } from "@brain/contracts";
import { useQuery } from "../../data/api";
import { usePlace } from "../../data/session";
import { t } from "../../i18n";
import { isSkillName, skillText, skillBody } from "../../lib/skills";
import { slugify } from "../../lib/model";
import { CodeEditor } from "../CodeEditor";
import { problemsOf, SaveBar, useWrite } from "../forms";
import { Markdown } from "../Markdown";
import { Disclosure } from "../ui/Disclosure";
import { Failure, Loading } from "../ui/states";
import { Things, ThingPane, type Creation, type Thing } from "../things/Things";
import { OwnFiles } from "../things/OwnFiles";

const path = (name: string): string => `skills/${name}/SKILL.md`;
const creation: Creation = { name: slugify, valid: isSkillName, path, rule: "workspace.new.name.slug" };

/** One skill: what it is for, who reads it, and its procedure as a page; the file is behind Edit. */
function Skill(props: { name: string; isNew: boolean; workspace: WorkspaceBrief; files: readonly FileEntry[]; back: string }): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const readOnly = (): boolean => !place.can("admin");
  const skill = () => props.workspace.snapshot.skills?.[props.name];
  const users = (): string[] => Object.entries(props.workspace.snapshot.agents).filter(([, agent]) => agent.skills?.includes(props.name)).map(([name]) => name);
  const file = useQuery("file.read", () => (props.isNew ? undefined : { workspaceId: place.id(), path: path(props.name) }));
  const [editing, setEditing] = createSignal(props.isNew);
  const [draft, setDraft] = createSignal<string | undefined>(props.isNew ? skillText(props.name) : undefined);
  const write = useWrite(() => { setEditing(false); if (props.isNew) navigate(`${props.back}/${props.name}`, { replace: true }); });
  const text = (): string | undefined => draft() ?? file.data()?.content;
  const save = async (): Promise<void> => { if (await write.run([{ path: path(props.name), content: text() ?? "" }], `${props.isNew ? "Add" : "Change"} the skill ${props.name}`)) { file.refetch(); setDraft(undefined); } };
  const files = (): readonly FileEntry[] => props.files;
  return (
    <ThingPane code title={props.name} files={files()} source={skill()?.source ?? ""} isNew={props.isNew} readOnly={readOnly()} back={props.back} packNote={editing()} description={skill()?.description}
      actions={<Show when={!readOnly() && !editing()}><Button variant="outline" size="md" iconLeft="lucide-pencil" onClick={() => setEditing(true)}>{t("action.edit")}</Button></Show>}>
      <Show when={editing()} fallback={
        <div class="flex flex-col gap-4">
          <p class="flex flex-wrap items-center gap-x-2 gap-y-1 t-text text-ink-2" data-testid="skill-users">
            <Show when={users().length > 0} fallback={t("skills.unused")}>
              {t("skills.used")}
              <For each={users()}>{(agent) => <A class="link t-code" href={place.to(`/settings/agents/${agent}`)}><bdi>{agent}</bdi></A>}</For>
            </Show>
          </p>
          <Show when={file.data()} fallback={<Show when={file.error()} fallback={<Loading />}><Failure error={file.error()} /></Show>}>
            {(loaded) => <Markdown page text={skillBody(loaded().content)} />}
          </Show>
          <Disclosure id="skill-files" summary={<span>{t("skills.files", { n: files().length })}</span>}>
            <ul class="flex flex-col gap-1">
              <For each={files()}>{(entry) => <li><A class="link t-code code-ltr" href={`${place.to("/settings/files")}?path=${encodeURIComponent(entry.path)}`}>{entry.path}</A></li>}</For>
            </ul>
          </Disclosure>
        </div>
      }>
        <Show when={text() !== undefined} fallback={<Show when={file.error()} fallback={<Loading />}><Failure error={file.error()} /></Show>}>
          <p class="mb-3 t-text text-ink-2">{t("skills.source.help")}</p>
          <CodeEditor label={t("skills.source")} value={text() ?? ""} onChange={setDraft} problems={problemsOf(write, path(props.name))} rows={16} wrap />
          <SaveBar write={write} onSave={() => void save()} shown={[path(props.name)]} disabled={draft() === undefined}
            extra={<Show when={!props.isNew}><Button variant="ghost" size="md" onClick={() => { setDraft(undefined); write.clear(); setEditing(false); }}>{t("action.cancel")}</Button></Show>} />
        </Show>
      </Show>
    </ThingPane>
  );
}

/** Skills: the procedures agents read, each a folder of the Agent Skills format. */
export function Skills(props: { name: string; workspace: WorkspaceBrief; href: (name?: string) => string }): JSX.Element {
  const place = usePlace();
  const items = (): Thing[] => Object.entries(props.workspace.snapshot.skills ?? {}).map(([name, skill]) => ({ name, source: skill.source, text: skill.description }));
  return (
    <Things kind="skills" items={items()} name={props.name} href={props.href} creation={place.can("admin") ? creation : undefined}>
      {(name, isNew) => <OwnFiles prefix={`skills/${name}/`}>{(files) => <Skill name={name} isNew={isNew} workspace={props.workspace} files={files} back={props.href()} />}</OwnFiles>}
    </Things>
  );
}
