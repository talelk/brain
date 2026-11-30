import { BrainError, type PlatformKind, type SnapshotManifest } from "@brain/contracts";
import { parse as parseToml } from "smol-toml";
import type { Gov } from "../dispatch";
import { manifestOf } from "./store";
import type { Files } from "./files";

/**
 * Platform workspaces (docs/model.md): those whose `brain.toml` says `platform = "admin"` or `"read"`. There is at most one `admin`, the only
 * place packs are kept and released; any number are `read`. Which workspaces they are lives only in that file, so the check that keeps the
 * setting safe is made once, where a folder is committed (`commitFolder`), before anything is written.
 */
export interface PlatformWorkspace { readonly id: string; readonly slug: string; readonly kind: PlatformKind }

/**
 * What each snapshot says of `platform`, kept for as long as the process runs: a digest names one content, so what it says never changes, and
 * an activation brings a digest of its own. No manifest is read twice to find the platform workspaces.
 */
const kinds = new Map<string, PlatformKind | null>();
function kindOf(gov: Gov, snapshot: string): PlatformKind | null {
  let kind = kinds.get(snapshot);
  if (kind === undefined) kinds.set(snapshot, (kind = manifestOf(gov, snapshot as never).platform ?? null));
  return kind;
}

/** Every platform workspace, from the active snapshots. */
function platformWorkspaces(gov: Gov): PlatformWorkspace[] {
  return (gov.db.prepare("SELECT id, slug, active_snapshot AS snapshot FROM workspaces WHERE active_snapshot != '' ORDER BY slug").all() as Array<{ id: string; slug: string; snapshot: string }>)
    .flatMap((row) => { const kind = kindOf(gov, row.snapshot); return kind ? [{ id: row.id, slug: row.slug, kind }] : []; });
}

/** The workspace, when it is a platform workspace of either kind. */
export const platformOf = (gov: Gov, workspaceId: string): PlatformWorkspace | undefined => platformWorkspaces(gov).find((one) => one.id === workspaceId);
/** The admin workspace: where packs are kept and released; undefined when there is none. */
export const adminWorkspace = (gov: Gov): PlatformWorkspace | undefined => platformWorkspaces(gov).find((one) => one.kind === "admin" && (gov.db.prepare("SELECT status FROM workspaces WHERE id = ?").get(one.id) as { status: string }).status === "active");

/**
 * The models a workspace calls: its own `[[model]]` entries, or, when it has none, those of the admin workspace (the one place the
 * Brain's model is defined once). `from` is the workspace whose secrets hold the keys.
 */
export function modelsOf(gov: Gov, workspaceId: string, own: SnapshotManifest): { readonly models: SnapshotManifest["models"]; readonly from: { readonly id: string; readonly slug: string } | null } {
  if (own.models.length > 0) return { models: own.models, from: null };
  const admin = adminWorkspace(gov);
  if (!admin || admin.id === workspaceId) return { models: [], from: null };
  const row = gov.db.prepare("SELECT active_snapshot AS snapshot FROM workspaces WHERE id = ? AND status = 'active'").get(admin.id) as { snapshot: string } | undefined;
  return row ? { models: manifestOf(gov, row.snapshot as never).models, from: { id: admin.id, slug: admin.slug } } : { models: [], from: null };
}

/** What a folder's own `brain.toml` says of one key. */
function settingOf(files: Files, key: "platform" | "runner_domain"): string | undefined {
  const bytes = files.get("brain.toml");
  if (!bytes) return undefined;
  try {
    const value = (parseToml(new TextDecoder().decode(bytes)) as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
  } catch { return undefined; }
}

/** Refuses a change of a folder that adds, changes or removes `runner_domain` unless a platform administrator makes it: where work may run is theirs to say. */
export function guardRunnerDomain(before: Files | undefined, after: SnapshotManifest, instanceAdmin: boolean): void {
  if (!instanceAdmin && (before ? settingOf(before, "runner_domain") : undefined) !== after.runner_domain) {
    throw new BrainError("FORBIDDEN", "Only a platform administrator can set, change or remove a workspace's trust domain (runner_domain in brain.toml)");
  }
}

/**
 * Refuses a change of the folder `slug` that adds, changes or removes `platform` unless a platform administrator (an instance admin) makes it,
 * and a second `admin` workspace. `before` is the folder as committed (none for a new one), `after` the manifest it would have.
 * True when the change makes the workspace the admin workspace (it is then given the pack sources).
 */
export function guardPlatform(gov: Gov, slug: string, before: Files | undefined, after: SnapshotManifest, instanceAdmin: boolean): boolean {
  const was = before ? settingOf(before, "platform") : undefined;
  const will = after.platform;
  if (was === will) return false;
  if (!instanceAdmin) throw new BrainError("FORBIDDEN", "Only a platform administrator can make a workspace a platform workspace, change its kind, or stop it being one");
  if (will === "admin") {
    const other = adminWorkspace(gov);
    if (other && other.slug !== slug) throw new BrainError("CONFLICT", `${other.slug} is already the admin workspace; a Brain has only one. Make this one "read", or change ${other.slug} first`);
  }
  return will === "admin";
}
