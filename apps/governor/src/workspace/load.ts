import {
  AgentFile, BRAIN_TOOLS, BrainFile, DISCOVERY_NAMES, effectOf, fieldSchema, isIndexedDocument, MAX_INDEXED_BYTES, MemoryTranslation, isReserved, readConcept, PACK_MANIFEST, packContents, packPath, readPackManifest, parseRef, parseWhen, PLATFORM_PACK, PlayFile, splitPackRef, secretName, sha256Digest, splitTitle, templateRefs, ToolFile,
  EVALUATION_TYPE, type Digest, type EvaluationFile, type JsonSchema, type JsonValue, type Language, type PackPin, type Problem, type Ref, type SnapshotManifest, type StepSpec, type VerifySpec } from "@brain/contracts";
import { parse as parseToml } from "smol-toml";
import type { z } from "zod";
import { UNREAD } from "./git";
import { classifyPath, packDigest, readPack, readRelease, type Files } from "./files";
import { readSkill } from "./skill";
import { schemaProblem, schemaUnreadable } from "@brain/contracts/validate";
import { factsOf, readCase } from "../evaluation/case";
import { playStarter, startRefusal, STARTERS } from "../tasks/starters";

/**
 * A workspace folder and its packs, read into a snapshot (docs/architecture.md section 2). Pure apart from reading the packs directory:
 * the same files give the same manifest, and every problem is reported with the file it is in.
 */
interface LoadedFile {
  readonly bytes: Uint8Array;
  /** `workspace`, or the pack that supplies the file. */
  readonly source: string;
  /** For a workspace file: the pack whose file of the same path it replaces. */
  readonly replaces?: string;
}
export interface Loaded {
  /** Present exactly when there are no problems. */
  readonly manifest: SnapshotManifest | undefined;
  readonly problems: readonly Problem[];
  /** The folder as agents see it: every pack file, then every workspace file over them. */
  readonly files: ReadonlyMap<string, LoadedFile>;
  /** The bytes the manifest names by digest: prompts, tool files and memory entries. */
  readonly blobs: ReadonlyMap<Digest, Uint8Array>;
}

/** What Brain's MCP client needs on a runner, when the tool names nothing itself. */
const MCP_NEEDS = ["bash", "python3", "curl"] as const;
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
/** TOML dates become the text they were written as, so a schema sees `2027-01-31`. */
function plain(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, plain(inner)]));
  return value;
}
function readToml<S extends z.ZodType>(schema: S, bytes: Uint8Array, path: string, problems: Problem[]): z.output<S> | undefined {
  let raw: unknown;
  try {
    raw = plain(parseToml(text(bytes)));
  } catch (e) {
    const line = (e as { line?: unknown }).line;
    problems.push({ path, message: `not valid TOML${typeof line === "number" ? ` at line ${line}` : ""}: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}` });
    return undefined;
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) problems.push({ path, message: issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message });
  return undefined;
}

/** The packs in use, required packs first, each once. */
function resolvePacks(refs: readonly string[], packsDir: string, releasedDir: string | undefined, problems: Problem[], held: ReadonlyMap<string, Files> | undefined): { order: Array<{ name: string; files: Files; below: ReadonlySet<string> }>; pins: Record<string, number>; closure: Record<string, PackPin> } {
  const pins: Record<string, number> = {};
  const names: string[] = [];
  for (const ref of refs) {
    const { name, pin } = splitPackRef(ref);
    if (names.includes(name)) problems.push({ path: "brain.toml", message: `pack "${name}" is listed twice` });
    else names.push(name);
    if (pin > 0) pins[name] = pin;
  }
  /*
   * A release names the releases of the packs it requires. The workspace's own pin of a pack wins; otherwise the newest release any pack in use
   * names. The pins of the packs in use are found first (a newer release of a required pack may require others), then the packs are read.
   */
  const requiredPins = (): Record<string, number> => {
    const found: Record<string, number> = { ...pins };
    for (let changed = true; changed;) {
      changed = false;
      const seen = new Set<string>();
      const look = (name: string): void => {
        if (seen.has(name)) return;
        seen.add(name);
        const manifest = (held?.get(name) ?? readPack(packsDir, name, found[name] ?? 0, releasedDir))?.get(PACK_MANIFEST);
        const pack = manifest ? readPackManifest(text(manifest)).pack : undefined;
        for (const required of pack?.requires ?? []) {
          const { name: needed, pin } = splitPackRef(required);
          if (pins[needed] === undefined && pin > (found[needed] ?? 0)) { found[needed] = pin; changed = true; }
          look(needed);
        }
      };
      names.forEach(look);
    }
    return found;
  };
  const inUse = requiredPins();
  /** Every pack in use with what it requires, directly or through another. */
  const below = new Map<string, Set<string>>();
  const order: Array<{ name: string; files: Files; below: ReadonlySet<string> }> = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (name: string, namedIn: string): void => {
    if (state.get(name) === "done") return;
    if (state.get(name) === "visiting") {
      problems.push({ path: namedIn, message: `pack "${name}" requires itself through the packs it requires` });
      return;
    }
    const pin = inUse[name] ?? 0;
    const files = held?.get(name) ?? readPack(packsDir, name, pin, releasedDir);
    const manifest = files?.get(PACK_MANIFEST);
    if (!files || !manifest) {
      const damaged = pin > 0 && releasedDir !== undefined && (readRelease(releasedDir, name, pin) as { problem?: string }).problem === "damaged";
      problems.push({ path: namedIn, message: damaged ? `the files of "${name}@${pin}" are not those it was released with (release.digest), so it is not used` : pin > 0 ? `pack "${name}@${pin}" is not a release of this Brain` : `pack "${name}" does not exist` });
      return;
    }
    state.set(name, "visiting");
    const path = `packs/${name}/${PACK_MANIFEST}`;
    const { pack, problems: wrong } = readPackManifest(text(manifest));
    for (const message of wrong) problems.push({ path, message });
    if (pack && pack.name !== name) problems.push({ path, message: `name is "${pack.name}" but the pack folder is "${name}"` });
    const needs = (pack?.requires ?? []).map((required) => splitPackRef(required).name);
    for (const required of needs) visit(required, path);
    below.set(name, new Set(needs.flatMap((required) => [required, ...(below.get(required) ?? [])])));
    state.set(name, "done");
    order.push({ name, files, below: below.get(name) as Set<string> });
  };
  for (const name of names) visit(name, "brain.toml");
  return {
    order,
    pins: Object.fromEntries(Object.entries(inUse).filter(([name]) => state.has(name))),
    closure: Object.fromEntries(order.map((pack) => [pack.name, { pin: inUse[pack.name] ?? 0, digest: packDigest(pack.files) }])),
  };
}

/** What of a workspace a Play's steps may name. */
interface Named { readonly agents: ReadonlySet<string>; readonly tools: SnapshotManifest["tools"]; readonly projects: ReadonlySet<string>; readonly starters?: SnapshotManifest["agents"] }

/** What is wrong with a step's `verify` entry that names a tool: it must be a `read` tool a runner runs, given the inputs it takes. */
function toolProblem(entry: VerifySpec, tools: Named["tools"]): string | undefined {
  const tool = tools[entry.tool as string];
  if (!tool) return `tool "${entry.tool}" does not exist`;
  if (tool.effect !== "read" || tool.runs === "brain") return `"${entry.tool}" cannot verify: only a read tool that a runner runs can`;
  const schema = tool.input_schema as { properties?: Readonly<Record<string, unknown>>; required?: readonly string[] };
  const given = Object.keys(entry.with ?? {});
  const unknown = given.find((name) => schema.properties && !(name in schema.properties));
  if (unknown !== undefined) return `"${entry.tool}" takes no input "${unknown}"`;
  const absent = (schema.required ?? []).find((name) => !given.includes(name));
  return absent === undefined ? undefined : `"${entry.tool}" needs the input "${absent}": give it in with`;
}

/** What is wrong with one Play: its steps, the agents, tools and projects they name and the values their templates refer to. */
function playProblems(name: string, play: PlayFile, named: Named): string[] {
  const { agents } = named;
  const found: string[] = [];
  const inputNames = new Set(Object.keys(play.inputs));
  // A webhook delivery arrives as the input `delivery`.
  if (play.trigger?.webhook) inputNames.add("delivery");
  for (const reserved of ["steps", "item"]) if (inputNames.has(reserved)) found.push(`an input cannot be named "${reserved}"`);
  const earlier = new Map<string, StepSpec>();
  /** Every step a step waits for, directly or through another. */
  const waitsFor = (step: StepSpec): Set<string> => {
    const all = new Set<string>();
    const walk = (ids: readonly string[]): void => {
      for (const id of ids) {
        if (all.has(id)) continue;
        all.add(id);
        walk(earlier.get(id)?.after ?? []);
      }
    };
    walk(step.after);
    return all;
  };
  for (const step of play.step) {
    const at = `step "${step.id}"`;
    const say = (message: string): void => void found.push(`${at}: ${message}`);
    if (earlier.has(step.id)) say("another step has the same id");
    const candidates = Array.isArray(step.candidates) ? step.candidates : [];
    const doers = [...(step.agent ? [step.agent] : []), ...candidates];
    if (doers.length === 0) say("needs an agent, or candidates as a list of agents");
    for (const agent of new Set([...doers, ...(step.review_by ? [step.review_by] : []), ...(step.judge && step.judge !== "person" ? [step.judge] : [])])) {
      if (!agents.has(agent)) say(`agent "${agent}" does not exist`);
    }
    for (const id of step.after) if (!earlier.has(id)) say(`after names "${id}", which is not an earlier step`);
    if (step.review_by && doers.includes(step.review_by)) say(`review_by must differ from the agent that does the step ("${step.review_by}")`);
    if (step.judge && doers.includes(step.judge)) say(`judge must differ from the agents that attempt the step ("${step.judge}")`);
    // Who may start an agent is answered here, at the file, and not when a goal reaches the step.
    for (const agent of doers) {
      const refused = named.starters === undefined ? undefined : startRefusal(named.starters, agent, playStarter(name));
      if (refused !== undefined) say(refused);
    }
    if (step.sample !== undefined && (step.approve || step.candidates !== undefined || step.judge !== undefined)) say("sample is not for a step with approve, candidates or judge: a person or a judge decides there");
    if (step.candidates !== undefined && !step.judge) say("candidates needs a judge: an agent, or \"person\"");
    if (step.judge && step.candidates === undefined) say("judge is only for a step with candidates");

    const reachable = waitsFor(step);
    /** What an earlier step declares of a field it is read by; a step with no `outputs` declares nothing, and anything may be read. */
    const declared = (id: string, field: string) => earlier.get(id)?.outputs?.[field];
    const undeclared = (id: string, field: string): boolean => earlier.get(id)?.outputs !== undefined && declared(id, field) === undefined;
    if (step.outputs !== undefined && step.for_each !== undefined) say("outputs is not for a step with for_each: its result is the list of its copies");
    const checkRef = (ref: Ref | undefined, shown: string): void => {
      if (!ref) say(`${shown} is not a value: use an input name, steps.<id>.result or item`);
      else if (ref.kind === "item" && !step.for_each) say(`${shown} is only available in a step with for_each`);
      else if (ref.kind === "step" && !reachable.has(ref.step)) say(`${shown} reads step "${ref.step}", which this step does not wait for (list it in after)`);
      else if (ref.kind === "step" && ref.path.length > 0 && undeclared(ref.step, ref.path[0] as string)) say(`${shown} reads the field "${ref.path[0]}", which step "${ref.step}" does not declare in its outputs`);
      else if (ref.kind === "input" && !inputNames.has(ref.name)) say(`${shown} is not an input of this Play`);
      else if (ref.kind === "input" && ref.path.length > 0 && ref.name !== "delivery" && play.inputs[ref.name]?.type !== "object") say(`${shown} reads a field of input "${ref.name}", which is not of type object`);
    };
    for (const { raw, ref } of templateRefs(step.goal ?? "")) checkRef(ref, raw);
    for (const entry of step.verify ?? []) {
      if (entry.project !== undefined && !named.projects.has(entry.project)) say(`verify names the project "${entry.project}", which this workspace does not have`);
      const wrong = entry.tool === undefined ? undefined : toolProblem(entry, named.tools);
      if (wrong !== undefined) say(`verify: ${wrong}`);
      // A file and a tool's input may take the Play's values, of this step's own results too; a command never does.
      for (const text of [entry.file, ...textsOf(entry.with ?? {})]) for (const { raw, ref } of templateRefs(text ?? "")) checkRef(ref, raw);
    }
    if (step.when !== undefined) {
      const when = parseWhen(step.when);
      if (!when) say("when must be one comparison, such as steps.<id>.result.<field> == \"value\"");
      else {
        checkRef(when.ref, `when (${step.when})`);
        const field = when.ref.kind === "step" && when.ref.path.length === 1 ? declared(when.ref.step, when.ref.path[0] as string) : undefined;
        const type = field?.type === "integer" ? "number" : field?.type;
        if (type !== undefined && type !== typeof when.value) say(`when (${step.when}) compares a ${field?.type} with a ${typeof when.value}`);
        else if (field?.enum && !field.enum.includes(when.value)) say(`when (${step.when}) compares with a value the field never has`);
      }
    }
    if (step.for_each !== undefined) {
      const ref = parseRef(step.for_each);
      if (ref?.kind !== "step") say("for_each must name a list in an earlier result, written steps.<id>.result.<field>");
      else {
        checkRef(ref, `for_each (${step.for_each})`);
        const field = ref.path.length === 1 ? declared(ref.step, ref.path[0] as string) : undefined;
        if (field && field.type !== "array") say(`for_each (${step.for_each}) names a ${field.type}, not a list`);
      }
    }
    earlier.set(step.id, step);
  }
  const outcome = play.outcome;
  // What done means is known when the goal starts: only the Play's inputs can be filled into it.
  for (const text of outcome ? [...outcome.acceptance, ...outcome.constraints, ...outcome.deliverables] : []) {
    for (const { raw, ref } of templateRefs(text)) if (ref?.kind !== "input" || !inputNames.has(ref.name)) found.push(`outcome: ${raw} is not an input of this Play`);
  }
  return found;
}

/** What is wrong with what an evaluation case names: its Play and that Play's inputs, its agent and the tools and projects it verifies with. */
function caseProblems(file: EvaluationFile, named: Named, plays: SnapshotManifest["plays"]): string[] {
  const found: string[] = [];
  if (file.play !== undefined) {
    const play = plays[file.play];
    if (!play) found.push(`play "${file.play}" does not exist`);
    else {
      const problem = schemaProblem(fieldSchema(play.inputs, "inputs"), file.inputs as JsonValue);
      if (problem) found.push(problem);
    }
  }
  if (file.agent !== undefined && !named.agents.has(file.agent)) found.push(`agent "${file.agent}" does not exist`);
  for (const project of Object.keys(file.commits)) if (!named.projects.has(project)) found.push(`commits names the project "${project}", which this workspace does not have`);
  for (const entry of file.expect.verify) {
    if (entry.project !== undefined && !named.projects.has(entry.project)) found.push(`expect.verify names the project "${entry.project}", which this workspace does not have`);
    const wrong = entry.tool === undefined ? undefined : toolProblem(entry, named.tools);
    if (wrong !== undefined) found.push(`expect.verify: ${wrong}`);
  }
  return found;
}

/** Every string inside a tool's input. */
const textsOf = (value: unknown): string[] => (typeof value === "string" ? [value] : value !== null && typeof value === "object" ? Object.values(value).flatMap(textsOf) : []);

/** What two schemas of inputs must share to be the same inputs: each name, its type and whether it is required. */
const shapeOf = (schema: JsonSchema): string => {
  const { properties = {}, required = [] } = schema as { properties?: Record<string, { type?: unknown }>; required?: string[] };
  return JSON.stringify(Object.keys(properties).sort().map((name) => [name, properties[name]?.type, required.includes(name)]));
};

/** `held`: packs read from these files instead of from disk, as a pack is tested before it is released. */
export function loadWorkspace(workspace: Files, packsDir: string, releasedDir?: string, held?: ReadonlyMap<string, Files>): Loaded {
  const problems: Problem[] = [];
  const files = new Map<string, LoadedFile>();
  const blobs = new Map<Digest, Uint8Array>();
  const done = (manifest?: SnapshotManifest): Loaded => ({ manifest: problems.length === 0 ? manifest : undefined, problems, files, blobs });
  const blob = (bytes: Uint8Array): { digest: Digest; bytes: number } => {
    const digest = sha256Digest(bytes);
    blobs.set(digest, bytes);
    return { digest, bytes: bytes.length };
  };

  const brainBytes = workspace.get("brain.toml");
  if (!brainBytes) problems.push({ path: "brain.toml", message: "the workspace has no brain.toml" });
  const brain = brainBytes ? readToml(BrainFile, brainBytes, "brain.toml", problems) : undefined;

  const { order: packs, pins, closure } = resolvePacks(brain?.packs ?? [], packsDir, releasedDir, problems, held);
  for (const pack of packs) {
    const held = packContents(pack.files);
    for (const { path, message } of held.misplaced) problems.push({ path: `packs/${pack.name}/${path}`, message });
    for (const [path, bytes] of held.files) {
      // A pack's file replaces that of a pack it requires; of two packs neither of which requires the other, none could be said to win.
      const other = files.get(path)?.source;
      if (other !== undefined && !pack.below.has(other)) problems.push({ path: "brain.toml", message: `the packs ${other} and ${pack.name} both have the file ${path}, and neither requires the other: a workspace cannot use both` });
      files.set(path, { bytes, source: pack.name });
    }
  }
  for (const [path, bytes] of workspace) {
    const replaced = files.get(path)?.source;
    files.set(path, { bytes, source: "workspace", ...(replaced ? { replaces: replaced } : {}) });
  }
  if (!brain) return done();
  /** The path a person finds the file at. */
  const shown = (path: string): string => {
    const source = files.get(path)?.source ?? "workspace";
    return source === "workspace" ? path : `packs/${source}/${packPath(path)}`;
  };

  const agentNames = new Set<string>();
  const toolFiles = new Map<string, string[]>();
  const skillFiles = new Map<string, string[]>();
  const playNames: string[] = [];
  const memoryNames: string[] = [];
  const memoryTranslations: Array<{ name: string; lang: Language; path: string }> = [];
  for (const path of [...files.keys()].sort()) {
    const kind = classifyPath(path);
    if (kind?.kind === "agent") agentNames.add(kind.name);
    else if (kind?.kind === "tool") toolFiles.set(kind.name, [...(toolFiles.get(kind.name) ?? []), kind.file]);
    else if (kind?.kind === "skill") skillFiles.set(kind.name, [...(skillFiles.get(kind.name) ?? []), kind.file]);
    else if (kind?.kind === "play") playNames.push(kind.name);
    else if (kind?.kind === "memory" && !kind.lang) memoryNames.push(kind.name);
    else if (kind?.kind === "memory" && kind.lang) memoryTranslations.push({ name: kind.name, lang: kind.lang, path });
  }

  const duplicate = (names: readonly string[]): string | undefined => names.find((name, index) => names.indexOf(name) !== index);
  const twiceModel = duplicate(brain.model.map((model) => model.name));
  if (twiceModel) problems.push({ path: "brain.toml", message: `two models are named "${twiceModel}"` });
  const twiceProject = duplicate(brain.project.map((project) => project.name));
  if (twiceProject) problems.push({ path: "brain.toml", message: `two projects are named "${twiceProject}"` });

  const tools: Record<string, SnapshotManifest["tools"][string]> = {};
  for (const [name, beside] of toolFiles) {
    const path = `tools/${name}/tool.toml`;
    const file = files.get(path);
    if (!file) {
      problems.push({ path: shown(`tools/${name}/${beside[0]}`), message: `tool "${name}" has no tool.toml` });
      continue;
    }
    const tool = readToml(ToolFile, file.bytes, shown(path), problems);
    if (!tool) continue;
    // A tool that changes something outside the task keeps that effect whatever its file says: raised, never refused, so that no folder is left on an older, freer snapshot.
    tool.effect = effectOf(name, tool.effect);
    if (DISCOVERY_NAMES.includes(name)) problems.push({ path: shown(path), message: `${name} is taken: a session of an agent with many tools finds and calls them through tools_find and tools_call` });
    const others = beside.filter((entry) => entry !== "tool.toml");
    const hasScript = others.includes("run.sh");
    /** A schema file of an MCP tool: a JSON Schema of an object, as the server gave it. */
    const schemaFile = (file: string, required: boolean): JsonSchema | undefined => {
      const at = shown(`tools/${name}/${file}`);
      const found = files.get(`tools/${name}/${file}`);
      if (!found) { if (required) problems.push({ path: shown(path), message: `an MCP tool needs ${file} beside it` }); return undefined; }
      let value: unknown;
      try { value = JSON.parse(text(found.bytes)); } catch { problems.push({ path: at, message: "not valid JSON" }); return undefined; }
      const why = value === null || typeof value !== "object" || (value as { type?: unknown }).type !== "object" ? 'the schema of an object, with "type": "object"' : schemaUnreadable(value as JsonSchema);
      if (why !== undefined) { problems.push({ path: at, message: `not a JSON Schema Brain can read: ${why}` }); return undefined; }
      return value as JsonSchema;
    };
    if (tool.mcp !== undefined) {
      if (hasScript) problems.push({ path: shown(path), message: "an MCP tool has no run.sh: Brain's own client calls the server" });
      const input = schemaFile("input.schema.json", true);
      const output = schemaFile("output.schema.json", false);
      tools[name] = {
        ...tool, needs: tool.needs.length > 0 ? tool.needs : [...MCP_NEEDS], source: file.source, input_schema: input ?? { type: "object" }, ...(output ? { output_schema: output } : {}),
        files: others.map((entry) => ({ path: entry, ...blob((files.get(`tools/${name}/${entry}`) as LoadedFile).bytes) })),
      };
      continue;
    }
    if (tool.runs === "brain") {
      if (!(BRAIN_TOOLS as readonly string[]).includes(name)) problems.push({ path: shown(path), message: `runs = "brain" is only for the tools Brain implements: ${BRAIN_TOOLS.join(", ")}` });
      if (hasScript) problems.push({ path: shown(path), message: "a tool Brain runs has no run.sh" });
    } else if (tool.host_command === undefined && !hasScript) problems.push({ path: shown(path), message: "the tool needs a run.sh beside it (or runs = \"brain\", or host_command)" });
    else if (tool.host_command !== undefined && hasScript) problems.push({ path: shown(path), message: "a host command tool has no run.sh" });
    tools[name] = {
      ...tool, source: file.source, input_schema: fieldSchema(tool.inputs, "inputs"), ...(tool.outputs ? { output_schema: fieldSchema(tool.outputs, "outputs") } : {}),
      files: others.map((entry) => ({ path: entry, ...blob((files.get(`tools/${name}/${entry}`) as LoadedFile).bytes) })),
    };
  }

  // What a tool names to settle or undo its calls is a tool of the folder: its check reads, and takes the same inputs.
  for (const [name, tool] of Object.entries(tools)) {
    const at = shown(`tools/${name}/tool.toml`);
    const add = (message: string): void => void problems.push({ path: at, message });
    if (tool.effect === "read" && (tool.idempotent !== undefined || tool.check !== undefined || tool.compensate !== undefined)) add("a read tool changes nothing, so it has no idempotent, check or compensate");
    if (tool.compensate !== undefined && (tool.compensate === name || !toolFiles.has(tool.compensate))) add(`compensate names another tool of the workspace: "${tool.compensate}" is not one`);
    if (tool.check === undefined) continue;
    const check = tools[tool.check];
    if (!check) { if (!toolFiles.has(tool.check)) add(`the check tool "${tool.check}" does not exist`); continue; }
    if (check.effect !== "read" || check.runs === "brain") add(`the check tool "${tool.check}" must be a read tool that a runner runs`);
    else if (shapeOf(check.input_schema) !== shapeOf(tool.input_schema)) add(`the check tool "${tool.check}" must take the same inputs: the same names, types and required ones`);
  }

  const modelNames = new Set(brain.model.map((model) => model.name));
  const agents: Record<string, SnapshotManifest["agents"][string]> = {};
  for (const name of agentNames) {
    const path = `agents/${name}/agent.toml`;
    const file = files.get(path);
    const prompt = files.get(`agents/${name}/prompt.md`);
    if (!file) problems.push({ path: shown(`agents/${name}/prompt.md`), message: `agent "${name}" has no agent.toml` });
    if (!prompt) problems.push({ path: shown(path), message: `agent "${name}" has no prompt.md` });
    else if (text(prompt.bytes).trim() === "") problems.push({ path: shown(`agents/${name}/prompt.md`), message: "the prompt is empty" });
    const agent = file ? readToml(AgentFile, file.bytes, shown(path), problems) : undefined;
    if (!agent || !file || !prompt) continue;
    for (const tool of agent.tools) if (!toolFiles.has(tool)) problems.push({ path: shown(path), message: `tool "${tool}" does not exist` });
    for (const model of [...(agent.model === undefined ? [] : [agent.model]), ...(agent.routing?.models ?? [])]) {
      if (!modelNames.has(model)) problems.push({ path: shown(path), message: `model "${model}" is not a [[model]] of brain.toml` });
    }
    agents[name] = { ...agent, source: file.source, ...(file.source !== "workspace" && prompt.source === "workspace" ? { overridden: true as const } : {}), prompt: blob(prompt.bytes) };
  }

  const plays: Record<string, SnapshotManifest["plays"][string]> = {};
  for (const name of playNames) {
    const path = `plays/${name}.toml`;
    const file = files.get(path) as LoadedFile;
    const play = readToml(PlayFile, file.bytes, shown(path), problems);
    if (!play) continue;
    for (const message of playProblems(name, play, { agents: agentNames, tools, projects: new Set(brain.project.map((project) => project.name)), starters: agents })) problems.push({ path: shown(path), message });
    plays[name] = { ...play, source: file.source };
  }

  // A starter that names nothing would refuse the agent's work for good.
  for (const [name, agent] of Object.entries(agents)) {
    if (STARTERS.includes(name)) problems.push({ path: shown(`agents/${name}/agent.toml`), message: `"${name}" is a starter's name (a person or Brain's own): an agent cannot be called that` });
    for (const starter of agent.started_by ?? []) {
      const unknown = starter.startsWith("play:") ? plays[starter.slice(5)] === undefined : !STARTERS.includes(starter) && !agentNames.has(starter);
      if (unknown) problems.push({ path: shown(`agents/${name}/agent.toml`), message: `started_by names "${starter}", which is no agent or Play of this workspace` });
    }
  }

  const skills: Record<string, NonNullable<SnapshotManifest["skills"]>[string]> = {};
  for (const [name, inside] of [...skillFiles].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const path = `skills/${name}/SKILL.md`;
    const file = files.get(path);
    if (!file) { problems.push({ path: shown(`skills/${name}/${inside[0]}`), message: `skill "${name}" has no SKILL.md` }); continue; }
    const read = readSkill(name, text(file.bytes));
    if ("problem" in read) { problems.push({ path: shown(path), message: read.problem }); continue; }
    skills[name] = { source: file.source, description: read.description, files: inside.sort().map((entry) => ({ path: entry, ...blob((files.get(`skills/${name}/${entry}`) as LoadedFile).bytes) })) };
  }
  for (const [name, agent] of Object.entries(agents)) {
    for (const skill of agent.skills ?? []) if (!skillFiles.has(skill)) problems.push({ path: shown(`agents/${name}/agent.toml`), message: `skill "${skill}" does not exist` });
    if ((agent.skills?.length ?? 0) > 0 && agent.native === "none") problems.push({ path: shown(`agents/${name}/agent.toml`), message: 'skills are files the agent reads: it needs native = "read" or "all"' });
  }

  const memory: Array<SnapshotManifest["memory"][number]> = [];
  const projectNames = new Set(brain.project.map((project) => project.name));
  for (const name of memoryNames) {
    const path = `memory/${name}.md`;
    const file = files.get(path) as LoadedFile;
    const read = readConcept(text(file.bytes));
    if ("problem" in read) { problems.push({ path: shown(path), message: `a memory entry starts with frontmatter that says its kind (a line ---, then type: <kind>, then a line ---): ${read.problem}` }); continue; }
    const title = read.title ?? name.replaceAll("-", " ");
    if (title.length > 200) problems.push({ path: shown(path), message: "a memory entry's title is at most 200 characters" });
    else if (read.facts.type !== EVALUATION_TYPE) memory.push({ name, title, titles: {}, concept: read.facts, source: file.source, ...blob(file.bytes) });
    else {
      // A case is a test: what it names must be there for it to be run.
      const held = readCase(text(file.bytes));
      const wrong = "problems" in held ? held.problems : caseProblems(held.file, { agents: agentNames, tools, projects: projectNames }, plays);
      for (const message of wrong) problems.push({ path: shown(path), message });
      if ("file" in held && wrong.length === 0) memory.push({ name, title, titles: {}, concept: read.facts, evaluation: factsOf(held.file), source: file.source, ...blob(file.bytes) });
    }
  }
  // A translation of an entry is read by people only: it is not indexed, and agents are not offered it.
  for (const { name, lang, path } of memoryTranslations) {
    const entry = memory.find((candidate) => candidate.name === name);
    const parsed = MemoryTranslation.safeParse(splitTitle(text((files.get(path) as LoadedFile).bytes)));
    if (!parsed.success) problems.push({ path: shown(path), message: "the translation of a memory entry starts with its title, written as a line `# Title`" });
    else if (!entry) problems.push({ path: shown(path), message: `translates the memory entry ${name}, which does not exist` });
    else (entry.titles as Partial<Record<Language, string>>)[lang] = parsed.data.title;
  }

  // The text documents agents can search; a file that is not valid text, or is too long, is a document that is only stored.
  const documents: Array<SnapshotManifest["documents"][number]> = [];
  for (const [path, file] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (file.source !== "workspace" || !isIndexedDocument(path) || file.bytes === UNREAD || file.bytes.length > MAX_INDEXED_BYTES) continue;
    let content: string;
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes); } catch { continue; }
    const base = path.split("/").at(-1) ?? path;
    // A Markdown document that is a concept (a bundle copied under docs/) is found with its facts; index.md and log.md never are one.
    const read = /\.(?:md|markdown)$/iu.test(path) && !isReserved(base.replace(/\.[^.]+$/u, "")) ? readConcept(content) : undefined;
    const concept = read && !("problem" in read) ? read : undefined;
    const title = concept?.title ?? (splitTitle(concept?.body ?? content).title || base);
    documents.push({ path, title, ...(concept ? { concept: concept.facts } : {}), ...blob(file.bytes) });
  }

  // The definition files as written, so that an agent that proposes a change of them starts from their text.
  const definitions = [...files].filter(([path]) => /^(?:brain\.toml|(?:agents\/[^/]+\/agent|tools\/[^/]+\/tool|plays\/[^/]+)\.toml)$/u.test(path)).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([path, file]) => ({ path, ...blob(file.bytes) }));

  if (brain.platform && brain.visibility === "public") problems.push({ path: "brain.toml", message: "a platform workspace is private: it holds what every workspace did, so it cannot also be public" });
  if (brain.platform === undefined && packs.some((pack) => pack.name === PLATFORM_PACK)) problems.push({ path: "brain.toml", message: `only a platform workspace (platform = "admin" or "read") may use the pack ${PLATFORM_PACK}` });
  if (brain.approvals["workspace.fix"]) problems.push({ path: "brain.toml", message: "a change of the workspace's own files is always decided by an admin: approvals cannot cover workspace.fix" });
  for (const tool of Object.keys(brain.approvals)) if (!toolFiles.has(tool)) problems.push({ path: "brain.toml", message: `approvals names tool "${tool}", which does not exist` });

  return done(JSON.parse(JSON.stringify({
    name: brain.name, description: brain.description, timezone: brain.timezone, visibility: brain.visibility, ...(brain.platform ? { platform: brain.platform } : {}), ...(brain.runner_domain ? { runner_domain: brain.runner_domain } : {}), ...(brain.data !== undefined && brain.data !== "internal" ? { data: brain.data } : {}), packs: packs.map((pack) => pack.name), ...(Object.keys(pins).length > 0 ? { pins } : {}), closure, limits: brain.limits, healing: brain.healing, learning: brain.learning, cleanup: brain.cleanup, retention: brain.retention, models: brain.model, projects: brain.project,
    github: brain.github ?? null, ...(brain.git ? { git: brain.git } : {}), teams: brain.teams ?? null, ...(brain.webhook ? { webhook: brain.webhook } : {}), ...(brain.telegram ? { telegram: true } : {}), approvals: brain.approvals, agents, tools, plays, ...(Object.keys(skills).length > 0 ? { skills } : {}), memory, definitions, documents,
  } satisfies SnapshotManifest)) as SnapshotManifest);
}

/** Every secret name the snapshot refers to. */
export function referencedSecrets(manifest: SnapshotManifest): string[] {
  const refs = [
    ...manifest.models.map((model) => model.key), ...manifest.projects.map((project) => project.credential),
    manifest.github?.credential, manifest.github?.webhook_secret, manifest.git?.credential, manifest.teams?.webhook, manifest.webhook?.secret,
  ].filter((ref): ref is string => ref !== undefined).map(secretName);
  return [...new Set([...refs, ...Object.values(manifest.tools).flatMap((tool) => tool.secrets)])].sort();
}
