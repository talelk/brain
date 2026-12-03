import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";
import type { BlobRef, JsonValue, OfferTool, JsonSchema } from "@brain/contracts";
import { execa } from "execa";
import { isJsonObject } from "../engines/json-reply";
import { LauncherRefusal, type Launcher } from "../launcher-client";
import { isToolName, scrubText, scrubValue, type CommandResult } from "@brain/contracts";
import { schemaProblem } from "@brain/contracts/validate";

/**
 * What running a tool came to: the output the agent and the record get, and whether it worked. `unknown`: the call was started and nothing
 * tells whether what it does was done (it ran out of time, was killed, or its tool said it cannot tell); for a call with an effect, the
 * record then holds it as unknown.
 */
export interface ToolRunResult { readonly ok: boolean; readonly output: JsonValue; readonly unknown?: true }

const fail = (error: string, extra: Record<string, JsonValue> = {}): ToolRunResult => ({ ok: false, output: { error, ...extra } });
const unsure = (error: string, extra: Record<string, JsonValue> = {}): ToolRunResult => ({ ok: false, output: { error, ...extra }, unknown: true });
/** Exit codes docker and the shell give when a command could not be run at all; any other of 128 or more, or none, means it was killed. */
const NEVER_RAN: ReadonlySet<number> = new Set([125, 126, 127]);

/** The environment variable a tool reads a secret from: `BRAIN_SECRET_` and the secret's name in capitals, dashes as underscores. */
export const secretEnvName = (secret: string): string => `BRAIN_SECRET_${secret.toUpperCase().replace(/-/gu, "_")}`;

/** Every leased value is removed from whatever a tool printed before it reaches an event, an artifact or the model. */
const scrubSecrets = (text: string, values: readonly string[]): string => scrubText(text, values, REDACTED);
/** The same removal on a decoded JSON value, keys and strings alike. */
export const redacted = (value: JsonValue, secrets: readonly string[]): JsonValue => scrubValue(value, secrets, REDACTED);
export const REDACTED = "[redacted]";

/** Where an attempt's copy of a tool's files is: the folder the launcher mounts at `/tools`. */
const toolDir = (attemptDir: string, tool: string): string => join(attemptDir, "tools", tool);

/** Writes the tool's files, fetched and verified by digest, into the attempt's folder for it; done once per tool and attempt. */
async function materializeTool(attemptDir: string, tool: OfferTool, blob: (ref: BlobRef) => Promise<Uint8Array>): Promise<string> {
  if (!isToolName(tool.name)) throw new Error(`the tool name ${tool.name} cannot name a folder`);
  const dir = toolDir(attemptDir, tool.name);
  if (existsSync(join(dir, ".complete"))) return dir;
  if (tool.mcp) {
    // An MCP tool runs Brain's own client: its files are the schemas, which the call has been checked against already.
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.sh"), readFileSync(new URL("./mcp-client.sh", import.meta.url)), { mode: 0o755 });
    writeFileSync(join(dir, "mcp.json"), JSON.stringify({ url: tool.mcp.url, tool: tool.mcp.tool, secretEnv: tool.secrets[0] ? secretEnvName(tool.secrets[0]) : null, timeout: tool.timeoutSeconds }), { mode: 0o644 });
    writeFileSync(join(dir, ".complete"), "");
    return dir;
  }
  for (const file of tool.files) {
    const relative = normalize(file.path);
    if (relative.startsWith("..") || relative.startsWith(sep) || relative.includes(`..${sep}`)) throw new Error(`tool ${tool.name} has a file outside its folder: ${file.path}`);
    const target = join(dir, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, await blob(file), { mode: 0o755 });
    chmodSync(target, 0o755);
  }
  if (!existsSync(join(dir, "run.sh"))) throw new Error(`tool ${tool.name} has no run.sh`);
  writeFileSync(join(dir, ".complete"), "");
  return dir;
}

/**
 * What a script's exit means (docs/model.md, "A tool"): exit 0 with one JSON value on standard output is the result, checked against the
 * tool's outputs when it declares them; any other exit is a failure, said as the script's `{"error": "<why>"}` or with the end of what
 * it printed. A script that cannot tell whether what it asked for was done says `"unknown": true` beside its error; one that ran out of
 * time or was killed cannot tell either.
 */
export function scriptResult(run: CommandResult, secrets: readonly string[], outputSchema?: JsonSchema): ToolRunResult {
  const stdout = scrubSecrets(run.stdout, secrets).trim();
  const stderr = scrubSecrets(run.stderr, secrets).trim().slice(-2000);
  if (run.timedOut) return unsure("the tool ran longer than its timeout and was stopped", stderr ? { stderr } : {});
  let parsed: JsonValue | undefined;
  try { parsed = stdout ? JSON.parse(stdout) as JsonValue : undefined; } catch { parsed = undefined; }
  if (parsed !== undefined) parsed = redacted(parsed, secrets);
  if (run.exitCode === 0) {
    if (parsed === undefined) return fail("the tool printed no JSON result", { stdout: stdout.slice(0, 2000) });
    const problem = outputSchema ? schemaProblem(outputSchema, parsed, "output") : undefined;
    return problem ? fail(`the tool's result does not fit its outputs: ${problem}`, { result: JSON.stringify(parsed).slice(0, 2000) }) : { ok: true, output: parsed };
  }
  const why = isJsonObject(parsed) && typeof parsed["error"] === "string" ? parsed["error"] : undefined;
  const failed = (run.exitCode < 0 || run.exitCode >= 128) && !NEVER_RAN.has(run.exitCode) || (isJsonObject(parsed) && parsed["unknown"] === true) ? unsure : fail;
  return failed(why ?? `the tool ended with exit code ${run.exitCode}`, stderr ? { stderr } : {});
}

export interface ScriptRun {
  readonly attemptId: string;
  readonly attemptDir: string;
  readonly tool: OfferTool;
  readonly callId: string;
  readonly input: JsonValue;
  readonly launcher: Launcher | undefined;
  /** The logical operation of a call with an effect, given to the script as `BRAIN_OPERATION_ID`. */
  readonly operationId?: string | undefined;
  readonly blob: (ref: BlobRef) => Promise<Uint8Array>;
  /** Leases one of the tool's declared secrets for this call. */
  readonly secret: (name: string) => Promise<string>;
  /** TEST ONLY: with no launcher, run the script directly on this host. Never set by `main.ts`. */
  readonly unsandboxedForTests: boolean;
  readonly signal?: AbortSignal;
}

/**
 * Runs a tool's `run.sh` on the validated input: in a tool sandbox through the launcher, with the working copy read-only at `/work` (not
 * for a tool whose answers are reused: it sees its input only), the tool's hosts on the egress proxy and its secrets as environment
 * variables of that run. A runner without a launcher refuses.
 */
export async function runScriptTool(run: ScriptRun): Promise<ToolRunResult> {
  const { tool } = run;
  const input = JSON.stringify(run.input);
  if (Buffer.byteLength(input, "utf8") > 64 * 1024) return fail("the tool input is too large");
  if (!run.launcher && !run.unsandboxedForTests) return fail("this runner has no launcher, so it cannot run a tool in a sandbox; the call was not made");
  let dir: string;
  try { dir = await materializeTool(run.attemptDir, tool, run.blob); } catch (error) { return fail(error instanceof Error ? error.message : "the tool's files could not be fetched"); }
  const secretEnv: Record<string, string> = {};
  const taken = new Map<string, string>();
  for (const name of tool.secrets) {
    const env = secretEnvName(name);
    const other = taken.get(env);
    if (other !== undefined) return fail(`the secrets ${other} and ${name} of the tool both map to the environment variable ${env}; rename one`);
    taken.set(env, name);
  }
  try { for (const name of tool.secrets) secretEnv[secretEnvName(name)] = await run.secret(name); } catch (error) { return fail(`a secret of the tool could not be leased: ${error instanceof Error ? error.message.slice(0, 200) : "refused"}`); }
  const values = Object.values(secretEnv);
  const timeoutMs = tool.timeoutSeconds * 1000;
  const operationId = run.operationId;
  try {
    if (run.launcher) return scriptResult(await run.launcher.runTool({ attemptId: run.attemptId, tool: tool.name, requestId: run.callId, egressHosts: tool.network, input, timeoutMs, secretEnv, ...(operationId ? { operationId } : {}), ...(tool.cached ? { inputOnly: true } : {}) }, run.signal), values, tool.outputSchema);
    return scriptResult(await runDirectlyForTests(dir, tool.cached ? dir : join(run.attemptDir, "work"), input, timeoutMs, { ...secretEnv, ...(operationId ? { BRAIN_OPERATION_ID: operationId } : {}) }, run.signal), values, tool.outputSchema);
  } catch (error) {
    const said = scrubSecrets(error instanceof Error ? error.message : "the tool could not be run", values).slice(0, 500);
    // A request the launcher refused ran nothing; one that failed on the way may have run.
    return error instanceof LauncherRefusal ? fail(said) : unsure(said);
  }
}

/** How long a tool's `test.sh` may take, as `brain check` allows it. */
const PROOF_TIMEOUT_MS = 180_000;
export interface ProofRun {
  readonly attemptId: string; readonly attemptDir: string; readonly tool: OfferTool; readonly requestId: string; readonly launcher: Launcher | undefined;
  readonly blob: (ref: BlobRef) => Promise<Uint8Array>; readonly unsandboxedForTests: boolean; readonly signal?: AbortSignal;
}

/**
 * Runs a tool's `test.sh` in a tool sandbox with no network and no secret; `said` is the end of what it printed. It passes only when its
 * last line says `<tool>: ok`; one that says it was skipped proved nothing.
 */
export async function runToolProof(run: ProofRun): Promise<{ pass: boolean; skipped?: true; said: string }> {
  if (!run.launcher && !run.unsandboxedForTests) return { pass: false, said: "this runner has no launcher, so it cannot run a tool's test in a sandbox" };
  try {
    const dir = await materializeTool(run.attemptDir, run.tool, run.blob);
    if (!existsSync(join(dir, "test.sh"))) return { pass: false, said: "the tool has no test.sh" };
    const result = run.launcher
      ? await run.launcher.runTool({ attemptId: run.attemptId, tool: run.tool.name, requestId: run.requestId, egressHosts: [], input: "", timeoutMs: PROOF_TIMEOUT_MS, secretEnv: {}, proof: true }, run.signal)
      : await runDirectlyForTests(dir, join(run.attemptDir, "work"), "", PROOF_TIMEOUT_MS, {}, run.signal, "test.sh");
    const last = result.stdout.trim().split("\n").at(-1) ?? "";
    const ended = !result.timedOut && result.exitCode === 0;
    const pass = ended && last.startsWith(`${run.tool.name}: ok`);
    const skipped = !pass && ended && last.startsWith(`${run.tool.name}: skipped`);
    const printed = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");
    return {
      pass, ...(skipped ? { skipped: true as const } : {}),
      said: result.timedOut ? "the test ran longer than three minutes and was stopped" : pass || skipped ? last : printed || `the test ended with exit code ${result.exitCode}`,
    };
  } catch (error) {
    return { pass: false, said: error instanceof Error ? error.message.slice(0, 500) : "the test could not be run" };
  }
}

/** TEST ONLY: the script on this host, with an empty environment and the working copy as its directory. There is no sandbox here. */
async function runDirectlyForTests(dir: string, workDir: string, input: string, timeoutMs: number, secretEnv: Readonly<Record<string, string>>, signal: AbortSignal | undefined, script = "run.sh"): Promise<CommandResult> {
  const result = await execa("/bin/bash", [join(dir, script)], {
    input, timeout: timeoutMs, maxBuffer: 1024 * 1024, extendEnv: false, shell: false, reject: false, cwd: existsSync(workDir) ? workDir : dir,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8", ...secretEnv }, ...(signal ? { cancelSignal: signal } : {}),
  });
  return { exitCode: result.exitCode ?? -1, stdout: String(result.stdout), stderr: String(result.stderr), timedOut: result.timedOut === true };
}
