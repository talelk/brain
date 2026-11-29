import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:net";

/**
 * Who may use the launcher: its folder, its socket and the file of its token. Without a group they are the launcher's own user's alone, as on
 * a machine where one person runs Brain. With one (`BRAIN_LAUNCHER_SOCKET_GROUP`, a numeric group id) the members of that group may reach the
 * folder, connect to the socket and read the token, so a runner of another user can use a launcher that alone may use Docker. No one else may.
 */
export function socketGroup(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  if (!/^\d{1,10}$/u.test(value)) throw new Error("BRAIN_LAUNCHER_SOCKET_GROUP must be a numeric group id (getent group <name> says it)");
  return Number(value);
}

/** Gives `path` to the group, when there is one, and sets exactly the mode, whatever the umask and whatever it was. */
function limit(path: string, group: number | undefined, mode: { readonly own: number; readonly shared: number }): void {
  if (group !== undefined) chownSync(path, -1, group);
  chmodSync(path, group === undefined ? mode.own : mode.shared);
}

/** The folder of the socket and the token, this process's own: one that already existed is tightened, not trusted, and one that belongs to someone else is refused. */
export function socketFolder(folder: string, group: number | undefined): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const owner = process.getuid?.();
  if (owner !== undefined && statSync(folder).uid !== owner) throw new Error(`${folder} is not owned by the user the launcher runs as`);
  limit(folder, group, { own: 0o700, shared: 0o750 });
}

/** The scoped token a caller must send: the configured one, else the one in the file beside the socket, made on the first start. */
export function launcherToken(socket: string, group: number | undefined, configured: string | undefined): string {
  if (configured) return configured;
  const path = `${socket}.token`;
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString("base64url"), { mode: 0o600 });
  limit(path, group, { own: 0o600, shared: 0o640 });
  return readFileSync(path, "utf8").trim();
}

/** Listens on the socket and limits who may connect to it. */
export async function listenOn(server: Server, socket: string, group: number | undefined): Promise<void> {
  await new Promise<void>((listening, failed) => { server.once("error", failed); server.listen(socket, listening); });
  limit(socket, group, { own: 0o600, shared: 0o660 });
}
