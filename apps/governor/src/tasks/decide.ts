import { CRITERION_STATUSES, MAX_ATTEMPTS, MAX_SLICES, parseRef, PlannedOutcome, RETRY_DELAYS_MS, parseWhen, renderTemplate, isEmptyOutcome, outcomeOf, VERIFY_TAIL_CHARS, type Criterion, type CriterionStatus, type CriterionVerdict, type FailureCause, type JsonValue, type Outcome, type Ref, type TaskNeed, type TaskState, type VerificationRow, type VerifyItem } from "@brain/contracts";

/**
 * The decisions of orchestration (docs/architecture.md section 5) as pure functions over plain data: what a waiting task becomes, what
 * follows a work attempt, a check, a judgement and a person's answer, when a parent is done, and when a failed attempt is tried again.
 * `orchestrator.ts` reads the facts from the database and writes what these functions decide.
 */

// --- results and templates ---

/** The JSON object an agent's whole final answer is, a code fence around it removed. Undefined when the answer is not one. */
export function resultObject(text: string): { readonly [key: string]: JsonValue } | undefined {
  const trimmed = text.trim();
  const fenced = /^```[A-Za-z0-9_-]*\n([\s\S]*?)\n?```$/u.exec(trimmed);
  try {
    const value = JSON.parse(fenced?.[1] ?? trimmed) as JsonValue;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as { readonly [key: string]: JsonValue }) : undefined;
  } catch {
    return undefined;
  }
}

export const SKIPPED = "skipped";
interface StepResult { readonly result: string; readonly output?: JsonValue | null }
/** What a step's templates can read: the Play's inputs, the results of earlier steps by step id, and the item of a `for_each` copy. */
export interface Scope {
  readonly inputs: Readonly<Record<string, JsonValue>>;
  readonly steps: Readonly<Record<string, StepResult | undefined>>;
  readonly item?: JsonValue;
}

function dig(value: JsonValue | undefined, path: readonly string[]): JsonValue | undefined {
  let at = value;
  for (const key of path) {
    if (at === null || typeof at !== "object") return undefined;
    at = Array.isArray(at) ? at[Number(key)] : (at as { readonly [key: string]: JsonValue })[key];
  }
  return at;
}

/** The value a reference names, or undefined when it does not resolve (a missing field, a result that is not JSON, a skipped step). */
function resolveRef(ref: Ref, scope: Scope): JsonValue | undefined {
  if (ref.kind === "input") return dig(scope.inputs[ref.name], ref.path);
  if (ref.kind === "item") return dig(scope.item, ref.path);
  const step = scope.steps[ref.step];
  if (!step || step.result === SKIPPED) return undefined;
  if (ref.path.length === 0) return step.result;
  return dig(step.output !== undefined && step.output !== null ? step.output : resultObject(step.result), ref.path);
}

/** A step's goal with its placeholders filled in. With `keepSteps`, a reference to an earlier result stays as written, for a task that still waits. */
export function renderGoal(template: string, scope: Scope, keepSteps = false): string {
  return renderTemplate(template, (ref) => (keepSteps && ref.kind === "step" ? `{{steps.${[ref.step, "result", ...ref.path].join(".")}}}` : resolveRef(ref, scope)));
}

/** A tool's input with the values of a Play filled into its texts: a text that is one placeholder and nothing else becomes the value itself, of its own type. */
export function fillInput(value: JsonValue, scope: Scope): JsonValue {
  if (typeof value === "string") {
    const alone = /^\{\{([^{}]*)\}\}$/u.exec(value);
    const ref = alone ? parseRef(alone[1] ?? "") : undefined;
    return ref ? (resolveRef(ref, scope) ?? "") : renderGoal(value, scope);
  }
  if (Array.isArray(value)) return value.map((one) => fillInput(one as JsonValue, scope));
  return value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, one]) => [key, fillInput(one as JsonValue, scope)])) : value;
}

/** Whether a step's `when` holds. A left side that does not resolve makes `==` false and `!=` true. */
export function whenHolds(expression: string, scope: Scope): boolean {
  const when = parseWhen(expression);
  if (!when) return false;
  const value = resolveRef(when.ref, scope);
  const equal = value !== undefined && value === when.value;
  return when.op === "==" ? equal : !equal;
}

/** The items a `for_each` names: a list in an earlier result, or nothing. */
export function forEachItems(expression: string, scope: Scope): JsonValue[] {
  const ref = parseRef(expression);
  const value = ref ? resolveRef(ref, scope) : undefined;
  return Array.isArray(value) ? [...value] : [];
}

// --- a waiting task whose prerequisites are done ---

export type Promotion = { readonly to: "ready" } | { readonly to: "skipped" } | { readonly to: "copies"; readonly items: JsonValue[] } | { readonly to: "running" };
export function promote(task: { readonly agent: string | null; readonly when: string | null; readonly forEach: string | null }, scope: Scope): Promotion {
  if (task.when !== null && !whenHolds(task.when, scope)) return { to: "skipped" };
  if (task.forEach !== null) {
    const items = forEachItems(task.forEach, scope);
    return items.length === 0 ? { to: "skipped" } : { to: "copies", items };
  }
  return task.agent === null ? { to: "running" } : { to: "ready" };
}

/** The first pattern (`*` for any run of characters) that no memory entry name matches; undefined when every one does. */
export function missingMemory(requires: readonly string[], names: readonly string[]): string | undefined {
  return requires.find((pattern) => {
    const match = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join(".*")}$`, "u");
    return !names.some((name) => match.test(name));
  });
}

// --- attempts that fail (docs/model.md, "Recovering from a failure") ---

/** How long a retry waits (`RETRY_DELAYS_MS`: 5 s, 20 s, 80 s, then minutes, then an hour). */
export const backoffMs = (tries: number): number => RETRY_DELAYS_MS[Math.min(Math.max(0, tries - 1), RETRY_DELAYS_MS.length - 1)] as number;
/** The most times the work is asked for an answer in the JSON Brain asks for before a person looks. */
export const ANSWER_TRIES = 3;
/** How many times in a row work asks for a model that cannot be reached before its tries count: about four days. */
export const MAX_OUTAGES = 100;
/** The longest wait a provider's Retry-After is taken at its word. */
const LONGEST_WAIT_MS = 86_400_000;

/** What the record says of an attempt that failed, beyond its cause. */
export interface RecoveryHistory {
  /** Whether nothing about the task or the agent caused it. */
  readonly infrastructure: boolean;
  /** For `rate-limit`: the wait the model's provider asked for. */
  readonly retryAfterMs?: number | undefined;
  /** For a lost runner: whether the work was saved again since the failure before, and how often a runner has been lost under it. */
  readonly savedSince?: boolean;
  readonly losses?: number;
  /** How many tries of this work ended in an answer that was not the JSON asked for, before this one. */
  readonly badAnswers?: number;
  /** Whether this work was already sent on once with its conversation compacted. */
  readonly compacted?: boolean;
  /** For a sandbox that ran out of memory: whether this work was already given more once, and whether its runner has more to give. */
  readonly grown?: boolean;
  readonly canGrow?: boolean;
  /** For `endpoint`: that no model could be reached at all, and how many tries in a row ended so before this one. */
  readonly unreachable?: boolean;
  readonly outages?: number;
}

/**
 * How work recovers from a failed attempt. `retry`: it is tried again after `delayMs` (with the conversation compacted when `compact`).
 * `wait`: it is queued at once and held by the queue until it may go on; no try is used. `person`: another run would not help, a person looks.
 * `fail`: the task fails (`spent`: because it was tried as many times as allowed). `tries` is the count the next attempt carries.
 */
export type Recovery =
  | { readonly action: "retry"; readonly delayMs: number; readonly countsAsTry: boolean; readonly tries: number; readonly compact?: true }
  | { readonly action: "wait"; readonly delayMs: 0; readonly countsAsTry: false; readonly tries: number }
  | { readonly action: "person"; readonly delayMs: 0; readonly countsAsTry: false; readonly tries: number; readonly why: "bad-answer" | "conflict" }
  | { readonly action: "fail"; readonly delayMs: 0; readonly countsAsTry: false; readonly tries: number; readonly spent?: true };

const stop = (tries: number, spent?: true): Recovery => ({ action: "fail", delayMs: 0, countsAsTry: false, tries, ...(spent ? { spent } : {}) });
/** Tries the work again, unless it has been tried `MAX_ATTEMPTS` times in all; `tries` counts the retries already made. */
const again = (tries: number, delayMs: (next: number) => number, compact?: true): Recovery =>
  tries + 1 >= MAX_ATTEMPTS ? stop(tries, true) : { action: "retry", delayMs: delayMs(tries + 1), countsAsTry: true, tries: tries + 1, ...(compact ? { compact } : {}) };

/**
 * The one table of recovery: each kind of failure its own way. A cause nobody named is tried again when it was the infrastructure's and
 * fails otherwise (an agent that used up its limit, a refused setup, an engine's own failure). Calls whose outcome is unknown are settled
 * apart, before any of this goes on (tasks/reconcile.ts).
 */
export function recoveryOf(cause: FailureCause | undefined, attempt: { readonly tries: number }, history: RecoveryHistory): Recovery {
  const { tries } = attempt;
  switch (cause) {
    // A daily cap or a limit of the goal: nothing went wrong, so it waits for room and is no new try.
    case "budget": return { action: "wait", delayMs: 0, countsAsTry: false, tries };
    // The first retry is at once, and work that was saved again since the last loss starts counting afresh: it moves, however often it is cut.
    case "runner-lost": {
      if ((history.losses ?? 0) + 1 >= MAX_SLICES) return stop(tries, true);
      return again(history.savedSince ? 0 : tries, (next) => (next === 1 ? 0 : backoffMs(next - 1)));
    }
    case "rate-limit": return again(tries, (next) => Math.max(Math.min(history.retryAfterMs ?? 0, LONGEST_WAIT_MS), backoffMs(next)));
    // While no model can be reached the work waits for one, and no try is used; an outage without end starts to count at last.
    case "endpoint": return history.unreachable && (history.outages ?? 0) < MAX_OUTAGES
      ? { action: "retry", delayMs: backoffMs((history.outages ?? 0) + 1), countsAsTry: false, tries } : history.infrastructure ? again(tries, backoffMs) : stop(tries);
    case "overflow": return history.compacted ? stop(tries) : again(tries, () => 0, true);
    // One size up, once: more of the same would end the same way.
    case "memory": return history.grown || !history.canGrow ? stop(tries) : again(tries, () => 0);
    case "bad-answer": {
      const tried = (history.badAnswers ?? 0) + 1;
      return tried < ANSWER_TRIES ? again(tries, () => backoffMs(tried)) : { action: "person", delayMs: 0, countsAsTry: false, tries, why: "bad-answer" };
    }
    case "conflict": return { action: "person", delayMs: 0, countsAsTry: false, tries, why: "conflict" };
    // It went round in circles: another run of the same would too. The task fails and is looked into.
    case "stalled": return stop(tries);
    default: return history.infrastructure ? again(tries, backoffMs) : stop(tries);
  }
}

// --- after the work ---

export interface StepSettings {
  readonly agent: string | null;
  readonly reviewBy: string | null;
  readonly maxRounds: number;
  readonly targetScore: number | null;
  readonly approve: boolean;
  readonly candidates: number | readonly string[] | null;
  readonly judge: string | null;
}
/** The agents that attempt a step: one, or one per candidate. */
export function doers(settings: StepSettings): string[] {
  const { agent, candidates } = settings;
  if (Array.isArray(candidates)) return [...(candidates as readonly string[])];
  return agent === null ? [] : Array.from({ length: typeof candidates === "number" ? candidates : 1 }, () => agent);
}

export type WorkState = "active" | "succeeded" | "failed" | "held" | "stopped";
export interface WorkFacts {
  /** The latest work attempt of the round, per candidate. */
  readonly attempts: ReadonlyArray<{ readonly id: string; readonly state: WorkState; readonly detail?: string }>;
  /** A `task.ask` question nobody has answered yet. */
  readonly question: string | null;
  /** Sub-tasks the attempt added that are not done. */
  readonly openSubtasks: boolean;
  /** A wait for something outside Brain (`task.wait`) that has not ended. */
  readonly waiting: boolean;
  /** An approval the attempt left pending when it ended `held`. */
  readonly pendingApproval: string | null;
  /** An approved call of a held attempt is being carried out. */
  readonly acting: boolean;
}
export type AfterWork =
  | { readonly next: "wait" }
  | { readonly next: "needs"; readonly need: TaskNeed }
  | { readonly next: "subtasks" }
  | { readonly next: "check"; readonly attemptId: string }
  | { readonly next: "judge"; readonly by: string; readonly attemptIds: readonly string[] }
  | { readonly next: "again" }
  | { readonly next: "failed"; readonly detail: string };

/** What follows when a work attempt of the round has ended. */
export function afterWork(settings: StepSettings, facts: WorkFacts): AfterWork {
  if (facts.attempts.some((attempt) => attempt.state === "active")) return { next: "wait" };
  // An attempt that ended held has more to do: it waits for what holds it, then the work goes on in another.
  if (facts.attempts.some((attempt) => attempt.state === "held")) {
    if (facts.pendingApproval !== null) return { next: "needs", need: { kind: "approval", approvalId: facts.pendingApproval } };
    if (facts.acting) return { next: "wait" };
    if (facts.question !== null) return { next: "needs", need: { kind: "answer", question: facts.question } };
    return facts.openSubtasks ? { next: "subtasks" } : { next: "again" };
  }
  if (settings.candidates !== null) {
    const kept = facts.attempts.filter((attempt) => attempt.state === "succeeded").map((attempt) => attempt.id);
    if (kept.length === 0) return { next: "failed", detail: "No candidate produced a result" };
    return settings.judge === null || settings.judge === "person" ? { next: "needs", need: { kind: "judge", attemptIds: kept } } : { next: "judge", by: settings.judge, attemptIds: kept };
  }
  const attempt = facts.attempts[0];
  if (!attempt || attempt.state === "stopped") return { next: "wait" };
  if (attempt.state === "failed") return { next: "failed", detail: attempt.detail ?? "The attempt failed" };
  if (facts.question !== null) return { next: "needs", need: { kind: "answer", question: facts.question } };
  if (facts.openSubtasks) return { next: "subtasks" };
  // An engine that cannot stop in the middle finished its session: what it wrote is not the task's answer, and the work goes on after the wait.
  if (facts.waiting) return { next: "again" };
  return { next: "check", attemptId: attempt.id };
}

/** Who checks a result: the step's reviewer, else the `checker` agent, never the agent that produced it. Null means a person. */
export function checkerOf(settings: StepSettings, producedBy: string, agents: ReadonlySet<string>): string | null {
  const by = settings.reviewBy ?? "checker";
  return agents.has(by) && by !== producedBy ? by : null;
}

// --- the check ---

export interface Verdict {
  readonly pass: boolean; readonly score: number | null; readonly findings: string;
  /** What a check of a goal found of each criterion it judged. */
  readonly criteria?: readonly CriterionVerdict[];
  /** What the check says it is not sure of. */
  readonly uncertainty?: readonly string[];
}
const record = (value: JsonValue | undefined): { readonly [key: string]: JsonValue } => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as { readonly [key: string]: JsonValue }) : {});
/** A checker's final answer, `{pass, score?, findings, criteria?, uncertainty?}`. Undefined when it is not that. */
export function readVerdict(result: string, output: JsonValue | null | undefined): Verdict | undefined {
  const value = output !== null && typeof output === "object" && !Array.isArray(output) ? (output as { readonly [key: string]: JsonValue }) : resultObject(result);
  if (!value || typeof value["pass"] !== "boolean") return undefined;
  const score = typeof value["score"] === "number" && Number.isFinite(value["score"]) ? value["score"] : null;
  const criteria = (Array.isArray(value["criteria"]) ? (value["criteria"] as readonly JsonValue[]) : []).flatMap((entry): CriterionVerdict[] => {
    const { id, status, evidence } = record(entry);
    return typeof id === "string" && (CRITERION_STATUSES as readonly unknown[]).includes(status) ? [{ id, status: status as CriterionStatus, evidence: typeof evidence === "string" ? evidence : "" }] : [];
  });
  const uncertainty = (Array.isArray(value["uncertainty"]) ? (value["uncertainty"] as readonly JsonValue[]) : []).filter((line): line is string => typeof line === "string" && line.trim() !== "").slice(0, 20);
  return { pass: value["pass"], score, findings: typeof value["findings"] === "string" ? value["findings"] : "", ...(criteria.length > 0 ? { criteria } : {}), ...(uncertainty.length > 0 ? { uncertainty } : {}) };
}
/** A check passes when the checker says so, none of the criteria it judged is unmet and, with a target score, the score reaches it. */
export const passes = (verdict: Verdict, targetScore: number | null): boolean =>
  verdict.pass && !(verdict.criteria ?? []).some((criterion) => criterion.status === "unmet") && (targetScore === null || (verdict.score ?? 0) >= targetScore);

/**
 * What a check of a whole goal came to: only the criteria it was asked about count, one it did not answer is unknown, and one unmet fails it
 * whatever it said of the whole. The findings name each unmet criterion, for the planner that closes the gap.
 */
export function judgeGoal(verdict: Verdict, asked: readonly Criterion[]): Verdict {
  const criteria = asked.map((criterion): CriterionVerdict => verdict.criteria?.find((one) => one.id === criterion.id) ?? { id: criterion.id, status: "unknown", evidence: "" });
  const unmet = asked.flatMap((criterion, index) => { const found = criteria[index] as CriterionVerdict; return found.status === "unmet" ? [`- Not met: ${criterion.text}${found.evidence ? ` (${found.evidence})` : ""}`] : []; });
  const findings = [verdict.findings, unmet.join("\n")].filter((part) => part !== "").join("\n\n");
  return { pass: verdict.pass && unmet.length === 0, score: verdict.score, findings, criteria, ...(verdict.uncertainty ? { uncertainty: verdict.uncertainty } : {}) };
}

export type AfterCheck =
  | { readonly next: "done" }
  | { readonly next: "needs"; readonly need: TaskNeed }
  | { readonly next: "again"; readonly round: number };
const words = (text: string): Set<string> => new Set(text.toLowerCase().match(/[\p{L}\p{N}_.-]{3,}/gu) ?? []);
/** Whether a check's findings say almost what the one before said: at least 0.6 of the words are shared (Jaccard), and there are enough of them to mean something. */
export function repeats(previous: string | undefined, current: string): boolean {
  if (previous === undefined) return false;
  const [a, b] = [words(previous), words(current)];
  // Too few words to compare by overlap: only the same words count (an identical block reason, an identical failed check).
  if (a.size < 8 || b.size < 8) return a.size > 0 && a.size === b.size && [...a].every((word) => b.has(word));
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / (a.size + b.size - shared) >= 0.6;
}
/** Whether what code found is exactly what it found before: output is mostly the same words whatever changed, so only the same text counts. */
export const unchanged = (previous: string | undefined, current: string): boolean => previous === current;

/**
 * What follows a check: done (or a sign-off), another round with the findings, or a person once the rounds are used up, or at once when the
 * findings repeat the previous check's: another round would be asked for the same thing and change nothing.
 */
export function afterCheck(task: Pick<StepSettings, "maxRounds" | "targetScore" | "approve"> & { readonly round: number }, verdict: Verdict, previousFindings?: string, same: (previous: string | undefined, current: string) => boolean = repeats): AfterCheck {
  if (passes(verdict, task.targetScore)) return task.approve ? { next: "needs", need: { kind: "sign-off" } } : { next: "done" };
  if (same(previousFindings, verdict.findings)) return { next: "needs", need: { kind: "check", findings: verdict.findings, repeated: true } };
  return task.round < task.maxRounds ? { next: "again", round: task.round + 1 } : { next: "needs", need: { kind: "check", findings: verdict.findings } };
}

/**
 * What follows a person's `task.check`. A person's pass is final; their findings start another round, whatever the round count. About an
 * unknown call, `pass` says that it happened.
 */
export function afterPersonCheck(task: { readonly round: number; readonly needs: TaskNeed | null }, input: { readonly pass: boolean; readonly keep?: string | undefined }):
  | { readonly next: "done"; readonly attemptId?: string }
  | { readonly next: "again"; readonly round: number }
  | { readonly next: "reconciled"; readonly callId: string; readonly happened: boolean }
  | { readonly refused: string } {
  const need = task.needs;
  if (need?.kind === "reconcile") return { next: "reconciled", callId: need.callId, happened: input.pass };
  if (need?.kind !== "check" && need?.kind !== "sign-off" && need?.kind !== "judge") return { refused: "This task is not waiting for a check" };
  if (!input.pass) return { next: "again", round: task.round + 1 };
  if (need.kind !== "judge") return { next: "done" };
  if (input.keep === undefined || !need.attemptIds.includes(input.keep)) return { refused: "Name the candidate to keep" };
  return { next: "done", attemptId: input.keep };
}

/** A judge's final answer: `{"keep": <position from 1, or an attempt id>, "findings": "..."}`. Undefined when it names no candidate. */
export function readJudgement(result: string, output: JsonValue | null | undefined, attemptIds: readonly string[]): { readonly keep: string; readonly findings: string } | undefined {
  const value = output !== null && typeof output === "object" && !Array.isArray(output) ? (output as { readonly [key: string]: JsonValue }) : resultObject(result);
  const named = value?.["keep"];
  const keep = typeof named === "number" ? attemptIds[named - 1] : typeof named === "string" && attemptIds.includes(named) ? named : undefined;
  return keep === undefined ? undefined : { keep, findings: typeof value?.["findings"] === "string" ? value["findings"] : "" };
}

// --- what Brain verifies by running ---

/**
 * What a runner reports of the verifications it was given, one row for each in order. One it says nothing of did not pass: nothing is taken
 * as proven that was not reported.
 */
export function readRows(items: readonly VerifyItem[], output: JsonValue | null | undefined): VerificationRow[] {
  const reported = record(output ?? null)["verification"];
  const rows = Array.isArray(reported) ? (reported as readonly JsonValue[]) : [];
  return items.map((item, index) => {
    const row = record(rows[index]);
    const exit = row["exit"];
    const tail = row["tail"];
    return {
      kind: item.kind, name: item.name, pass: row["pass"] === true, ...(typeof exit === "number" ? { exit } : {}),
      ...(typeof tail === "string" && tail !== "" ? { tail: tail.slice(-VERIFY_TAIL_CHARS) } : row["pass"] === undefined ? { tail: "The runner reported nothing of this." } : {}),
    };
  });
}

const verified = (row: VerificationRow): string =>
  row.kind === "file" ? `the file ${row.name} ${row.pass ? "was kept" : "was not kept in /out"}`
    : `${row.kind === "command" ? "the command" : "the check with the tool"} \`${row.name}\` ${row.pass ? "passed" : `failed${row.exit === undefined ? "" : ` with exit code ${row.exit}`}`}`;
/** The findings of a check Brain made by code: what failed, with the end of what it printed; or that all of it passed. */
export function verificationFindings(rows: readonly VerificationRow[]): string {
  const failed = rows.filter((row) => !row.pass);
  if (failed.length === 0) return `Verified: ${rows.map(verified).join("; ")}.`;
  return `Verification failed.\n\n${failed.map((row) => `- ${verified(row)}${row.tail ? `\n\n\`\`\`\n${row.tail.replace(/```/gu, "'''").trim()}\n\`\`\`` : ""}`).join("\n")}`;
}

// --- what an agent says it did ---

/** The reason an agent gave when it said it cannot do the task: a result whose first line starts with `BLOCKED:`. */
export function blockedReason(result: string): string | undefined {
  const first = result.trimStart().split("\n", 1)[0] ?? "";
  const match = /^BLOCKED:\s*(.*)$/iu.exec(first);
  return match ? (match[1]?.trim() || "no reason given") : undefined;
}

/** Words that say something is not there: a sentence with one may be saying that a file was never written, so it claims none. */
const ABSENT = /\b(?:no|not|never|nothing|none|neither|nor|without|cannot|withdrawn|absent|missing|instead of)\b|n['’]t\b/iu;
/** A path under `/out` or `/work`, with what `<id>` in it or markup after it leaves to `claimedFiles`. */
const CLAIMED = /\/(?:out|work)\/[^\s`'"()[\]]+/gu;

/**
 * The files under `/out` and `/work` that a result says it saved, wrote or produced: the lines that say so are the claim, a path read or merely
 * named is not, nor one in a sentence that says something is absent: the reviewer, who is given the files kept, judges those (`doubtful`: named all the same). A name may hold `*`.
 */
export function claimedFiles(result: string, doubtful = false): string[] {
  const claims = new Set<string>();
  for (const line of result.split("\n")) {
    if (!/\b(?:sav|wr[io]t|creat|deliver|produc|stor)\w*/iu.test(line)) continue;
    for (const sentence of line.split(/(?<=[.;!?])\s+/u)) {
      if (!doubtful && ABSENT.test(sentence)) continue;
      for (const [path] of sentence.matchAll(CLAIMED)) {
        // `<id>` stands for any text; any other angle bracket is markup, which ends the name.
        const found = path.replace(/<[^<>/]*>/gu, "*").replace(/[<>].*$/u, "");
        // /work/.workspace is the workspace's own files, given to read and never kept: naming it in a line that says "wrote" is not a claim.
        if (/^\/work\/\.workspace(?:\/|$)/u.test(found)) continue;
        // A brace list names several files: /out/logs/{a.txt,b.txt} claims /out/logs/a.txt and /out/logs/b.txt.
        const braces = /^(.*?)\{([^{}]*)\}(.*)$/u.exec(found);
        for (const name of braces ? (braces[2] ?? "").split(",").map((part) => `${braces[1]}${part}${braces[3]}`) : [found]) {
          // The end of a sentence and of bold or slanted text is no part of the name; a lone star after anything but an extension is.
          claims.add(name.replace(/[.,;:!?]+(\**)$/u, "$1").replace(/\*\*+$/u, "").replace(/(\.\w+)\*$/u, "$1").replace(/[.,;:!?]+$/u, ""));
        }
      }
    }
  }
  return [...claims];
}

/** Whether a claimed name, in which `*` stands for any text, is one of these or a folder that holds one. Read piece by piece: an agent wrote the name. */
function isAmong(name: string, there: Iterable<string>): boolean {
  const [start = "", ...pieces] = `${name}/`.split(/\*+/u);
  for (const file of there) {
    const whole = `${file}/`;
    if (!whole.startsWith(start)) continue;
    let at = start.length;
    if (pieces.every((piece) => { const found = whole.indexOf(piece, at); at = found + piece.length; return found >= 0; })) return true;
  }
  return false;
}

/** What is wrong with the files a result claims, given the file names the attempt kept and the project folders of the workspace; undefined when nothing is. */
export function unkeptClaim(claims: readonly string[], kept: ReadonlySet<string>, projects: readonly string[]): string | undefined {
  const missing = claims.filter((claim) => {
    const [, root = "", ...rest] = claim.split("/");
    // A trailing slash names a folder.
    const name = rest.join("/").replace(/\/+$/u, "");
    return root === "out" ? name !== "" && !isAmong(name, kept) : !isAmong(rest[0] ?? "", projects);
  });
  if (missing.length === 0) return undefined;
  return `Your result says ${missing.map((path) => `"${path}"`).join(", ")} ${missing.length === 1 ? "was" : "were"} saved, but nothing was kept there: only files saved in /out${projects.length > 0 ? ` and changes to the project folders under /work (${projects.join(", ")})` : ""} are kept, and a file anywhere else is lost when the attempt ends. Save the file in /out, or take the claim out of your result.`;
}

/**
 * The file an agent that cannot write files means its answer to be: the one plain name under `/out` it claims (no folder, no `*`), of those
 * the task asks for when it asks for any. One answer is one file: undefined when several names are left, or none.
 */
export function answerFile(result: string, asked: string): string | undefined {
  const plain = (claims: readonly string[]): string[] => claims.flatMap((claim) => /^\/out\/([^/*]+\.\w+)$/u.exec(claim)?.[1] ?? []);
  const claimed = plain(claimedFiles(result));
  // A name the task asks for counts whatever its sentence says ("saved, with no open issue"): the answer is that file or nothing is.
  const wanted = plain(claimedFiles(result, true)).filter((name) => asked.includes(name));
  const [only, ...others] = wanted.length > 0 ? wanted : claimed;
  return others.length === 0 ? only : undefined;
}

// --- a plan ---

/** What an agent can do: the workspace tools it has, and whether it can write files (its native tools are at level `all`). */
export interface AgentCaps { readonly tools: readonly string[]; readonly writes: boolean }
/** The need of a task that saves files; the other needs are tool names. */
const WRITE_FILES = "files.write";

export interface PlannedTask { readonly title: string; readonly goal: string; readonly agent: string; readonly after: readonly string[] }
/**
 * A planner's final answer, `{summary, tasks: [{title, goal, agent, after, needs}]}`, checked against the workspace's agents. `after` holds titles
 * of earlier tasks. A task's needs are the ones the planner declares in `needs` (tools, and `files.write`): a goal that only names a tool or a file may be reviewing it, so the text of a goal is never read for needs. An agent that lacks one is replaced by the agent that has all of them and the fewest capabilities (the planner chose
 * by description and cannot see capabilities as plainly); the plan is refused only when no agent has them all.
 */
export function readPlan(result: string, output: JsonValue | null | undefined, agents: ReadonlyMap<string, AgentCaps>, tools: readonly string[] = []): { readonly summary: string; readonly tasks: readonly PlannedTask[]; readonly moved: readonly string[]; readonly outcome?: Outcome } | { readonly problem: string } {
  const value = output !== null && typeof output === "object" && !Array.isArray(output) ? (output as { readonly [key: string]: JsonValue }) : resultObject(result);
  const list = value?.["tasks"];
  if (!value || !Array.isArray(list)) return { problem: "The plan is not a JSON object with a list of tasks" };
  if (list.length === 0) return { problem: "The plan has no tasks" };
  const read = readTasks(list as readonly JsonValue[], agents, tools);
  if ("problem" in read) return read;
  const { tasks, moved } = read;
  let outcome: Outcome | undefined;
  if (value["outcome"] !== undefined && value["outcome"] !== null) {
    const read = PlannedOutcome.safeParse(value["outcome"]);
    if (!read.success) return { problem: `The outcome of the plan is not {"acceptance": [at most 12 criteria], "constraints": [lines], "deliverables": [file names]}: ${read.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}` };
    const made = outcomeOf(read.data);
    if (!isEmptyOutcome(made)) outcome = made;
  }
  return { summary: typeof value["summary"] === "string" ? value["summary"] : "", tasks, moved, ...(outcome ? { outcome } : {}) };
}

/** What an agent lacks of what a task needs, and the agents that have all of it, the ones with the fewest capabilities first. */
export function fitting(agents: ReadonlyMap<string, AgentCaps>, agent: string, needs: readonly string[]): { readonly lacking: readonly string[]; readonly fit: readonly string[]; readonly owners: string } {
  const has = (name: string, need: string): boolean => (need === WRITE_FILES ? agents.get(name)?.writes === true : agents.get(name)?.tools.includes(need) === true);
  const weight = (name: string): number => (agents.get(name)?.tools.length ?? 0) + (agents.get(name)?.writes ? 1 : 0);
  const lacking = needs.filter((need) => !has(agent, need));
  const fit = [...agents.keys()].filter((name) => needs.every((need) => has(name, need))).sort((x, y) => weight(x) - weight(y) || x.localeCompare(y));
  const owners = lacking.map((need) => `${need} (agents that have it: ${[...agents.keys()].filter((name) => has(name, need)).join(", ") || "none"})`).join("; ");
  return { lacking, fit, owners };
}

/**
 * The tasks of a plan, or the ones a change of a plan adds: each with a title, a goal, an agent and its needs, waiting for earlier ones of
 * the list or, in a change, for tasks the goal has (`existing`: their ids and titles). `after` is answered as it was written.
 */
function readTasks(list: readonly JsonValue[], agents: ReadonlyMap<string, AgentCaps>, tools: readonly string[], existing: ReadonlySet<string> = new Set()): { readonly tasks: readonly PlannedTask[]; readonly moved: readonly string[] } | { readonly problem: string } {
  const tasks: PlannedTask[] = [];
  const moved: string[] = [];
  for (const [index, entry] of list.entries()) {
    const at = `Task ${index + 1} of the plan`;
    const task = entry !== null && typeof entry === "object" && !Array.isArray(entry) ? (entry as { readonly [key: string]: JsonValue }) : {};
    const { title, goal } = task;
    let { agent } = task;
    if (typeof title !== "string" || title.trim() === "" || typeof goal !== "string" || goal.trim() === "" || typeof agent !== "string") return { problem: `${at} needs a title, a goal and an agent` };
    if (!agents.has(agent)) return { problem: `${at} names the agent "${agent}", which this workspace does not have` };
    const declared = Array.isArray(task["needs"]) ? (task["needs"] as readonly JsonValue[]) : [];
    const unknown = declared.find((need) => typeof need !== "string" || (need !== WRITE_FILES && !tools.includes(need)));
    if (unknown !== undefined) return { problem: `${at} needs "${String(unknown)}", which is neither a tool of this workspace nor ${WRITE_FILES}` };
    const needs = [...new Set(declared as readonly string[])];
    const { lacking, fit, owners } = fitting(agents, agent, needs);
    if (lacking.length > 0) {
      const [taker] = fit;
      if (taker === undefined) return { problem: `${at} gives a goal that needs ${lacking.join(", ")}, which the agent "${agent}" does not have, and no one agent has all of its needs: ${owners}` };
      moved.push(`"${title.trim()}" goes to ${taker} instead of ${agent}: it has ${lacking.join(", ")}`);
      agent = taker;
    }
    if (tasks.some((earlier) => earlier.title === title) || existing.has(title.trim())) return { problem: `${at} repeats the title "${title}"` };
    const after = Array.isArray(task["after"]) ? (task["after"] as readonly JsonValue[]) : [];
    const missing = after.find((name) => typeof name !== "string" || (!tasks.some((earlier) => earlier.title === name) && !existing.has(name)));
    if (missing !== undefined) return { problem: `${at} waits for "${String(missing)}", which is not an earlier task of the plan` };
    tasks.push({ title: title.trim().slice(0, 200), goal, agent: agent as string, after: after as readonly string[] });
  }
  return { tasks, moved };
}

// --- a change of a plan (docs/model.md, "Steering a goal") ---

/** A task of a goal as a change of its plan is read against: `parent` null is a step of the goal itself; `after` holds the ids it waits for. */
export interface ReplanTask {
  readonly id: string; readonly title: string; readonly parent: string | null;
  /** It groups the tasks under it and does no work of its own. */
  readonly group: boolean;
  /** Anything of it ran, or it came to an end: doing it again is work lost. */
  readonly started: boolean;
  readonly after: readonly string[];
  /** The tools it is said to need, as its plan declared them. */
  readonly needs?: readonly string[];
}
interface Redone { readonly id: string; readonly why: string; readonly goal?: string; readonly agent?: string; /** Done again because it builds on this task. */ readonly because?: string }
export interface Replanned {
  readonly summary: string;
  readonly keep: readonly string[];
  readonly redo: readonly Redone[];
  readonly drop: ReadonlyArray<{ readonly id: string; readonly why: string }>;
  readonly add: readonly PlannedTask[];
  readonly moved: readonly string[];
}

const entries = (value: JsonValue | undefined): ReadonlyArray<{ readonly [key: string]: JsonValue }> | undefined =>
  (value === undefined || value === null ? [] : Array.isArray(value) ? (value as readonly JsonValue[]).map(record) : undefined);

/** What a change of a plan is read against: the goal's tasks, whether a Play made it, and who may be given work. */
interface ReplanFacts { readonly tasks: readonly ReplanTask[]; readonly play: boolean; readonly agents: ReadonlyMap<string, AgentCaps>; readonly tools: readonly string[] }
/** A change as the planner wrote it: every task it names is one of the goal's, and named once. */
interface Change {
  readonly summary: string;
  readonly named: ReadonlyMap<string, "keep" | "redo" | "drop">;
  readonly redo: Map<string, Redone>;
  readonly drop: Map<string, { readonly id: string; readonly why: string }>;
  readonly add: readonly PlannedTask[];
  readonly moved: readonly string[];
}
type Refused = { readonly problem: string };

/** One task the change does again, or why it cannot. */
function readRedone({ why, goal, agent }: { readonly [key: string]: JsonValue }, task: ReplanTask, facts: ReplanFacts): Redone | Refused {
  if (typeof why !== "string" || why.trim() === "") return { problem: `"${task.title}" is done again for no reason: say why` };
  const reworded = typeof goal === "string" && goal.trim() !== "" ? goal : undefined;
  const handed = agent !== undefined && agent !== null;
  // A task made of others has no work of its own: its words and its agent are theirs.
  if (task.group && childrenOf(facts.tasks, task.id).length > 0 && (reworded !== undefined || handed)) return { problem: `"${task.title}" is made of the tasks under it: give new words or another agent to those` };
  if (handed) {
    if (facts.play) return { problem: `"${task.title}" is a step of a Play: its agent stays` };
    if (typeof agent !== "string" || !facts.agents.has(agent)) return { problem: `"${task.title}" goes to "${String(agent)}", which is no agent of this workspace` };
    const { lacking, owners } = fitting(facts.agents, agent, task.needs ?? []);
    if (lacking.length > 0) return { problem: `"${task.title}" cannot go to ${agent}: it lacks ${lacking.join(", ")}, which the task needs: ${owners}` };
  }
  return { id: task.id, why: why.trim().slice(0, 2000), ...(reworded === undefined ? {} : { goal: reworded }), ...(typeof agent === "string" ? { agent } : {}) };
}

/** Reads the change the planner wrote, `{summary, keep: [id], redo: [{id, why, goal?, agent?}], drop: [{id, why}], add: [task]}`. */
function readChange(result: string, output: JsonValue | null | undefined, facts: ReplanFacts): Change | Refused {
  const value = output !== null && typeof output === "object" && !Array.isArray(output) ? (output as { readonly [key: string]: JsonValue }) : resultObject(result);
  const kept = value?.["keep"] ?? [];
  const redone = entries(value?.["redo"]);
  const dropped = entries(value?.["drop"]);
  const added = value?.["add"] ?? [];
  if (!value || !Array.isArray(kept) || !redone || !dropped || !Array.isArray(added)) return { problem: 'The change is not {"summary", "keep": [ids], "redo": [{"id", "why"}], "drop": [{"id", "why"}], "add": [tasks]}' };
  const byId = new Map(facts.tasks.map((task) => [task.id, task]));
  const named = new Map<string, "keep" | "redo" | "drop">();
  const name = (id: JsonValue | undefined, as: "keep" | "redo" | "drop"): ReplanTask | Refused => {
    const task = typeof id === "string" ? byId.get(id) : undefined;
    if (!task) return { problem: `"${String(id)}" is no task of this goal` };
    const before = named.get(task.id);
    if (before !== undefined) return { problem: `The change names "${task.title}" twice (${before} and ${as}): each task is named once` };
    named.set(task.id, as);
    return task;
  };
  for (const id of kept as readonly JsonValue[]) { const task = name(id, "keep"); if ("problem" in task) return task; }
  const redo = new Map<string, Redone>();
  for (const entry of redone) {
    const task = name(entry["id"], "redo");
    if ("problem" in task) return task;
    const again = readRedone(entry, task, facts);
    if ("problem" in again) return again;
    redo.set(task.id, again);
  }
  const drop = new Map<string, { id: string; why: string }>();
  for (const entry of dropped) {
    const task = name(entry["id"], "drop");
    if ("problem" in task) return task;
    drop.set(task.id, { id: task.id, why: typeof entry["why"] === "string" ? entry["why"].trim().slice(0, 2000) : "" });
  }
  if (facts.play && (added as unknown[]).length > 0) return { problem: "A Play's goal keeps its steps: add no task" };
  const read = readTasks(added as readonly JsonValue[], facts.agents, facts.tools, new Set(facts.tasks.flatMap((task) => [task.id, task.title])));
  if ("problem" in read) return read;
  return { summary: typeof value["summary"] === "string" ? value["summary"] : "", named, redo, drop, add: read.tasks, moved: read.moved };
}

const childrenOf = (tasks: readonly ReplanTask[], id: string): ReplanTask[] => tasks.filter((task) => task.parent === id);

/** Drops what is under every dropped task with it, or says which task the change names otherwise. */
function dropUnder({ named, drop }: Change, tasks: readonly ReplanTask[]): Refused | undefined {
  for (const { id: top, why } of [...drop.values()]) {
    const below = childrenOf(tasks, top);
    for (let task = below.shift(); task; task = below.shift()) {
      const as = named.get(task.id);
      if (as === "keep" || as === "redo") return { problem: `The change drops "${tasks.find((one) => one.id === top)?.title}" but ${as === "keep" ? "keeps" : "does again"} "${task.title}", which is under it` };
      if (!drop.has(task.id)) drop.set(task.id, { id: task.id, why });
      below.unshift(...childrenOf(tasks, task.id));
    }
  }
  return undefined;
}

/** Does again every task under a group that is done again, and every started task that builds on one done again or dropped, unless the planner keeps it by name. */
function redoBuiltOn({ named, redo, drop }: Change, tasks: readonly ReplanTask[]): void {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  /** The tasks whose work is no longer theirs to build on, still to be followed. */
  const changed: string[] = [...redo.keys(), ...drop.keys()].filter((id) => byId.get(id)?.started);
  const again = (task: ReplanTask, entry: Redone): void => {
    if (named.get(task.id) === "keep" || drop.has(task.id) || redo.has(task.id)) return;
    redo.set(task.id, entry);
    changed.push(task.id);
  };
  const groups = [...redo.values()].filter((entry) => byId.get(entry.id)?.group && childrenOf(tasks, entry.id).length > 0);
  for (const entry of groups) {
    redo.delete(entry.id);
    for (const child of childrenOf(tasks, entry.id)) again(child, { id: child.id, why: entry.why, because: entry.id });
  }
  const followed = new Set<string>();
  // `changed` grows while it is read.
  for (const id of changed) {
    // What builds on this task, or on a group it is part of.
    for (let from: string | null = id; from !== null; from = byId.get(from)?.parent ?? null) {
      if (followed.has(from)) continue;
      followed.add(from);
      for (const task of tasks) {
        if (!task.after.includes(from) || !task.started) continue;
        const below = task.group ? childrenOf(tasks, task.id) : [];
        for (const one of below.length > 0 ? below.filter((child) => child.started) : [task]) again(one, { id: one.id, why: "", because: id });
      }
    }
  }
}

/**
 * A planner's answer to a change of a plan, checked against the goal's tasks. Doing a task again does again every task under a group it names
 * and every task that builds on a task done again or dropped and has started, unless the planner keeps it by name; dropping one drops what is
 * under it. A Play's goal keeps its steps: none is added and none changes hands. Pure.
 */
export function readReplan(result: string, output: JsonValue | null | undefined, facts: ReplanFacts): Replanned | Refused {
  const change = readChange(result, output, facts);
  if ("problem" in change) return change;
  const refused = dropUnder(change, facts.tasks);
  if (refused) return refused;
  redoBuiltOn(change, facts.tasks);
  const { summary, redo, drop, add, moved } = change;
  const keep = facts.tasks.filter((task) => !redo.has(task.id) && !drop.has(task.id) && !(task.group && childrenOf(facts.tasks, task.id).length > 0)).map((task) => task.id);
  return { summary, keep, redo: [...redo.values()], drop: [...drop.values()], add, moved };
}

// --- a task with sub-tasks ---

export interface ChildFacts { readonly id: string; readonly state: TaskState; readonly result: string | null }
/**
 * The state of a task that only groups sub-tasks: done when all are done, needing a person when one failed or was stopped, running
 * otherwise. Its result is the result of its last sub-task that was not skipped; the copies of a `for_each` step give the list of theirs.
 */
export function groupOutcome(children: readonly ChildFacts[], copies: boolean): { readonly state: "running" } | { readonly state: "needs_you"; readonly need: Extract<TaskNeed, { kind: "failed-subtask" }> } | { readonly state: "done"; readonly result: string } {
  const broken = children.find((child) => child.state === "failed" || child.state === "stopped");
  if (broken) return { state: "needs_you", need: { kind: "failed-subtask", taskId: broken.id } };
  if (children.length === 0 || children.some((child) => child.state !== "done")) return { state: "running" };
  if (copies) return { state: "done", result: JSON.stringify(children.map((child) => child.result ?? "")) };
  return { state: "done", result: children.findLast((child) => child.result !== null && child.result !== SKIPPED)?.result ?? SKIPPED };
}
