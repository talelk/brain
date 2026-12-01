import { describe, expect, it, vi } from "vitest";
import { runnerWorld } from "./world";

/**
 * The engines that are libraries (Pi, Claude): a runner finds out whether one is there without loading it, loads it at the first attempt,
 * and says that one that does not load is unavailable, with the reason (docs/architecture.md section 8).
 */
const loads = vi.hoisted(() => ({ pi: 0, claude: 0 }));
vi.mock("@earendil-works/pi-coding-agent", () => { loads.pi += 1; throw new Error("libvips was not found"); });
vi.mock("@anthropic-ai/claude-agent-sdk", () => { loads.claude += 1; throw new Error("the bundled program is missing"); });

describe("an engine that is a library", () => {
  it("is announced without being loaded, is loaded at its first attempt, and is gone with the reason when it does not load", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { gov, runner } = await runnerWorld({ engines: ["pi", "claude"] });
    await runner.heartbeat();
    expect(gov.hellos[0]?.engines).toEqual(["pi", "claude"]);
    expect(gov.heartbeats[0]?.engines).toEqual(["pi", "claude"]);
    expect(loads).toEqual({ pi: 0, claude: 0 });

    const offer = gov.offer({ agent: { engines: ["pi"] } });
    await runner.runOnce();
    expect(loads).toEqual({ pi: 1, claude: 0 });
    // The runner's fault and tried again, never the agent's: the record says which library and why.
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "failed", failure: { reason: "runner", cause: "setup", infrastructure: true, detail: expect.stringMatching(/engine library did not load: @earendil-works\/pi-coding-agent: .*libvips was not found/u) as string } });
    // Said at once, before the work could be offered here again.
    expect(gov.heartbeats.at(-1)?.engines).toEqual(["claude"]);
    expect(said.mock.calls.flat().join("\n")).toMatch(/runner engine pi is unavailable: engine library did not load: .*libvips was not found/u);
    await runner.heartbeat();
    expect(said.mock.calls.flat().filter((line) => String(line).startsWith("runner engine pi is unavailable"))).toHaveLength(1);

    const other = gov.offer({ agent: { engines: ["claude"] }, model: { gatewayUrl: `${gov.url}/model/v1`, routes: [{ provider: "anthropic", route: "main", contextTokens: 200_000, compactAt: 0.7 }] } });
    await runner.runOnce();
    expect(gov.completions.get(other.attemptId)).toMatchObject({ outcome: "failed", failure: { reason: "runner", cause: "setup", detail: expect.stringContaining("the bundled program is missing") as string } });
    expect(gov.heartbeats.at(-1)?.engines).toEqual([]);
    said.mockRestore();
  });
});
