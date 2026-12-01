/**
 * What stops one of Brain's processes as it starts, said so that whoever runs it can act: what is wrong and what to do, and never the
 * program's own source or a screenful of its frames (docs/architecture.md section 1). For the four processes and `pnpm brain`; the web
 * app takes nothing from here.
 */
export class StartRefusal extends Error {
  constructor(message: string, readonly todo: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StartRefusal";
  }
}

/** The names of a process's own settings, as the advice about an error of the system names them. */
export interface StartHints { readonly port?: string; readonly host?: string }

type SystemError = Error & { readonly code?: string; readonly path?: string; readonly port?: number; readonly address?: string; readonly hostname?: string; readonly syscall?: string };

/** An error of the system, or of the database driver, as the refusal it is; nothing for any other. */
function systemRefusal(error: SystemError, hints: StartHints): StartRefusal | undefined {
  const { code, path, port, syscall } = error;
  const address = error.address ?? error.hostname;
  const at = path ?? address ?? "a file";
  const port1 = hints.port ?? "the port";
  switch (code) {
    case "EADDRINUSE": return port === undefined
      ? new StartRefusal(`${at} is already in use`, "stop what listens there, or name another place.")
      : new StartRefusal(`port ${port}${address ? ` of ${address}` : ""} is already in use`, `stop what listens there, or set ${port1} to another port.`);
    case "EADDRNOTAVAIL": case "ENOTFOUND": case "EAI_AGAIN": return new StartRefusal(`"${address ?? "the address"}" is not an address this machine can listen on`, `set ${hints.host ?? "the address to listen on"} to an address of this machine, such as 127.0.0.1.`);
    case "EACCES": case "EPERM": return port !== undefined && syscall === "listen"
      ? new StartRefusal(`this user may not listen on port ${port}`, `set ${port1} to a port above 1023.`)
      : new StartRefusal(`${at} cannot be used: permission denied`, "run Brain as the user it belongs to, or give this user the right to read and write it.");
    case "ENOENT": return new StartRefusal(`${at} is not there`, "create it, or set the setting that names it to the right place.");
    case "ENOTDIR": case "EEXIST": return new StartRefusal(`${at} cannot be used as a folder: a file stands in its place`, "move that file away, or name another folder.");
    case "EROFS": return new StartRefusal(`${at} is on a file system that only reads`, "name a folder this process can write.");
    case "ENOSPC": return new StartRefusal("there is no room left on the disk", "free some space, then start again.");
    case "EINVAL": return syscall === "listen" ? new StartRefusal(`${at} cannot be listened on`, "name a shorter path: that of a socket holds about 100 characters.") : undefined;
    case "ERR_DLOPEN_FAILED": return new StartRefusal("the database driver does not load: it was built for another Node or another system", 'run "pnpm rebuild better-sqlite3" with the Node that runs Brain.');
    default: return undefined;
  }
}

/** How many frames of an error nobody expected are shown: where it happened, for a report. */
const FRAMES = 8;

/** What is printed when `who` did not start. A message keeps to one line, so no source quoted in it is printed. */
export function refusalText(who: string, error: unknown, hints: StartHints = {}): string {
  const line = (text: string): string => text.replace(/\s+/gu, " ").trim().slice(0, 600).replace(/\.$/u, "");
  const known = error instanceof StartRefusal ? error : error instanceof Error ? systemRefusal(error, hints) : undefined;
  if (known) return `${who} did not start: ${line(known.message)}.\nWhat to do: ${known.todo}`;
  const frames = error instanceof Error ? (error.stack ?? "").split("\n").filter((one) => /^\s+at /u.test(one)).slice(0, FRAMES).map((one) => one.slice(0, 200)) : [];
  return [`${who} did not start: ${line(error instanceof Error ? error.message : String(error))}.`, "What to do: this was not expected. Report it with the lines below, which say where it happened.", ...frames].join("\n");
}

/** Runs a process's start; what stops it is printed in plain words and the process ends with 1. */
export async function startOrRefuse<T>(who: string, start: () => T | Promise<T>, hints: StartHints = {}): Promise<T> {
  try {
    return await start();
  } catch (error) {
    process.stderr.write(`${refusalText(who, error, hints)}\n`);
    process.exit(1);
  }
}

type Env = Readonly<Record<string, string | undefined>>;

/** A port from the environment; `fallback` when the setting is absent or empty. */
export function portSetting(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || value < 1 || value > 65_535) throw new StartRefusal(`${name} is "${raw}", which is not a port`, `set ${name} to a whole number from 1 to 65535, or leave it unset for ${fallback}.`);
  return value;
}

/** A whole number above zero from the environment; `fallback` when the setting is absent or empty. */
export function countSetting(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/u.test(raw) || Number(raw) < 1) throw new StartRefusal(`${name} is "${raw}", which is not a whole number above 0`, `set ${name} to one, or leave it unset for ${fallback}.`);
  return Number(raw);
}

/** A web address from the environment, or nothing when the setting is absent or empty. */
export function addressSetting(env: Env, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  if (!/^https?:\/\/[^/]/iu.test(raw) || !URL.canParse(raw)) throw new StartRefusal(`${name} is "${raw}", which is not a web address`, `write it like http://brain.example:3100, or leave ${name} unset.`);
  return raw;
}
