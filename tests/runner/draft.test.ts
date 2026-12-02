import { MAX_DRAFT_CHARS, scrubDraft, type AttemptDraft, type AttemptEvent } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { EngineEventStream } from "../../apps/runner/src/engines/event-stream";
import type { EngineEvent } from "../../apps/runner/src/engines/port";
import { GovernorError } from "../../apps/runner/src/governor-client";
import { EventSpool } from "../../apps/runner/src/spool";
import { runnerWorld } from "./world";

/** The message an agent is writing (docs/model.md, "The page of a goal"): shown while it is written, never recorded, never holding an event back. */
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("a draft in a runner's spool", () => {
  it("sends only the newest, alone and after the events before it, and is ended by the event that records the message", async () => {
    const sent: Array<{ events: number[]; draft?: AttemptDraft }> = [];
    const spool = new EventSpool(async (events, draft) => { sent.push({ events: events.map((event) => event.seq), ...(draft ? { draft } : {}) }); return { through: events.at(-1)?.seq ?? 0 }; });
    spool.push({ kind: "status", phase: "engine", detail: "go" });
    spool.writing("Hel");
    spool.writing("Hello wor");
    spool.writing("Hello world");
    await wait(30);
    // A draft is never sent with events, and what was written before its send is one text: the newest.
    expect(sent.filter((one) => one.draft).every((one) => one.events.length === 0)).toBe(true);
    expect(sent.flatMap((one) => (one.draft ? [one.draft.text] : []))).toEqual(["Hello world"]);
    expect(sent.find((one) => one.draft)?.draft?.after).toBe(1);
    // The message's own event comes: a draft not yet sent is let go with it, and a later one is a new message's.
    spool.writing("Hello world, again");
    spool.push({ kind: "text", channel: "assistant", text: "Hello world, again." });
    await wait(650);
    expect(sent.flatMap((one) => (one.draft ? [one.draft.text] : []))).toEqual(["Hello world"]);
    spool.writing("Next");
    await wait(650);
    expect(sent.at(-1)?.draft).toEqual({ after: 2, text: "Next" });
  });

  it("is secret-scrubbed as a whole when sent, cut to its end, never retried, and not sent again to a Governor that refuses it", async () => {
    const sent: AttemptDraft[] = [];
    let refuse = false;
    const spool = new EventSpool(async (events, draft) => {
      if (draft) { if (refuse) throw new GovernorError("events", 400, "INVALID_INPUT", "unknown key"); sent.push(draft); }
      return { through: events.at(-1)?.seq ?? 0 };
    });
    const shape = (text: string): string => scrubDraft(text, ["sk-live-1234"], "[redacted]");
    spool.writing(`${"a".repeat(MAX_DRAFT_CHARS + 100)} sk-live-1234 end`, shape);
    await wait(30);
    expect(sent[0]?.text.length).toBe(MAX_DRAFT_CHARS);
    expect(sent[0]?.text.startsWith("…")).toBe(true);
    expect(sent[0]?.text).toContain("[redacted] end");
    expect(sent[0]?.text).not.toContain("sk-live");
    refuse = true;
    spool.writing("second");
    await wait(650);
    refuse = false;
    spool.writing("third");
    await wait(650);
    expect(sent.length).toBe(1);
  });

  it("holds events back never: a draft waiting for its turn does not delay a call's result", async () => {
    const order: string[] = [];
    const spool = new EventSpool(async (events, draft) => { order.push(draft ? `draft:${draft.text}` : events.map((event) => event.kind).join(",")); return { through: events.at(-1)?.seq ?? 0 }; });
    spool.writing("one");
    spool.push({ kind: "tool.result", callId: "c", outcome: "succeeded", output: null });
    await spool.drain();
    expect(order).toEqual(["tool.result"]);
  });
});

describe("scrubbing a message as it is written", () => {
  const secret = "sk-live-abcdef-123456";
  const shown = (text: string): string => scrubDraft(text, [secret], "[redacted]");
  it("takes a secret out of the whole text, so one written in pieces is never shown, and holds back the end that may begin one", () => {
    let text = "";
    for (const piece of ["The key is s", "k-live-", "abcdef", "-123", "456 and that", " is all"]) {
      text += piece;
      expect(shown(text), text).not.toContain("sk-live");
      expect(shown(text), text).not.toContain("abcdef-123");
    }
    expect(shown(text)).toBe("The key is [redacted] and that is all");
    // What may begin a secret waits; what cannot does not.
    expect(shown("The key is sk-liv")).toBe("The key is ");
    expect(shown("The key is nothing")).toBe("The key is nothing");
    // A secret as JSON writes it is held back the same way.
    expect(scrubDraft('{"k": "a\\nb', ["a\nbcdef"], "[redacted]")).toBe('{"k": "');
  });
});

describe("the engine's line of events", () => {
  it("keeps only the newest draft, hands it on in time, and drops it when an event follows", async () => {
    const stream = new EngineEventStream();
    const seen: EngineEvent[] = [];
    const reading = (async () => { for await (const event of stream.read(new AbortController().signal)) seen.push(event); })();
    for (let at = 1; at <= 200; at += 1) stream.push({ kind: "draft", text: "w".repeat(at) });
    await wait(150);
    stream.push({ kind: "draft", text: "partial" });
    stream.push({ kind: "text", channel: "assistant", text: "partial message" });
    stream.close();
    await reading;
    const drafts = seen.filter((event) => event.kind === "draft");
    expect(drafts.length).toBeLessThanOrEqual(3);
    expect(drafts.at(0)).toEqual({ kind: "draft", text: "w".repeat(200) });
    expect(seen.at(-1)).toEqual({ kind: "text", channel: "assistant", text: "partial message" });
    expect(seen.some((event) => event.kind === "draft" && event.text === "partial")).toBe(false);
  });
});

describe("the fixture engine writing a message", () => {
  it("shows it as drafts while it is written, and records the message once, whole", async () => {
    const { gov, runner } = await runnerWorld();
    const offer = gov.offer({ task: { goal: "FIXTURE stream 20 one two three four five six\nFIXTURE sleep 900" } });
    await runner.runOnce();
    const drafts = gov.drafts.get(offer.attemptId) ?? [];
    expect(drafts.length).toBeGreaterThan(0);
    for (const draft of drafts) expect("one two three four five six".startsWith(draft.text), draft.text).toBe(true);
    const texts = gov.eventsOf(offer.attemptId, "text").map((event) => event.text);
    expect(texts).toEqual(["one two three four five six"]);
    expect((gov.events.get(offer.attemptId) as AttemptEvent[]).some((event) => JSON.stringify(event).includes("draft"))).toBe(false);
    expect(gov.completions.has(offer.attemptId)).toBe(true);
  });

  it("holds a secret the attempt leased out of every draft, also one written a word at a time, and out of the stored message", async () => {
    const { gov, runner } = await runnerWorld();
    gov.secrets["deploy-key"] = "s3cret value";
    const script = '#!/usr/bin/env bash\ncat > /dev/null\nprintf \'{"ok": true}\'\n';
    const offer = gov.offer({ tools: [gov.tool("deploy.show", { script, secrets: ["deploy-key"] })], task: { goal: "FIXTURE tool deploy.show {}\nFIXTURE stream 120 the key is s3cret value and nothing else\nFIXTURE sleep 900" } });
    await runner.runOnce();
    const drafts = (gov.drafts.get(offer.attemptId) ?? []).map((draft) => draft.text);
    expect(drafts.length).toBeGreaterThan(1);
    // The words before the secret show, the first word of it never does, and once it is whole it is a mark.
    expect(drafts.some((text) => text.startsWith("the key is"))).toBe(true);
    for (const text of drafts) expect(text, text).not.toMatch(/s3cr/u);
    expect(drafts.some((text) => text.includes("[redacted]"))).toBe(true);
    expect(JSON.stringify([...gov.events.values()])).not.toContain("s3cret");
    expect(gov.eventsOf(offer.attemptId, "text").map((event) => event.text).at(-1)).toBe("the key is [redacted] and nothing else");
  });

  it("is told apart from an engine that cannot stream: a plain reply leaves no draft and the same record", async () => {
    const { gov, runner } = await runnerWorld();
    const offer = gov.offer({ task: { goal: "FIXTURE reply whole at once" } });
    await runner.runOnce();
    expect(gov.drafts.get(offer.attemptId)).toBeUndefined();
    expect(gov.eventsOf(offer.attemptId, "text").map((event) => event.text)).toEqual(["whole at once"]);
  });
});
