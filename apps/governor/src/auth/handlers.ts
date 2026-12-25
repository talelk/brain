import { BrainError, hmacSha256Hex, type CommandInput, type Role } from "@brain/contracts";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { visibleWorkspaces } from "../access";
import { getInstance, setInstance, tx, type Db } from "../db";
import type { Governor } from "../app";
import type { Gov } from "../dispatch";
import { append } from "../events";
import { commitNewWorkspace, createWorkspace, starterWorkspace, type NewWorkspace } from "../workspace/handlers";
import { cursorOf, keyOf, likeOf } from "../page";
import { aboutOf } from "./about";
import { redacted } from "./users";
import { digestOn } from "../integrations/digest";
import { botId } from "../integrations/telegram";
import { isLinked } from "../integrations/telegram-link";

const tokenPath = (dataDir: string): string => join(dataDir, "setup.token");
const setupDone = (db: Db): boolean => getInstance(db, "setup") === "done";

/** Until the first person exists, setup is protected by a one-time token only someone with access to the data directory can read. */
export function ensureSetupToken(db: Db, dataDir: string): void {
  if (!setupDone(db) && !existsSync(tokenPath(dataDir))) writeFileSync(tokenPath(dataDir), `${randomBytes(32).toString("base64url")}\n`, { mode: 0o600, flag: "wx" });
}

function assertSetupToken(gov: Gov, given: string): void {
  const path = tokenPath(gov.dataDir);
  if (setupDone(gov.db) || !existsSync(path)) throw new BrainError("CONFLICT", "This Brain is already set up");
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 512) throw new BrainError("FORBIDDEN", "The setup token file must be a file only its owner can read");
  const digest = (token: string): Buffer => Buffer.from(hmacSha256Hex(gov.keys.digests, Buffer.from(token)), "hex");
  if (!timingSafeEqual(digest(readFileSync(path, "utf8").trim()), digest(given.trim()))) throw new BrainError("FORBIDDEN", "The setup token is wrong");
}

/** The people who would still be admins of the workspace if `leaving` had no role of their own in it: admins by a role of their own and through a group. */
const adminsWithout = (db: Db, workspaceId: string, leaving: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM (
  SELECT user_id FROM members WHERE workspace_id=@w AND role='admin' AND user_id<>@u
  UNION SELECT gm.user_id FROM group_grants gg JOIN group_members gm ON gm.group_id = gg.group_id WHERE gg.workspace_id=@w AND gg.role='admin')`).get({ w: workspaceId, u: leaving }) as { n: number }).n;
const roleOf = (db: Db, workspaceId: string, userId: string): Role | undefined =>
  (db.prepare("SELECT role FROM members WHERE workspace_id=? AND user_id=?").get(workspaceId, userId) as { role: Role } | undefined)?.role;

export function registerAuth({ gov: { registry } }: Governor): void {
  registry.query("setup.status", (ctx) => ({ setupRequired: !setupDone(ctx.db) }));

  const settingUp = new WeakSet<Gov>();
  registry.command<"setup.create", { userId: string; cookies: string[]; starter?: { input: CommandInput<"workspace.create">; folder: NewWorkspace } }>("setup.create", {
    async prepare(ctx, input) {
      assertSetupToken(ctx.gov, input.token);
      if (settingUp.has(ctx.gov)) throw new BrainError("CONFLICT", "Setup is already in progress");
      settingUp.add(ctx.gov);
      try {
        // An account left by a setup that stopped half-way must prove its password instead of being made again.
        if (!ctx.gov.auth.find(input.email)) await ctx.gov.auth.createAccount({ email: input.email, name: input.name, password: input.password });
        const signedIn = await ctx.gov.auth.signIn(input.email, input.password);
        // The first screen is never empty: a workspace made from the base pack, when the packs directory has one.
        const starter = starterWorkspace(ctx.gov);
        return starter ? { ...signedIn, starter: { input: starter, folder: await commitNewWorkspace(ctx.gov, starter, { name: input.name, email: input.email }) } } : signedIn;
      } finally {
        settingUp.delete(ctx.gov);
      }
    },
    run(ctx, _input, { userId, cookies, starter }) {
      if (setupDone(ctx.db)) throw new BrainError("CONFLICT", "This Brain is already set up");
      ctx.db.prepare("INSERT INTO instance_admins(user_id, created_at_ms) VALUES (?,?)").run(userId, ctx.now());
      setInstance(ctx.db, "setup", "done");
      append(ctx.db, { type: "setup.completed", subject: `user:${userId}`, payload: { userId }, actor: { kind: "person", id: userId } });
      if (starter) createWorkspace(ctx.gov, ctx.db, starter.input, starter.folder, userId);
      rmSync(tokenPath(ctx.gov.dataDir), { force: true });
      ctx.cookies.push(...cookies);
      return { userId };
    },
  });

  registry.query("me", (ctx) => {
    if (!ctx.user) return { user: null, workspaces: [] };
    const last = ctx.db.prepare("SELECT workspace_id AS id FROM tasks INDEXED BY tasks_created_by WHERE created_by=? AND parent_id IS NULL ORDER BY rowid DESC LIMIT 1").get(ctx.user.id) as { id: string } | undefined;
    const about = aboutOf(ctx.db, ctx.user.id);
    const chat = botId() === undefined ? {} : { chat: isLinked(ctx.db, ctx.user.id) ? "linked" as const : "none" as const };
    return { user: ctx.user, workspaces: visibleWorkspaces(ctx.gov, ctx.user.id), digest: digestOn(ctx.gov, ctx.user.id), ...(last ? { startedIn: last.id } : {}), ...(about === undefined ? {} : { about }), ...chat };
  });

  registry.command<"member.set", { userId: string; created: boolean }>("member.set", {
    async prepare(ctx, input) {
      const known = ctx.gov.auth.find(input.email);
      if (known) return { userId: known.id, created: false };
      if (!input.name || !input.password) {
        throw new BrainError("INVALID_INPUT", `${input.email} has no account yet: give a name and a first password`, [
          ...(input.name ? [] : [{ path: "name", message: "needed for a new account" }]), ...(input.password ? [] : [{ path: "password", message: "needed for a new account" }]),
        ]);
      }
      // The account is made by the auth library, outside the transaction of `run`, so its own record is written here at once: a membership that then fails leaves an account that is on the audit chain.
      const userId = await ctx.gov.auth.createAccount({ email: input.email, name: input.name, password: input.password });
      tx(ctx.db, () => append(ctx.db, { type: "user.created", workspaceId: input.workspaceId, subject: `user:${userId}`, payload: { userId, email: redacted(input.email) }, actor: ctx.actor }));
      return { userId, created: true };
    },
    run(ctx, input, { userId, created }) {
      if (roleOf(ctx.db, input.workspaceId, userId) === "admin" && input.role !== "admin" && adminsWithout(ctx.db, input.workspaceId, userId) === 0) throw new BrainError("CONFLICT", "A workspace keeps at least one admin");
      ctx.db.prepare(`INSERT INTO members(workspace_id, user_id, role, created_at_ms) VALUES (?,?,?,?)
        ON CONFLICT(workspace_id, user_id) DO UPDATE SET role=excluded.role`).run(input.workspaceId, userId, input.role, ctx.now());
      append(ctx.db, { type: "member.set", workspaceId: input.workspaceId, subject: `user:${userId}`, payload: { userId, role: input.role, created }, actor: ctx.actor });
      return { userId, created };
    },
  });

  registry.command("member.remove", (ctx, input) => {
    const role = roleOf(ctx.db, input.workspaceId, input.userId);
    if (!role) throw new BrainError("NOT_FOUND", "This person is not a member of the workspace");
    if (role === "admin" && adminsWithout(ctx.db, input.workspaceId, input.userId) === 0) throw new BrainError("CONFLICT", "A workspace keeps at least one admin");
    ctx.db.prepare("DELETE FROM members WHERE workspace_id=? AND user_id=?").run(input.workspaceId, input.userId);
    append(ctx.db, { type: "member.removed", workspaceId: input.workspaceId, subject: `user:${input.userId}`, payload: { userId: input.userId }, actor: ctx.actor });
    return {};
  });

  // The people of one workspace by name, a page at a time; the groups with a role here come with the first page, each with how many people it has and the first six.
  registry.query("members.list", (ctx, input) => {
    const after = keyOf(input.cursor, ["string", "string"] as const);
    const find = `FROM members m JOIN "user" u ON u.id = m.user_id LEFT JOIN deactivated_users d ON d.user_id = m.user_id WHERE m.workspace_id=@workspaceId AND (@like IS NULL OR lower(u.name) LIKE @like ESCAPE '\\' OR lower(u.email) LIKE @like ESCAPE '\\')`;
    const ask = { workspaceId: input.workspaceId, like: input.search === undefined ? null : likeOf(input.search) };
    const rows = (ctx.db.prepare(`SELECT m.user_id AS userId, u.name, u.email, m.role, d.user_id IS NULL AS active ${find} AND (@name IS NULL OR u.name > @name OR (u.name = @name AND m.user_id > @id)) ORDER BY u.name, m.user_id LIMIT @limit`).all({ ...ask, name: after?.[0] ?? null, id: after?.[1] ?? null, limit: input.limit + 1 }) as Array<{ userId: string; name: string; email: string; role: Role; active: number }>).map((row) => ({ ...row, active: row.active === 1 }));
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    const total = (ctx.db.prepare(`SELECT COUNT(*) AS n ${find}`).get(ask) as { n: number }).n;
    const groups = after ? [] : (ctx.db.prepare("SELECT g.id AS groupId, g.name, gg.role, (SELECT COUNT(*) FROM group_members WHERE group_id = g.id) AS people FROM group_grants gg JOIN groups g ON g.id = gg.group_id WHERE gg.workspace_id=? ORDER BY g.name COLLATE NOCASE").all(input.workspaceId) as Array<{ groupId: string; name: string; role: Role; people: number }>).map((group) => ({
      ...group, members: ctx.db.prepare(`SELECT u.id AS userId, u.name, u.email FROM group_members gm JOIN "user" u ON u.id = gm.user_id WHERE gm.group_id=? ORDER BY u.name LIMIT 6`).all(group.groupId) as Array<{ userId: string; name: string; email: string }>,
    }));
    return { members: page, next: rows.length > input.limit && last ? cursorOf(last.name, last.userId) : null, total, groups };
  });
}
