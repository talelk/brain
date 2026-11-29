import { Match, Switch, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import type { Health } from "@brain/contracts";
import { usePlace, useSession } from "../data/session";
import { t } from "../i18n";

/**
 * Where the model of a workspace is changed, as a link: this workspace's settings, or the admin workspace's for a model it inherits. A person
 * who cannot change it is told whom to ask.
 */
export function ModelFix(props: { model: Health["models"][number] }): JSX.Element {
  const place = usePlace();
  const session = useSession();
  const from = (): string | undefined => props.model.inherited?.workspace || undefined;
  const there = (): string => `/w/${from() ?? ""}/settings/general?open=models`;
  const mine = (): boolean => props.model.inherited === undefined && place.can("admin");
  const theirs = (): boolean => from() !== undefined && session.workspaces().some((workspace) => workspace.slug === from() && workspace.role === "admin");
  return (
    <Switch fallback={<span class="t-text text-ink-2">{t(props.model.inherited ? "model.askInstance" : "model.askAdmin")}</span>}>
      <Match when={mine()}><A class="link t-text font-medium" href={`${place.to("/settings/general")}?open=models`}>{t("model.change")}</A></Match>
      <Match when={theirs()}><A class="link t-text font-medium" href={there()}>{t("model.change")}</A></Match>
    </Switch>
  );
}
