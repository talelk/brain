import { describe, expect, it } from "vitest";
import { AGENT_NOTES, assembleContext, CALL_CHARS, RESULT_LEAST, RESULTS_CHARS, REVIEWED_CALLS, shares, type Gathered } from "../../apps/governor/src/attempts/context";

/** What an agent is given (docs/model.md, "What an agent is given"): what is required whole, the rest bounded, and what was left out said and kept. */
const catalog = { agents: [{ name: "writer", description: "Writes." }], tools: [{ name: "task.note", description: "Notes." }], plays: [{ name: "weekly", description: "Weekly." }] };
const gathered = (over: Partial<Omit<Gathered, "rest">> & { rest?: Partial<Gathered["rest"]> } = {}): Gathered => {
  const { rest, ...own } = over;
  return {
    kind: "work", agent: "writer", tools: [], readsFiles: true, goalCheck: false, task: { title: "Write", goal: "Write the notes." }, findings: [], notes: [], earlierNotes: { count: 0, chars: 0 }, catalog,
    rest: { results: [], directions: [], answers: [], ...rest }, ...own,
  };
};
const result = (taskId: string, length: number) => ({ taskId, title: `Task ${taskId}`, result: "r".repeat(length) });

describe("the results of the tasks a task waits for", () => {
  it("share a fixed room: short ones are whole, long ones share what is left, none gets less than the least", () => {
    expect(shares([100, 200], RESULTS_CHARS, RESULT_LEAST)).toEqual([100, 200]);
    expect(shares([100, 90_000, 90_000], RESULTS_CHARS, RESULT_LEAST)).toEqual([100, 23_950, 23_950]);
    expect(shares(Array.from({ length: 30 }, () => 90_000), RESULTS_CHARS, RESULT_LEAST)).toEqual(Array.from({ length: 30 }, () => RESULT_LEAST));
    expect(shares([], RESULTS_CHARS, RESULT_LEAST)).toEqual([]);
  });

  it("are cut with the whole text in a file for an agent that reads files, and with the sizes alone for one that does not", () => {
    const rest = { results: [result("t_a", 100), result("t_b", 90_000)] };
    const read = assembleContext(gathered({ rest }));
    expect(read.context.results[0]).toEqual(rest.results[0]);
    expect(read.context.results[1]).toMatchObject({ result: "r".repeat(RESULTS_CHARS - 100), cut: { chars: 90_000, file: "results/t_b.md" } });
    expect(read.files).toEqual([{ name: "results/t_b.md", text: `# Task t_b\n\n${"r".repeat(90_000)}\n` }]);
    expect(read.record.omitted).toContainEqual({ part: "results", why: "shared", count: 1, chars: 90_000 - (RESULTS_CHARS - 100), file: "results/" });
    const blind = assembleContext(gathered({ rest, readsFiles: false }));
    expect(blind.context.results[1]?.cut).toEqual({ chars: 90_000 });
    expect(blind.files).toEqual([]);
    expect(blind.record.omitted.find((one) => one.part === "results")).not.toHaveProperty("file");
  });
});

describe("the shared notes", () => {
  it("writes every earlier note into the file, those the offer did not list too", () => {
    const notes = Array.from({ length: 25 }, (_, i) => ({ author: "writer", text: `note ${i}`, at: i + 1, byAgent: true }));
    const { files } = assembleContext(gathered({ notes, earlierNotes: { count: 1, chars: 6, read: () => [{ author: "writer", text: "the oldest note" }] } }));
    expect(files.find((file) => file.name === "notes.md")?.text).toContain("- writer: the oldest note\n- writer: note 0\n");
  });

  it("keep every note of Brain and the newest of the agents; the earlier ones are counted and kept whole", () => {
    const notes = [{ author: "Brain", text: "Skipped a step.", at: 0, byAgent: false }, ...Array.from({ length: 25 }, (_, i) => ({ author: "writer", text: `note ${i}`, at: i + 1, byAgent: true }))];
    const { context, files, record } = assembleContext(gathered({ notes, earlierNotes: { count: 3, chars: 30 } }));
    expect(context.notes.map((note) => note.text)).toEqual(["Skipped a step.", ...Array.from({ length: AGENT_NOTES }, (_, i) => `note ${i + 5}`)]);
    expect(context.olderNotes).toEqual({ count: 8, file: "notes.md" });
    expect(files[0]?.text).toContain("- writer: note 0\n- writer: note 1\n");
    expect(files[0]?.text).not.toContain("note 5\n- writer: note 6");
    expect(record.omitted).toContainEqual({ part: "notes", why: "older", count: 8, chars: 30 + 5 * 6, file: "notes.md" });
  });

  it("are given as they are when there are few", () => {
    const { context, files } = assembleContext(gathered({ notes: [{ author: "writer", text: "one", at: 1, byAgent: true }] }));
    expect(context.notes).toEqual([{ author: "writer", text: "one", at: 1 }]);
    expect(context.olderNotes).toBeUndefined();
    expect(files).toEqual([]);
  });
});

describe("what is never cut", () => {
  it("is the goal, what done means, the findings, the answers and what people said, however long", () => {
    const long = "w".repeat(200_000);
    const rest = { directions: [{ author: "Ada", text: long, at: 1 }], answers: [{ question: long, answer: long, by: "Ada", at: 2 }], outcome: { acceptance: [{ id: "c1", text: long }], constraints: [long], deliverables: [] } };
    const { context, record, files } = assembleContext(gathered({ rest, findings: [long, long] }));
    expect(context.directions).toBe(rest.directions);
    expect(context.answers).toBe(rest.answers);
    expect(context.outcome).toBe(rest.outcome);
    expect(files).toEqual([]);
    expect(record.omitted.filter((one) => one.why !== "not-needed")).toEqual([]);
    expect(record.parts.find((one) => one.part === "findings")).toEqual({ part: "findings", chars: 400_000, count: 2 });
  });
});

describe("the workspace", () => {
  it("is told whole to a plan and a set-up, as agents to one that adds sub-tasks, and not at all to others", () => {
    const given = (over: Partial<Gathered>) => assembleContext(gathered(over)).context.catalog;
    expect(given({ kind: "plan", agent: "planner" })).toEqual(catalog);
    expect(given({ agent: "workspace-builder" })).toEqual(catalog);
    expect(given({ tools: ["task.create"] })).toEqual({ agents: catalog.agents, tools: [], plays: [] });
    expect(given({ tools: ["task.note"] })).toEqual({ agents: [], tools: [], plays: [] });
    // A check adds no task, whatever its agent could do in its own work.
    expect(given({ kind: "check", tools: ["task.create"] })).toEqual({ agents: [], tools: [], plays: [] });
    const { record } = assembleContext(gathered());
    expect(record.omitted.map((one) => [one.part, one.why, one.count])).toEqual([["agents", "not-needed", 1], ["tools", "not-needed", 1], ["plays", "not-needed", 1]]);
  });
});

describe("what is under check, and what arrived", () => {
  const call = (n: number, size = 10) => ({ tool: "echo.back", effect: "read" as const, input: { n }, output: "o".repeat(size), outcome: "succeeded" as const });

  it("lists the first calls with long inputs and answers cut, and keeps the whole of it", () => {
    const review = [{ attemptId: "a_1", agent: "writer", result: "x".repeat(20_000), toolCalls: [call(0, 5_000), ...Array.from({ length: 70 }, (_, i) => call(i + 1))], files: [] }];
    const { context, files, record } = assembleContext(gathered({ kind: "check", agent: "checker", rest: { review } }));
    const entry = context.review?.[0];
    expect(entry?.result.length).toBe(12_000);
    expect(entry?.toolCalls).toHaveLength(REVIEWED_CALLS);
    expect(entry?.callsLeft).toBe(11);
    expect(entry?.toolCalls[0]?.output).toBe(`${"o".repeat(CALL_CHARS)}\n[cut: 5000 characters in all]`);
    expect(entry?.toolCalls[1]?.input).toEqual({ n: 1 });
    expect(entry?.cut).toEqual({ chars: 20_000, file: "review/a_1.md" });
    expect(files[0]?.text).toContain(`output: ${"o".repeat(5_000)}\n`);
    expect(record.omitted.find((one) => one.part === "review")).toMatchObject({ why: "long", count: 1, file: "review/" });
  });

  it("shares a goal check's room among the results of its tasks", () => {
    const review = Array.from({ length: 10 }, (_, i) => ({ attemptId: `a_${i}`, agent: "writer", result: "x".repeat(9_000), toolCalls: [], files: [] }));
    const { context } = assembleContext(gathered({ kind: "check", agent: "checker", goalCheck: true, rest: { review } }));
    expect(context.review?.map((entry) => entry.result.length)).toEqual(Array.from({ length: 10 }, () => 6_000));
  });

  it("cuts a long payload of a wait and long words of a task of a plan, and never writes a name that leaves the folder", () => {
    const rest = {
      waits: [{ why: "the build", on: "callback" as const, status: "woken" as const, by: "callback" as const, at: 1, payload: "p".repeat(9_000) }],
      replan: { reason: "direction" as const, play: false, tasks: [{ id: "../../etc", title: "T", goal: "g".repeat(3_000), agent: "writer", after: [], state: "done", result: "short", effects: [] }] },
    };
    const { context, files } = assembleContext(gathered({ kind: "plan", agent: "planner", rest }));
    expect(context.waits?.[0]).toMatchObject({ payload: "p".repeat(4_000), cut: { chars: 9_000, file: "waits/1.txt" } });
    expect(context.replan?.tasks[0]).toMatchObject({ goal: `${"g".repeat(2_000)} [cut]`, result: "short", cut: { file: "plan/_.._etc.md" } });
    expect(files.map((file) => file.name)).toEqual(["waits/1.txt", "plan/_.._etc.md"]);
  });
});
