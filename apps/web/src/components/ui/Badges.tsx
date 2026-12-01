import type { JSX } from "solid-js";
import { Badge } from "@talelk/newui-atoms";
import { t } from "../../i18n";
import { Icon } from "./Icon";

/** Private or public, as a badge: shown beside a workspace everywhere a person reads about it. */
export function VisibilityBadge(props: { visibility: "private" | "public"; class?: string }): JSX.Element {
  return <Badge theme={props.visibility === "public" ? "blue" : "gray"} size="md" class={props.class} prefix={<Icon name={props.visibility === "public" ? "lucide-globe" : "lucide-lock"} class="size-3" />} label={t(props.visibility === "public" ? "visibility.public" : "visibility.private")} />;
}

/** The one workspace that looks after the others (docs/model.md, "The platform workspace"). */
export function PlatformBadge(): JSX.Element {
  return <Badge theme="blue" size="md" prefix={<Icon name="lucide-shield-check" class="size-3" />} label={t("platform.badge")} />;
}
