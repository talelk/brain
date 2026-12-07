import { Show, type JSX } from "solid-js";
import type { TaskState } from "@brain/contracts";
import { t } from "../../i18n";
import { stateLabel } from "../../lib/format";
import { Icon } from "./Icon";

/** A state is always an icon and a word. Orange means "needs you" and nothing else; green means verified and nothing else; red failed. What is finished or at rest is quiet: grey, in regular weight. */
type Shown = TaskState | "verified" | "unmade" | "paused" | "others";
const ICON: Record<Shown, string> = { waiting: "lucide-circle-dashed", ready: "lucide-circle-dot-dashed", running: "lucide-circle-dot", needs_you: "lucide-circle-alert", done: "lucide-circle-check", verified: "lucide-badge-check", unmade: "lucide-circle-slash", failed: "lucide-circle-x", stopped: "lucide-circle-stop", paused: "lucide-circle-pause", others: "lucide-hourglass" };
const TONE: Record<Shown, string> = { waiting: "text-ink-3", ready: "text-ink-2", running: "text-accent-text", needs_you: "text-needs-text", done: "text-ink-3", verified: "text-ok", unmade: "text-ink-2", failed: "text-bad", stopped: "text-ink-3", paused: "text-ink-3", others: "text-ink-2" };

const LOUD: ReadonlySet<Shown> = new Set(["needs_you", "failed", "unmade"]);
const QUIET: ReadonlySet<Shown> = new Set(["done", "waiting", "stopped", "paused"]);

export function StateWord(props: { state: TaskState; /** The work passed a check. */ verified?: boolean; /** Done, but a call with an effect did not go through or is not known to have: said instead of done or checked. */ unmade?: boolean | undefined; /** A person paused it: said of anything open that does not wait for a person. */ paused?: boolean; /** What waits is not for this person to decide. */ others?: boolean; /** In a long list only what needs a person, failed or was not made has loud words; the others keep their icon and say their word in grey. */ row?: boolean; class?: string; iconOnlyOnPhone?: boolean; /** The icon alone is drawn, where a heading says the word already; a screen reader still reads it. */ wordless?: boolean }): JSX.Element {
  const shown = (): Shown =>
    props.state === "needs_you" ? (props.others ? "others" : "needs_you")
    : props.paused && (props.state === "waiting" || props.state === "ready" || props.state === "running") ? "paused"
    : props.state === "done" && props.unmade ? "unmade"
    : props.state === "done" && props.verified ? "verified" : props.state;
  const word = (): string => { const now = shown(); return now === "verified" || now === "unmade" || now === "paused" || now === "others" ? t(`state.${now}`) : stateLabel(now); };
  const hushed = (): boolean => props.row === true && !LOUD.has(shown());
  return (
    <span class={`inline-flex items-center gap-1.5 whitespace-nowrap t-text ${QUIET.has(shown()) || hushed() ? "" : "font-medium"} ${TONE[shown()]} ${props.class ?? ""}`}>
      <Icon name={ICON[shown()]} class={`size-4 ${shown() === "running" ? "working" : ""}`} />
      <span class={`${props.wordless ? "sr-only" : props.iconOnlyOnPhone ? "max-sm:sr-only" : ""} ${hushed() ? "text-ink-3" : ""}`}>{word()}</span>
    </span>
  );
}

/** The orange mark of "needs you": the same sign as the state word's, so it never reads as a character beside the words. */
export const NeedsMark = (props: { class?: string }): JSX.Element => <Icon name={ICON.needs_you} class={`size-4 shrink-0 text-needs-text ${props.class ?? ""}`} />;

/** A number beside a name, as a small pill; zero shows nothing. Orange is only for what waits for the person (`needs`), grey for any other count. */
export function Count(props: { n: number; /** What is counted, said to a screen reader. */ label?: string; needs?: boolean; class?: string }): JSX.Element {
  return <Show when={props.n > 0}><span class={`inline-flex min-w-5 items-center justify-center rounded-full px-1.5 t-meta font-semibold ${props.needs ? "bg-needs text-(--on-needs)" : "bg-wash-2 font-medium text-ink-2"} ${props.class ?? ""}`}><Show when={props.label}><span class="sr-only">{props.label} </span></Show>{props.n}</span></Show>;
}

/** A count of what waits for the person. */
export const NeedsCount = (props: { n: number; class?: string }): JSX.Element => <Count needs n={props.n} label={t("nav.needsYou")} class={props.class} />;
