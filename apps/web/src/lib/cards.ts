import type { JsonValue } from "@brain/contracts";
import { humanise, type NamedKind } from "./answer";
import { parseDiff } from "./diff";

/**
 * The registry of cards (docs/model.md, "Results as cards"): which fixed card shows a result, an output, a step's answer or a deliverable.
 * The choice is made from the declared type when the tool or the step declares its outputs and from a strict shape of the data otherwise;
 * data that fits no card is text, as it always was. Nothing here makes markup: a card is data, and `components/Cards.tsx` draws each kind
 * from fixed components.
 */

/** How many records, figures or lines a card keeps; the raw text of the result still holds them all. */
export const MAX_ITEMS = 200;
/** How many characters of a text a card keeps. */
export const MAX_TEXT = 4000;
/** The longest diff a card draws. */
const MAX_DIFF = 100_000;
const MAX_FACTS = 60;
const MAX_FIGURES = 12;
const MAX_COLUMNS = 8;
/** The longest text a card is built from: a longer one is shown as text, and not parsed on the page's thread. */
export const MAX_PARSE = 512 * 1024;

/** What a tool's `[outputs]` or a step's `outputs` say of one field. */
export interface Declared { readonly [name: string]: { readonly type: "string" | "number" | "integer" | "boolean" | "array" | "object"; readonly description?: string | undefined } }

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];
type StepState = "done" | "running" | "open" | "failed";

export interface Field { readonly key: string; readonly label: string; readonly hint?: string | undefined; readonly value: unknown }
export interface Figure { readonly label: string; readonly hint?: string | undefined; readonly value: number; readonly unit?: string | undefined; readonly limit?: { readonly kind: "most" | "least" | "target"; readonly value: number } | undefined }
export interface Finding { readonly severity: Severity; readonly title: string; readonly detail?: string | undefined; readonly where?: string | undefined }
export interface Step { readonly text: string; readonly state: StepState | null }

interface Extra { /** What the result holds besides the card. */ readonly rest: readonly Field[]; /** How many more it held than the card keeps. */ readonly omitted: number }
export type Card =
  | ({ readonly kind: "error"; readonly message: string } & Extra)
  | ({ readonly kind: "empty"; readonly of: NamedKind } & Extra)
  | ({ readonly kind: "metrics"; readonly figures: readonly Figure[] } & Extra)
  | ({ readonly kind: "table"; readonly header: readonly string[]; readonly columns: readonly string[]; readonly rows: readonly (readonly string[])[] } & Extra)
  | ({ readonly kind: "diff"; readonly text: string } & Extra)
  | ({ readonly kind: "findings"; readonly findings: readonly Finding[]; readonly counts: Readonly<Record<Severity, number>> } & Extra)
  | ({ readonly kind: "steps"; readonly steps: readonly Step[] } & Extra)
  | ({ readonly kind: "facts"; readonly fields: readonly Field[] } & Extra)
  | { readonly kind: "text"; readonly text: string };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const NO_EXTRA: Extra = { rest: [], omitted: 0 };
const cut = (text: string, max = MAX_TEXT): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The first sentence of a description, short enough to stand beside a value. */
const hintOf = (description: string | undefined): string | undefined => {
  const text = description?.trim();
  if (!text) return undefined;
  const first = /^[\s\S]*?[.!?؟](?=\s|$)/u.exec(text)?.[0] ?? text;
  return cut(first, 160);
};

const fieldOf = ([key, value]: readonly [string, unknown], declared: Declared | undefined): Field => ({ key, label: humanise(key), hint: hintOf(declared?.[key]?.description), value });
const factsOf = (entries: readonly (readonly [string, unknown])[], declared: Declared | undefined): readonly Field[] => entries.slice(0, MAX_FACTS).map((entry) => fieldOf(entry, declared));

// --- diff ---

/** `diff --git` output, or the `---`/`+++` form of a unified diff, as the form `parseDiff` reads. */
function gitForm(text: string): string | null {
  if (/^diff --git /mu.test(text)) return text.startsWith("diff --git ") || /\ndiff --git /u.test(text) ? text : null;
  if (!/^--- .+\n\+\+\+ .+\n@@ /mu.test(text)) return null;
  return text.replace(/^--- (?:a\/)?(.+)\n\+\+\+ (?:b\/)?(.+)$/gmu, (_whole, from: string, to: string) => `diff --git a/${from} b/${to}\n--- a/${from}\n+++ b/${to}`);
}
/** A text that is a unified diff, as a card; null for any other text. */
export function diffOf(text: string): Card | null {
  const head = text.slice(0, 20_000);
  if (!/^diff --git |^--- .+\n\+\+\+ /mu.test(head)) return null;
  const whole = cut(text, MAX_DIFF);
  const form = gitForm(whole);
  const files = form === null ? [] : parseDiff(form);
  if (form === null || files.length === 0 || files.every((file) => file.added + file.removed === 0)) return null;
  return { kind: "diff", text: form, ...NO_EXTRA, omitted: text.length > MAX_DIFF ? 1 : 0 };
}

// --- findings ---

const SEVERITY_WORDS: Readonly<Record<string, Severity>> = {
  critical: "critical", blocker: "critical", fatal: "critical", urgent: "critical",
  high: "high", major: "high", severe: "high", error: "high",
  medium: "medium", moderate: "medium", warning: "medium", warn: "medium",
  low: "low", minor: "low",
  info: "info", informational: "info", note: "info", notice: "info", suggestion: "info", nit: "info",
};
const severityOf = (value: unknown): Severity | null => (typeof value === "string" ? (SEVERITY_WORDS[value.trim().toLowerCase()] ?? null) : null);
const firstText = (row: Record<string, unknown>, keys: readonly string[]): { key: string; text: string } | null => {
  for (const key of keys) { const value = row[key]; if (typeof value === "string" && value.trim() !== "") return { key, text: value.trim() }; }
  return null;
};
const TITLE_KEYS = ["title", "message", "summary", "finding", "issue", "text", "description", "name"] as const;
const DETAIL_KEYS = ["detail", "details", "description", "recommendation", "suggestion", "explanation", "why", "message"] as const;
const WHERE_KEYS = ["location", "file", "path"] as const;

function findingsOf(list: readonly unknown[]): { findings: Finding[]; omitted: number } | null {
  if (list.length === 0 || !list.every(isRecord)) return null;
  const found: Finding[] = [];
  for (const row of list) {
    const severity = severityOf(row["severity"] ?? row["level"] ?? row["priority"]);
    const title = firstText(row, TITLE_KEYS);
    if (severity === null || title === null) return null;
    const detail = firstText(Object.fromEntries(Object.entries(row).filter(([key]) => key !== title.key)), DETAIL_KEYS)?.text;
    const place = firstText(row, WHERE_KEYS)?.text;
    const line = isNumber(row["line"]) ? `:${row["line"]}` : "";
    found.push({ severity, title: cut(title.text, 300), ...(detail ? { detail: cut(detail) } : {}), ...(place ? { where: cut(place + line, 300) } : {}) });
  }
  // Most severe first; the order the tool wrote them in otherwise.
  const ranked = found.map((finding, index) => ({ finding, index })).sort((a, b) => SEVERITIES.indexOf(a.finding.severity) - SEVERITIES.indexOf(b.finding.severity) || a.index - b.index).map((entry) => entry.finding);
  return { findings: ranked.slice(0, MAX_ITEMS), omitted: Math.max(0, ranked.length - MAX_ITEMS) };
}
const countsOf = (all: readonly Finding[]): Record<Severity, number> => {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const finding of all) counts[finding.severity] += 1;
  return counts;
};

// --- steps ---

const STATE_WORDS: Readonly<Record<string, StepState>> = {
  done: "done", complete: "done", completed: "done", finished: "done", success: "done", succeeded: "done", passed: "done",
  failed: "failed", failure: "failed", error: "failed", blocked: "failed",
  running: "running", in_progress: "running", "in-progress": "running", active: "running", started: "running", current: "running",
  open: "open", pending: "open", todo: "open", waiting: "open", planned: "open", queued: "open",
};
const STEP_KEYS = ["step", "title", "name", "task", "action"] as const;

function stepsOf(list: readonly unknown[], loose: boolean): { steps: Step[]; omitted: number } | null {
  if (list.length === 0) return null;
  const steps: Step[] = [];
  for (const item of list) {
    if (typeof item === "string") {
      // A plain list of words is steps only where the data says so: under `steps` or `plan`, or declared so.
      if (!loose || item.trim() === "") return null;
      steps.push({ text: cut(item.trim(), 300), state: null });
    } else if (isRecord(item)) {
      const text = firstText(item, STEP_KEYS) ?? (loose ? firstText(item, ["text", "description"]) : null);
      if (text === null) return null;
      const raw = item["status"] ?? item["state"];
      const state = typeof item["done"] === "boolean" ? (item["done"] ? "done" : "open") : typeof raw === "string" ? (STATE_WORDS[raw.trim().toLowerCase()] ?? null) : null;
      // Not under a wrapper: a record is a step when it says where it stands, or is written as one (`step`).
      if (!loose && state === null && !("step" in item)) return null;
      if (typeof raw === "string" && state === null) return null;
      steps.push({ text: cut(text.text, 300), state });
    } else return null;
  }
  return { steps: steps.slice(0, MAX_ITEMS), omitted: Math.max(0, steps.length - MAX_ITEMS) };
}

// --- metrics ---

const UNIT_KEYS = ["unit"] as const;
const LABEL_KEYS = ["label", "name", "metric"] as const;
const FIGURE_KEYS = new Set([...LABEL_KEYS, ...UNIT_KEYS, "value", "threshold", "limit", "max", "min", "target", "description"]);

function figureOf(row: Record<string, unknown>): Figure | null {
  const label = firstText(row, LABEL_KEYS)?.text;
  if (label === undefined || !isNumber(row["value"]) || !Object.keys(row).every((key) => FIGURE_KEYS.has(key))) return null;
  const unit = firstText(row, UNIT_KEYS)?.text;
  const most = row["max"] ?? row["limit"] ?? row["threshold"];
  const limit = isNumber(most) ? { kind: "most" as const, value: most } : isNumber(row["min"]) ? { kind: "least" as const, value: row["min"] } : isNumber(row["target"]) ? { kind: "target" as const, value: row["target"] } : undefined;
  const hint = typeof row["description"] === "string" ? hintOf(row["description"]) : undefined;
  return { label: cut(label, 80), value: row["value"], ...(unit ? { unit: cut(unit, 16) } : {}), ...(limit ? { limit } : {}), ...(hint ? { hint } : {}) };
}
function metricsOf(list: readonly unknown[]): Figure[] | null {
  if (list.length === 0 || list.length > MAX_FIGURES || !list.every(isRecord)) return null;
  const figures = list.map(figureOf);
  return figures.every((figure): figure is Figure => figure !== null) ? figures : null;
}
const numericDeclared = (declared: Declared | undefined, names: readonly string[]): boolean => declared !== undefined && names.length > 0 && names.every((name) => declared[name]?.type === "number" || declared[name]?.type === "integer");

// --- table ---

/** A cell as words: plain values as they are, a list of them joined, and anything nested as how many it holds is not drawn (null). */
const cellOf = (value: unknown): string | null => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return cut(value, 400);
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value) && value.length <= 20 && value.every((item) => item === null || typeof item !== "object")) return cut(value.map((item) => String(item ?? "")).join(", "), 400);
  return null;
};
/** A list of flat records is a table: the columns are the keys, in the order first met in the rows kept; a column that holds nested records is not drawn. */
function tableOf(list: readonly unknown[]): Extract<Card, { kind: "table" }> | null {
  if (list.length === 0 || !list.every(isRecord)) return null;
  const kept = list.slice(0, MAX_ITEMS) as Record<string, unknown>[];
  const found = new Set<string>();
  for (const row of kept) {
    for (const key of Object.keys(row)) found.add(key);
    // The columns are the keys: more than a table has room for are no table, and the rest of the rows are not read for them.
    if (found.size > MAX_COLUMNS * 4) return null;
  }
  const columns = [...found].filter((key) => kept.every((row) => cellOf(row[key]) !== null));
  if (columns.length === 0 || columns.length > MAX_COLUMNS) return null;
  return { kind: "table", columns, header: columns.map(humanise), rows: kept.map((row) => columns.map((key) => cellOf(row[key]) ?? "")), rest: [], omitted: Math.max(0, list.length - MAX_ITEMS) };
}

/** Lines of the same number (two or more) of tab-separated cells, as `docker ps --format` or `df` print them, are a table. */
function tabular(text: string): Card | null {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length < 2) return null;
  const rows = lines.map((line) => line.split("\t"));
  const width = rows[0]?.length ?? 0;
  if (width < 2 || !rows.every((row) => row.length === width)) return null;
  const header = (rows[0] as string[]).map((head) => humanise(cut(head, 80)));
  return { kind: "table", columns: header, header, rows: rows.slice(1, MAX_ITEMS + 1).map((row) => row.map((one) => cut(one, 400))), rest: [], omitted: Math.max(0, rows.length - 1 - MAX_ITEMS) };
}

// --- the registry ---

/** A key of an object whose value is the card, and the kind it is: `{ findings: [...] }` is findings with whatever else the object holds beside. */
const LEADS: ReadonlyArray<{ readonly keys: readonly string[]; readonly kind: NamedKind }> = [
  { keys: ["findings", "issues", "violations"], kind: "findings" },
  { keys: ["steps", "plan"], kind: "steps" },
  { keys: ["metrics", "figures"], kind: "metrics" },
  { keys: ["diff", "patch"], kind: "diff" },
  { keys: ["rows", "records", "items", "results"], kind: "table" },
];
/** A declared output of type array of strings that the file names so, is a list of steps. */
const STEP_NAMES = new Set(["steps", "plan"]);

/** The card a value is, when it is the one of `only` (every kind when none is named): the shape of the data only. */
function shaped(value: unknown, declared: Declared | undefined, only: NamedKind | undefined, wrapped: boolean): Card | null {
  const want = (kind: NamedKind): boolean => only === undefined || only === kind;
  if (typeof value === "string") return want("diff") ? diffOf(value) : null;
  if (Array.isArray(value)) {
    if (want("findings")) { const found = findingsOf(value); if (found) return { kind: "findings", findings: found.findings, counts: countsOf(found.findings), rest: [], omitted: found.omitted }; }
    if (want("metrics")) { const figures = metricsOf(value); if (figures) return { kind: "metrics", figures, ...NO_EXTRA }; }
    if (want("steps")) { const found = stepsOf(value, wrapped || only === "steps"); if (found) return { kind: "steps", steps: found.steps, rest: [], omitted: found.omitted }; }
    if (want("table")) return tableOf(value);
    return null;
  }
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length === 0) return null;
  if (want("facts") && only === "facts") return { kind: "facts", fields: factsOf(entries, declared), rest: [], omitted: Math.max(0, entries.length - MAX_FACTS) };
  // An object that is itself a figure: `{ label, value, unit }`.
  if (want("metrics")) { const own = figureOf(value); if (own) return { kind: "metrics", figures: [own], ...NO_EXTRA }; }
  // The error of a tool: a message, and what else it said.
  if (only === undefined && typeof value["error"] === "string") return { kind: "error", message: cut(value["error"]), rest: factsOf(entries.filter(([key]) => key !== "error"), declared), omitted: 0 };
  // An object that holds a card under a well-known key, with the rest of it as facts beside.
  if (!wrapped) {
    for (const lead of LEADS) {
      if (!want(lead.kind)) continue;
      const key = lead.keys.find((one) => one in value);
      if (key === undefined) continue;
      if (Array.isArray(value[key]) && (value[key] as unknown[]).length === 0) { const rest = entries.filter(([name]) => name !== key); return { kind: "empty", of: lead.kind, rest: factsOf(rest, declared), omitted: Math.max(0, rest.length - MAX_FACTS) }; }
      const inner = shaped(value[key], declared, lead.kind, lead.kind === "steps");
      if (inner && inner.kind !== "text" && inner.kind !== "error" && inner.kind !== "facts") {
        const rest = entries.filter(([name]) => name !== key);
        return { ...inner, rest: factsOf(rest, declared), omitted: inner.omitted + Math.max(0, rest.length - MAX_FACTS) };
      }
    }
  }
  // An output declared as a list of words under the name of steps is a plan.
  if (want("steps")) {
    const key = entries.find(([name, one]) => STEP_NAMES.has(name) && declared?.[name]?.type === "array" && Array.isArray(one))?.[0];
    if (key !== undefined) { const found = stepsOf(value[key] as unknown[], true); if (found) return { kind: "steps", steps: found.steps, rest: factsOf(entries.filter(([name]) => name !== key), declared), omitted: found.omitted }; }
  }
  if (want("metrics") && entries.length <= MAX_FIGURES && entries.every(([, one]) => isNumber(one)) && (entries.length >= 2 || numericDeclared(declared, [entries[0]?.[0] ?? ""]))) {
    return { kind: "metrics", figures: entries.map(([key, one]) => ({ label: humanise(key), value: one as number, ...(hintOf(declared?.[key]?.description) ? { hint: hintOf(declared?.[key]?.description) as string } : {}) })), ...NO_EXTRA };
  }
  if (only === undefined || only === "facts") return { kind: "facts", fields: factsOf(entries, declared), rest: [], omitted: Math.max(0, entries.length - MAX_FACTS) };
  return null;
}

/**
 * The card for a JSON value. `declared`: what the tool or the step says its result holds; `only`: the kind a deliverable's manifest names, in
 * which case a value that does not have that shape is no card (null).
 */
export function cardOfValue(value: JsonValue | undefined, options: { readonly declared?: Declared | undefined; readonly only?: NamedKind | undefined } = {}): Card | null {
  if (value === undefined || value === null) return null;
  return shaped(value, options.declared, options.only, false);
}

/** The card for the text of an output or an input: JSON as its value, a diff, tab-separated lines; any other text is text. */
export function cardOf(text: string, options: { readonly declared?: Declared | undefined } = {}): Card {
  const start = text.trimStart().charAt(0);
  if ((start === "{" || start === "[") && text.length <= MAX_PARSE) {
    let parsed: JsonValue | undefined;
    try { parsed = JSON.parse(text) as JsonValue; } catch { parsed = undefined; }
    if (parsed !== undefined) return cardOfValue(parsed, options) ?? { kind: "text", text };
  }
  return (diffOf(text) ?? tabular(text)) ?? { kind: "text", text };
}

