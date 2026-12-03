import type { AttemptEvent } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { after, append, before, costOf, latest, nothing, prepend, said, WINDOW, written } from "../../apps/web/src/lib/transcript";

/** What the goal page holds of a running attempt's record (docs/model.md, "The page of a goal"): by sequence number, bounded, never written. */
const text = (seq: number, words = `message ${seq}`): AttemptEvent => ({ seq, at: seq * 1000, kind: "text", channel: "assistant", text: words });

describe("the window of an attempt's events", () => {
  it("counts a sequence number once, takes gaps and any order, and restarts from the highest seen", () => {
    let held = append(nothing, [text(3), text(1)]);
    held = append(held, [text(1, "again"), text(5)]);
    expect(held.events.map((event) => event.seq)).toEqual([1, 3, 5]);
    expect(held.events[0]).toMatchObject({ text: "message 1" });
    expect(after(held)).toBe(5);
    expect(after(nothing)).toBe(0);
    expect(append(held, [])).toMatchObject({ cursor: 5 });
  });

  it("keeps the newest events up to its size, says there are older ones, and grows by what is read from before", () => {
    const all = Array.from({ length: WINDOW + 50 }, (_, index) => text(index + 1));
    const held = append(nothing, all);
    expect(held.events).toHaveLength(WINDOW);
    expect(held.events[0]?.seq).toBe(51);
    expect(held.older).toBe(true);
    const older = prepend(held, all.slice(0, 50), false);
    expect(older.events).toHaveLength(WINDOW + 50);
    expect(older.older).toBe(false);
    expect(before(older)).toBe(1);
    // A later read slides the larger window along: it does not fall back to the first size and let go of what a person asked for.
    expect(append(older, [text(WINDOW + 51)]).events).toHaveLength(WINDOW + 50);
    expect(append(older, [text(WINDOW + 51)]).events[0]?.seq).toBe(2);
    expect(latest([text(9)], true)).toMatchObject({ older: true, cursor: 9 });
  });
});

describe("a record of thousands of events", () => {
  it("is held in a bounded window however many events come, page by page, and listing it stays quick", () => {
    let held = latest([], false);
    const started = performance.now();
    for (let first = 1; first <= 5000; first += 200) held = append(held, Array.from({ length: 200 }, (_, index) => text(first + index, "x".repeat(2000))));
    expect(held.events).toHaveLength(WINDOW);
    expect(after(held)).toBe(5000);
    expect(held.older).toBe(true);
    expect(said(held.events)).toHaveLength(WINDOW);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("what the window says", () => {
  it("joins a call with its answer, shows a call still waiting, leaves out an answer whose call it let go, and marks a save point", () => {
    const events: AttemptEvent[] = [
      { seq: 1, at: 1, kind: "native.result", callId: "gone", ok: true, output: "x" },
      { seq: 2, at: 2, kind: "native.call", callId: "a", name: "read", input: { path: "f" } },
      { seq: 3, at: 3, kind: "tool.call", callId: "a", tool: "deploy.restart", effect: "write", input: {} },
      { seq: 4, at: 4, kind: "native.result", callId: "a", ok: false, output: "no such file" },
      { seq: 5, at: 5, kind: "text", channel: "diagnostic", text: "calling" },
      { seq: 6, at: 6, kind: "status", phase: "engine", detail: "started" },
    ];
    expect(said(events).map((entry) => [entry.kind, entry.kind === "call" ? Boolean(entry.answer) : undefined])).toEqual([["call", true], ["call", false], ["said", undefined]]);
    expect(said(events)[0]).toMatchObject({ name: "read", answer: { ok: false, output: "no such file" } });
  });

  it("reports the cost as the last usage line says it", () => {
    const usage = (seq: number, microUsd: number): AttemptEvent => ({ seq, at: seq, kind: "usage", inputTokens: seq * 10, outputTokens: seq, cachedInputTokens: 0, microUsd });
    expect(costOf([usage(1, 100), text(2), usage(3, 300)])).toEqual({ microUsd: 300, tokens: 33 });
    expect(costOf([text(1)])).toBeUndefined();
  });

  it("shows the message being written only while the record holds nothing after its place, and holds none in the window", () => {
    const held = append(nothing, [text(1), text(2)]);
    expect(written(held, { after: 2, text: "Hel" })).toBe("Hel");
    // The record has the message (or what came after it): the draft is no longer shown, though the Governor may still hold it.
    expect(written(held, { after: 1, text: "Hello" })).toBeUndefined();
    expect(written(held, { after: 2, text: "" })).toBeUndefined();
    expect(written(held, undefined)).toBeUndefined();
    // A draft is no event: it changes nothing a window holds.
    expect(append(held, []).events).toEqual(held.events);
  });
});
