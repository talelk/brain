import { AgentFile, sandboxOf, steppedUp, type RunnerResources, type SnapshotManifest, type VerifyItem } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { reservationOf } from "../../apps/governor/src/attempts/placement";

/** What an attempt reserves of a runner (docs/model.md, "Where work runs"). */
const most = { memoryMb: 4096, cpuMillicores: 2000 };

describe("an agent's sandbox", () => {
  it("follows native when the file says nothing, so an agent that runs commands keeps the runner's whole sandbox", () => {
    expect(sandboxOf({ native: "none" }, most)).toEqual({ memoryMb: 512, cpuMillicores: 500 });
    expect(sandboxOf({ native: "read" }, most)).toEqual({ memoryMb: 1024, cpuMillicores: 1000 });
    expect(sandboxOf({ native: "all" }, most)).toEqual(most);
  });

  it("is a profile or memory and CPU of its own, never more than the runner gives", () => {
    expect(sandboxOf({ native: "all", resources: { profile: "light" } }, most)).toEqual({ memoryMb: 512, cpuMillicores: 500 });
    expect(sandboxOf({ native: "none", resources: { profile: "build" } }, most)).toEqual(most);
    expect(sandboxOf({ native: "none", resources: { memory_mb: 3000 } }, most)).toEqual({ memoryMb: 3000, cpuMillicores: 500 });
    expect(sandboxOf({ native: "read", resources: { memory_mb: 100_000, cpus: 16 } }, most)).toEqual(most);
    expect(sandboxOf({ native: "read" }, { memoryMb: 800, cpuMillicores: 600 })).toEqual({ memoryMb: 800, cpuMillicores: 600 });
  });

  it("is refused when it names a profile and numbers, and its keys are optional", () => {
    const agent = { description: "An agent." };
    expect(AgentFile.safeParse(agent).success).toBe(true);
    expect(AgentFile.safeParse({ ...agent, resources: { memory_mb: 2048, cpus: 1.5 } }).success).toBe(true);
    expect(AgentFile.safeParse({ ...agent, resources: { profile: "light", memory_mb: 2048 } }).success).toBe(false);
    expect(AgentFile.safeParse({ ...agent, resources: { memory_mb: 64 } }).success).toBe(false);
  });

  it("takes the next size up, once it ran out", () => {
    expect(steppedUp({ memoryMb: 512, cpuMillicores: 500 }, 512, most)).toEqual({ memoryMb: 1024, cpuMillicores: 1000 });
    expect(steppedUp({ memoryMb: 1024, cpuMillicores: 1000 }, 1024, most)).toEqual(most);
    expect(steppedUp({ memoryMb: 2000, cpuMillicores: 500 }, 2000, most)).toEqual(most);
  });
});

describe("what an attempt reserves", () => {
  const manifest = {
    agents: { dev: { native: "all" }, thinker: { native: "none" } },
    tools: { script: {}, inside: { runs: "brain" }, host: { host_command: "restart" } },
  } as unknown as SnapshotManifest;
  const runner: RunnerResources = { memoryMb: 8192, cpuMillicores: 4000, sandbox: most };
  const attempt = (agent: string, payload: object) => ({ agent, payload_json: JSON.stringify(payload) });
  const verify = (...items: Array<Pick<VerifyItem, "kind"> & { tool?: string }>) => ({ verify: { items, files: [] } });

  it("is the agent's sandbox for work, a tool sandbox for an approved script call, and nothing for a call with no sandbox", () => {
    expect(reservationOf(manifest, attempt("thinker", {}), runner)).toEqual({ memoryMb: 512, cpuMillicores: 500 });
    const act = (tool: string) => reservationOf(manifest, attempt("dev", { act: { tool } }), runner);
    expect([act("script"), act("inside"), act("host")]).toEqual([{ memoryMb: 1024, cpuMillicores: 1000 }, { memoryMb: 0, cpuMillicores: 0 }, { memoryMb: 0, cpuMillicores: 0 }]);
  });

  it("is the larger of the commands' sandbox and a tool's for a check that verifies by running", () => {
    expect(reservationOf(manifest, attempt("thinker", verify({ kind: "command" })), runner)).toEqual({ memoryMb: 512, cpuMillicores: 500 });
    expect(reservationOf(manifest, attempt("thinker", verify({ kind: "command" }, { kind: "tool", tool: "script" })), runner)).toEqual({ memoryMb: 1024, cpuMillicores: 1000 });
    expect(reservationOf(manifest, attempt("dev", verify({ kind: "tool", tool: "inside" })), runner)).toEqual({ memoryMb: 0, cpuMillicores: 0 });
  });

  it("never passes what the runner may hold, and is nothing a runner can give once its most ran out", () => {
    expect(reservationOf(manifest, attempt("dev", {}), { memoryMb: 2000, cpuMillicores: 1000, sandbox: most })).toEqual({ memoryMb: 2000, cpuMillicores: 1000 });
    expect(reservationOf(manifest, attempt("thinker", { recovery: { over: 512 } }), runner)).toEqual({ memoryMb: 1024, cpuMillicores: 1000 });
    expect(reservationOf(manifest, attempt("dev", { recovery: { over: 4096 } }), runner)).toBeNull();
  });
});
