import { DISCOVERY_ABOVE, DISCOVERY_FOUND, DISCOVERY_MATCHES, type OfferTool } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { discover } from "../../apps/runner/src/tools/discovery";
import { ECHO_SCRIPT, runnerWorld } from "./world";

/** An agent with many tools is shown the ones its task asks for and finds the others (docs/model.md, "An agent"). */
const tool = (name: string, description = `The ${name} tool.`): OfferTool => ({ name, description, effect: "read", inputSchema: { type: "object" }, files: [], network: [], secrets: [], needs: [], timeoutSeconds: 30 });
const filler = Array.from({ length: 24 }, (_, i) => tool(`crm.step${i}`, "Does one thing in the customer system."));
const MANY = [...filler, tool("task.note", "Writes a note."), tool("memory.search", "Searches memory."), tool("invoice.refund", "Refunds an invoice to a customer."), tool("host.restart", "Restarts a service.")];
const task = { title: "Refund the invoice", goal: "A customer was charged twice. Use host.restart. Refund the extra invoice." };

describe("what a session lists", () => {
  it("is every tool of an agent with few of them, or of one that asks for all", () => {
    expect(discover(MANY.slice(0, DISCOVERY_ABOVE), "auto", task)).toBeUndefined();
    expect(discover(MANY, "all", task)).toBeUndefined();
  });

  it("is the board's and memory's tools, those the task names and the best matches of its words; the rest are named, with how to reach them", () => {
    const found = discover(MANY, "auto", task)!;
    const shown = found.shown.map((one) => one.name);
    expect(shown).toEqual(expect.arrayContaining(["task.note", "memory.search", "host.restart", "invoice.refund"]));
    expect(shown.length).toBeLessThanOrEqual(3 + DISCOVERY_MATCHES);
    expect(found.meta.map((one) => one.name)).toEqual(["tools_find", "tools_call"]);
    expect(found.note).toContain(`You have ${MANY.length - shown.length} more tools that are not listed: `);
    expect(found.note).toContain("See what one takes with tools_find, then call it with tools_call.");
    expect(discover([...MANY].reverse(), "auto", task)!.shown.map((one) => one.name).sort()).toEqual([...shown].sort());
    // A name inside a longer one is not named.
    expect(discover([...MANY, tool("qa.x"), tool("qa.x.y")], "auto", { title: "x", goal: "Run qa.x.y." })!.shown.map((one) => one.name).filter((name) => name.startsWith("qa."))).toEqual(["qa.x.y"]);
  });

  it("answers a search with the forms of the tools it does not list, a few at a time, and says what there is when nothing matches", async () => {
    const found = discover(MANY, "auto", { title: "Look around", goal: "Look around." })!;
    const search = async (query: string) => JSON.parse(await found.execute("tools_find", { query }, async () => "")) as { tools: Array<{ name: string; input: unknown }>; names?: string[] };
    expect((await search("refund an invoice")).tools[0]).toMatchObject({ name: "invoice.refund", input: { type: "object" } });
    expect((await search("customer system")).tools).toHaveLength(DISCOVERY_FOUND);
    expect((await search("step17")).tools.map((one) => one.name)).toEqual(["crm.step17"]);
    expect((await search("zzzz")).names).toContain("crm.step3");
  });
});

describe("a call by name", () => {
  const offered = (gov: Awaited<ReturnType<typeof runnerWorld>>["gov"], extra: OfferTool[] = []) => [
    ...filler.map((one) => gov.tool(one.name, { description: one.description })),
    gov.tool("zulu.echo", { description: "Answers what it is given.", script: ECHO_SCRIPT, inputSchema: { type: "object", properties: { word: { type: "string" } }, required: ["word"] } }),
    ...extra,
  ];

  it("runs the tool under its own name, checking its input, and refuses a tool the agent does not have", async () => {
    const { gov, runner } = await runnerWorld();
    const tools = offered(gov);
    const other = gov.tool("secret.read", { script: ECHO_SCRIPT });
    const offer = gov.offer({
      tools: [...tools, other], agent: { tools: tools.map((one) => one.name) },
      task: { goal: ['FIXTURE tool tools_call {"name": "zulu.echo", "input": {"word": "hi"}}', 'FIXTURE tool tools_call {"name": "zulu_echo", "input": {}}', 'FIXTURE tool tools_call {"name": "secret.read", "input": {}}', "FIXTURE reply %last%"].join("\n") },
    });
    await runner.runOnce();
    // The first two are recorded under the tool's own name, as a direct call is; the third is no tool of this agent and is not made.
    expect(gov.eventsOf(offer.attemptId, "tool.call").map((event) => event.tool)).toEqual(["zulu.echo", "zulu.echo"]);
    expect(gov.eventsOf(offer.attemptId, "tool.result")).toMatchObject([{ outcome: "succeeded", output: { echo: { word: "hi" } } }, { outcome: "failed", output: { error: expect.stringContaining("The input does not fit") as string } }]);
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded", result: expect.stringContaining("There is no tool secret.read in this task.") as string });
    expect(gov.eventsOf(offer.attemptId, "status").flatMap((event) => (event.tools ? [event.tools] : []))).toEqual([{ presented: expect.any(Number) as number, of: tools.length }]);
  });

  it("asks for the approval of an effect under the tool's own name, and runs it only once approved", async () => {
    const { gov, runner } = await runnerWorld();
    const asked: string[] = [];
    gov.onToolCall = (request) => { asked.push(request.tool); return { callId: request.callId, state: "rejected", reason: "not today" }; };
    const tools = offered(gov, [gov.tool("zulu.deploy", { effect: "privileged", script: ECHO_SCRIPT })]);
    const offer = gov.offer({ tools, task: { goal: 'FIXTURE tool tools_call {"name": "zulu.deploy", "input": "{}"}\nFIXTURE reply %last%' } });
    await runner.runOnce();
    expect(asked).toEqual(["zulu.deploy"]);
    expect(gov.eventsOf(offer.attemptId, "tool.result")).toMatchObject([{ outcome: "rejected", output: { reason: "not today" } }]);
  });

  it("is not needed for a listed tool, and a tool that is not listed cannot be called directly", async () => {
    const { gov, runner } = await runnerWorld();
    const tools = offered(gov);
    // The script is in the prompt, so the task's words name zulu.echo alone: the session lists it, and not crm.step7.
    const offer = gov.offer({ tools, prompt: 'FIXTURE tool zulu.echo {"word": "named"}\nFIXTURE tool crm.step7 {}\nFIXTURE reply %last%', task: { title: "Echo", goal: "Use zulu.echo." } });
    await runner.runOnce();
    expect(gov.eventsOf(offer.attemptId, "tool.call").map((event) => event.tool)).toEqual(["zulu.echo"]);
    expect(gov.completions.get(offer.attemptId)!.result).toContain("There is no tool");
  });
});
