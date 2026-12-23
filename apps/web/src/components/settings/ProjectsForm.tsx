import { Show, type JSX } from "solid-js";
import { Button, Switch, TextInput } from "@talelk/newui-atoms";
import type { Snapshot } from "@brain/contracts";
import { useQuery } from "../../data/api";
import { usePlace } from "../../data/session";
import { t } from "../../i18n";
import { brainOf, paths, type Project } from "../../lib/files";
import { onGithub, projectNameOf } from "../../lib/repo";
import { LinesField, Rows } from "../fields";
import { Empty } from "../ui/states";
import { AnyHostBadge, NetworkField } from "../Trust";
import { DataBadge, DataSelect } from "../DataLevel";
import { Disclosure } from "../ui/Disclosure";
import { Problems, SaveBar, SecretField, problemsOf, useBrain } from "../forms";

/** The repositories agents work on: the projects of `brain.toml`. */
export function ProjectsForm(props: { snapshot: Snapshot; readOnly: boolean }): JSX.Element {
  const place = usePlace();
  const { brain, set, write, save } = useBrain(props.snapshot);
  const secrets = useQuery("secrets.list", () => (props.readOnly ? undefined : { workspaceId: place.id(), names: ["github"], limit: 1 }));
  const hasGithubSecret = (): boolean => (secrets.data()?.secrets ?? []).some((secret) => secret.name === "github");
  /** Typing the address fills what follows from it, until the person writes their own: the name, and the GitHub credential when this workspace has one. */
  const typed = (project: Project, repo: string): Project => {
    const inferred = project.name === "" || project.name === projectNameOf(project.repo);
    return { ...project, repo, ...(inferred ? { name: repo.trim() === "" ? "" : projectNameOf(repo) } : {}), ...(project.credential === undefined && onGithub(repo) && hasGithubSecret() ? { credential: "secret:github" } : {}) };
  };
  const blank = (): Project => ({ name: "", repo: "", branch: "main", access: "read", network: [] });
  /** Anything differs from the files: only then is there something to save. */
  const changed = (): boolean => JSON.stringify(brain.projects) !== JSON.stringify(brainOf(props.snapshot).projects);
  return (
    <form onSubmit={(event) => { event.preventDefault(); save("Change the projects"); }}>
      <Problems items={problemsOf(write, paths.brain)} />
      <Show when={brain.projects.length > 0 || changed()} fallback={
        <Empty bordered icon="lucide-folder-git-2" title={t("projects.none")} description={t("projects.none.text")} action={<Show when={!props.readOnly}><Button variant="solid" theme="blue" size="md" iconLeft="lucide-plus" onClick={() => set("projects", [blank()])}>{t("projects.add")}</Button></Show>} />
      }>
      <Rows<Project> label={t("projects.list")} items={brain.projects} onChange={(projects) => set("projects", projects)} add={t("projects.add")} disabled={props.readOnly} blank={blank}>
        {(project, change) => (
          <div class="flex flex-col gap-4">
            <TextInput size="md" class="t-code" label={t("projects.repo")} placeholder="https://github.com/acme/shop.git" value={project().repo} onInput={(event) => change(typed(project(), event.currentTarget.value))} required disabled={props.readOnly} />
            <Switch label={t("new.repo.write")} description={t("new.repo.write.help")} checked={project().access === "write"} onCheckedChange={(on) => change({ ...project(), access: on ? "write" : "read" })} disabled={props.readOnly} />
            <Disclosure summary={<span>{t("form.more")} <span class="t-text font-normal text-ink-2">({t("projects.inferred", { name: project().name || "…", branch: project().branch, credential: project().credential ?? t("fields.none") })}<Show when={!project().network.includes("*")}>{project().network.length === 0 ? t("projects.network.closed") : t("projects.network.named", { hosts: project().network.join(", ") })}</Show>)</span> <AnyHostBadge network={project().network} /> <DataBadge level={project().data} /></span>}>
              <div class="grid gap-4 sm:grid-cols-2">
                <TextInput size="md" class="t-code" label={t("field.name")} placeholder={projectNameOf(project().repo)} value={project().name} onInput={(event) => change({ ...project(), name: event.currentTarget.value })} required disabled={props.readOnly} />
                <TextInput size="md" class="t-code" label={t("projects.branch")} value={project().branch} onInput={(event) => change({ ...project(), branch: event.currentTarget.value })} required disabled={props.readOnly} />
                <SecretField label={t("projects.credential")} description={t("projects.credential.help")} value={project().credential} onChange={(credential) => change({ ...project(), credential })} disabled={props.readOnly} />
                <TextInput size="md" class="t-code" dir="ltr" label={t("projects.setup")} description={t("projects.setup.help")} placeholder="pnpm install --frozen-lockfile" value={project().setup ?? ""} onInput={(event) => change({ ...project(), setup: event.currentTarget.value || undefined })} disabled={props.readOnly} />
                <DataSelect label={t("data.project")} description={t("data.project.help")} inherit={t("data.project.same")} value={project().data} onChange={(data) => change({ ...project(), data })} disabled={props.readOnly} />
              </div>
              <LinesField label={t("projects.verify")} description={t("projects.verify.help")} placeholder="pnpm test" rows={2} code value={project().verify ?? []} onChange={(verify) => change({ ...project(), verify: verify.length > 0 ? verify : undefined })} disabled={props.readOnly} />
              <NetworkField label={t("projects.network")} placeholder="registry.npmjs.org" value={project().network} onChange={(network) => change({ ...project(), network })} disabled={props.readOnly} />
            </Disclosure>
          </div>
        )}
      </Rows>
        <Show when={!props.readOnly && changed()}><SaveBar write={write} onSave={() => save("Change the projects")} shown={[paths.brain]} extra={<Button variant="ghost" size="md" onClick={() => { set("projects", structuredClone(brainOf(props.snapshot).projects) as Project[]); write.clear(); }}>{t("action.cancel")}</Button>} /></Show>
      </Show>
    </form>
  );
}
