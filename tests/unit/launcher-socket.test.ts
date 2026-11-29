import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { launcherToken, listenOn, socketFolder, socketGroup } from "../../apps/launcher/src/socket";

/** Who may use the launcher (docs/architecture.md section 7): its own user alone, or also the one group the operator names. */
const made: string[] = [];
const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true }); });
const place = (): string => { const root = mkdtempSync(join(tmpdir(), "bs-")); made.push(root); return join(root, "run"); };
const mode = (path: string): number => statSync(path).mode & 0o777;
const open = async (folder: string, group: number | undefined): Promise<{ folder: number; socket: number; token: number; gid: number[] }> => {
  const socket = join(folder, "l.sock");
  socketFolder(folder, group);
  const token = launcherToken(socket, group, undefined);
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(launcherToken(socket, group, undefined)).toBe(token);
  const server = createServer();
  servers.push(server);
  await listenOn(server, socket, group);
  return { folder: mode(folder), socket: mode(socket), token: mode(`${socket}.token`), gid: [folder, socket, `${socket}.token`].map((path) => statSync(path).gid) };
};

describe("the launcher's socket and token", () => {
  it("are its own user's alone on a machine where one person runs Brain", async () => {
    expect(await open(place(), undefined)).toMatchObject({ folder: 0o700, socket: 0o600, token: 0o600 });
  });

  it("are readable by the group the operator names, and by no one else", async () => {
    const group = process.getgid?.() ?? 0;
    expect(await open(place(), group)).toEqual({ folder: 0o750, socket: 0o660, token: 0o640, gid: [group, group, group] });
  });

  it("are tightened when an earlier start left them open", async () => {
    const folder = place();
    socketFolder(folder, undefined);
    chmodSync(folder, 0o777);
    writeFileSync(join(folder, "l.sock.token"), "kept\n", { mode: 0o666 });
    chmodSync(join(folder, "l.sock.token"), 0o666);
    socketFolder(folder, undefined);
    expect(launcherToken(join(folder, "l.sock"), undefined, undefined)).toBe("kept");
    expect([mode(folder), mode(join(folder, "l.sock.token"))]).toEqual([0o700, 0o600]);
  });

  it("refuse a folder that is someone else's, and a group that is not a number", () => {
    if (process.getuid?.() !== 0) expect(() => socketFolder("/usr", undefined)).toThrow(/not owned by the user/u);
    expect([socketGroup(undefined), socketGroup(""), socketGroup("990")]).toEqual([undefined, undefined, 990]);
    expect(() => socketGroup("brain")).toThrow(/numeric group id/u);
  });
});
