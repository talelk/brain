import { scrubDraft, scrubText, secretName, type JsonValue } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { readSecret } from "../trust/secrets";
import { modelsOf } from "../workspace/platform";
import { activeManifest } from "../workspace/store";

/**
 * Takes the secrets of a workspace out of a text of it before the platform tools show it: its own, and the keys of the models it takes from
 * the admin workspace. A text is hidden whole and only then cut. One workspace's values are read once.
 */
export function hiderOf(gov: Gov): (workspaceId: string, text: string, cutAtEnd?: boolean) => string {
  const known = new Map<string, string[]>();
  const valuesOf = (workspaceId: string): string[] => {
    const own = (gov.db.prepare("SELECT name FROM secrets WHERE workspace_id=?").all(workspaceId) as Array<{ name: string }>).map((row) => readSecret(gov, workspaceId, row.name));
    const inherited = modelsOf(gov, workspaceId, activeManifest(gov, workspaceId));
    const keys = inherited.from ? inherited.models.map((model) => (model.key ? readSecret(gov, (inherited.from as { id: string }).id, secretName(model.key)) : undefined)) : [];
    return [...own, ...keys].filter((value): value is string => value !== undefined);
  };
  /** `cutAtEnd`: the text was cut at its end before it came here, so what could be the start of a secret that the cut split is taken off as well. */
  return (workspaceId, text, cutAtEnd = false) => {
    const values = known.get(workspaceId) ?? valuesOf(workspaceId);
    known.set(workspaceId, values);
    return cutAtEnd ? scrubDraft(text, values, "[secret]") : scrubText(text, values, "[secret]");
  };
}

/** The same on a value, keys and strings alike: for facts that are quoted and cut after, so that no part of a secret is left behind. */
export function hiddenValue<T>(value: T, hide: (text: string) => string): T {
  if (typeof value === "string") return hide(value) as T;
  if (Array.isArray(value)) return value.map((item) => hiddenValue(item as JsonValue, hide)) as T;
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [hide(name), hiddenValue(item as JsonValue, hide)])) as T;
  return value;
}
