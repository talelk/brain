import { Show, type JSX } from "solid-js";
import type { TaskState } from "@brain/contracts";
import { t } from "../../i18n";
import { stateLabel } from "../../lib/format";
import { Icon } from "./Icon";

/** A state is always an icon and a word. Orange means "needs you" and nothing else; green means verified and nothing else. */
type Shown = TaskState | "verified" | "paused" | "others";
const ICON: Record<Shown, string> = { waiting: "lucide-circle-dashed", ready: "lucide-circle-dot-dashed", running: "lucide-circle-dot", needs_you: "lucide-circle-alert", done: "lucide-circle-check", verified: "lucide-badge-check", failed: "lucide-circle-x", stopped: "lucide-circle-stop", paused: "lucide-circle-pause", others: "lucide-hourglass" };
const TONE: Record<Shown, string> = { waiting: "text-ink-3", ready: "text-ink-2", running: "text-accent-text", needs_you: "text-needs-text", done: "text-ink", verified: "text-ok", failed: "text-bad", stopped: "text-ink-3", paused: "text-ink-3", others: "text-ink-2" };

export function StateWord(props: { state: TaskState; /** The work passed a check. */ verified?: boolean; /** A person paused it: said of anything open that does not wait for a person. */ paused?: boolean; /** What waits is not for this person to decide. */ others?: boolean; class?: string; iconOnlyOnPhone?: boolean }): JSX.Element {
  const shown = (): Shown =>
    props.state === "needs_you" ? (props.others ? "others" : "needs_you")
    : props.paused && (props.state === "waiting" || props.state === "ready" || props.state === "running") ? "paused"
    : props.state === "done" && props.verified ? "verified" : props.state;
  const word = (): string => { const now = shown(); return now === "verified" || now === "paused" || now === "others" ? t(`state.${now}`) : stateLabel(now); };
  return (
    <span class={`inline-flex items-center gap-1.5 whitespace-nowrap t-text font-medium ${TONE[shown()]} ${props.class ?? ""}`}>
      <Icon name={ICON[shown()]} class={`size-4 ${shown() === "running" ? "working" : ""}`} />
      <span class={props.iconOnlyOnPhone ? "max-sm:sr-only" : ""}>{word()}</span>
    </span>
  );
}

/** The orange mark of "needs you": the open link of the chain. */
export const NeedsMark = (props: { class?: string }): JSX.Element => <span class={`inline-block h-[1.0625rem] w-[0.6875rem] shrink-0 rounded-full border-[2.5px] border-needs-mark ${props.class ?? ""}`} aria-hidden="true" />;

/** A count of what waits for the person, as a small orange pill. Zero shows nothing. */
export function NeedsCount(props: { n: number; class?: string }): JSX.Element {
  return <Show when={props.n > 0}><span class={`inline-flex min-w-5 items-center justify-center rounded-full bg-needs px-1.5 t-meta font-semibold tabular-nums text-(--on-needs) ${props.class ?? ""}`}><span class="sr-only">{t("nav.needsYou")} </span>{props.n}</span></Show>;
}
