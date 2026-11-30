import type { PlatformKind, Role, WorkspaceSummary } from "@brain/contracts";
import { isTokenId, tokenGrant } from "./auth/tokens";
import type { Gov } from "./dispatch";
import { remember, revisionsOf } from "./revisions";
import { manifestOf } from "./workspace/store";

/**
 * Who may see a workspace and as what (docs/architecture.md section 4). Every place that asks "is this person in this workspace" asks here:
 * a member has their role; any other signed-in person is a `viewer` of an active workspace whose active snapshot says `visibility = "public"`;
 * an instance admin is an `admin` of every workspace, private and archived ones too (the Brain's own admin looks after all of them);
 * everyone else is told the workspace does not exist. A snapshot made before visibility existed reads as private.
 * An API token is none of these: it holds its one role in its one workspace, and nothing anywhere else, public or not.
 */
export interface Access { readonly role: Role; readonly status: "active" | "archived"; readonly viaPublic: boolean }

interface Row { readonly id: string; readonly slug: string; readonly name: string; readonly description: string; readonly status: "active" | "archived"; readonly snapshot: string; readonly role: Role | null }
const isPublic = (gov: Gov, row: Row): boolean => row.status === "active" && (manifestOf(gov, row.snapshot) as { visibility?: string }).visibility === "public";
/** The role is the highest of the person's own and the roles their groups give (docs/model.md, Users, invitations and groups); `@user` is the person. */
const SELECT = `SELECT w.id, w.slug, w.name, w.description, w.status, w.active_snapshot AS snapshot, (
  SELECT role FROM (
    SELECT role FROM members WHERE workspace_id = w.id AND user_id = @user
    UNION ALL SELECT g.role FROM group_grants g JOIN group_members gm ON gm.group_id = g.group_id WHERE g.workspace_id = w.id AND gm.user_id = @user
  ) ORDER BY CASE role WHEN 'admin' THEN 3 WHEN 'member' THEN 2 ELSE 1 END DESC LIMIT 1) AS role FROM workspaces w`;

const isInstanceAdmin = (gov: Gov, userId: string): boolean => gov.db.prepare("SELECT 1 FROM instance_admins WHERE user_id=?").get(userId) !== undefined;
const platformOfRow = (gov: Gov, row: Row): PlatformKind | null => (row.snapshot === "" ? null : (manifestOf(gov, row.snapshot as never).platform ?? null));

export function accessOf(gov: Gov, userId: string, workspaceId: string): Access | undefined {
  const row = gov.db.prepare(`${SELECT} WHERE w.id = @workspace`).get({ user: userId, workspace: workspaceId }) as Row | undefined;
  if (!row) return undefined;
  if (isTokenId(userId)) {
    const grant = tokenGrant(gov.db, userId, gov.clock.nowMs());
    return grant?.workspaceId === workspaceId && platformOfRow(gov, row) === null ? { role: grant.role, status: row.status, viaPublic: false } : undefined;
  }
  // A platform workspace holds what every workspace did: it exists only for instance admins, members or not (docs/model.md).
  if (platformOfRow(gov, row) !== null && !isInstanceAdmin(gov, userId)) return undefined;
  if (row.role === "admin" || isInstanceAdmin(gov, userId)) return { role: "admin", status: row.status, viaPublic: false };
  if (row.role) return { role: row.role, status: row.status, viaPublic: false };
  return isPublic(gov, row) ? { role: "viewer", status: "active", viaPublic: true } : undefined;
}

/**
 * The workspaces a person sees: those they are a member of, and the public active ones; an instance admin sees all of them. Kept until a
 * member, a group, an instance admin or a workspace (its snapshot included) changes; a token's grant ends by time, so it is read each time.
 */
export function visibleWorkspaces(gov: Gov, userId: string): WorkspaceSummary[] {
  if (isTokenId(userId)) return readVisible(gov, userId);
  return remember(gov.db, `visible ${userId}`, revisionsOf(gov.db).access(), () => readVisible(gov, userId));
}

function readVisible(gov: Gov, userId: string): WorkspaceSummary[] {
  const rows = gov.db.prepare(`${SELECT} ORDER BY w.status, w.name, w.id`).all({ user: userId }) as Row[];
  if (isTokenId(userId)) {
    return rows.flatMap((row): WorkspaceSummary[] => {
      const access = accessOf(gov, userId, row.id);
      if (!access) return [];
      const { id, slug, name, description, status } = row;
      return [{ id, slug, name, description, status, role: access.role, visibility: isPublic(gov, row) ? "public" : "private", platform: null, viaPublic: false }];
    });
  }
  const admin = isInstanceAdmin(gov, userId);
  return rows.flatMap((row): WorkspaceSummary[] => {
    const platform = platformOfRow(gov, row);
    if (platform && !admin) return [];
    const open = isPublic(gov, row);
    if (!row.role && !open && !admin) return [];
    const { id, slug, name, description, status } = row;
    return [{ id, slug, name, description, status, role: admin ? "admin" : (row.role ?? "viewer"), visibility: open ? "public" : "private", platform, viaPublic: !row.role && !admin && open }];
  });
}
