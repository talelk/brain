import { scrubText, secretName } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { readSecret } from "../trust/secrets";
import { modelsOf } from "../workspace/platform";
import { activeManifest } from "../workspace/store";

/**
 * Takes the secrets of a workspace out of a text of it before the platform tools show it: its own, and the keys of the models it takes from
 * the admin workspace. A text is hidden whole and only then cut. One workspace's values are read once.
 */
export function hiderOf(gov: Gov): (workspaceId: string, text: string) => string {
  const known = new Map<string, string[]>();
  const valuesOf = (workspaceId: string): string[] => {
    const own = (gov.db.prepare("SELECT name FROM secrets WHERE workspace_id=?").all(workspaceId) as Array<{ name: string }>).map((row) => readSecret(gov, workspaceId, row.name));
    const inherited = modelsOf(gov, workspaceId, activeManifest(gov, workspaceId));
    const keys = inherited.from ? inherited.models.map((model) => (model.key ? readSecret(gov, (inherited.from as { id: string }).id, secretName(model.key)) : undefined)) : [];
    return [...own, ...keys].filter((value): value is string => value !== undefined);
  };
  return (workspaceId, text) => {
    const values = known.get(workspaceId) ?? valuesOf(workspaceId);
    known.set(workspaceId, values);
    return scrubText(text, values, "[secret]");
  };
}
