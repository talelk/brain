import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { VERIFY_TAIL_CHARS, type JobOffer, type VerificationRow, type VerifyItem } from "@brain/contracts";
import { execa } from "execa";
import { sandboxSize, type RunnerConfig } from "./config";
import type { ExecResult } from "./engines/sandbox-protocol";
import { KILLED_EXIT, SANDBOX_PATHS, SandboxedEngine } from "./engines/sandboxed";
import { capabilitiesOf } from "./engines/select";
import type { GovernorClient } from "./governor-client";
import type { ToolCalls } from "./tools/calls";
import { SetupError } from "./working-copy";

/**
 * A check that runs verifications (docs/architecture.md section 6): the commands and `read` tools of a step and of its projects, on the
 * state under check, with no engine session and no model. Commands run in an engine sandbox of the agent whose work is checked, on that
 * work's projects and with their network only; tools run as any tool call does.
 */
export interface VerifyRun {
  readonly offer: JobOffer;
  readonly cfg: RunnerConfig;
  readonly client: Pick<GovernorClient, "blob">;
  readonly tools: ToolCalls;
  readonly attemptDir: string;
  readonly sandboxAvailable: boolean;
  readonly emit: (detail: string) => void;
  readonly signal: AbortSignal;
}

export const SETUP_TIMEOUT_MS = 20 * 60_000;
const COMMAND_TIMEOUT_MS = 20 * 60_000;

/** The sandbox a verification's commands ran in was killed for memory: the verification is not a failed one, it did not run. */
export class OutOfMemory extends Error { constructor() { super("the sandbox of the verification ran out of memory"); } }

/** Where commands run: a sandbox, or this host in a test. `cwd` is a project's folder, or the folder that holds them all. */
interface Shell { run(command: string, project: string | undefined, timeoutMs: number): Promise<ExecResult>; close(): Promise<void> }

/** A command on this host, in the working copy. TEST ONLY: there is no sandbox here. */
export async function runDirectlyForTests(command: string, cwd: string, timeoutMs: number, signal: AbortSignal): Promise<ExecResult> {
  const result = await execa("/bin/bash", ["-c", command], { cwd, all: true, timeout: timeoutMs, extendEnv: false, reject: false, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8" }, cancelSignal: signal });
  return { exitCode: result.exitCode ?? 1, output: String(result.all ?? ""), timedOut: result.timedOut === true };
}

function shellOf(run: VerifyRun, projects: ReadonlySet<string>): Shell {
  const { offer, cfg, signal } = run;
  const engine = offer.agent.engines.map((named) => (cfg.fixtureFor?.includes(named) && cfg.engines.includes("fixture") ? "fixture" : named)).find((id) => cfg.engines.includes(id));
  const launcher = cfg.launcher;
  if (launcher && run.sandboxAvailable && engine !== undefined) {
    // A replay reaches nothing but the model gateway: not even a project's hosts.
    const hosts = offer.mocks !== undefined ? [] : offer.projects.filter((project) => projects.has(project.name)).flatMap((project) => project.network.map((host) => host.toLowerCase())).filter((host) => host === "*" || !host.includes("*"));
    const sandbox = new SandboxedEngine(() => launcher.openEngine({
      engine, attemptId: offer.attemptId, requestId: `verify-${offer.attemptId}-${offer.fence}`, ...sandboxSize(cfg, offer.reserve), work: "rw", egressHosts: [...new Set(hosts)],
    }), engine, capabilitiesOf(engine));
    return {
      run: async (command, project, timeoutMs) => {
        let ran: ExecResult;
        try { ran = await sandbox.exec(command, project === undefined ? SANDBOX_PATHS.work : `${SANDBOX_PATHS.work}/${project}`, timeoutMs, signal); }
        catch (error) { throw await sandbox.ranOutOfMemory() ? new OutOfMemory() : error; }
        // The kernel kills the largest process of a sandbox that is full: often the command, and the sandbox lives on.
        if (ran.exitCode === KILLED_EXIT && !ran.timedOut) throw new OutOfMemory();
        return ran;
      },
      close: () => sandbox.close(),
    };
  }
  if (cfg.unsandboxedForTests !== true) throw new SetupError("this runner has no sandbox to run the verification commands in", true);
  return { run: (command, project, timeoutMs) => runDirectlyForTests(command, join(run.attemptDir, "work", project ?? ""), timeoutMs, signal), close: () => Promise.resolve() };
}

/** The files the checked work kept in `/out`, put back where it left them: a command may read them. Of a whole goal, those of all its work. */
async function placeOutputs(run: VerifyRun): Promise<void> {
  for (const file of (run.offer.context.review ?? []).flatMap((entry) => entry.files)) {
    const name = file.name.split("/").filter((part) => part && part !== "." && part !== "..").join("/");
    if (!name) continue;
    const target = join(run.attemptDir, "out", name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, await run.client.blob(file));
  }
}

const tail = (output: string): string => output.trim().slice(-VERIFY_TAIL_CHARS);
const passed = (result: ExecResult): boolean => !result.timedOut && result.exitCode === 0;

/** Runs every verification, in order, and says what each came to. One that fails does not stop the others: the findings name them all. */
export async function runVerification(run: VerifyRun, items: ReadonlyArray<VerifyItem>): Promise<VerificationRow[]> {
  const { offer, signal } = run;
  await placeOutputs(run);
  const commands = items.filter((item) => item.kind === "command");
  // A command that names no project runs over all of them, so all of them are set up and reachable.
  const projects = new Set(commands.some((item) => item.project === undefined) ? offer.projects.map((project) => project.name) : commands.map((item) => item.project as string));
  let shell: Shell | undefined;
  try {
    const failedSetup = new Map<string, string>();
    if (commands.length > 0) {
      shell = shellOf(run, projects);
      for (const project of offer.projects) {
        if (!project.setup || !projects.has(project.name)) continue;
        run.emit(`running the setup command of ${project.name}`);
        const ran = await shell.run(project.setup, project.name, SETUP_TIMEOUT_MS);
        signal.throwIfAborted();
        if (!passed(ran)) failedSetup.set(project.name, `The setup command of ${project.name} (${project.setup}) ${ran.timedOut ? "ran too long" : `failed with exit code ${ran.exitCode}`}: ${ran.output.trim().slice(-400)}`);
      }
    }
    const rows: VerificationRow[] = [];
    for (const item of items) {
      signal.throwIfAborted();
      if (item.kind === "tool") { rows.push(await run.tools.verify(item)); continue; }
      if (item.kind === "proof") { rows.push(await run.tools.proof(item)); continue; }
      run.emit(`verifying: ${item.name}`);
      const ran = await (shell as Shell).run(item.command, item.project, COMMAND_TIMEOUT_MS);
      signal.throwIfAborted();
      // A setup that failed is why its project's commands may fail: it is said with them.
      const why = passed(ran) ? [] : [...failedSetup].filter(([name]) => item.project === undefined || item.project === name).map(([, said]) => said);
      const printed = [...why, ...(ran.timedOut ? ["It ran longer than 20 minutes and was stopped."] : []), tail(ran.output)].filter((part) => part !== "").join("\n");
      rows.push({ kind: "command", name: item.name, pass: passed(ran), exit: ran.exitCode, ...(printed ? { tail: tail(printed) } : {}) });
    }
    return rows;
  } finally {
    await shell?.close();
  }
}
