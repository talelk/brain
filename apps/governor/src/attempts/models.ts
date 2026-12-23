import { MODEL_DEFAULTS, type ModelRoute, type SnapshotManifest } from "@brain/contracts";

/** Which of a workspace's models may answer an agent, and in what order. */
type Model = SnapshotManifest["models"][number];
/** The models an agent is offered: the one it names, or else the workspace's first model of each API, in the order of `brain.toml`. */
function offeredModels<M extends Model>(all: readonly M[], named: string | undefined): readonly M[] {
  const own = all.find((model) => model.name === named);
  return own ? [own] : all.filter((model, index) => all.findIndex((other) => other.provider === model.provider) === index);
}
/**
 * The models the gateway tries for a call of one API: those preferred first, in their order (the one the attempt was given, then the one its
 * route trusts), then every other of that API, as one that refuses is followed by the next.
 */
export function candidatesOf<M extends Model>(all: readonly M[], provider: Model["provider"], ...preferred: ReadonlyArray<string | undefined>): M[] {
  const place = (model: Model): number => { const at = preferred.indexOf(model.name); return at < 0 ? preferred.length : at; };
  return all.filter((model) => model.provider === provider).sort((a, b) => place(a) - place(b));
}
/** Every model that may answer an agent: the candidates of each API it is offered a route of. */
export const reachableModels = <M extends Model>(all: readonly M[], named: string | undefined): M[] => offeredModels(all, named).flatMap((model) => candidatesOf(all, model.provider, named));

/** The routes an agent may call among a workspace's models: of the model it names, or else of the first of each API. */
export const routesAmong = (models: readonly Model[], named: string | undefined): ModelRoute[] =>
  offeredModels(models, named).map((model) => ({ provider: model.provider, route: model.name, contextTokens: model.context_tokens ?? MODEL_DEFAULTS.context_tokens, compactAt: model.compact_at ?? MODEL_DEFAULTS.compact_at, images: model.images === true }));
