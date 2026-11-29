import { AgentFile, BrainFile, PlayFile, ToolFile } from "@brain/contracts";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import { agentToml, brainOf, brainToml, playToml, toolToml } from "../../apps/web/src/lib/files";

/** Editing in the app writes the file (docs/model.md): what a form saves reads back as what it was given, left alone settings included. */
describe("a file saved by a form says what the file said", () => {
  it("brain.toml keeps a project read only, what each may reach, the trust domain and the checkpoint", () => {
    const brain = BrainFile.parse({
      name: "W", runner_domain: "prod", limits: { checkpoint: "6h", checkpoint_timeout: "2h", goal_spend_usd: 2.5, goal_tokens: 5000, goal_active_time: "90m", goal_elapsed_time: "7d", max_subtasks: 0, max_depth: 2 },
      project: [{ name: "closed", repo: "https://x.test/a.git", access: "read" }, { name: "open", repo: "https://x.test/b.git", network: ["*"] }, { name: "listed", repo: "https://x.test/c.git", network: ["registry.npmjs.org"] }],
    });
    const saved = brainToml(brainOf({ ...brain, models: brain.model, projects: brain.project, github: null, teams: null, packs: [] } as never));
    expect(BrainFile.parse(parse(saved))).toEqual(brain);
    // No network is the default and is not written; a grant of any public host is.
    expect((parse(saved) as { project: Array<{ network?: string[] }> }).project.map((project) => project.network)).toEqual([undefined, ["*"], ["registry.npmjs.org"]]);
  });
  it("a tool keeps its network: none is left out, a grant is written", () => {
    for (const network of [[], ["*"], ["api.github.com"]]) {
      const tool = ToolFile.parse({ description: "x", effect: "read", network });
      const saved = toolToml(tool);
      expect(ToolFile.parse(parse(saved))).toEqual(tool);
      expect(saved.includes("network")).toBe(network.length > 0);
    }
  });
  it("a Play keeps its checkpoint, its budget, what a step requires and its rounds", () => {
    for (const max_rounds of [1, 2, 3]) {
      const play = PlayFile.parse({ title: "P", checkpoint: "6h", budget: { goal_tokens: 1000, goal_elapsed_time: "2d" }, step: [{ id: "a", agent: "x", goal: "g", max_rounds, requires: ["notes-*"] }] });
      expect(PlayFile.parse(parse(playToml(play)))).toEqual(play);
    }
  });
  it("a Play keeps what done means and what verifies a step, and a project its verify commands", () => {
    const play = PlayFile.parse({
      title: "P", inputs: { system: { type: "string", required: true } },
      outcome: { acceptance: ["{{system}} is \"fast\"", "A baseline is measured"], deliverables: ["diagnosis.md"] },
      step: [{ id: "a", agent: "x", goal: "g", outputs: { ok: { type: "boolean" } }, verify: [{ file: "diagnosis.md" }, { command: "pnpm test -- --reporter=dot", project: "shop" }, { tool: "http.check", with: { url: "https://x.test", retries: 0, headers: { accept: "" } }, expect: 'result.state == "up"' }] }, { id: "b", agent: "x", goal: "h", verify: [{ command: "make" }] }],
    });
    expect(PlayFile.parse(parse(playToml(play)))).toEqual(play);
    const brain = BrainFile.parse({ name: "W", project: [{ name: "shop", repo: "https://x.test/a.git", verify: ["pnpm lint", "pnpm test"] }] });
    expect(BrainFile.parse(parse(brainToml(brainOf({ ...brain, models: brain.model, projects: brain.project, github: null, teams: null, packs: [] } as never))))).toEqual(brain);
  });
  it("a tool and a Play step keep their outputs", () => {
    const outputs = { state: { type: "string", required: true }, names: { type: "array", items: { type: "string" } } };
    const tool = ToolFile.parse({ description: "x", effect: "read", outputs, inputs: { name: { type: "string", required: true } } });
    expect(ToolFile.parse(parse(toolToml(tool)))).toEqual(tool);
    const play = PlayFile.parse({ title: "P", step: [{ id: "a", agent: "x", goal: "g", outputs }, { id: "b", agent: "x", goal: "h", after: ["a"] }] });
    expect(PlayFile.parse(parse(playToml(play)))).toEqual(play);
  });
  it("an agent on the standard engines names none", () => {
    const agent = AgentFile.parse({ description: "x" });
    expect(agentToml(agent)).not.toContain("engine");
    expect(AgentFile.parse(parse(agentToml(agent)))).toEqual(agent);
  });
  it("an agent keeps model_in_commands", () => {
    const agent = AgentFile.parse({ description: "x", engine: ["pi"], native: "all", model_in_commands: true, limits: { spend_usd: 1 } });
    expect(AgentFile.parse(parse(agentToml(agent)))).toEqual(agent);
  });
});
