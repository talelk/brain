import { Select } from "@talelk/newui-molecules";
import { Show, type JSX } from "solid-js";
import { DATA_LEVELS, DEFAULT_DATA, type DataLevel } from "@brain/contracts/data";
import { t } from "../i18n";
import { Icon } from "./ui/Icon";

/** What a workspace holds and what a model may be sent (docs/model.md, "What a model may receive"). */

/** The level a goal holds, said only where it is not the usual one: `internal` work looks as it always did. */
export function DataBadge(props: { level: DataLevel | undefined }): JSX.Element {
  return (
    <Show when={props.level !== undefined && props.level !== DEFAULT_DATA ? props.level : undefined}>
      {(level) => (
        <span class="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-rule-2 bg-wash px-2 py-0.5 t-meta font-medium text-ink-2" title={t(`data.badge.title.${level()}`)} data-testid="data-level">
          <Icon name={level() === "public" ? "lucide-globe" : "lucide-lock"} class="size-3 shrink-0" />
          {t(`data.badge.${level()}`)}
          <span class="sr-only">. {t(`data.badge.title.${level()}`)}</span>
        </span>
      )}
    </Show>
  );
}

/** One level chosen. With `inherit`, none may be chosen, and the words say what holds then. */
export function DataSelect(props: { label: string; description?: string; value: DataLevel | undefined; inherit?: string; onChange: (value: DataLevel | undefined) => void; disabled?: boolean }): JSX.Element {
  return (
    <Select size="md" label={props.label} {...(props.description ? { description: props.description } : {})}
      options={[...(props.inherit === undefined ? [] : [{ label: props.inherit, value: "" }]), ...DATA_LEVELS.map((level) => ({ label: t(`data.level.${level}`), value: level }))]}
      value={props.value ?? (props.inherit === undefined ? DEFAULT_DATA : "")} onValueChange={(value) => props.onChange(value ? (value as DataLevel) : undefined)} disabled={props.disabled} />
  );
}
