import { describe, expect, it } from "vitest";
import { chooseModel, explores, kindOf, measuresOf, median, type Choosing, type Run } from "../../apps/governor/src/tasks/stats";

/** What has worked, at what cost, and the choice that follows from it (docs/model.md, "Choosing a model by results"). */
const run = (model: string, more: Partial<Run> = {}): Run => ({ model, engine: "pi", kind: "", first: true, done: true, accepted: true, verified: true, microUsd: 20_000, activeMs: 60_000, asked: false, failures: 0, ...more });
const runs = (model: string, n: number, accepted: number, more: Partial<Run> = {}): Run[] =>
  Array.from({ length: n }, (_, at) => run(model, at < accepted ? more : { ...more, accepted: false, failures: 1 }));
const choose = (more: Partial<Choosing>): ReturnType<typeof chooseModel> => chooseModel({ candidates: ["small", "main"], runs: [], kind: "", minSamples: 10, minAcceptance: 0.8, escalate: false, explore: false, ...more });

describe("the measures of an agent's work", () => {
  it("counts quality, reliability, cost, time, people, recovery and repeated failure", () => {
    const measures = measuresOf([
      run("m", { microUsd: 10, activeMs: 1000 }), run("m", { microUsd: 30, activeMs: 3000, asked: true }),
      run("m", { accepted: false, failures: 1, microUsd: 50, activeMs: 5000 }), run("m", { done: false, accepted: false, verified: false, failures: 3 }),
      run("m", { accepted: null, verified: false }),
    ]);
    expect(measures).toEqual({ tasks: 5, samples: 4, accepted: 2, acceptance: 0.5, verified: 0.6, medianMicroUsd: 30, medianActiveMs: 3000, asked: 0.2, recovered: 0.5, failedAgain: 0.2 });
    expect(measuresOf([])).toMatchObject({ tasks: 0, acceptance: null, verified: null, medianMicroUsd: null, recovered: null });
    // Work with no price says nothing of cost: its median is not zero.
    expect(measuresOf(runs("free", 3, 3, { microUsd: 0 })).medianMicroUsd).toBeNull();
    expect([median([]), median([4, 1, 9]), median([4, 1, 9, 2])]).toEqual([null, 4, 2]);
  });

  it("names a kind by a Play's step or by the goal's words", () => {
    expect(kindOf({ play: "weekly", kind_key: "abc" }, "read")).toBe("play:weekly/read");
    expect(kindOf({ play: null, kind_key: "abc" }, null)).toBe("abc/");
    expect(kindOf({ play: null, kind_key: null }, null)).toBe("");
  });
});

describe("the choice of a model", () => {
  it("takes the trusted one until a cheaper one has enough accepted results", () => {
    expect(choose({})).toMatchObject({ model: "main", why: "unproven", samples: 0, trusted: "main" });
    expect(choose({ runs: runs("small", 9, 9) })).toMatchObject({ model: "main", why: "unproven" });
    expect(choose({ runs: runs("small", 10, 7) })).toMatchObject({ model: "main", why: "unproven" });
    expect(choose({ runs: runs("small", 25, 23, { microUsd: 20_000 }) })).toMatchObject({ model: "small", why: "proven", samples: 25, accepted: 23, medianMicroUsd: 20_000, similar: false });
  });

  it("takes the cheapest of the proven ones by cost, and by the list where one has no price", () => {
    const candidates = ["small", "middle", "main"];
    const both = [...runs("small", 10, 10, { microUsd: 40_000 }), ...runs("middle", 10, 10, { microUsd: 30_000 })];
    expect(choose({ candidates, runs: both })).toMatchObject({ model: "middle", why: "proven", medianMicroUsd: 30_000 });
    const unpriced = [...runs("small", 10, 10, { microUsd: 0 }), ...runs("middle", 10, 10, { microUsd: 30_000 })];
    expect(choose({ candidates, runs: unpriced })).toMatchObject({ model: "small", why: "proven", unpriced: true, medianMicroUsd: null });
  });

  it("counts results of similar work where there are enough, and all of them otherwise", () => {
    const history = [...runs("small", 40, 40, { kind: "play:a/x" }), ...runs("small", 12, 4, { kind: "play:b/y" })];
    expect(choose({ runs: history, kind: "play:b/y" })).toMatchObject({ model: "main", why: "unproven" });
    expect(choose({ runs: history, kind: "play:a/x" })).toMatchObject({ model: "small", why: "proven", samples: 40, similar: true });
    expect(choose({ runs: history, kind: "play:c/z" })).toMatchObject({ model: "small", why: "proven", samples: 52, similar: false });
  });

  it("goes back to the trusted one after a failure, and tries the least tried on a tenth of reviewed tasks", () => {
    const history = runs("small", 20, 20);
    expect(choose({ runs: history, escalate: true, explore: true })).toMatchObject({ model: "main", why: "escalated" });
    expect(choose({ runs: history, explore: true })).toMatchObject({ model: "main", why: "exploring", samples: 0 });
    expect(choose({ candidates: ["small", "main"], runs: runs("main", 3, 3), explore: true })).toMatchObject({ model: "small", why: "exploring" });
    expect(choose({ candidates: ["main"] })).toMatchObject({ model: "main", why: "only" });
    const ids = Array.from({ length: 2000 }, (_, at) => `t_${at}`);
    const tried = ids.filter(explores).length;
    expect(tried).toBeGreaterThan(150);
    expect(tried).toBeLessThan(250);
    expect(ids.filter(explores)).toEqual(ids.filter(explores));
  });
});
