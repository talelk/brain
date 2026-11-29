import { afterEach, describe, expect, it, vi } from "vitest";
import { GovernorClient } from "../../apps/runner/src/governor-client";
import { Outage } from "../../apps/runner/src/runner";

describe("a Governor that cannot be reached", () => {
  it("is told once with its cause and attempt, backs off, and ends with one reconnected line", () => {
    const lines: string[] = [];
    let now = 0;
    const outage = new Outage("http://governor:3100", () => now, (line) => lines.push(line));
    const refused = new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });
    const waits = [1, 2, 3, 4, 5, 6].map(() => outage.failed("attempt", refused, "a_1"));
    now = 42_000;
    outage.ok();
    outage.ok();
    expect(lines).toEqual(["runner attempt failed: ECONNREFUSED at http://governor:3100 (attempt a_1); retrying with backoff", "runner reconnected after 42 s"]);
    expect(waits).toEqual([3000, 6000, 12_000, 24_000, 30_000, 30_000]);
  });
});

describe("the report of an attempt that ended", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("is kept being sent long after a lease would have run out, so a Governor that comes back late still takes it; other requests give up", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
    const asked: string[] = [];
    let away = true;
    const client = new GovernorClient({ governorUrl: "http://governor.test", blobDir: "/nowhere", transport: async (input) => {
      asked.push(String(input));
      return away ? new Response("", { status: 503 }) : Response.json({ accepted: true });
    } });
    const report = client.complete("a_1", {} as Parameters<GovernorClient["complete"]>[1]);
    const other = client.claim({ freeSlots: 1 }).catch((error: unknown) => error);
    const call = client.toolCall("a_1", {} as Parameters<GovernorClient["toolCall"]>[1]).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(String(await call)).toContain("503");
    expect(String(await other)).toContain("503");
    away = false;
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(report).resolves.toEqual({ accepted: true });
  });
});
