import { createSignal, For, Show, type JSX } from "solid-js";
import { Badge, Switch } from "@talelk/newui-atoms";
import { t } from "../i18n";
import { ListField } from "./fields";

/** What a workspace trusts with what, as a person reads and writes it (docs/model.md, "A tool" and "Trust domains"). */

const open = (network: readonly string[]): boolean => network.includes("*");

/** Marks a project or a tool that may reach any public host. */
export const AnyHostBadge = (props: { network: readonly string[] }): JSX.Element => <Show when={open(props.network)}><Badge theme="blue" size="sm" label={t("network.any")} /></Show>;

/** The trust domains a runner serves; nothing for a runner that serves workspaces which name none. */
export const DomainBadges = (props: { domains: readonly string[] }): JSX.Element => <For each={props.domains}>{(domain) => <Badge theme="violet" size="sm" label={t("domain.badge", { name: domain })} />}</For>;

/** What a sandbox may reach: any public host, or the hosts named; none named is no network. */
export function NetworkField(props: { label: string; value: readonly string[]; onChange: (value: string[]) => void; placeholder?: string; disabled?: boolean }): JSX.Element {
  /** The hosts named before "any public host" was switched on come back when it is switched off. */
  const [named, setNamed] = createSignal<readonly string[]>([]);
  const toggle = (on: boolean): void => {
    if (on) { setNamed(props.value.filter((host) => host !== "*")); props.onChange(["*"]); }
    else props.onChange([...named()]);
  };
  return (
    <div class="flex min-w-0 flex-col gap-3">
      <Show when={!open(props.value)}>
        <ListField label={props.label} description={props.value.length === 0 ? t("network.none") : t("network.some")} placeholder={props.placeholder} value={props.value} onChange={props.onChange} disabled={props.disabled} />
      </Show>
      <Switch label={t("network.any")} description={open(props.value) ? t("network.any.on", { label: props.label }) : t("network.any.help")} checked={open(props.value)} onCheckedChange={toggle} disabled={props.disabled} />
    </div>
  );
}
