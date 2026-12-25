import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { JobOffer, OfferTool } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { pickEngine } from "../../apps/runner/src/attempt";
import { boundedFileText, boundedToolText, engineToolName, toolNameNote } from "../../apps/runner/src/engines/tool-calls";
import { composeTask } from "../../apps/runner/src/task-text";
import { ToolCalls } from "../../apps/runner/src/tools/calls";
import { scriptResult, secretEnvName } from "../../apps/runner/src/tools/script";
import { writeInside } from "../../apps/runner/src/working-copy";
import { tempDir } from "./git-repo";
import { ECHO_SCRIPT, markerScript, runnerWorld } from "./world";

const SCHEMA = { type: "object", properties: { container: { type: "string" }, lines: { type: "integer" }, mode: { type: "string", enum: ["fast", "slow"] }, tags: { type: "array", items: { type: "string" } } }, required: ["container"], additionalProperties: false };

describe("tool input validation", () => {
  const tool = { name: "host.logs", inputSchema: SCHEMA } as unknown as OfferTool;
  const calls = new ToolCalls({ offer: {} as JobOffer, client: {} as never, launcher: undefined, attemptDir: "", emit: () => undefined, syncState: async () => undefined, saved: async () => undefined, delivered: async () => undefined, leased: () => undefined, holdsSecret: () => false, baseCommits: () => ({}), stateCommits: () => ({}), leaseLost: () => undefined, unsandboxedForTests: false, signal: new AbortController().signal });

  it("accepts an input that fits the tool's inputs", () => {
    expect(calls.inputProblem(tool, { container: "web", lines: 100, mode: "fast", tags: ["a"] })).toBeUndefined();
    expect(calls.inputProblem(tool, { container: "web" })).toBeUndefined();
  });

  it("says what is wrong with one that does not", () => {
    expect(calls.inputProblem(tool, {})).toContain('"container" is required');
    expect(calls.inputProblem(tool, { container: 7 })).toContain('"container" must be of type string');
    expect(calls.inputProblem(tool, { container: "web", lines: 1.5 })).toContain('"lines" must be of type integer');
    expect(calls.inputProblem(tool, { container: "web", mode: "medium" })).toContain('"mode" must be one of');
    expect(calls.inputProblem(tool, { container: "web", extra: true })).toContain('"extra" is not an input');
    expect(calls.inputProblem(tool, "web")).toContain("the input must be a JSON object");
  });

  it("records a call with a wrong input as failed and never runs the tool", async () => {
    const { gov, runner, stateDir } = await runnerWorld();
    const offer = gov.offer({ tools: [gov.tool("deploy.mark", { script: markerScript(stateDir, "ran"), inputSchema: SCHEMA })], task: { goal: 'FIXTURE tool deploy.mark {"lines": 5}\nFIXTURE reply told: %last%' } });
    await runner.runOnce();
    expect(existsSync(join(stateDir, "ran"))).toBe(false);
    expect(gov.eventsOf(offer.attemptId, "tool.result")[0]).toMatchObject({ outcome: "failed", output: { error: "The input does not fit the tool's inputs: \"container\" is required" } });
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded", result: expect.stringContaining("is required") as string });
  });
});

describe("declared outputs", () => {
  const declared = { type: "object", properties: { state: { type: "string" } }, required: ["state"] };

  it("holds a script's result to the outputs the tool declares, and allows what it does not declare", () => {
    const run = (stdout: string) => scriptResult({ exitCode: 0, stdout, stderr: "", timedOut: false }, [], declared);
    expect(run('{"state": "running", "since": 3}')).toEqual({ ok: true, output: { state: "running", since: 3 } });
    expect(run('{"since": 3}')).toMatchObject({ ok: false, output: { error: "the tool's result does not fit its outputs: \"state\" is required" } });
    expect(run('{"state": 4}')).toMatchObject({ ok: false, output: { error: expect.stringContaining('"state" must be of type string') as string } });
  });

  it("tells the agent of a step what to answer, checks the answer, and lets it say it is blocked", async () => {
    const { gov, runner } = await runnerWorld();
    const schema = { type: "object", properties: { healthy: { type: "boolean" } }, required: ["healthy"] };
    const asked = (goal: string) => gov.offer({ task: { goal, outputSchema: schema } });
    const good = asked('FIXTURE json {"healthy": false}');
    const wrong = asked("FIXTURE reply all is well");
    const blocked = asked("FIXTURE reply BLOCKED: there is no runbook");
    const unsaid = asked("Check the services.");
    for (let at = 0; at < 4; at++) await runner.runOnce();
    expect(gov.completions.get(good.attemptId)).toMatchObject({ outcome: "succeeded", output: { healthy: false } });
    expect(gov.completions.get(wrong.attemptId)).toMatchObject({ outcome: "failed", failure: { reason: "engine", detail: expect.stringContaining("is not the required JSON") as string } });
    expect(gov.completions.get(blocked.attemptId)).toMatchObject({ outcome: "succeeded", result: "BLOCKED: there is no runbook" });
    // With nothing said, the fixture answers the plainest JSON that fits, so a Play with outputs runs with no model.
    expect(gov.completions.get(unsaid.attemptId)).toMatchObject({ outcome: "succeeded", output: { healthy: true } });
  });
});

describe("script tools", () => {
  it("reads a script's exit as the pack convention says", () => {
    const run = (exitCode: number, stdout: string, stderr = "", timedOut = false) => scriptResult({ exitCode, stdout, stderr, timedOut }, ["s3cret-value"]);
    expect(run(0, '{"status": 200}')).toEqual({ ok: true, output: { status: 200 } });
    expect(run(2, '{"error": "url must be https"}')).toEqual({ ok: false, output: { error: "url must be https" } });
    expect(run(1, "", "boom s3cret-value")).toEqual({ ok: false, output: { error: "the tool ended with exit code 1", stderr: "boom [redacted]" } });
    expect(run(0, "not json")).toEqual({ ok: false, output: { error: "the tool printed no JSON result", stdout: "not json" } });
    expect(run(0, '{"token": "s3cret-value"}')).toEqual({ ok: true, output: { token: "[redacted]" } });
    // A value with a newline and a quote reads differently inside a JSON string: it is removed there too.
    const multiline = scriptResult({ exitCode: 0, stdout: JSON.stringify({ key: "line one\n\"two\"" }), stderr: "", timedOut: false }, ['line one\n"two"']);
    expect(multiline).toEqual({ ok: true, output: { key: "[redacted]" } });
    // A run cut short, killed, or whose tool says it cannot tell, is unknown; one that never ran, or failed, is not.
    expect(run(-1, "", "", true)).toEqual({ ok: false, unknown: true, output: { error: "the tool ran longer than its timeout and was stopped" } });
    expect(run(137, "")).toMatchObject({ ok: false, unknown: true });
    expect(run(-1, "")).toMatchObject({ ok: false, unknown: true });
    expect(run(2, '{"error": "no answer", "unknown": true}')).toEqual({ ok: false, unknown: true, output: { error: "no answer" } });
    expect(run(127, "")).not.toHaveProperty("unknown");
  });

  it("leases a tool's declared secrets for the call, passes them as environment variables and keeps them out of the record", async () => {
    expect(secretEnvName("deploy-key")).toBe("BRAIN_SECRET_DEPLOY_KEY");
    const { gov, runner } = await runnerWorld();
    gov.secrets["deploy-key"] = "s3cret-value";
    const script = '#!/usr/bin/env bash\ncat > /dev/null\nprintf \'{"saw": "%s", "length": %s}\' "$BRAIN_SECRET_DEPLOY_KEY" "$(printf %s "$BRAIN_SECRET_DEPLOY_KEY" | wc -c)"\n';
    const offer = gov.offer({ tools: [gov.tool("deploy.show", { script, secrets: ["deploy-key"] })], task: { goal: "FIXTURE tool deploy.show {}\nFIXTURE reply %last%" } });
    await runner.runOnce();
    expect(gov.secretRequests).toEqual([{ fence: 1, name: "deploy-key", use: { tool: "deploy.show" } }]);
    expect(gov.eventsOf(offer.attemptId, "tool.result")[0]).toMatchObject({ outcome: "succeeded", output: { saw: "[redacted]", length: 12 } });
    expect(JSON.stringify([...gov.events.values()]) + gov.completions.get(offer.attemptId)!.result).not.toContain("s3cret-value");
  });

  it("does not make a call whose input holds a secret the attempt leased: nothing is run, and the record holds the mark, not the secret", async () => {
    const { gov, runner, stateDir } = await runnerWorld();
    gov.secrets["deploy-key"] = "s3cret-value";
    const show = '#!/usr/bin/env bash\ncat > /dev/null\necho \'{"ran": true}\'\n';
    const offer = gov.offer({ tools: [gov.tool("deploy.show", { script: show, secrets: ["deploy-key"] }), gov.tool("deploy.mark", { script: markerScript(stateDir, "ran"), effect: "read" })], task: { goal: 'FIXTURE tool deploy.show {}\nFIXTURE tool deploy.mark {"note": "the key is s3cret-value"}\nFIXTURE reply %last%' } });
    await runner.runOnce();
    expect(existsSync(join(stateDir, "ran"))).toBe(false);
    expect(gov.eventsOf(offer.attemptId, "tool.result")[1]).toMatchObject({ outcome: "failed", output: { error: expect.stringContaining("holds the value of a secret") as string } });
    expect(gov.eventsOf(offer.attemptId, "tool.call")[1]).toMatchObject({ input: { note: "the key is [redacted]" } });
  });

  it("refuses to run a script without a launcher outside the tests' own switch", async () => {
    const { gov, runner } = await runnerWorld({ unsandboxedForTests: false });
    const offer = gov.offer({ tools: [gov.tool("echo.back", { script: ECHO_SCRIPT })], task: { goal: "FIXTURE tool echo.back {}" } });
    await runner.runOnce();
    expect(gov.eventsOf(offer.attemptId, "tool.result")[0]).toMatchObject({ outcome: "failed", output: { error: "this runner has no launcher, so it cannot run a tool in a sandbox; the call was not made" } });
  });

  it("runs a host command through the launcher with the tool's inputs as named arguments", async () => {
    const ran: unknown[] = [];
    const launcher = {
      health: async () => ({ docker: false, missingImages: [] }), runTool: async () => { throw new Error("unused"); }, openEngine: async () => { throw new Error("unused"); },
      hostCommand: async (...args: unknown[]) => { ran.push(args); return { exitCode: 0, stdout: "web  Up 3 hours\n", stderr: "", timedOut: false }; },
    };
    const { gov, runner } = await runnerWorld({ launcher });
    const offer = gov.offer({ tools: [gov.tool("host.logs", { hostCommand: "host.logs", inputSchema: SCHEMA })], task: { goal: 'FIXTURE tool host.logs {"container": "web", "lines": 100}\nFIXTURE reply %last%' } });
    await runner.runOnce();
    expect(ran).toEqual([["host.logs", { container: "web", lines: "100" }, "read", `${offer.attemptId}-f1-call-1`, expect.any(AbortSignal)]]);
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded", result: "web  Up 3 hours" });
  });
});

describe("a tool whose answers are reused", () => {
  const cached = (gov: Awaited<ReturnType<typeof runnerWorld>>["gov"], script: string) => gov.tool("rate.lookup", { script, cached: true });
  // It says which folder it was run in.
  const SCRIPT = '#!/bin/sh\ncat > /dev/null\nprintf \'{"in": "%s"}\' "$(basename "$PWD")"\n';

  it("asks Brain before it runs, and gives the model the earlier answer, said to be reused, without running anything", async () => {
    const { gov, runner, stateDir } = await runnerWorld();
    gov.onToolCall = (request) => ({ callId: request.callId, state: "cached", output: { rate: 7 }, at: Date.UTC(2026, 10, 30, 8, 0) });
    const offer = gov.offer({ tools: [cached(gov, markerScript(stateDir, "ran"))], task: { goal: "FIXTURE tool rate.lookup {}\nFIXTURE reply %last%" } });
    await runner.runOnce();
    expect(existsSync(join(stateDir, "ran"))).toBe(false);
    expect(gov.toolCalls.map((call) => call.tool)).toEqual(["rate.lookup"]);
    expect(gov.eventsOf(offer.attemptId, "tool.result")).toMatchObject([{ outcome: "succeeded", output: { rate: 7 } }]);
    expect(gov.completions.get(offer.attemptId)!.result).toBe('{"rate":7}\n[Reused: the same call was answered at 2026-11-30T08:00:00.000Z, and nothing was run now.]');
  });

  it("runs, outside the working copy, when Brain says to; a read tool that is not cached asks nothing and runs in it", async () => {
    const { gov, runner } = await runnerWorld();
    const offer = gov.offer({ tools: [cached(gov, SCRIPT), gov.tool("echo.where", { script: SCRIPT })], task: { goal: "FIXTURE tool rate.lookup {}\nFIXTURE tool echo.where {}" } });
    await runner.runOnce();
    expect(gov.toolCalls.map((call) => call.tool)).toEqual(["rate.lookup"]);
    expect(gov.eventsOf(offer.attemptId, "tool.result")).toMatchObject([{ outcome: "succeeded", output: { in: "rate.lookup" } }, { outcome: "succeeded", output: { in: "work" } }]);
  });

  it("is given to the launcher as a run that sees its input only", async () => {
    const runs: Array<{ inputOnly?: boolean }> = [];
    const launcher = {
      health: async () => ({ docker: false, missingImages: [] }), openEngine: async () => { throw new Error("unused"); }, hostCommand: async () => { throw new Error("unused"); },
      runTool: async (run: { inputOnly?: boolean }) => { runs.push(run); return { exitCode: 0, stdout: "{}", stderr: "", timedOut: false }; },
    };
    const { gov, runner } = await runnerWorld({ launcher });
    gov.offer({ tools: [cached(gov, SCRIPT), gov.tool("echo.back", { script: ECHO_SCRIPT })], task: { goal: "FIXTURE tool rate.lookup {}\nFIXTURE tool echo.back {}" } });
    await runner.runOnce();
    expect(runs.map((run) => run.inputOnly)).toEqual([true, undefined]);
  });
});

describe("choosing an engine and naming tools", () => {
  const OPENAI = { provider: "openai-compatible", route: "open", contextTokens: 200_000, compactAt: 0.7 } as const;
  const ANTHROPIC = { provider: "anthropic", route: "opus", contextTokens: 200_000, compactAt: 0.7 } as const;
  const offer = (engines: string[], native: "none" | "read" | "all", routes: JobOffer["model"]["routes"] = [OPENAI, ANTHROPIC]) => ({ agent: { engines, native }, model: { gatewayUrl: "http://localhost/model/v1", routes } }) as unknown as JobOffer;

  it("takes only an engine that speaks the API of a model the workspace has, and calls that model", () => {
    expect(pickEngine(offer(["pi", "claude"], "none", [ANTHROPIC]), ["pi", "claude"], true)).toEqual({ id: "claude", hosting: "sandboxed", route: ANTHROPIC });
    expect(pickEngine(offer(["pi", "claude"], "none"), ["pi", "claude"], true)).toEqual({ id: "pi", hosting: "sandboxed", route: OPENAI });
    expect(pickEngine(offer(["claude"], "none"), ["claude"], true)).toEqual({ id: "claude", hosting: "sandboxed", route: ANTHROPIC });
    expect(pickEngine(offer(["pi"], "none", [ANTHROPIC]), ["pi"], true)).toBeUndefined();
    // The fixture calls no model, whatever it stands in for.
    expect(pickEngine(offer(["pi"], "none", [ANTHROPIC]), ["fixture"], false, ["pi"])).toEqual({ id: "fixture", standsFor: "pi", hosting: "fixture", route: ANTHROPIC });
  });


  it("takes the first engine of the agent's list that the runner has", () => {
    expect(pickEngine(offer(["pi", "claude"], "none"), ["claude", "fixture"], false)).toEqual({ id: "claude", hosting: "in-process", route: ANTHROPIC });
    expect(pickEngine(offer(["pi"], "none"), ["fixture"], false)).toBeUndefined();
  });

  it("gives native tools only to an engine in a sandbox, or to the fixture", () => {
    expect(pickEngine(offer(["pi"], "all"), ["pi"], false)).toBeUndefined();
    expect(pickEngine(offer(["pi"], "read"), ["pi"], true)).toEqual({ id: "pi", hosting: "sandboxed", route: OPENAI });
    expect(pickEngine(offer(["pi", "fixture"], "all"), ["pi", "fixture"], false)).toEqual({ id: "fixture", hosting: "fixture", route: OPENAI });
  });

  it("where the fixture stands in for an engine, an agent written for that engine runs on the fixture, with no model", async () => {
    expect(pickEngine(offer(["pi", "claude"], "all"), ["fixture"], false, ["pi", "claude"])).toEqual({ id: "fixture", standsFor: "pi", hosting: "fixture", route: OPENAI });
    expect(pickEngine(offer(["opencode"], "none"), ["fixture"], false, ["pi", "claude"])).toBeUndefined();
    const { gov, runner } = await runnerWorld({ fixtureFor: ["pi", "claude"] });
    expect(gov.hellos.at(-1)).toMatchObject({ engines: ["fixture", "pi", "claude"], capabilities: ["bash", "native-tools"] });
    const made = gov.offer({ agent: { engines: ["pi", "claude"], native: "read" }, task: { goal: "Describe the workspace." } });
    await runner.runOnce();
    expect(gov.completions.get(made.attemptId)).toMatchObject({ outcome: "succeeded", engine: "fixture", result: "fixture: done" });
  });

  it("gives a workspace tool a name a model API accepts, apart from the engine's own tools", () => {
    expect(engineToolName("git.open-pr")).toBe("git_open-pr");
    expect(engineToolName("read")).toBe("tool_read");
    // The prompts say `memory.search`; the model is told which name it must call.
    expect(toolNameNote([{ name: "memory.search" }, { name: "plain" }])).toContain("`memory.search` is called `memory_search`");
    expect(toolNameNote([{ name: "plain" }])).toBe("");
  });
});

describe("the task text", () => {
  it("tells an agent that runs commands which hosts they reach", async () => {
    const { gov } = await runnerWorld();
    const projects = (...networks: string[][]) => networks.map((network, at) => ({ name: `app${at}`, repo: "unused", branch: "main", access: "write" as const, network }));
    const told = (native: "all" | "read", ...networks: string[][]) => composeTask(gov.offer({ agent: { native }, projects: projects(...networks) }), { work: "/work", out: "/out" });
    expect(told("all", [])).toContain("Your commands have no network: only Brain's model gateway answers.");
    expect(told("all")).toContain("Your commands have no network");
    expect(told("all", ["registry.npmjs.org", "*.example.test"], ["pypi.org", "registry.npmjs.org"])).toContain("Your commands can reach only these hosts, and Brain's model gateway: registry.npmjs.org, pypi.org. Anything else is refused");
    expect(told("all", ["*"])).toContain("Your commands can reach any public host on the web ports (80 and 443).");
    expect(told("read", ["registry.npmjs.org"])).not.toContain("Your commands");
  });

  it("holds everything of the offer the agent is to know, under the same headings every time", async () => {
    const { gov } = await runnerWorld();
    const offer = gov.offer({
      kind: "check", task: { title: "Fix the bug", goal: "Make the test pass.", round: 2, findings: ["The test still fails."] },
      projects: [{ name: "app", repo: "unused", branch: "main", access: "write", network: [] }],
      context: {
        results: [{ taskId: "t0", title: "Investigate", result: "The cause is a typo." }], notes: [{ author: "analyst", text: "Look at line 3.", at: 1 }], directions: [],
        person: { name: "Maya", about: "Write to me in French." },
        answers: [{ question: "Which branch?", answer: "main", by: "talel", at: 2 }],
        catalog: { agents: [{ name: "worker", description: "Does the work." }], tools: [{ name: "task.note", description: "Writes a note." }], plays: [{ name: "fix-issue", description: "Fixes an issue." }] },
        review: [{ attemptId: "attempt-9", agent: "developer", result: "Fixed it.", toolCalls: [{ tool: "task.note", effect: "read", input: { text: "done" }, output: { id: "n1" }, outcome: "succeeded" }], files: [], diff: { digest: "sha256:x", bytes: 1 } }],
      },
    });
    const text = composeTask(offer, { work: "/work", out: "/out" }, new Map([["attempt-9", { path: "/work/.brain/attempt-9.patch" }]]));
    expect(text).toContain("# Where you are\n/work/<project> are the project folders");
    expect(text).toContain("Today is Friday, 1 January 2027.");
    // Work that is done again reads its own answer after the findings, to correct it and not to start over.
    const again = composeTask({ ...offer, context: { ...offer.context, previous: { result: "I renamed the field.", cut: { chars: 90_000, file: "previous.md" } } } }, { work: "/work", out: "/out", context: "/work/.workspace/context" });
    expect(again).toMatch(/1\. The test still fails\.\n\n# Your answer of the round before\n[^\n]*do that work first[^\n]*Keep what was right[^\n]*\n\nI renamed the field\.[^#]*previous\.md/u);
    // With no project, /work holds nothing that is kept: the agent is told to put its results in /out.
    expect(composeTask({ ...offer, projects: [] }, { work: "/work", out: "/out" })).toContain("/work is empty: this task has no project folder, and a file written there is lost");
    expect(text.replace(/\n\n# Where you are[\s\S]*?(?=\n\n)/u, "")).toBe([
      "[check attempt, round 2]", "# Goal\nFix the bug\n\nMake the test pass.",
      "# Who asked for this goal\nMaya started it. Below is what they wrote about themselves for every goal they start. Use it for what the goal leaves open, such as the language, the length and the reader; the goal, its directions and what done means win over it.\n\nWrite to me in French.",
      "# Findings of earlier rounds\nThis is round 2. What follows was found by earlier checks of this task, or says why a change of the plan has it done again; each point must be dealt with.\n1. The test still fails.",
      "# Results of the tasks this one waits for\n## Investigate (task t0)\nThe cause is a typo.", "# Shared notes\n- analyst: Look at line 3.",
      "# Answers to earlier questions\n- Question: Which branch?\n  Answer (talel): main",
      "# This workspace\n## Agents\n- worker: Does the work.\n## Tools\n- task.note: Writes a note.\n## Plays\n- fix-issue: Fixes an issue.",
      '# What to check\n## Result attempt-9 (by agent developer)\n### Result\nFixed it.\n### Recorded tool calls\n1. task.note (read, succeeded)\n   input: {"text":"done"}\n   output: {"id":"n1"}\n### Changes\nThe changes to the working copy are in the patch file /work/.brain/attempt-9.patch; read it.',
      "# Working copy\n- app: /work/app (branch main)\nFiles to keep as results go in /out.",
      '# Final answer\nReply with one JSON object and nothing else, no code fence:\n{"pass": true, "score": 0.9, "findings": "string"}\nAll three are always there. "score" is from 0 to 1.',
    ].join("\n\n"));
  });
});

describe("what was cut", () => {
  it("is placed whole beside the workspace for an agent that reads files, and the task says where; one that reads none is told the sizes", async () => {
    const { gov, runner } = await runnerWorld();
    const whole = gov.blob("the whole result, to the end: sentinel-end\n");
    const context = {
      results: [{ taskId: "t0", title: "Investigate", result: "the whole", cut: { chars: 44, file: "results/t0.md" } }],
      memory: [{ name: "releases", title: "How a release is announced", text: "Every release\nlists its changes." }], olderNotes: { count: 7, file: "notes.md" },
      referenced: [{ name: "results/t0.md", ...whole }, { name: "notes.md", ...gov.blob("- writer: early\n") }],
    };
    const offer = gov.offer({ agent: { native: "read" }, context, task: { goal: "FIXTURE read .workspace/context/results/t0.md\nFIXTURE reply %last%" } });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded", result: expect.stringContaining("sentinel-end") as string });
    const text = composeTask(offer, { work: "/work", out: "/out", context: "/work/.workspace/context" });
    expect(text).toContain("the whole\n[cut: 44 characters in all; the whole text is in /work/.workspace/context/results/t0.md]");
    expect(text).toContain("[7 earlier notes of agents are not shown, in /work/.workspace/context/notes.md]");
    expect(text).toContain("# From this workspace's memory\nFound by the words of this task: check that an entry applies before you rely on it.\n- How a release is announced (releases): Every release lists its changes.");
    const blind = composeTask(offer, { out: "/out" });
    expect(blind).toContain("the whole\n[cut: 44 characters in all]\n");
    expect(blind).toContain("[7 earlier notes of agents are not shown]");
  });

  it("of a tool's answer is kept whole in a file for an agent that reads files, which is told where; one that reads none is told to ask for less", async () => {
    const { gov, runner } = await runnerWorld();
    const script = `#!/usr/bin/env bash\ncat > /dev/null\npython3 -c 'import json; print(json.dumps({"pages": 9, "text": "clause\\n" * 4000 + "sentinel-end"}))'\n`;
    const file = ".workspace/context/answers/long-f1-call-1.txt";
    const reads = gov.offer({ attemptId: "long", agent: { native: "read" }, tools: [gov.tool("doc.read", { script })], task: { goal: `FIXTURE tool doc.read {}\nFIXTURE reply %last%` } });
    const whole = gov.offer({ attemptId: "whole", agent: { native: "read" }, tools: [gov.tool("doc.read", { script })], task: { goal: `FIXTURE tool doc.read {}\nFIXTURE read ${file.replace("long", "whole")}\nFIXTURE reply %last%` } });
    const blind = gov.offer({ agent: { native: "none" }, tools: [gov.tool("doc.read", { script })], task: { goal: "FIXTURE tool doc.read {}\nFIXTURE reply %last%" } });
    for (let at = 0; at < 3; at++) await runner.runOnce();
    const told = gov.completions.get(reads.attemptId)!.result;
    expect(told).toContain(`/work/${file}: search it, or read it part by part`);
    expect(told).not.toContain("sentinel-end");
    expect(told.length).toBeLessThanOrEqual(16_000);
    // The text is a file of lines, not one line of JSON.
    expect(gov.completions.get(whole.attemptId)!.result).toMatch(/^pages: 9\ntext: \nclause\nclause\n[\s\S]*sentinel-end/u);
    expect(gov.completions.get(blind.attemptId)!.result).toMatch(/Ask for something narrower if the rest matters\.\]$/u);
    // What is said beside the answer is counted with it.
    const remark = `\n[Reused: ${"x".repeat(90)}]`;
    const reused = boundedToolText("x".repeat(15_950), { keepWhole: () => "/work/a.txt", remark });
    expect([reused.length <= 16_000, reused.includes("/work/a.txt"), reused.endsWith(remark)]).toEqual([true, true, true]);
  });

  it("of a file whose first line alone is too long is cut like any answer, for no line number leads into it", () => {
    const cut = boundedFileText("x".repeat(40_000), 1);
    expect([cut.length, cut.includes("Use offset")]).toEqual([16_000, false]);
    expect(boundedFileText(`first\n${"x".repeat(40_000)}`, 7)).toBe("first\n\n[Lines 7-7 are shown. Use offset=8 to continue.]");
  });

  it("is never written along a path the agent changed while it ran", () => {
    const root = tempDir("work");
    const elsewhere = tempDir("elsewhere");
    mkdirSync(join(root, ".workspace/context/answers"), { recursive: true });
    expect(writeInside(root, ".workspace/context/answers", "a.txt", "whole")).toBe(true);
    expect(readFileSync(join(root, ".workspace/context/answers/a.txt"), "utf8")).toBe("whole");
    // The file it would write is there already, as a link: nothing is written through it.
    symlinkSync(join(elsewhere, "taken"), join(root, ".workspace/context/answers/b.txt"));
    expect(writeInside(root, ".workspace/context/answers", "b.txt", "whole")).toBe(false);
    // The folder, or one above it, is a link now.
    rmSync(join(root, ".workspace"), { recursive: true });
    mkdirSync(join(elsewhere, "context/answers"), { recursive: true });
    symlinkSync(elsewhere, join(root, ".workspace"));
    expect(writeInside(root, ".workspace/context/answers", "a.txt", "whole")).toBe(false);
    unlinkSync(join(root, ".workspace"));
    mkdirSync(join(root, ".workspace/context"), { recursive: true });
    symlinkSync(join(elsewhere, "context/answers"), join(root, ".workspace/context/answers"));
    expect(writeInside(root, ".workspace/context/answers", "a.txt", "whole")).toBe(false);
    expect([existsSync(join(elsewhere, "taken")), readdirSync(join(elsewhere, "context/answers"))]).toEqual([false, []]);
  });

  it("says in the attempt's record that the definition files could not be given", async () => {
    const { gov, runner } = await runnerWorld();
    const offer = gov.offer({ agent: { native: "read" }, snapshotDigest: `sha256:${"0".repeat(64)}`, task: { goal: "FIXTURE reply ran" } });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded" });
    expect(gov.eventsOf(offer.attemptId, "status").flatMap((event) => (event.omitted ? [event.omitted] : []))).toEqual([{ part: "workspace", why: "unreadable", count: 1, chars: 0 }]);
  });
});

describe("an agent's skills", () => {
  it("stand read-only where the agent reads, are named in its task, and are no part of its work", async () => {
    const { gov, runner } = await runnerWorld();
    const file = (path: string, text: string) => ({ path, ...gov.blob(text) });
    const offer = gov.offer({
      agent: { native: "read" },
      skills: [{ name: "ship-it", description: "How to ship.", files: [file("SKILL.md", "---\nname: ship-it\ndescription: How to ship.\n---\nShip on Tuesdays."), file("scripts/run.sh", "echo shipped\n")] }],
      task: { goal: "FIXTURE read .workspace/skills/ship-it/SKILL.md\nFIXTURE reply %last%" },
    });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded", result: expect.stringContaining("Ship on Tuesdays.") as string });
    expect(composeTask(offer, { work: "/work", out: "/out", skills: "/work/.workspace/skills" })).toContain("- ship-it (/work/.workspace/skills/ship-it/SKILL.md): How to ship.");
    expect(composeTask(offer, { out: "/out" })).not.toContain("# Skills");
  });
});
