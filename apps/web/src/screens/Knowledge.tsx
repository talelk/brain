import { createMemo, Match, Show, Switch, type JSX } from "solid-js";
import { useParams } from "@solidjs/router";
import { usePlace } from "../data/session";
import { t } from "../i18n";
import { knowledgeTabs, type KnowledgeTab } from "../lib/sections";
import { ChooseWorkspace } from "../components/ChooseWorkspace";
import { Memory } from "../components/knowledge/Memory";
import { Plays } from "../components/knowledge/Plays";
import { Skills } from "../components/knowledge/Skills";
import { PacksTab } from "../components/Packs";
import { Page } from "../components/ui/Page";
import { Ready } from "../components/ui/states";
import { LinkTabs } from "../components/ui/Tabs";
import { DescribeChange } from "../components/home/DescribeChange";

function OfWorkspace(): JSX.Element {
  const place = usePlace();
  const params = useParams<{ tab?: string; name?: string }>();
  const tabs = (): KnowledgeTab[] => knowledgeTabs(place.summary());
  /** An address that names a part this person does not have opens the first one. */
  const tab = createMemo((): KnowledgeTab => tabs().find((entry) => entry === params.tab) ?? "memory");
  const href = (to: KnowledgeTab) => (name?: string): string => place.to(`/knowledge/${to}${name ? `/${name}` : ""}`);
  const name = (): string => (params.tab === tab() ? params.name ?? "" : "");
  return (
    <Page width="list" title={t("nav.knowledge")} text={`${t("nav.knowledge")} · ${place.summary().name}`} description={t("knowledge.text", { name: place.summary().name })}>
      <LinkTabs label={t("knowledge.tabs")} value={tab()} items={tabs().map((entry) => ({ value: entry, href: href(entry)(), label: t(`workspace.tab.${entry}`) }))} />
      <div class="pt-5">
        <Show when={tab() !== "packs"} fallback={<PacksTab />}>
          <DescribeChange />
          <Show when={tab() === "memory"} fallback={
            <Ready shape="split" data={place.brief.data()} error={place.brief.error()} retry={place.brief.refetch}>
              {(workspace) => (
                <Switch>
                  <Match when={tab() === "skills"}><Skills name={name()} workspace={workspace()} href={href("skills")} /></Match>
                  <Match when={tab() === "plays"}><Plays name={name()} workspace={workspace()} href={href("plays")} /></Match>
                </Switch>
              )}
            </Ready>
          }><Memory name={name()} href={href("memory")} /></Show>
        </Show>
      </div>
    </Page>
  );
}

/** Knowledge: what a workspace knows and how it works, as pages to read. Across all workspaces it first asks which one. */
export default function KnowledgeScreen(): JSX.Element {
  const params = useParams<{ slug?: string }>();
  return <Show when={params.slug} fallback={<ChooseWorkspace section="knowledge" />}><OfWorkspace /></Show>;
}
