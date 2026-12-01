import type { Task, ToolCallResponse } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver, type Turn } from "./driver";
import { createHarness, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/** The answers of a `read` tool whose file says `cache` are reused only while they may hold (docs/model.md, "A tool"). */
const clock = testClock();
const lookup = (more = ""): string => `description = "Looks a rate up."\neffect = "read"\ncache = "1h"\n${more}[inputs.code]\ntype = "string"\nrequired = true\n`;
const deploy = 'description = "Restarts it."\neffect = "privileged"\n';
const play = 'title = "One"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = "Do the work."\n';

let harness: Harness;
let driver: Driver;
let alpha: string;
let beta: string;

const setUp = async (name: string): Promise<string> => (await makeWorkspace(harness, name, {
  agents: { dev: { tools: ["rate.lookup", "fx.lookup", "deploy.restart"] } }, plays: { one: play },
  tools: { "rate.lookup": lookup(), "fx.lookup": lookup('secrets = ["fx"]\n'), "deploy.restart": deploy },
})).workspaceId;
/** One attempt of the agent: what its script saw, and the record of its task. */
const attempt = async <T>(workspaceId: string, script: (turn: Turn) => Promise<T>): Promise<{ saw: T; task: Task }> => {
  let saw: T | undefined;
  driver.script({ dev: async (turn) => { saw = await script(turn); return "Done."; } });
  const goal = (await harness.admin.command("task.create", { workspaceId, play: "one" })).taskId;
  await driver.drain();
  return { saw: saw as T, task: await getTask(harness.admin, workspaceId, step(await getTask(harness.admin, workspaceId, goal), "work").id) };
};
/** Asks to run the tool; run and reported with `rate` when Brain says to run it. */
const ask = (turn: Turn, code: string, rate: number, tool = "rate.lookup"): Promise<ToolCallResponse> => turn.tool(tool, { code }, { rate });
const state = (answer: ToolCallResponse): [string, unknown] => [answer.state, answer.output];

beforeAll(async () => {
  harness = await createHarness({ clock });
  alpha = await setUp("Alpha");
  beta = await setUp("Beta");
  await harness.admin.command("secret.set", { workspaceId: alpha, name: "fx", value: "one" });
  driver = await enrolRunner(harness, { checker: () => pass() });
});
afterAll(() => harness.close());

describe("a cached read tool", () => {
  it("answers the same call from an earlier run, recorded as reused, and never for longer than its time from that run", async () => {
    const first = await attempt(alpha, (turn) => ask(turn, "EUR", 1));
    expect(state(first.saw)).toEqual(["approved", undefined]);
    const ranAt = first.task.toolCalls[0]?.at as number;
    clock.advance(40 * 60_000);
    const second = await attempt(alpha, async (turn) => [await ask(turn, "EUR", 2), await ask(turn, "USD", 3)]);
    expect(second.saw.map(state)).toEqual([["cached", { rate: 1 }], ["approved", undefined]]);
    expect(second.saw[0]?.at).toBeGreaterThanOrEqual(ranAt);
    expect(second.task.toolCalls.map((call) => [call.outcome, call.output, call.reusedFrom])).toEqual([["succeeded", { rate: 1 }, second.saw[0]?.at], ["succeeded", { rate: 3 }, undefined]]);
    // The reuse made no new answer: 65 minutes after the run the call is run again, though it was reused 25 minutes ago.
    clock.advance(25 * 60_000);
    expect(state((await attempt(alpha, (turn) => ask(turn, "EUR", 4))).saw)).toEqual(["approved", undefined]);
  });

  it("is run again after its secret changes, and never answers another workspace", async () => {
    await attempt(alpha, (turn) => ask(turn, "TND", 1, "fx.lookup"));
    expect((await attempt(alpha, (turn) => ask(turn, "TND", 2, "fx.lookup"))).saw.state).toBe("cached");
    clock.advance(1000);
    await harness.admin.command("secret.set", { workspaceId: alpha, name: "fx", value: "two" });
    expect((await attempt(alpha, (turn) => ask(turn, "TND", 3, "fx.lookup"))).saw.state).toBe("approved");
    await attempt(alpha, (turn) => ask(turn, "GBP", 1));
    expect((await attempt(beta, (turn) => ask(turn, "GBP", 2))).saw.state).toBe("approved");
  });

  it("is run again once an approved effect of the workspace ends, and not for one that was refused", async () => {
    await attempt(alpha, (turn) => ask(turn, "CHF", 1));
    const effect = async (decision: "approve" | "reject", workspaceId = alpha): Promise<void> => {
      await attempt(workspaceId, async (turn) => {
        const asked = await turn.tool("deploy.restart", {});
        const [approval] = (await harness.admin.query("approvals.list", { workspaceId, state: "pending" })).approvals;
        await harness.admin.command("approval.decide", { workspaceId, approvalId: approval!.id, decision, subjectDigest: approval!.subjectDigest, reason: "now" });
        if (decision === "approve") await turn.ran(asked.callId, "succeeded", { done: true });
      });
    };
    clock.advance(1000);
    await effect("reject");
    expect((await attempt(alpha, (turn) => ask(turn, "CHF", 2))).saw.state).toBe("cached");
    // An effect of another workspace changes nothing here.
    clock.advance(1000);
    await effect("approve", beta);
    expect((await attempt(alpha, (turn) => ask(turn, "CHF", 2))).saw.state).toBe("cached");
    clock.advance(1000);
    await effect("approve");
    // A run that starts in the same millisecond an effect ends is not trusted either.
    expect((await attempt(alpha, (turn) => ask(turn, "CHF", 2))).saw.state).toBe("approved");
    clock.advance(1);
    expect((await attempt(alpha, (turn) => ask(turn, "CHF", 3))).saw.state).toBe("approved");
    clock.advance(1000);
    expect((await attempt(alpha, (turn) => ask(turn, "CHF", 4))).saw.output).toEqual({ rate: 3 });
  });

  it("never answers a run that reaches other hosts: one granted no \"*\" because the data became restricted", async () => {
    const brain = (more: string) => `${more}[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "https://model.example/v1"\nmodel = "fixture"\ndata = "restricted"\n`;
    const gamma = (await makeWorkspace(harness, "Gamma", { agents: { dev: { tools: ["web.rate"] } }, plays: { one: play }, tools: { "web.rate": lookup('network = ["rates.example", "*"]\n') }, brain: brain("") })).workspaceId;
    expect((await attempt(gamma, (turn) => ask(turn, "EUR", 1, "web.rate"))).saw.state).toBe("approved");
    expect((await attempt(gamma, (turn) => ask(turn, "EUR", 2, "web.rate"))).saw.state).toBe("cached");
    await harness.admin.command("file.write", { workspaceId: gamma, files: [{ path: "brain.toml", content: `name = "Gamma"\npacks = ["core"]\n${brain('data = "restricted"\n')}` }] });
    expect((await attempt(gamma, (turn) => ask(turn, "EUR", 3, "web.rate"))).saw.state).toBe("approved");
  });

  it("answers again the same when asked twice under one id, and a failed run answers nothing", async () => {
    await attempt(alpha, async (turn) => { const asked = await turn.tool("rate.lookup", { code: "JPY" }); await turn.ran(asked.callId, "failed", { error: "down" }); });
    expect((await attempt(alpha, (turn) => ask(turn, "JPY", 1))).saw.state).toBe("approved");
    const twice = await attempt(alpha, async (turn) => {
      const body = { callId: "again", tool: "rate.lookup", input: { code: "JPY" } };
      return [await turn.post<ToolCallResponse>("tool-call", body), await turn.post<ToolCallResponse>("tool-call", body)];
    });
    expect(twice.saw.map(state)).toEqual([["cached", { rate: 1 }], ["cached", { rate: 1 }]]);
    expect(twice.task.toolCalls).toHaveLength(1);
  });

  it("is refused for a tool that changes something, one Brain runs, and a time past seven days", async () => {
    const write = (toml: string) => harness.admin.command("file.write", { workspaceId: alpha, files: [{ path: "tools/rate.lookup/tool.toml", content: toml }] });
    await expect(write(lookup().replace('effect = "read"', 'effect = "write"'))).rejects.toMatchObject({ problems: [expect.objectContaining({ message: expect.stringContaining("only the answer of a read tool is reused") as string })] });
    await expect(write(lookup().replace('"1h"', '"8d"'))).rejects.toMatchObject({ problems: [expect.objectContaining({ message: expect.stringContaining("at most 7d") as string })] });
    await expect(write(lookup('runs = "brain"\n'))).rejects.toMatchObject({ problems: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("with no working copy") as string })]) as unknown });
  });
});
