import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";
import { makeWorkspace, testClock } from "./work";

/** GET /metrics (docs/architecture.md section 9): absent without a token, closed to a request that came through a proxy, and the measures in Prometheus text. */
let harness: Harness;
beforeAll(async () => { harness = await createHarness(); });
afterAll(() => harness.close());
afterEach(() => { delete process.env["BRAIN_METRICS_TOKEN"]; delete process.env["BRAIN_COMMIT"]; });

const scrape = (headers: Record<string, string> = {}) => harness.anonymous.fetch("/metrics", { headers });
const bearer = { authorization: "Bearer scrape-token-123" };

describe("metrics", () => {
  it("answers 404 while no token is set, even to a request that sends one", async () => {
    expect((await scrape(bearer)).status).toBe(404);
  });

  it("asks for the bearer token, and answers a request that came through the proxy with 404 even then", async () => {
    process.env["BRAIN_METRICS_TOKEN"] = "scrape-token-123";
    expect((await scrape()).status).toBe(401);
    expect((await scrape({ authorization: "Bearer scrape-token-124" })).status).toBe(401);
    expect((await scrape({ ...bearer, "x-forwarded-for": "203.0.113.9" })).status).toBe(404);
  });

  it("says which commit runs, in the build series and on the Health screen", async () => {
    process.env["BRAIN_METRICS_TOKEN"] = "scrape-token-123";
    process.env["BRAIN_COMMIT"] = "0123456789abcdef0123456789abcdef01234567";
    const { workspaceId } = await makeWorkspace(harness, "Built");
    expect((await harness.admin.query("health", { workspaceId })).version).toBe("0.1.0+0123456789ab");
    expect(await (await scrape(bearer)).text()).toMatch(/brain_build_info\{version="0\.1\.0",commit="0123456789abcdef0123456789abcdef01234567",node="v/u);
  });

  it("lists the tasks, the queue, the runners, the database and the requests served", async () => {
    process.env["BRAIN_METRICS_TOKEN"] = "scrape-token-123";
    await harness.admin.query("overview", {});
    const response = await scrape(bearer);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    const text = await response.text();
    for (const name of ["brain_build_info", "brain_uptime_seconds", "brain_workspaces", "brain_goals_today", "brain_approvals_pending", "brain_oldest_queued_seconds", "brain_schedules_overdue", "brain_runners", "brain_runner_free_slots", "brain_sqlite_bytes", "brain_audit_events", "brain_event_loop_lag_seconds", "brain_process_resident_memory_bytes", "brain_process_heap_bytes"]) {
      expect(text).toContain(`# TYPE ${name} gauge`);
    }
    expect(text).toMatch(/brain_http_request_duration_seconds_count\{route="v1\/query",status="2xx"\} [1-9]/u);
    expect(text).not.toContain("scrape-token-123");
  });

  it("works the outcome measures out at most every fifteen minutes, so that a scraper does not start the reading thread every minute", async () => {
    process.env["BRAIN_METRICS_TOKEN"] = "scrape-token-123";
    const clock = testClock();
    const own = await createHarness({ clock });
    try {
      const reader = own.governor.gov.reader;
      const run = reader.run.bind(reader);
      let asked = 0;
      reader.run = ((job, input) => { if (job === "kpis") asked += 1; return run(job, input); }) as typeof reader.run;
      const counts: number[] = [];
      for (const minutes of [0, 1, 13, 1]) {
        clock.advance(minutes * 60_000);
        expect((await own.anonymous.fetch("/metrics", { headers: bearer })).status).toBe(200);
        counts.push(asked);
      }
      expect(counts).toEqual([1, 1, 1, 2]);
    } finally { own.close(); }
  });
});
