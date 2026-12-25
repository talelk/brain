import { SET_UP_AGENT, type AttemptContext, type AttemptKind, type ContextOmission, type ContextPart, type CutText, type JobOffer, type JsonValue } from "@brain/contracts";

/**
 * The context of an attempt (docs/model.md, "What an agent is given"): from everything the record holds for its task, what this attempt is
 * given, what is cut and why. A pure function: `offer.ts` reads the record and stores what is cut. What a goal requires (its words, what
 * done means, the findings, the answers and what people said) is never cut.
 */

/** What the results of the tasks a task waits for share, and the least each of them is given. */
export const RESULTS_CHARS = 48_000;
export const RESULT_LEAST = 4_000;
/** What a round that corrects is given of the answer before. */
const PREVIOUS_CHARS = 48_000;
/** The entries of memory that best match a task's words, given with it. */
export const MEMORY_HITS = 3;
/** The newest notes of agents an attempt is given; every note of a person and of Brain is given. */
export const AGENT_NOTES = 20;
/** Of a result under check: its text, and for a goal check what all of them share and the least of one. */
const REVIEWED_CHARS = 12_000;
const GOAL_REVIEW_CHARS = 60_000;
const GOAL_REVIEW_LEAST = 1_500;
/** The calls of a result under check that are listed, and what each input and answer may weigh. */
export const REVIEWED_CALLS = 60;
export const CALL_CHARS = 2_000;
/** What arrived with a wait. */
const PAYLOAD_CHARS = 4_000;
/** The words and the result of a task, as a planner that changes the plan reads them. */
const REPLAN_CHARS = 2_000;

type Context = JobOffer["context"];
type Note = Context["notes"][number];
type Reviewed = NonNullable<Context["review"]>[number];
type Catalog = Context["catalog"];

/** What the record holds for the attempt, whole. */
export interface Gathered {
  readonly kind: AttemptKind;
  readonly agent: string;
  /** The agent's workspace tools. */
  readonly tools: readonly string[];
  /** Whether the agent reads files, and so can be given what is cut as files. */
  readonly readsFiles: boolean;
  readonly goalCheck: boolean;
  readonly task: { readonly title: string; readonly goal: string };
  readonly findings: readonly string[];
  /** The notes of the board, directions apart, oldest first: all of Brain's, and every agent's. */
  readonly notes: ReadonlyArray<Note & { readonly byAgent: boolean }>;
  /** How many agent notes the record holds beyond those listed here, their size, and how they are read for the file that holds them whole. */
  readonly earlierNotes: { readonly count: number; readonly chars: number; readonly read?: () => ReadonlyArray<Pick<Note, "author" | "text">> };
  readonly rest: Omit<Context, "notes" | "catalog" | "referenced">;
  readonly catalog: Catalog;
}

/** A file an attempt is given beside its task: something cut, whole. Its name is under `.workspace/context/`. */
interface ContextFile { readonly name: string; readonly text: string }
export interface Assembly { readonly context: Omit<Context, "referenced">; readonly files: readonly ContextFile[]; readonly record: AttemptContext }

/** Which of the workspace an attempt reads about: whoever plans or sets up reads all of it, whoever adds sub-tasks the agents, others nothing (their own tools come with their forms). */
function catalogNeed(kind: AttemptKind, agent: string, tools: readonly string[]): "all" | "agents" | "none" {
  if (kind === "plan" || agent === "planner" || agent === SET_UP_AGENT) return "all";
  return kind === "work" && tools.includes("task.create") ? "agents" : "none";
}

/** How `total` characters are shared among texts: the short ones are whole, the rest share what they leave, none gets less than `least`. */
export function shares(lengths: readonly number[], total: number, least: number): number[] {
  const order = lengths.map((length, at) => ({ length, at })).sort((a, b) => a.length - b.length || a.at - b.at);
  const given = lengths.map(() => 0);
  let remaining = total;
  order.forEach(({ length, at }, index) => {
    const share = Math.min(length, Math.max(least, Math.floor(remaining / (order.length - index))));
    given[at] = share;
    remaining -= share;
  });
  return given;
}

const textOf = (value: JsonValue): string => (typeof value === "string" ? value : JSON.stringify(value) ?? "null");
const sizeOf = (value: unknown): number => (value === undefined ? 0 : typeof value === "string" ? value.length : JSON.stringify(value).length);
/** A file name for an id or a title the record holds: letters, digits, dashes, underscores and dots, never a path. */
const fileName = (id: string): string => id.replace(/[^A-Za-z0-9._-]/gu, "_").replace(/^\.+/u, "").slice(0, 80) || "text";
const catalogSize = (entries: Catalog["agents"]): number => entries.reduce((sum, entry) => sum + entry.name.length + entry.description.length + (entry.tools?.join(", ").length ?? 0), 0);

export function assembleContext(gathered: Gathered): Assembly {
  const { readsFiles, rest } = gathered;
  const files: ContextFile[] = [];
  const omitted: ContextOmission[] = [];
  /** Keeps `whole` as a file for an agent that reads files; the name it can be read at, or nothing. */
  const keep = (name: string, whole: () => string): string | undefined => {
    if (!readsFiles) return undefined;
    files.push({ name, text: whole() });
    return name;
  };
  const cut = (chars: number, file: string | undefined): CutText => ({ chars, ...(file === undefined ? {} : { file }) });
  /** Notes what was left out of a part: how many pieces and characters, and the file or folder that holds them. */
  const left = (part: ContextPart, why: ContextOmission["why"], count: number, chars: number, file?: string): void => {
    if (count > 0) omitted.push({ part, why, count, chars, ...(file === undefined ? {} : { file }) });
  };

  const given = shares(rest.results.map((entry) => entry.result.length), RESULTS_CHARS, RESULT_LEAST);
  let resultsCut = 0;
  let resultsLeft = 0;
  const results = rest.results.map((entry, at) => {
    const room = given[at] as number;
    if (entry.result.length <= room) return entry;
    resultsCut += 1;
    resultsLeft += entry.result.length - room;
    return { ...entry, result: entry.result.slice(0, room), cut: cut(entry.result.length, keep(`results/${fileName(entry.taskId)}.md`, () => `# ${entry.title}\n\n${entry.result}\n`)) };
  });
  left("results", "shared", resultsCut, resultsLeft, readsFiles ? "results/" : undefined);

  const before = rest.previous?.result ?? "";
  const previous = before.length <= PREVIOUS_CHARS ? rest.previous : { result: before.slice(0, PREVIOUS_CHARS), cut: cut(before.length, keep("previous.md", () => before)) };
  if (previous?.cut) left("previous", "long", 1, before.length - PREVIOUS_CHARS, previous.cut.file);

  const byAgents = gathered.notes.filter((note) => note.byAgent);
  const older = new Set<Note>(byAgents.slice(0, Math.max(0, byAgents.length - AGENT_NOTES)));
  const olderCount = older.size + gathered.earlierNotes.count;
  const olderChars = [...older].reduce((sum, note) => sum + note.text.length, 0) + gathered.earlierNotes.chars;
  const olderFile = older.size === 0 ? undefined : keep("notes.md", () => `# Earlier notes of agents, oldest first\n\n${[...(gathered.earlierNotes.read?.() ?? []), ...older].map((note) => `- ${note.author}: ${note.text}`).join("\n")}\n`);
  const notes = gathered.notes.filter((note) => !older.has(note)).map(({ author, text, at }) => ({ author, text, at }));
  left("notes", "older", olderCount, olderChars, olderFile);

  let reviewedCut = 0;
  let reviewedLeft = 0;
  const room = gathered.goalCheck ? Math.max(GOAL_REVIEW_LEAST, Math.floor(GOAL_REVIEW_CHARS / Math.max(1, rest.review?.length ?? 1))) : REVIEWED_CHARS;
  const review = rest.review?.map((entry): Reviewed => {
    let lost = Math.max(0, entry.result.length - room);
    const callsLeft = Math.max(0, entry.toolCalls.length - REVIEWED_CALLS);
    lost += entry.toolCalls.slice(REVIEWED_CALLS).reduce((sum, call) => sum + sizeOf(call.input) + sizeOf(call.output), 0);
    const clipped = (value: JsonValue): JsonValue => {
      const text = textOf(value);
      if (text.length <= CALL_CHARS) return value;
      lost += text.length - CALL_CHARS;
      return `${text.slice(0, CALL_CHARS)}\n[cut: ${text.length} characters in all]`;
    };
    const toolCalls = entry.toolCalls.slice(0, REVIEWED_CALLS).map((call) => ({ ...call, input: clipped(call.input), output: clipped(call.output) }));
    if (lost === 0 && callsLeft === 0) return entry;
    reviewedCut += 1;
    reviewedLeft += lost;
    const file = keep(`review/${fileName(entry.attemptId)}.md`, () => `# Result of ${entry.agent} (${entry.attemptId})\n\n${entry.result}\n\n# Recorded tool calls\n\n${entry.toolCalls.map((call, index) => `${index + 1}. ${call.tool} (${call.effect}, ${call.outcome})\n   input: ${textOf(call.input)}\n   output: ${textOf(call.output)}`).join("\n")}\n`);
    return { ...entry, result: entry.result.slice(0, room), toolCalls, cut: cut(entry.result.length, file), ...(callsLeft > 0 ? { callsLeft } : {}) };
  });
  left("review", "long", reviewedCut, reviewedLeft, readsFiles && reviewedCut > 0 ? "review/" : undefined);

  let waitsCut = 0;
  let waitsLeft = 0;
  const waits = rest.waits?.map((wait, at) => {
    if (wait.payload === undefined || wait.payload.length <= PAYLOAD_CHARS) return wait;
    const whole = wait.payload;
    waitsCut += 1;
    waitsLeft += whole.length - PAYLOAD_CHARS;
    return { ...wait, payload: whole.slice(0, PAYLOAD_CHARS), cut: cut(whole.length, keep(`waits/${at + 1}.txt`, () => whole)) };
  });
  left("waits", "long", waitsCut, waitsLeft, readsFiles && waitsCut > 0 ? "waits/" : undefined);

  let plannedCut = 0;
  let plannedLeft = 0;
  const replan = rest.replan && { ...rest.replan, tasks: rest.replan.tasks.map((task) => {
    const lost = Math.max(0, task.goal.length - REPLAN_CHARS) + Math.max(0, (task.result?.length ?? 0) - REPLAN_CHARS);
    if (lost === 0) return task;
    plannedCut += 1;
    plannedLeft += lost;
    const file = keep(`plan/${fileName(task.id)}.md`, () => `# ${task.title}\n\n${task.goal}\n${task.result === undefined ? "" : `\n## Result\n\n${task.result}\n`}`);
    // Each text that was cut says so where it ends, so a planner knows which of them it has not read whole.
    const short = (text: string): string => (text.length > REPLAN_CHARS ? `${text.slice(0, REPLAN_CHARS)} [cut]` : text);
    return { ...task, goal: short(task.goal), ...(task.result === undefined ? {} : { result: short(task.result) }), cut: cut(task.goal.length + (task.result?.length ?? 0), file) };
  }) };
  left("replan", "long", plannedCut, plannedLeft, readsFiles && plannedCut > 0 ? "plan/" : undefined);

  const need = catalogNeed(gathered.kind, gathered.agent, gathered.tools);
  const catalog: Catalog = need === "all" ? gathered.catalog : { agents: need === "agents" ? gathered.catalog.agents : [], tools: [], plays: [] };
  for (const part of ["agents", "tools", "plays"] as const) {
    if (catalog[part].length === 0) left(part, "not-needed", gathered.catalog[part].length, catalogSize(gathered.catalog[part]));
  }

  const context: Omit<Context, "referenced"> = {
    ...rest, results, notes, catalog, ...(previous ? { previous } : {}),
    ...(olderCount > 0 ? { olderNotes: { count: olderCount, ...(olderFile === undefined ? {} : { file: olderFile }) } } : {}),
    ...(review ? { review } : {}), ...(waits ? { waits } : {}), ...(replan ? { replan } : {}),
  };
  const parts: AttemptContext["parts"][number][] = [];
  const part = (name: ContextPart, chars: number, count?: number): void => { if (chars > 0) parts.push({ part: name, chars, ...(count === undefined ? {} : { count }) }); };
  part("goal", gathered.task.title.length + gathered.task.goal.length);
  if (context.outcome) part("outcome", [...context.outcome.acceptance.map((one) => one.text), ...context.outcome.constraints, ...context.outcome.deliverables].join("").length, context.outcome.acceptance.length + context.outcome.constraints.length + context.outcome.deliverables.length);
  part("person", context.person === undefined ? 0 : context.person.name.length + context.person.about.length);
  part("directions", context.directions.reduce((sum, one) => sum + one.text.length, 0), context.directions.length);
  part("documents", (context.documents ?? []).reduce((sum, one) => sum + one.name.length + 64, 0), context.documents?.length ?? 0);
  part("findings", gathered.findings.join("").length, gathered.findings.length);
  part("previous", previous?.result.length ?? 0);
  part("results", results.reduce((sum, one) => sum + one.result.length, 0), results.length);
  part("memory", (context.memory ?? []).reduce((sum, one) => sum + one.title.length + one.text.length, 0), context.memory?.length ?? 0);
  part("notes", notes.reduce((sum, one) => sum + one.text.length, 0), notes.length);
  part("answers", context.answers.reduce((sum, one) => sum + one.question.length + one.answer.length, 0), context.answers.length);
  part("waits", (waits ?? []).reduce((sum, one) => sum + one.why.length + (one.payload?.length ?? 0), 0), waits?.length ?? 0);
  if (context.handoff) part("handoff", context.handoff.text.length);
  if (replan) part("replan", replan.tasks.reduce((sum, one) => sum + one.goal.length + (one.result?.length ?? 0), 0), replan.tasks.length);
  if (context.verification) part("verification", sizeOf(context.verification), context.verification.length);
  if (review) part("review", review.reduce((sum, one) => sum + one.result.length + sizeOf(one.toolCalls), 0), review.length);
  for (const name of ["agents", "tools", "plays"] as const) part(name, catalogSize(catalog[name]), catalog[name].length);
  return { context, files, record: { chars: parts.reduce((sum, one) => sum + one.chars, 0), parts, omitted } };
}
