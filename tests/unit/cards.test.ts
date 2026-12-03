import { describe, expect, it } from "vitest";
import { humanise, isNamedKind, jsonText, plainAnswer, writtenOut } from "../../apps/web/src/lib/answer";
import { cardOf, cardOfValue, MAX_ITEMS, MAX_TEXT, type Declared } from "../../apps/web/src/lib/cards";

/** Results as cards (docs/model.md, "Results as cards"): the card is chosen from the declared type or a strict shape, and anything else is text. */
const kind = (text: string, declared?: Declared): string => cardOf(text, { declared }).kind;

describe("the choice of a card", () => {
  it("takes a list of records that name a severity and a message as findings, most severe first, with the counts", () => {
    const card = cardOf(JSON.stringify([{ severity: "low", message: "naming" }, { severity: "error", message: "boom", file: "a.ts", line: 4 }, { level: "warning", title: "slow", details: "why" }]));
    expect(card).toMatchObject({ kind: "findings", counts: { critical: 0, high: 1, medium: 1, low: 1, info: 0 } });
    if (card.kind !== "findings") throw new Error("not findings");
    expect(card.findings.map((one) => one.severity)).toEqual(["high", "medium", "low"]);
    expect(card.findings[0]).toMatchObject({ title: "boom", where: "a.ts:4" });
    expect(card.findings[1]).toMatchObject({ detail: "why" });
  });

  it("takes figures of numbers and records with a label and a value as metrics, with their limits", () => {
    expect(kind('{"open": 4, "closed": 12}')).toBe("metrics");
    const card = cardOfValue([{ label: "Latency", value: 120, unit: "ms", max: 100 }]);
    expect(card).toMatchObject({ kind: "metrics", figures: [{ label: "Latency", value: 120, unit: "ms", limit: { kind: "most", value: 100 } }] });
    // One lone number says too little to be a card, unless the tool declares it a number.
    expect(kind('{"total": 3}')).toBe("facts");
    expect(kind('{"total": 3}', { total: { type: "integer", description: "All of them." } })).toBe("metrics");
  });

  it("takes a plan, steps with a state or under steps/plan, and does not take a list of words for one", () => {
    expect(cardOf(JSON.stringify({ steps: ["read", "write"], note: "n" }))).toMatchObject({ kind: "steps", steps: [{ text: "read", state: null }, { text: "write", state: null }], rest: [{ key: "note" }] });
    expect(cardOfValue([{ step: "a", status: "completed" }, { step: "b", status: "in_progress" }, { step: "c", done: false }])).toMatchObject({ kind: "steps", steps: [{ state: "done" }, { state: "running" }, { state: "open" }] });
    expect(kind('["red","green","blue"]')).toBe("text");
    // A status Brain does not know is no plan.
    expect(kind('[{"step":"a","status":"purple"}]')).toBe("table");
  });

  it("takes a unified diff as a diff, in the git form or the plain one", () => {
    const git = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n";
    expect(kind(git)).toBe("diff");
    expect(kind("--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n")).toBe("diff");
    expect(cardOf(JSON.stringify({ diff: git, summary: "one line" }))).toMatchObject({ kind: "diff", rest: [{ key: "summary" }] });
    expect(kind("--- this is a heading\nnot a diff")).toBe("text");
  });

  it("takes a list of flat records as a table with human headings, tab-separated lines too, and an object as facts", () => {
    expect(cardOf('[{"due_date":"mon","owner":"a"},{"due_date":"tue","owner":"b"}]')).toMatchObject({ kind: "table", header: ["Due date", "Owner"], rows: [["mon", "a"], ["tue", "b"]] });
    expect(cardOf("name\tsize\nx\t1\ny\t2")).toMatchObject({ kind: "table", header: ["Name", "Size"] });
    expect(cardOf('{"error":"no such file","code":2}')).toMatchObject({ kind: "error", message: "no such file", rest: [{ label: "Code" }] });
    expect(cardOf('{"branch":"main","dirty":false}')).toMatchObject({ kind: "facts", fields: [{ label: "Branch" }, { label: "Dirty" }] });
  });

  it("labels a declared field with the first sentence of its description", () => {
    const card = cardOf('{"open": 4, "closed": 12}', { declared: { open: { type: "integer", description: "Issues still open. Counted at noon." }, closed: { type: "integer" } } });
    expect(card).toMatchObject({ kind: "metrics", figures: [{ label: "Open", hint: "Issues still open." }, { label: "Closed" }] });
  });

  it("names the card of a deliverable and refuses data that has another shape", () => {
    expect(cardOfValue([{ severity: "high", message: "x" }], { only: "findings" })?.kind).toBe("findings");
    expect(cardOfValue([{ severity: "high", message: "x" }], { only: "metrics" })).toBeNull();
    expect(cardOfValue({ a: 1 }, { only: "facts" })?.kind).toBe("facts");
  });

  it("falls back to text for what fits no card", () => {
    for (const text of ["", "plain words", "{not json", "[]", "{}", "42", '"quoted"', "null"]) expect(kind(text), text).toBe("text");
    expect(cardOf('{"a":{"b":1}}')).toMatchObject({ kind: "facts" });
  });

  it("knows a result that is only the step's answer written out", () => {
    expect(writtenOut('{"a": 1}', { a: 1 })).toBe(true);
    expect(writtenOut("All **done**", { a: 1 })).toBe(false);
    expect(writtenOut(null, { a: 1 })).toBe(false);
    expect(isNamedKind("Findings".toLowerCase())).toBe(true);
    expect(isNamedKind("game")).toBe(false);
    // The goal's summary says it as words, and leaves any other text as it is.
    expect(plainAnswer('{"healthy": true, "open_count": 3}', "Yes", "No")).toBe("Healthy: Yes · Open count: 3");
    expect(plainAnswer('{"a": {"b": 1}}', "Yes", "No")).toBeNull();
    expect(plainAnswer("Done.", "Yes", "No")).toBeNull();
  });
});

describe("hostile data", () => {
  it("cuts a huge text, keeps at most MAX_ITEMS records and says how many it left out", () => {
    const huge = "x".repeat(MAX_TEXT * 5);
    const findings = cardOfValue([{ severity: "low", message: huge, details: huge }]);
    if (findings?.kind !== "findings") throw new Error("not findings");
    expect(findings.findings[0]?.title.length).toBeLessThanOrEqual(301);
    expect(findings.findings[0]?.detail?.length).toBeLessThanOrEqual(MAX_TEXT + 1);
    const many = cardOfValue(Array.from({ length: MAX_ITEMS + 50 }, (_, at) => ({ id: at, name: `n${at}` })));
    expect(many).toMatchObject({ kind: "table", omitted: 50 });
    if (many?.kind === "table") expect(many.rows.length).toBe(MAX_ITEMS);
  });

  it("keeps markup, other scripts and right-to-left text as plain text values, for the components to draw as text nodes", () => {
    const card = cardOf(JSON.stringify([{ severity: "high", message: "<img src=x onerror=alert(1)>", file: "ملف.ts" }, { severity: "info", message: "مرحبا <b>x</b>" }]));
    if (card.kind !== "findings") throw new Error("not findings");
    expect(card.findings[0]?.title).toBe("<img src=x onerror=alert(1)>");
    expect(card.findings[1]?.title).toBe("مرحبا <b>x</b>");
    expect(humanise("لون_الخلفية")).toBe("لون الخلفية");
  });

  it("does not fall over on deep nesting, a prototype key or numbers that are not finite", () => {
    expect(kind('{"__proto__": {"a": 1}, "b": 2}')).toBe("facts");
    expect(cardOfValue({ a: Number.POSITIVE_INFINITY, b: 1 } as never)?.kind).toBe("facts");
    let deep: unknown = 1;
    for (let at = 0; at < 2000; at += 1) deep = { a: deep };
    expect(kind(JSON.stringify(deep))).toBe("facts");
  });

  it("makes the figure of a record only when it holds nothing but a figure's keys", () => {
    expect(kind('[{"label":"a","value":1,"secret":"x"}]')).toBe("table");
  });

  it("never throws on a value nested far deeper than a page could draw, and a list with no list of columns or nothing in it is not a card of raw JSON", () => {
    const deep = `${'{"a":'.repeat(10_000)}1${"}".repeat(10_000)}`;
    expect(() => cardOf(deep)).not.toThrow();
    expect(() => jsonText(JSON.parse(deep) as unknown, 2)).not.toThrow();
    expect(writtenOut(deep, JSON.parse(deep) as never)).toBe(true);
    // A text over the bound is text, and a list whose rows all have other keys is not a table.
    expect(cardOf(`[${'{"a":1},'.repeat(100_000)}{"a":2}]`).kind).toBe("text");
    expect(cardOf(JSON.stringify(Array.from({ length: 60_000 }, (_, at) => ({ [`k${at}`]: at })))).kind).toBe("text");
    expect(cardOf('{"rows":[]}').kind).toBe("empty");
    const table = cardOf('{"rows":[{"id":"x","tags":["a","b"],"meta":{"k":1}}]}');
    expect(table).toMatchObject({ kind: "table", columns: ["id", "tags"], rows: [["x", "a, b"]] });
  });
});
