import { Show, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { t } from "../../i18n";
import { Icon } from "./Icon";

/**
 * The design vocabulary of a conversation (docs/architecture.md, "The look of a conversation"): a turn has a role, a mark and a body, and the
 * classes of `index.css` (`thread`, `turn`, `bubble`, `confirm-card`, `composer`) are the look. Brain's own parts, no library: the page of a
 * goal, Home's answer and the Inbox's decision use these, and so does the chat library's chunk where it draws a turn.
 */
export type Role = "you" | "brain" | "tool" | "decision" | "result" | "document";

const NAME = { you: "thread.you", brain: "thread.brain", tool: "thread.work", decision: "thread.decision", result: "thread.brain", document: "thread.documents" } as const;
const MARK: Record<Role, string> = { you: "lucide-user-round", brain: "lucide-brain", tool: "lucide-terminal", decision: "lucide-hand", result: "lucide-circle-check", document: "lucide-paperclip" };

/** One turn of a thread: its role named in words, its mark, and what it says. `label` replaces the role's name where the turn is more particular. */
export function Turn(props: { role: Role; label?: string | undefined; /** Said beside the role (who, when). */ aside?: JSX.Element; children: JSX.Element; testid?: string | undefined; roleTestid?: string | undefined; /** A turn that stands in an item of its own (a question and its answer) is a `div`. */ as?: "li" | "div" }): JSX.Element {
  return (
    <Dynamic component={props.as ?? "li"} class="turn" data-role={props.role} data-testid={props.testid}>
      <span class="turn-mark" aria-hidden="true"><Icon name={MARK[props.role]} class="size-4" /></span>
      <div class="turn-body">
        <p class="turn-role" data-testid={props.roleTestid}><b>{props.label ?? t(NAME[props.role])}</b><Show when={props.aside}><span class="font-normal">{props.aside}</span></Show></p>
        {props.children}
      </div>
    </Dynamic>
  );
}

/** A person's own words, as the text they are (never as markup), in the bubble of the turn. */
export const Bubble = (props: { children: JSX.Element; testid?: string | undefined }): JSX.Element => <div class="bubble" data-testid={props.testid}>{props.children}</div>;
