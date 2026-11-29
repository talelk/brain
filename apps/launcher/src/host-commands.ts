import { existsSync, readFileSync } from "node:fs";

/**
 * The operator's list of named host commands: what a tool with `host_command = "<name>"` runs on the runner host. Without the file there is
 * none. The launcher runs one only by name: the file fixes the argv, and a caller supplies at most the named arguments (the tool's inputs),
 * each checked against the operator's pattern. There is no free-form argv, and no value chooses what runs or becomes code: a file whose
 * placeholder is the program (also behind a wrapper such as `sudo`, `timeout`, `find -exec` or `docker exec`), part of a shell's command
 * line, of a script given to an interpreter, or of anything `ssh` is given, is refused when it is read. A command declared `privileged` is
 * refused unless the caller says the call is an approved privileged one.
 *
 * The file (BRAIN_LAUNCHER_HOST_COMMANDS) is JSON:
 *   {"commands": {"host.logs": {"argv": ["docker", "logs", "--tail", "{lines}", "{container}"], "effect": "read",
 *                               "args": {"lines": "^[0-9]{1,3}$", "container": "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$"}, "timeoutMs": 15000}}}
 */
export type HostCommandEffect = "read" | "privileged";

interface HostCommand {
  readonly argv: readonly string[];
  readonly effect: HostCommandEffect;
  /** placeholder name -> anchored pattern the value must match (first character is never "-" so a value cannot become a flag). */
  readonly args: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export type HostCommandTable = ReadonlyMap<string, HostCommand>;

/** The same names a tool file may give as `host_command`. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/u;
/** A placeholder names a tool input: lower-case letters, digits and underscores. */
const PLACEHOLDER = /\{([a-z][a-z0-9_]*)\}/gu;

/** Programs that read a command line as shell text: shells, and what hands its `-c` to one. */
const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "mksh", "ash", "csh", "tcsh", "fish", "su", "runuser"]);
/** Options of a shell that take the argument after them. */
const TAKES_ONE = /^[-+](?:[a-z]*[oO]|-rcfile|-init-file)$/u;

/**
 * The first argv part that a shell would read as a command line and that holds a placeholder, or undefined. A shell anywhere in the argv
 * counts (`docker exec <container> sh -c ...`, `env bash -lc ...`): its command string is what follows `-c` (or `--command`) and its other
 * options. What comes after the command string are the script's own arguments, which are values and may be placeholders.
 */
function shellText(argv: readonly string[]): string | undefined {
  const shell = argv.findIndex((part) => SHELLS.has(part.slice(part.lastIndexOf("/") + 1)));
  if (shell < 0) return undefined;
  for (let at = shell + 1; at < argv.length; at += 1) {
    const part = argv[at] as string;
    const joined = /^--command=(.*)$/su.exec(part)?.[1];
    if (joined !== undefined && joined.search(PLACEHOLDER) >= 0) return part;
    if (part !== "--command" && !/^-[A-Za-z]*c[A-Za-z]*$/u.test(part)) continue;
    let next = at + 1;
    while (next < argv.length && /^[-+]/u.test(argv[next] as string)) next += TAKES_ONE.test(argv[next] as string) ? 2 : 1;
    const text = argv[next];
    if (text !== undefined && text.search(PLACEHOLDER) >= 0) return text;
  }
  return undefined;
}

const holds = (part: string | undefined): boolean => part !== undefined && part.search(PLACEHOLDER) >= 0;

/** Programs that hand all they are given to a shell, here or on another machine. */
const HANDED_ON = new Set(["ssh", "watch"]);

/** Programs that read code from their arguments: the options whose value is code (or names it), the options that take another value, and whether the first plain argument is the script. */
interface Reader { readonly code: RegExp; readonly takes?: readonly string[] }
const READERS: ReadonlyArray<readonly [RegExp, Reader]> = [
  [/^python[0-9.]*$/u, { code: /^-[A-Za-z]*[cm]/u, takes: ["-W", "-X"] }],
  [/^perl[0-9.]*$/u, { code: /^-[A-Za-z0-9]*[eEM]/u, takes: ["-I"] }],
  [/^ruby[0-9.]*$/u, { code: /^-[A-Za-z0-9]*e/u, takes: ["-I", "-r"] }],
  [/^(?:node|nodejs|bun|deno)$/u, { code: /^(?:-[A-Za-z]*[ep]|--eval|--print)/u, takes: ["-r", "--require", "--import"] }],
  [/^php[0-9.]*$/u, { code: /^-[A-Za-z]*[rBRE]/u, takes: ["-c", "-d"] }],
  [/^(?:lua[0-9.]*|Rscript)$/u, { code: /^-e/u, takes: ["-l"] }],
  [/^(?:g|m|n)?awk$/u, { code: /^(?:-[ef]|--source|--file|--exec)/u, takes: ["-v", "-F"] }],
  [/^g?sed$/u, { code: /^(?:-[A-Za-z]*[ef]|--expression|--file)/u, takes: ["-l"] }],
];

/** Programs that run what follows them: the options that take a value, and how many plain arguments come before the program. */
interface Wrapper { readonly takes?: readonly string[]; readonly operands?: number }
const WRAPPERS: Readonly<Record<string, Wrapper>> = {
  env: { takes: ["-u", "--unset", "-C", "--chdir"] },
  sudo: { takes: ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from", "-D", "--chdir", "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-U", "--other-user"] },
  doas: { takes: ["-u", "-C", "-a"] }, runuser: { takes: ["-u", "--user", "-g", "--group", "-G", "--supp-group", "-s", "--shell"] },
  nice: { takes: ["-n", "--adjustment"] }, ionice: { takes: ["-c", "--class", "-n", "--classdata", "-p", "--pid"] }, nohup: {}, setsid: {},
  stdbuf: { takes: ["-i", "--input", "-o", "--output", "-e", "--error"] }, timeout: { takes: ["-s", "--signal", "-k", "--kill-after"], operands: 1 },
  xargs: { takes: ["-a", "--arg-file", "-d", "--delimiter", "-E", "-I", "-L", "--max-lines", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars"] },
  chroot: { operands: 1 }, flock: { takes: ["-w", "--timeout", "-E", "--conflict-exit-code"], operands: 1 },
};
/** What `docker` and `podman` take with a value, before and after `exec` or `run`. */
const CONTAINER_TAKES = ["-H", "--host", "--context", "--config", "--log-level", "--project-directory", "-f", "--file", "-p", "--project-name", "--env-file", "--profile", "-e", "--env", "-u", "--user", "-w", "--workdir", "--detach-keys",
  "-v", "--volume", "--publish", "--name", "--network", "--entrypoint", "-m", "--memory", "--mount", "-h", "--hostname", "-l", "--label", "--cpus", "--platform", "--restart", "--add-host", "--device", "--index", "--pull", "--tmpfs", "--cap-add", "--cap-drop", "--security-opt"];

/**
 * The first argv part through which a value would choose what runs or be read as code, or undefined. `argv` starts at a program: the
 * file's own first part, and what a wrapper (`sudo`, `timeout`, `find -exec`, `docker exec`) runs.
 */
function chosenByValue(argv: readonly string[]): string | undefined {
  const [first, ...rest] = argv;
  if (first === undefined) return undefined;
  if (holds(first)) return first;
  const program = first.slice(first.lastIndexOf("/") + 1);
  if (HANDED_ON.has(program)) return rest.find(holds);
  if (program === "find") {
    for (const [at, part] of rest.entries()) {
      const found = /^-(?:exec|execdir|ok|okdir)$/u.test(part) ? chosenByValue(rest.slice(at + 1)) : undefined;
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (program === "docker" || program === "podman" || program === "kubectl") {
    const at = rest.findIndex((part) => part === "exec" || part === "run");
    if (at < 0) return undefined;
    const entry = rest.findIndex((part) => part === "--entrypoint" || part.startsWith("--entrypoint="));
    if (entry >= 0 && (holds(rest[entry]) || (rest[entry] === "--entrypoint" && holds(rest[entry + 1])))) return rest[entry] === "--entrypoint" ? rest[entry + 1] : rest[entry];
    // The container of `exec` may be named by an argument; the image of `run` is what runs.
    const takes = program === "kubectl" ? ["-c", "--container", "-n", "--namespace", "--context", "--kubeconfig", "-f", "--filename"] : CONTAINER_TAKES;
    return wrapped(rest.slice(at + 1), { takes, operands: rest[at] === "exec" || program === "kubectl" ? 1 : 0 });
  }
  const shell = SHELLS.has(program) && !Object.hasOwn(WRAPPERS, program);
  const reader: Reader | undefined = shell ? { code: /^(?:-[A-Za-z]*c|--command)/u } : READERS.find(([name]) => name.test(program))?.[1];
  if (reader) {
    for (let at = 0; at < rest.length; at += 1) {
      const part = rest[at] as string;
      // A shell's command line is judged by `shellText`, which also finds shells further along.
      if (reader.code.test(part)) return shell ? undefined : holds(part) ? part : holds(rest[at + 1]) ? rest[at + 1] : undefined;
      if (reader.takes?.includes(part) || (shell && TAKES_ONE.test(part))) { at += 1; continue; }
      // The first plain argument is the script that runs; what follows it are its own arguments.
      if (!/^[-+]/u.test(part)) return holds(part) ? part : undefined;
    }
    return undefined;
  }
  const wrapper = Object.hasOwn(WRAPPERS, program) ? WRAPPERS[program] : undefined;
  if (!wrapper) return undefined;
  // `env -S` reads its value as a command line.
  if (program === "env") { const split = rest.findIndex((part) => /^(?:-S|--split-string)/u.test(part)); if (split >= 0) return rest.slice(split, split + 2).find(holds); }
  return wrapped(rest, wrapper);
}

/** `chosenByValue` of what a wrapper runs: past its options and their values, past its operands, which values may name. */
function wrapped(argv: readonly string[], { takes = [], operands = 0 }: Wrapper): string | undefined {
  let left = operands;
  for (let at = 0; at < argv.length; at += 1) {
    const part = argv[at] as string;
    if (part.startsWith("-")) { if (takes.includes(part)) at += 1; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(part)) continue;
    if (left > 0) { left -= 1; continue; }
    return chosenByValue(argv.slice(at));
  }
  return undefined;
}

function parseHostCommands(text: string): HostCommandTable {
  const raw = JSON.parse(text) as { commands?: Record<string, { argv?: unknown; effect?: unknown; args?: unknown; timeoutMs?: unknown }> };
  const table = new Map<string, HostCommand>();
  for (const [name, entry] of Object.entries(raw.commands ?? {})) {
    if (!NAME.test(name)) throw new Error(`host command name ${name} is invalid`);
    if (!Array.isArray(entry.argv) || entry.argv.length === 0 || entry.argv.some((part) => typeof part !== "string")) throw new Error(`host command ${name} needs a string argv`);
    if (entry.effect !== "read" && entry.effect !== "privileged") throw new Error(`host command ${name} needs effect read or privileged`);
    const args = (entry.args ?? {}) as Record<string, unknown>;
    for (const [arg, pattern] of Object.entries(args)) {
      if (typeof pattern !== "string" || !pattern.startsWith("^") || !pattern.endsWith("$")) throw new Error(`host command ${name} argument ${arg} needs an anchored pattern`);
      new RegExp(pattern, "u");
    }
    const used = new Set((entry.argv as string[]).flatMap((part) => [...part.matchAll(PLACEHOLDER)].map((m) => m[1]!)));
    for (const arg of used) if (!(arg in args)) throw new Error(`host command ${name} uses {${arg}} with no pattern`);
    if ((entry.argv[0] as string).search(PLACEHOLDER) >= 0) throw new Error(`host command ${name} takes the program it runs from an argument: the file names the program`);
    const unsafe = shellText(entry.argv as string[]);
    if (unsafe !== undefined) throw new Error(`host command ${name} puts an argument inside a shell command line (${unsafe}): the value would be run as shell text. Pass it as an argument of the script instead ("sh", "-c", "tool \\"$1\\"", "sh", "{name}"), or call the program without a shell`);
    const chosen = chosenByValue(entry.argv as string[]);
    if (chosen !== undefined) throw new Error(`host command ${name} lets an argument choose what runs or be read as code (${chosen}): the file names the program and the script, and the value is only their argument`);
    table.set(name, { argv: entry.argv as string[], effect: entry.effect, args: args as Record<string, string>, timeoutMs: Math.min(600_000, Math.max(1000, Number(entry.timeoutMs ?? 15_000))) });
  }
  return table;
}

/** The commands of the file at `path`; none without a file, or when it is not there. */
export function loadHostCommands(path: string | undefined): HostCommandTable {
  return path && existsSync(path) ? parseHostCommands(readFileSync(path, "utf8")) : new Map();
}

export type Resolved = { readonly ok: true; readonly argv: readonly string[]; readonly command: HostCommand } | { readonly ok: false; readonly status: number; readonly error: string };

/** Resolves a request to a fixed argv, or says exactly why not. `effect` is what the caller is allowed to run. */
export function resolveHostCommand(table: HostCommandTable, name: string, args: unknown, allowed: HostCommandEffect): Resolved {
  const command = table.get(name);
  if (!command) return { ok: false, status: 404, error: `host command ${name} is not declared by the operator` };
  if (command.effect === "privileged" && allowed !== "privileged") return { ok: false, status: 403, error: `host command ${name} is privileged: only a tool with effect privileged may run it` };
  if (command.effect === "read" && allowed === "privileged") return { ok: false, status: 403, error: `host command ${name} is declared read-only, but the tool that names it is privileged` };
  const given = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  for (const key of Object.keys(given)) if (!(key in command.args)) return { ok: false, status: 422, error: `argument ${key} is not accepted by ${name}` };
  const values: Record<string, string> = {};
  for (const [arg, pattern] of Object.entries(command.args)) {
    const value = given[arg];
    if (typeof value !== "string" || !new RegExp(pattern, "u").test(value) || value.startsWith("-")) return { ok: false, status: 422, error: `argument ${arg} of ${name} is missing or does not match ${pattern}` };
    values[arg] = value;
  }
  return { ok: true, command, argv: command.argv.map((part) => part.replace(PLACEHOLDER, (_all, arg: string) => values[arg]!)) };
}
