import { join } from "node:path";
import type { AttemptEventBody, JobOffer, JsonValue, ModelRoute } from "@brain/contracts";
import { answerFormat } from "./answer-format";
import { sandboxSize } from "./config";
import type { EngineAdapter, EngineCapabilities, EngineImage, EngineModel, EngineResume, EngineSessionSpec } from "./engines/port";
import { runEngine, type SessionResult } from "./engines/run";
import { KILLED_EXIT, SANDBOX_PATHS, SandboxedEngine } from "./engines/sandboxed";
import { capabilitiesOf, createEngine, type EngineHosting } from "./engines/select";
import { toolNameNote } from "./engines/tool-calls";
import { type Given, type Paths, placeGiven, placePictures, seesFiles } from "./given";
import type { ImagesChosen } from "./images";
import { DOCUMENTS, type Ended, type Run, say } from "./run";
import { restoreOutputs, restoreSession, SavePoints } from "./savepoint";
import { type AttemptPaths, composeTask, modelCommands, type Restored, resumeNote } from "./task-text";
import type { ToolCalls } from "./tools/calls";
import { discover, type Discovery } from "./tools/discovery";
import { runDirectlyForTests, SETUP_TIMEOUT_MS } from "./verify";
import { collectOutputs, SetupError, type WorkingCopy } from "./working-copy";

/**
 * The engine session of an attempt (docs/architecture.md section 8), from what the agent is given to what its last words come to. An approved
 * call and a check that runs verifications have none.
 */

/** The engine an attempt runs on this runner. `standsFor`: the one its agent names, where the runner's fixture takes its place. */
export interface Picked { readonly id: string; readonly standsFor?: string; readonly hosting: EngineHosting; readonly route: ModelRoute | undefined }
export const capabilitiesOfPicked = (picked: Picked): EngineCapabilities => capabilitiesOf(picked.standsFor ?? picked.id);
/** Where the attempt's folders are, as its engine sees them. */
export const pathsOf = (picked: Picked | undefined, attemptDir: string): Paths =>
  (picked?.hosting === "sandboxed" ? SANDBOX_PATHS : { work: join(attemptDir, "work"), out: join(attemptDir, "out"), state: join(attemptDir, "state") });

/** A check or judge answers in one short JSON object, but a reasoning model may think at length first: its reply gets room for both. */
const VERDICT_OUTPUT_TOKENS = 32_768;

/** What the session tells the attempt as it runs. */
export interface Telling {
  readonly tools: ToolCalls;
  /** Adds an event to the record, and counts a call that succeeded. */
  readonly counted: (event: AttemptEventBody) => void;
  /** How many calls succeeded in this run: a slice that has one has moved on. */
  readonly succeeded: () => number;
  /** The message the engine is writing. */
  readonly writing: (text: string) => void;
  /** Sends what the record holds so far. */
  readonly flush: () => Promise<void>;
}

/** `host` or `host:port` of an address, lower-case, as an egress grant names it. */
function hostOf(address: string): string | undefined {
  try { return new URL(address).host.toLowerCase() || undefined; } catch { return undefined; }
}

/** The engine, in a sandbox of its own that reaches the model gateway and the hosts the projects name, or beside the runner. */
function openEngine({ cfg, offer, emit }: Run, picked: Picked): EngineAdapter {
  if (picked.hosting !== "sandboxed") {
    const engine = createEngine(picked.id);
    if (!engine) throw new SetupError(`engine ${picked.id} is not known to this runner`, true);
    return engine;
  }
  const launcher = cfg.launcher!;
  // A replay's sandbox reaches the model gateway and nothing else, whatever its projects name.
  const wanted = [hostOf(offer.model.gatewayUrl), ...(offer.mocks !== undefined ? [] : offer.projects.flatMap((project) => project.network.map((host) => host.toLowerCase())))].filter((host): host is string => host !== undefined);
  // The egress proxy grants exact names; a pattern cannot be granted and is left out, in the open.
  const patterns = wanted.filter((host) => host !== "*" && host.includes("*"));
  if (patterns.length > 0) say({ emit }, `the egress proxy grants exact host names only, so these are not reachable: ${patterns.join(", ")}`);
  return new SandboxedEngine(() => launcher.openEngine({
    engine: picked.id, attemptId: offer.attemptId, requestId: `engine-${offer.attemptId}-${offer.fence}`, ...sandboxSize(cfg, offer.reserve),
    work: offer.agent.native === "all" ? "rw" : offer.agent.native === "read" ? "ro" : "none", egressHosts: [...new Set(wanted.filter((host) => host === "*" || !host.includes("*")))],
  }), picked.id, capabilitiesOfPicked(picked));
}

/** What the work goes on from: what was put back, and the session that is reopened, where the engine can. */
interface Resumed { readonly restored: Restored; readonly session: { readonly file: string } | undefined }

/** Goes on from the save point the offer names: its files are put back and, where the engine can, its session is reopened. */
async function goOn(run: Run, resume: NonNullable<JobOffer["resume"]>, picked: Picked, version: string | undefined, copy: WorkingCopy | undefined): Promise<Resumed> {
  const { client, attemptDir } = run;
  const outputs = resume.outputs ? await restoreOutputs(client, resume.outputs, join(attemptDir, "out")) : { restored: 0, missing: [] };
  const restored = { changed: (await copy?.changed(run.signal)) ?? [], missing: outputs.missing };
  const session = await restoreSession(client, resume, { id: picked.id, version, capabilities: capabilitiesOfPicked(picked), standsFor: picked.standsFor }, join(attemptDir, "state"));
  const from = `going on from the save point of ${new Date(resume.at).toISOString()} (${restored.changed.length} changed files, ${outputs.restored} saved files)`;
  say(run, "file" in session ? `${from}: the ${picked.id} session is reopened` : `${from} with a new session built from the record: ${session.why}`);
  if (outputs.missing.length > 0) say(run, `not put back, because the stored bytes are gone or damaged: ${outputs.missing.slice(0, 20).join(", ")}`);
  return { restored, session: "file" in session ? session : undefined };
}

/**
 * A project's setup command prepares the working copy for work on it, in the sandbox the agent will use; an agent that cannot write there has
 * no use for it. One that fails does not fail the attempt: the agent is told what failed, with the end of the output, and may retry or work
 * around it. Answers what the agent is told.
 */
async function runSetups(run: Run, engine: EngineAdapter, picked: Picked): Promise<string[]> {
  const { cfg, offer } = run;
  const notes: string[] = [];
  for (const { name, setup } of offer.agent.native === "all" ? offer.projects : []) {
    if (!setup) continue;
    say(run, `running the setup command of ${name}`);
    // Said before it fails: a setup that downloads has nowhere to download from.
    if (offer.mocks !== undefined) say(run, `this is a replay: the setup command of ${name} reaches no host`);
    else if (offer.projects.every((other) => other.network.length === 0)) say(run, `no project of this workspace names a network host, so the setup command of ${name} reaches none: name the hosts it needs under the project's network`);
    const ran = engine instanceof SandboxedEngine ? await engine.exec(setup, `${SANDBOX_PATHS.work}/${name}`, SETUP_TIMEOUT_MS, run.setting)
      : cfg.unsandboxedForTests === true ? await runDirectlyForTests(setup, join(run.attemptDir, "work", name), SETUP_TIMEOUT_MS, run.setting) : undefined;
    run.setting.throwIfAborted();
    if (!ran) { say(run, `the setup command of ${name} was not run: the ${picked.id} engine runs outside a sandbox`); continue; }
    if (!ran.timedOut && ran.exitCode === 0) continue;
    const why = ran.timedOut ? "ran too long and was stopped" : ran.exitCode === KILLED_EXIT ? `was killed, most likely for memory: the sandbox has ${sandboxSize(cfg, offer.reserve).memoryMb} MB` : `failed with exit code ${ran.exitCode}`;
    const note = `The setup command of project ${name} (${setup}) ${why}: ${ran.output.trim().slice(-400)}`;
    notes.push(note);
    say(run, note);
  }
  return notes;
}

/** What the session is made of, gathered while the attempt was set up. */
interface Parts {
  readonly paths: Paths;
  readonly given: Given;
  readonly instructions: string;
  readonly model: EngineModel;
  readonly resumed: Resumed | undefined;
  readonly setupNotes: readonly string[];
  readonly discovery: Discovery | undefined;
  readonly pictures: { readonly seen: readonly EngineImage[]; readonly chosen: ImagesChosen | undefined };
}

/** Where everything the agent is given lies, for the words that tell it. */
function placesOf(run: Run, { paths, given, pictures }: Parts): AttemptPaths {
  const { offer, documents } = run;
  const reads = seesFiles(run);
  return {
    extracts: offer.agent.tools.includes("doc.extract"), out: paths.out, resultFiles: given.resultFiles,
    ...(pictures.chosen ? { images: { sent: new Set(pictures.chosen.sent.map((image) => image.digest)), kept: pictures.chosen.kept } } : {}),
    ...(reads ? { work: paths.work } : {}), ...(given.workspace ? { workspace: given.workspace } : {}), ...(given.context ? { context: given.context } : {}), ...(given.kept ? { kept: given.kept } : {}),
    ...(documents.placed.length > 0 ? { documents: { dir: `${paths.work}/.workspace/${DOCUMENTS}`, placed: documents.placed } } : {}),
    ...(reads && offer.skills.length > 0 ? { skills: `${paths.work}/.workspace/skills` } : {}),
  };
}

/** What stands before the work itself: changes of earlier tasks that conflict, and a setup that did not finish. */
function firstOf(run: Run, { paths, setupNotes }: Parts, copy: WorkingCopy | undefined): string {
  const files = copy?.conflicts ?? [];
  const conflicts = files.length > 0 ? `\n\n# Resolve these first\nThe changes of the tasks you wait for conflict in these files, which hold conflict markers (lines starting <<<<<<<, ======= and >>>>>>>). Resolve every one before anything else, keeping what each side meant, and leave no marker:\n${files.slice(0, 100).map((path) => `- ${paths.work}/${path}`).join("\n")}` : "";
  if (conflicts) say(run, `the changes this task starts from conflict in ${files.slice(0, 20).join(", ")}: the agent resolves them first`);
  const setup = setupNotes.length > 0 ? `\n\n# Setup did not finish\n${setupNotes.join("\n")}\nDependencies may be missing; run what you need yourself, or say so in your result if you cannot.` : "";
  return setup + conflicts;
}

/** The session as the engine is asked to run it. */
function specOf(run: Run, picked: Picked, parts: Parts, copy: WorkingCopy | undefined): EngineSessionSpec {
  const { cfg, offer } = run;
  const { paths, given, model, resumed, discovery, pictures } = parts;
  const places = placesOf(run, parts);
  const first = firstOf(run, parts, copy);
  const resume: EngineResume | undefined = resumed?.session && offer.resume
    ? { sessionFile: `${paths.state}/${resumed.session.file}`, calls: offer.resume.calls, note: resumeNote(offer, places, resumed.restored) + first, ...(offer.resume.from === offer.attemptId ? { used: offer.resume.usage } : {}), ...(offer.resume.compact ? { compact: true } : {}) } : undefined;
  const shown = discovery?.shown ?? offeredTools(offer);
  return {
    attemptId: offer.attemptId, instructions: parts.instructions + toolNameNote(shown) + (discovery?.note ?? ""), model, native: offer.agent.native, outDir: paths.out, stateDir: paths.state,
    ...(modelCommands(offer) ? { commandEnv: { BRAIN_MODEL_URL: `${model.baseUrl}/commands`, BRAIN_MODEL_TOKEN: model.token, BRAIN_MODEL_NAME: model.name, BRAIN_MODEL_API: picked.route?.provider ?? "openai-compatible" } } : {}),
    ...(resume ? { resume } : {}),
    task: composeTask(offer, places, given.reviewed, given.reviewedFiles, resumed?.restored) + first,
    ...(seesFiles(run) ? { workDir: paths.work } : {}),
    ...(pictures.seen.length > 0 ? { images: pictures.seen } : {}),
    ...(picked.route?.images === true ? { seesPictures: true } : {}),
    tools: [...shown.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema, effect: tool.effect })), ...(discovery?.meta ?? [])],
    // One session is one slice of the work: the runner's time for it, or less where the goal limits its active time.
    limits: { timeoutMs: Math.min(cfg.attemptTimeoutMs, offer.agent.limits.activeMs ?? Number.POSITIVE_INFINITY), maxTokens: offer.agent.limits.tokens, maxMicroUsd: offer.agent.limits.spendMicroUsd, maxTurns: offer.agent.limits.turns, ...(offer.kind === "check" || offer.kind === "judge" ? { maxOutputTokens: VERDICT_OUTPUT_TOKENS } : {}) },
  };
}
const offeredTools = (offer: JobOffer): JobOffer["tools"] => offer.tools.filter((tool) => offer.agent.tools.includes(tool.name));

/** What the session came to, with everything it leaves uploaded. */
async function endOf(run: Run, session: SessionResult, tools: ToolCalls, changed: () => Promise<boolean>): Promise<Ended> {
  const { client, offer, sofar: { save } } = run;
  if (!session.ok) {
    // A failed or timed-out session is saved once more, so that a retry keeps what it did.
    save?.total(session.usage);
    await save?.keep();
    return { outcome: "failed", result: session.text, failure: session.failure! };
  }
  // A task that waits for the sub-tasks it made, or for something outside, goes on later too: its session ends here, whatever its last words were.
  const yielded = session.yielded ?? (save ? (tools.subtasks ? "subtasks" as const : tools.parked ? "wait" as const : undefined) : undefined);
  if (yielded) {
    // The work goes on in a later attempt, so what it did must be saved: when it cannot be, the attempt fails and is tried again. The files
    // of `/out` go with the save point and are kept once the work comes to its end.
    save?.total(session.usage);
    await save?.take();
    const workingCopy = await save?.diff();
    return { outcome: "held", result: session.text, yield: { reason: yielded, ...(yielded === "slice" ? { changed: await changed() } : {}) }, ...(workingCopy ? { workingCopy } : {}), stateCommits: save?.states ?? {} };
  }
  run.emit({ kind: "status", phase: "upload", detail: "uploading what the attempt produced" });
  const outputs = collectOutputs(join(run.attemptDir, "out"));
  for (const file of outputs.files) await client.uploadArtifact(offer.attemptId, { fence: offer.fence, name: file.name, kind: "output", mediaType: file.mediaType }, file.bytes);
  if (outputs.skipped.length > 0) run.emit({ kind: "text", channel: "diagnostic", text: `Not kept from the output folder (links, files that are too large or too many): ${outputs.skipped.slice(0, 20).join(", ")}` });
  const workingCopy = await save?.diff();
  // What the attempt changed is handed on through the git store: the next attempt starts from it, on any runner.
  const stateCommits = (await save?.push()) ?? {};
  // A call left waiting for a person ends the attempt held: the session finished, the call has not happened.
  return { outcome: tools.held > 0 ? "held" : "succeeded", result: session.text, ...(session.output !== undefined ? { output: session.output } : {}), ...(workingCopy ? { workingCopy } : {}), stateCommits };
}

/** Sets the attempt up for its engine, runs the session and answers how it ended. */
export async function runSession(run: Run, picked: Picked, copy: WorkingCopy | undefined, { tools, counted, succeeded, writing, flush }: Telling): Promise<Ended> {
  const { cfg, client, offer, attemptDir, hidden, sofar } = run;
  const { attemptId, fence } = offer;
  const paths = pathsOf(picked, attemptDir);
  const given = await placeGiven(run, paths);
  const instructions = new TextDecoder().decode(await client.blob({ digest: offer.agent.promptDigest }));
  const model: EngineModel = { baseUrl: offer.model.gatewayUrl, token: picked.id === "fixture" ? "" : (await client.modelToken(attemptId, { fence })).token, name: picked.route?.route ?? "", ...(picked.route ? { contextTokens: picked.route.contextTokens, compactAt: picked.route.compactAt } : {}) };
  if (offer.withheldHosts) say(run, `this goal holds restricted data, so "*" (any public host) is not granted to ${offer.withheldHosts.join(", ")}: only the hosts named by name are reachable`);
  hidden.push(model.token);
  const engine = openEngine(run, picked);
  sofar.engine = engine;
  // Only an engine that reopens sessions is asked its version: it decides whether this release can read the session.
  const capabilities = capabilitiesOfPicked(picked);
  const version = offer.kind === "work" && capabilities.nativeResume ? (await engine.probe()).version : undefined;
  const resumed = offer.resume ? await goOn(run, offer.resume, picked, version, copy) : undefined;
  /** What the attempt had used before this run of it. */
  const usedBefore = offer.resume?.from === attemptId ? offer.resume.usage : undefined;
  if (offer.kind === "work") {
    sofar.save = new SavePoints({
      attemptId, fence, client, copy, stateDir: join(attemptDir, "state"), outDir: join(attemptDir, "out"), engine: picked.id, engineVersion: version,
      used: usedBefore, secrets: () => hidden, emit: run.emit, flush, signal: run.signal, everyMs: cfg.savepointEveryMs,
    });
  }
  const { save } = sofar;
  const setupNotes = await runSetups(run, engine, picked);

  run.emit({ kind: "status", phase: "engine", detail: `${picked.id} runs agent ${offer.agent.name}` });
  // An agent with many tools is shown those its task asks for, and finds the others (tools/discovery.ts).
  const offered = offeredTools(offer);
  const discovery = discover(offered, offer.agent.toolDiscovery, offer.task, offer.agent.native);
  if (discovery) say(run, `${discovery.shown.length} tools presented of ${offered.length}: the model finds the others with tools_find`, { tools: { presented: discovery.shown.length, of: offered.length } });
  const pictures = await placePictures(run, paths, engine, picked.route, capabilities.images);
  const spec = specOf(run, picked, { paths, given, instructions, model, resumed, setupNotes, discovery, pictures }, copy);
  run.setting.throwIfAborted();
  // What this run changes in a project from here on is its own: the Governor verifies a project the task's work changed.
  if (offer.kind === "work") await copy?.begin(run.setting);
  // A slice of the work is judged by what it left other than it found it, and by the calls that succeeded in it.
  const found = await save?.fingerprint();
  const changed = async (): Promise<boolean> => (await save?.fingerprint()) !== found;
  const session = await runEngine({
    engine, spec, emit: counted, draft: writing, signal: run.signal,
    executeTool: (tool, input, signal, engineCallId) => {
      const call = (name: string, asked: JsonValue): Promise<string> => tools.call(name, asked, signal, engineCallId);
      return discovery ? discovery.execute(tool, input, call) : call(tool, input);
    },
    yields: run.yields, steering: run.steering, seal: async () => { await save?.seal(); }, unfinished: () => tools.waitingForPerson || tools.subtasks || tools.parked !== undefined,
    ...(save ? { slice: { progressed: async () => succeeded() > 0 || await changed() } } : {}),
    onSession: (file, compacted) => save?.session(file, compacted), onTurn: (used) => save?.turn(used),
    // A reopened session was told what the attempt had used; a new session of the same attempt is told it here, so that its total stands.
    ...(usedBefore && !spec.resume ? { usedBefore } : {}),
  }, answerFormat(offer));
  sofar.session = session;
  return endOf(run, session, tools, changed);
}
