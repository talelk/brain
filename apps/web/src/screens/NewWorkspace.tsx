import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, Suspense, type JSX } from "solid-js";
import { createStore } from "solid-js/store";
import { useSearchParams } from "@solidjs/router";
import { Button, Checkbox, Switch, Textarea, TextInput } from "@talelk/newui-atoms";
import type { PackSummary, WorkspaceSummary } from "@brain/contracts";
import { command, useAction, useQuery } from "../data/api";
import { PlaceProvider, usePlace, useSession } from "../data/session";
import { connected, ConnectModel } from "../components/home/FirstRun";
import { canSetUp } from "../components/home/setup";
import { ChangeBox } from "../components/home/DescribeChange";
import { ReadinessPanel } from "../components/Readiness";
import { Icon } from "../components/ui/Icon";
import { human, t, tn } from "../i18n";
import { isSlug, slugify } from "../lib/model";
import { projectNameOf } from "../lib/repo";
import { firstSentence, isolate } from "../lib/format";
import { Choice } from "../components/fields";
import { Page } from "../components/ui/Page";
import { hrefOf } from "../lib/destinations";
import { Failure, Ready, Empty, Loading } from "../components/ui/states";
import { Disclosure } from "../components/ui/Disclosure";
import { offline } from "../data/live";

interface Values {
  name: string; description: string; address: string; packs: string[];
  modelUrl: string; modelName: string; modelKey: string;
  repo: string; projectName: string; branch: string; write: boolean; credential: string; hosts: string;
  remote: string; platform: "" | "read" | "admin";
}
const BLANK: Values = { name: "", description: "", address: "", packs: ["base"], modelUrl: "", modelName: "", modelKey: "", repo: "", projectName: "", branch: "", write: true, credential: "", hosts: "", remote: "", platform: "" };
/** The package registry most setup commands need: one click names it. */
const REGISTRY = "registry.npmjs.org";
const hostsOf = (text: string): string[] => [...new Set(text.split(/[\s,]+/u).filter((host) => host !== ""))];

/** What a pack brings, in one line per kind. */
function Brings(props: { pack: PackSummary }): JSX.Element {
  const line = (label: string, names: readonly string[]): JSX.Element => <Show when={names.length > 0}><p class="t-meta text-ink-2"><span class="font-medium text-ink">{label}</span> <bdi>{names.join(", ")}</bdi></p></Show>;
  return (
    <div class="flex flex-col gap-0.5">
      {line(tn("new.packs.agents", props.pack.agents.length), props.pack.agents.map((agent) => agent.name))}
      {line(tn("new.packs.tools", props.pack.tools.length), props.pack.tools.map((tool) => tool.name))}
      {line(tn("new.packs.plays", props.pack.plays.length), props.pack.plays.map((play) => human(play.translations, ["title"], play.title)))}
    </div>
  );
}

const Part = (props: { id: string; title: string; text?: string; children: JSX.Element }): JSX.Element => (
  <section aria-labelledby={props.id} class="flex flex-col gap-4 rounded-card border border-rule bg-sheet p-4 sm:p-5">
    <div><h2 id={props.id} class="t-head text-ink">{props.title}</h2><Show when={props.text}><p class="mt-0.5 t-text text-ink-2">{props.text}</p></Show></div>
    {props.children}
  </section>
);

/** The new workspace's own part of the page: what would stop its work, and the box that sets it up in plain words. */
function SetUpBox(): JSX.Element {
  const place = usePlace();
  return (
    <Ready shape="form" data={place.brief.data()} error={place.brief.error()} retry={place.brief.refetch}>
      {(workspace) => (
        <Show when={connected(workspace())} fallback={<ConnectModel workspace={workspace()} />}>
          <Show when={canSetUp(workspace().snapshot)} fallback={<p class="t-text text-ink-2">{t("new.made.noSetup")}</p>}>
            {/* What the workspace is for is the first thing its set-up box can be asked. */}
            <Suspense><ChangeBox plays={workspace().snapshot.plays} only="change" initial={workspace().description} onClear={() => undefined} /></Suspense>
          </Show>
        </Show>
      )}
    </Ready>
  );
}

/** The last step: the workspace is made; before its first work, what would stop it, and what it should do, in plain words. */
function Made(props: { workspace: WorkspaceSummary }): JSX.Element {
  let heading: HTMLHeadingElement | undefined;
  // The person is taken to what is new on the page, not left at the button that made it.
  onMount(() => heading?.focus());
  return (
    <PlaceProvider summary={() => props.workspace}>
      <div class="flex flex-col gap-4" data-testid="made">
        <h2 ref={heading} tabindex="-1" class="flex items-center gap-2 t-title text-ink outline-none">
          <Icon name="lucide-circle-check" class="size-6 shrink-0 text-accent-text" /><span class="min-w-0 break-words">{t("new.made.title", { name: isolate(props.workspace.name) })}</span>
        </h2>
        <ReadinessPanel />
        <section aria-labelledby="new-setup" class="flex flex-col gap-3">
          <div><h2 id="new-setup" class="t-head text-ink">{t("new.made.setup")}</h2><p class="mt-0.5 t-text text-ink-2">{t("new.made.setup.text")}</p></div>
          <SetUpBox />
        </section>
        <div class="flex flex-wrap items-center gap-2 border-t border-rule pt-4">
          <Button variant="outline" size="lg" route={`/w/${props.workspace.slug}?new=1`}>{t("new.made.open")}</Button>
        </div>
      </div>
    </PlaceProvider>
  );
}

/**
 * New workspace, on one page: name it, say what it is for, pick packs, and, if wished, a model and a repository. It ends with the new
 * workspace's readiness and the box that sets it up in plain words; its address (`?made=`) keeps that step across a reload.
 */
export default function NewWorkspaceScreen(): JSX.Element {
  const session = useSession();
  const [search, setSearch] = useSearchParams<{ made?: string }>();
  const made = createMemo(() => session.workspaces().find((workspace) => workspace.slug === search.made && workspace.status === "active"));
  const packs = useQuery("packs.list", () => (session.user().instanceAdmin ? {} : undefined));
  const [values, set] = createStore<Values>({ ...BLANK, packs: [...BLANK.packs] });
  /** The address: typed in "Change the address", else made from the name. It is also the folder of the workspace on the server. */
  const slug = (): string => slugify(values.address !== "" ? values.address : values.name);
  const [changing, setChanging] = createSignal(false);
  /** Addresses the app already knows are taken: the person's own workspaces, those that use a pack (all of them, as an instance admin sees it), and one the server refused. */
  const [refused, setRefused] = createSignal<readonly string[]>([]);
  const taken = createMemo((): Set<string> => new Set([...session.workspaces().map((workspace) => workspace.slug), ...(packs.data()?.packs ?? []).flatMap((pack) => pack.usedBy.map((use) => use.slug)), ...refused()]));
  /** The same address, held back a moment so the message does not flicker while typing. */
  const [settled, setSettled] = createSignal("");
  let wait: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => { const address = slug(); clearTimeout(wait); wait = setTimeout(() => setSettled(address), 250); });
  onCleanup(() => clearTimeout(wait));
  const isTaken = (): boolean => slug() !== "" && taken().has(slug());
  const nameProblem = (): string | undefined => (isTaken() && settled() === slug() ? t("new.name.taken", { address: slug() }) : values.name.trim() !== "" && !isSlug(slug()) ? t("workspace.new.name.slug") : undefined);
  /** Packs pulled in because a picked pack requires them. */
  const required = (picked: readonly string[]): Set<string> => {
    const all = packs.data()?.packs ?? [];
    const out = new Set<string>();
    const visit = (pack: string): void => { for (const need of all.find((entry) => entry.name === pack)?.requires ?? []) if (!out.has(need)) { out.add(need); visit(need); } };
    picked.forEach(visit);
    return out;
  };
  /** A pack Brain ships is taken as it ships; one of the admin workspace by its latest release. */
  const refOf = (name: string): string => { const pack = packs.data()?.packs.find((entry) => entry.name === name); return pack && !pack.shipped ? `${name}@${pack.version}` : name; };
  const ready = (): boolean => values.name.trim() !== "" && isSlug(slug()) && !isTaken();
  let name: HTMLDivElement | undefined;
  const create = useAction(async () => {
    const repo = values.repo.trim();
    const project = repo === "" ? undefined : { repo, ...(values.projectName.trim() !== "" ? { name: values.projectName.trim() } : {}), ...(values.branch.trim() !== "" ? { branch: values.branch.trim() } : {}), access: values.write ? "write" as const : "read" as const, ...(values.credential ? { credential: values.credential } : {}), network: hostsOf(values.hosts) };
    const url = values.modelUrl.trim();
    const model = url === "" ? undefined : { name: "main", provider: url.includes("anthropic") ? "anthropic" as const : "openai-compatible" as const, url, model: values.modelName.trim(), ...(values.modelKey !== "" ? { key: values.modelKey } : {}) };
    const asked = slug();
    try {
      const picked = [...new Set([...required(values.packs), ...values.packs, ...(values.platform ? ["platform"] : [])])].filter((pack) => values.platform !== "" || pack !== "platform").map(refOf);
      const created = await command("workspace.create", { name: values.name.trim(), description: values.description.trim(), slug: asked, ...(values.platform ? { platform: values.platform } : {}), packs: picked, ...(model ? { model } : {}), ...(project ? { project } : {}), ...(values.remote.trim() !== "" ? { folderRemote: values.remote.trim() } : {}) });
      session.refetch();
      setSearch({ made: created.slug });
    } catch (e) {
      // The server knows every address: when it says one is taken, the person is taken back to the name.
      if ((e as { code?: string }).code === "CONFLICT" && (e as { problems?: Array<{ path: string }> }).problems?.some((problem) => problem.path === "name")) { setRefused([...refused(), asked]); name?.querySelector("input")?.focus(); }
      throw e;
    }
  });
  const first = createMemo((): boolean => session.workspaces().length === 0);
  return (
    <Page width="reading" title={t("new.title")} description={made() ? undefined : first() ? t("new.text.first") : t("new.text")} back={{ href: hrefOf("settings"), label: t("nav.settings") }}>
      <Show when={session.user().instanceAdmin} fallback={<Empty bordered icon="lucide-lock" title={t("new.adminOnly")} description={t("new.adminOnly.text")} />}>
      <Show when={search.made === undefined} fallback={<Show when={made()} keyed fallback={<Loading shape="cards" />}>{(workspace) => <Made workspace={workspace} />}</Show>}>
        <form class="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); if (ready()) void create.run(); }}>
          <Part id="new-name" title={t("new.name.title")} text={t("new.name.text")}>
            <div ref={name}><TextInput size="lg" label={t("field.name")} placeholder={t("new.name.placeholder")} value={values.name} error={nameProblem()} onInput={(event) => set("name", event.currentTarget.value)} required maxlength={100} autofocus /></div>
            <div class="-mt-2 t-text text-ink-2" data-testid="address-preview">
              <Show when={!changing()} fallback={
                <div class="max-w-sm"><TextInput size="md" class="t-code" label={t("new.address")} description={t("new.address.help", { address: `/w/${slug() || "…"}` })} value={values.address} placeholder={slugify(values.name)} onInput={(event) => set("address", event.currentTarget.value)} /></div>
              }>
                <Show when={slug() !== ""}>{t("new.address.auto", { address: `/w/${slug()}` })} </Show>
                <button type="button" class="link min-h-6" onClick={() => setChanging(true)}>{t("new.address.change")}</button>
              </Show>
            </div>
            <Textarea size="md" label={t("new.purpose")} description={t("settings.description.help")} rows={2} value={values.description} onInput={(event) => set("description", event.currentTarget.value)} maxlength={2000} />
          </Part>

          <Part id="new-packs" title={t("new.packs.title")} text={t("new.packs.text")}>
            <Ready data={packs.data()} error={packs.error()} retry={packs.refetch}>
              {(loaded) => (
                <ul class="grid gap-3 sm:grid-cols-2">
                  <For each={loaded().packs.filter((pack) => (pack.name !== "platform" || values.platform !== "") && (pack.shipped || pack.version > 0))}>
                    {(pack) => {
                      const forced = (): boolean => required(values.packs).has(pack.name) || pack.name === "base" || (pack.name === "platform" && values.platform !== "");
                      const on = (): boolean => forced() || values.packs.includes(pack.name);
                      return (
                        <li class={`flex flex-col gap-1 rounded-card border p-3 ${on() ? "border-accent" : "border-rule-2"}`}>
                          <Checkbox size="md" label={<span class="t-text font-semibold text-ink"><bdi>{pack.name}</bdi></span>} checked={on()} disabled={forced()} onCheckedChange={(checked) => set("packs", checked ? [...values.packs, pack.name] : values.packs.filter((other) => other !== pack.name))} />
                          <p class="line-clamp-3 t-text text-ink-2" dir="auto">{firstSentence(human(pack.translations, ["description"], pack.description))}</p>
                          <Show when={forced()}><p class="t-meta text-ink-3">{pack.name === "base" ? t("new.packs.always") : t("new.packs.required")}</p></Show>
                          <Disclosure class="mt-auto" summary={t("new.packs.brings")}><p class="t-text text-ink-2" dir="auto">{human(pack.translations, ["description"], pack.description)}</p><Brings pack={pack} /></Disclosure>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              )}
            </Ready>
          </Part>

          <Part id="new-repo" title={t("new.repo.title")} text={t("new.repo.text")}>
            <TextInput size="md" class="t-code" label={t("new.repo.url")} description={t("new.repo.url.help")} placeholder="https://github.com/acme/shop.git" value={values.repo} onInput={(event) => set("repo", event.currentTarget.value)} />
            <Show when={values.repo.trim() !== ""}>
              <Switch label={t("new.repo.write")} description={t("new.repo.write.help")} checked={values.write} onCheckedChange={(on) => set("write", on)} />
              <p class="t-text text-ink-2" data-testid="inferred-project">{t("new.repo.inferred", { name: values.projectName.trim() || projectNameOf(values.repo), branch: values.branch.trim() || t("new.repo.branch.auto") })}</p>
              <div class="flex flex-col items-start gap-2">
                <div class="w-full"><TextInput size="md" class="t-code" label={t("new.repo.hosts")} description={t("new.repo.hosts.help")} placeholder="pypi.org, files.pythonhosted.org" value={values.hosts} onInput={(event) => set("hosts", event.currentTarget.value)} /></div>
                <Show when={!hostsOf(values.hosts).includes(REGISTRY)}><Button variant="outline" size="sm" iconLeft="lucide-plus" onClick={() => set("hosts", [...hostsOf(values.hosts), REGISTRY].join(", "))}>{t("new.repo.hosts.add", { host: REGISTRY })}</Button></Show>
              </div>
              <Disclosure summary={t("form.more")}>
                <div class="grid gap-4 sm:grid-cols-2">
                  <TextInput size="md" class="t-code" label={t("field.name")} placeholder={projectNameOf(values.repo)} value={values.projectName} onInput={(event) => set("projectName", event.currentTarget.value)} />
                  <TextInput size="md" class="t-code" label={t("projects.branch")} placeholder={t("new.repo.branch.auto")} value={values.branch} onInput={(event) => set("branch", event.currentTarget.value)} />
                </div>
                <TextInput size="md" type="password" autocomplete="off" label={t("new.repo.credential")} description={t("new.repo.credential.help")} value={values.credential} onInput={(event) => set("credential", event.currentTarget.value)} />
              </Disclosure>
            </Show>
          </Part>

          <Part id="new-model" title={t("new.model.title")} text={t("new.model.text")}>
            <div class="grid gap-3 sm:grid-cols-2">
              <TextInput size="md" type="url" label={t("new.model.url")} placeholder="https://models.example/v1" value={values.modelUrl} onInput={(event) => set("modelUrl", event.currentTarget.value)} />
              <TextInput size="md" label={t("first.model.name")} placeholder="qwen3-coder" value={values.modelName} onInput={(event) => set("modelName", event.currentTarget.value)} required={values.modelUrl.trim() !== ""} />
            </div>
            <Show when={values.modelUrl.trim() !== ""}>
              <TextInput size="md" type="password" autocomplete="off" label={t("first.model.key")} description={t("first.model.key.help")} value={values.modelKey} onInput={(event) => set("modelKey", event.currentTarget.value)} />
            </Show>
          </Part>

          <Disclosure class="px-1" summary={t("form.settings.more")}>
            <Choice label={t("new.platform")} value={values.platform} onChange={(value) => set("platform", value)} options={[{ value: "", label: t("new.platform.none"), help: t("new.platform.none.help") }, { value: "read", label: t("new.platform.read"), help: t("new.platform.read.help") }, { value: "admin", label: t("new.platform.admin"), help: t("new.platform.admin.help") }]} />
            <TextInput size="md" class="t-code" label={t("new.remote.url")} description={t("new.remote.url.help")} placeholder="https://github.com/acme/workspace-files.git" value={values.remote} onInput={(event) => set("remote", event.currentTarget.value)} />
          </Disclosure>

          <Failure error={create.error()} />
          <div class="flex flex-wrap items-center gap-2 border-t border-rule pt-4">
            <Button type="submit" variant="solid" theme="blue" size="lg" loading={create.busy()} disabled={offline() || !ready()}>{t("new.create")}</Button>
            <Button variant="ghost" size="lg" route="/settings">{t("action.cancel")}</Button>
          </div>
        </form>
      </Show>
      </Show>
    </Page>
  );
}
