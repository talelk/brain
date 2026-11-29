import { tKey, t } from "../i18n";
import { knownSentence } from "./said";

/** A refusal as a person reads it: one plain sentence, and what the Governor said, for "Details". */
export interface Explained {
  readonly title: string;
  readonly detail: { readonly code: string; readonly message: string } | undefined;
}

/** A refusal whose kind says it all: the Governor's sentence would repeat it. */
const KIND_SAYS_IT = new Set(["INVALID_WORKSPACE", "STALE_VERSION"]);

/**
 * The sentence is the interface's own when it has one for the Governor's words, else the one for the kind of refusal. Only a refusal the
 * interface has no sentence for (a conflict, an input that is not valid, something not found) is said in the Governor's words, which are
 * written for people. The rest, and every code, is under "Details": a raw error never follows a friendly sentence.
 */
export function explain(failure: { readonly code: string; readonly message: string }): Explained {
  const { code, message } = failure;
  const ours = knownSentence(message);
  const kind = tKey(`error.${code}`, "");
  const title = (KIND_SAYS_IT.has(code) && kind !== "" ? kind : ours) ?? (kind !== "" ? kind : message !== "" ? message : t("error.unknown"));
  const said = title === message || message === "" ? "" : message;
  return { title, detail: { code, message: said } };
}
