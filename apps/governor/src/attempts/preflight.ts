import type { SnapshotManifest, Wait } from "@brain/contracts";
import { MODEL_DEFAULTS, secretName, speaks } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { isReplay, payloadOf, type AttemptRow, type TaskRow } from "../tasks/rows";
import { hasSecret } from "../trust/secrets";
import { levelOf, modelsAt, type LeveledTask } from "./cleared";
import { activeManifest, manifestOf } from "../workspace/store";
import { routesAmong } from "./models";
import { credentialOf } from "./states";
import { namedModel } from "../tasks/routing";

/** A prompt takes about a token in four bytes. */
const BYTES_PER_TOKEN = 4;

/**
 * Why an attempt cannot work yet, or null (docs/model.md, "The queue"): what the Governor can see without leaving itself. A tool run (`act`) needs no model and
 * no credential; a check that runs verifications needs the projects' credentials and no model. Nothing is stored; a fixed file or secret is seen on the next look.
 */
export function unready(gov: Gov, attempt: AttemptRow, task: LeveledTask & Pick<TaskRow, "created_by">, active?: SnapshotManifest): Extract<Wait, { kind: "unready" }> | null {
  const problem = (what: Extract<Wait, { kind: "unready" }>["problem"], name = ""): Extract<Wait, { kind: "unready" }> => ({ kind: "unready", problem: what, name });
  if (payloadOf(attempt).act) return null;
  const manifest = manifestOf(gov, task.snapshot_digest);
  const agent = manifest.agents[attempt.agent];
  if (!agent) return null;
  const credential = (): Extract<Wait, { kind: "unready" }> | null => {
    // A replay is given no project that needs a credential, and a tool's test needs none.
    if (isReplay(task)) return null;
    for (const project of manifest.projects) {
      const named = credentialOf(manifest, project);
      if (named && !hasSecret(gov, attempt.workspace_id, secretName(named))) return problem("credential", secretName(named));
    }
    return null;
  };
  if (payloadOf(attempt).verify) return credential();
  const now = active ?? activeManifest(gov, attempt.workspace_id);
  const level = levelOf(gov, task, now);
  const { allowed: models, withheld, from } = modelsAt(gov, attempt.workspace_id, manifest, level, now);
  if (models.length === 0) return withheld.length === 0 ? problem("no-model") : problem("data-class", level);
  const holder = from?.id ?? attempt.workspace_id;
  const keyless = models.filter((model) => model.key && !hasSecret(gov, holder, secretName(model.key)));
  if (keyless.length === models.length) return problem("model-key", keyless[0]?.name ?? "");
  const named = namedModel(agent, models);
  const routes = routesAmong(models, named);
  if (!agent.engine.some((engine) => speaks(engine, routes))) return problem("engine-model", attempt.agent);
  const missing = credential();
  if (missing) return missing;
  const routed = models.find((model) => model.name === named) ?? models[0];
  const window = (routed?.context_tokens ?? MODEL_DEFAULTS.context_tokens) * (routed?.compact_at ?? MODEL_DEFAULTS.compact_at);
  if (agent.prompt.bytes / BYTES_PER_TOKEN > window) return problem("prompt", attempt.agent);
  return null;
}
