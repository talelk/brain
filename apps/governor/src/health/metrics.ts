import { timingSafeEqual } from "node:crypto";
import { statSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { join } from "node:path";
import type { Kpi } from "@brain/contracts";
import type { Context } from "hono";
import type { Gov } from "../dispatch";
import { listRunners } from "../attempts/runners";
import { lately, type Known } from "../lately";
import { errorFields, log } from "../log";
import { slowCounts } from "../slow";
import { waitKinds } from "../tasks/queue";
import { utcDay } from "../tasks/store";
import { COST, REAL_WORK } from "../sql";

/** `GET /metrics` (docs/architecture.md section 9): what the Governor is doing, in Prometheus text, for the VictoriaMetrics beside it. */
const CACHE_MS = 15_000;
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
/** A schedule that has not started this long after its time is overdue. */
const OVERDUE_MS = 5 * 60_000;
const STARTED = Date.now();

interface Series { readonly buckets: number[]; sum: number; count: number }
/** Requests by route class and status class; process-wide, like the process. */
const requests = new Map<string, Series>();
const lag = monitorEventLoopDelay({ resolution: 20 });
let measuring = false;

/** The part of the address that says what kind of request it was: never an id. */
function routeClass(path: string): string {
  if (path === "/metrics" || path.startsWith("/health/")) return path.slice(1).split("/")[0] as string;
  return /^\/(v1\/(?:command|query|events|artifacts)|runner|model|hooks|api\/auth)(?:\/|$)/u.exec(path)?.[1] ?? "web";
}

const series = (bounds: readonly number[]): Series => ({ buckets: bounds.map(() => 0), sum: 0, count: 0 });
function add(own: Series, bounds: readonly number[], seconds: number): void {
  bounds.forEach((bound, index) => { if (seconds <= bound) own.buckets[index] = (own.buckets[index] ?? 0) + 1; });
  own.sum += seconds;
  own.count += 1;
}

/** Counts one answered request. */
export function observe(path: string, status: number, seconds: number): void {
  const key = `${routeClass(path)}\n${Math.floor(status / 100)}xx`;
  let own = requests.get(key);
  if (!own) requests.set(key, (own = series(BUCKETS)));
  add(own, BUCKETS, seconds);
}

/**
 * What the model gateway costs this process (docs/architecture.md section 6): the answers it is relaying, the bytes it has relayed, and
 * the work it does on a call before it asks the model. Together with the event loop's delay and the time of `v1/query`, they say whether
 * the gateway holds up the rest of the Governor.
 */
const GATEWAY_BUCKETS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1];
const gateway = { streams: 0, bytes: 0, overhead: series(GATEWAY_BUCKETS) };
export const gatewayStats = {
  asked: (seconds: number): void => add(gateway.overhead, GATEWAY_BUCKETS, seconds),
  opened: (): void => { gateway.streams += 1; },
  closed: (): void => { gateway.streams -= 1; },
  relayed: (bytes: number): void => { gateway.bytes += bytes; },
};

const escaped = (value: string): string => value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/\n/gu, "\\n");
const labels = (pairs: Record<string, string>): string => `{${Object.entries(pairs).map(([name, value]) => `${name}="${escaped(value)}"`).join(",")}}`;
const sizeOf = (path: string): number => { try { return statSync(path).size; } catch { return 0; } };
const one = (gov: Gov, sql: string, ...values: unknown[]): number => (gov.db.prepare(sql).get(...values) as { n: number | null }).n ?? 0;

/** Lines of the text format; a metric's HELP and TYPE are written once, before its first sample. */
class Page {
  private readonly lines: string[] = [];
  private readonly named = new Set<string>();
  head(name: string, help: string, type: string): void {
    if (this.named.has(name)) return;
    this.named.add(name);
    this.lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  }
  gauge(name: string, help: string, value: number, pairs: Record<string, string> = {}): void {
    this.head(name, help, "gauge");
    this.lines.push(`${name}${Object.keys(pairs).length ? labels(pairs) : ""} ${value}`);
  }
  counter(name: string, help: string, value: number, pairs: Record<string, string>): void {
    this.head(name, help, "counter");
    this.lines.push(`${name}${labels(pairs)} ${value}`);
  }
  raw(line: string): void { this.lines.push(line); }
  /** One series of a histogram: its buckets, their sum and count. */
  histogram(name: string, bounds: readonly number[], own: Series, pairs: Record<string, string> = {}): void {
    const named = (le: string): string => labels({ ...pairs, le });
    const rest = Object.keys(pairs).length ? labels(pairs) : "";
    bounds.forEach((bound, index) => { this.raw(`${name}_bucket${named(String(bound))} ${own.buckets[index]}`); });
    this.raw(`${name}_bucket${named("+Inf")} ${own.count}`);
    this.raw(`${name}_sum${rest} ${own.sum}`);
    this.raw(`${name}_count${rest} ${own.count}`);
  }
  text(): string { return `${this.lines.join("\n")}\n`; }
}

interface Build { readonly version: string; readonly commit: string }

/** The days the outcome measures of a scrape look back. */
const KPI_DAYS = 30;
const measured = new WeakMap<Gov, Known<Kpi[]>>();

/**
 * How long the measures of a scrape stand. Measures of 30 days move little in a quarter of an hour, and each working out starts the reading
 * thread, whose start and end leave the C library's pools a few MB fuller: a scraper asking every minute did that sixty times an hour
 * (docs/architecture.md section 11).
 */
const KPI_EVERY_MS = 15 * 60_000;

/**
 * The outcome measures of every workspace over the last 30 days (docs/model.md, "Outcome measures"), worked out by the reading worker at
 * most every fifteen minutes; none when it could not be asked.
 */
async function kpisOfBrain(gov: Gov, now: number): Promise<readonly Kpi[]> {
  let known = measured.get(gov);
  if (!known) measured.set(gov, (known = { at: -Infinity }));
  if (known.answer !== undefined && now - known.at < KPI_EVERY_MS) return known.answer;
  const ask = (): Promise<Kpi[]> => gov.reader.run("kpis", { ids: (gov.db.prepare("SELECT id FROM workspaces WHERE status='active'").all() as Array<{ id: string }>).map((row) => row.id), since: now - KPI_DAYS * 86_400_000, earlier: now - 2 * KPI_DAYS * 86_400_000 });
  try { return await lately(known, { now, ask }); } catch (error) { log("warn", "metrics.kpis_failed", errorFields(error)); return []; }
}

/** One sample for each measure that has a value: a measure that is not measured has none, never zero. */
function kpiSamples(page: Page, kpis: readonly Kpi[]): void {
  const sample = (name: string, value: number): void => page.gauge("brain_kpi", "Outcome measures of the last 30 days; cost-per-verified in millionths of a dollar. One that cannot be measured has no sample.", value, { name });
  for (const { name, now } of kpis) {
    if (now.value === null) continue;
    if (name !== "resource") sample(name, now.value);
    else { sample("resource-per-cpu-hour", now.value); if (now.perGbHour !== undefined) sample("resource-per-gb-hour", now.perGbHour); }
  }
}

function collect(gov: Gov, build: Build, now: number, kpis: readonly Kpi[]): string {
  const page = new Page();
  const { db } = gov;
  const day = utcDay(now);
  const startOfDay = Date.parse(`${day}T00:00:00Z`);

  page.gauge("brain_build_info", "Which build runs: always 1.", 1, { ...build, node: process.version });
  page.gauge("brain_uptime_seconds", "Seconds since the Governor process started.", Math.round((Date.now() - STARTED) / 1000));
  const usage = process.memoryUsage();
  page.gauge("brain_process_resident_memory_bytes", "Resident set size of the Governor process.", usage.rss);
  page.gauge("brain_process_heap_bytes", "The main thread's JavaScript heap (used, total) and what its objects hold outside it (external).", usage.heapUsed, { kind: "used" });
  page.gauge("brain_process_heap_bytes", "", usage.heapTotal, { kind: "total" });
  page.gauge("brain_process_heap_bytes", "", usage.external, { kind: "external" });
  page.gauge("brain_event_loop_lag_seconds", "Event loop delay since the last scrape: the 99th percentile and the longest.", Number.isFinite(lag.percentile(99)) ? lag.percentile(99) / 1e9 : 0, { quantile: "0.99" });
  page.gauge("brain_event_loop_lag_seconds", "", Number.isFinite(lag.max) ? lag.max / 1e9 : 0, { quantile: "1" });
  lag.reset();

  const workspaces = db.prepare("SELECT id, slug FROM workspaces WHERE status='active'").all() as Array<{ id: string; slug: string }>;
  const slug = new Map(workspaces.map((workspace) => [workspace.id, workspace.slug]));
  const named = (id: string): string => slug.get(id) ?? "archived";
  page.gauge("brain_workspaces", "Active workspaces.", workspaces.length);

  for (const row of db.prepare("SELECT workspace_id AS w, state, COUNT(*) AS n FROM tasks GROUP BY workspace_id, state").all() as Array<{ w: string; state: string; n: number }>) {
    page.gauge("brain_tasks", "Tasks now, by workspace and state.", row.n, { workspace: named(row.w), state: row.state });
  }
  // Today's rows are read workspace by workspace along the index of their moment, however long the history before it.
  for (const [result, column, where] of [["started", "created_at_ms", ""], ["done", "finished_at_ms", "AND t.state='done'"], ["failed", "finished_at_ms", "AND t.state='failed'"]] as const) {
    page.gauge("brain_goals_today", "Goals (root tasks) started, done or failed since 00:00 UTC.", one(gov, `SELECT COUNT(*) AS n FROM workspaces w CROSS JOIN tasks t ON t.workspace_id = w.id AND t.${column} >= ? WHERE t.parent_id IS NULL ${where} AND ${REAL_WORK("t.created_by")}`, startOfDay), { result });
  }
  for (const row of db.prepare("SELECT kind, state, COUNT(*) AS n FROM attempts WHERE created_at_ms >= ? GROUP BY kind, state").all(startOfDay) as Array<{ kind: string; state: string; n: number }>) {
    page.gauge("brain_attempts_today", "Attempts made since 00:00 UTC, by kind and state.", row.n, { kind: row.kind, state: row.state });
  }
  for (const row of db.prepare(`SELECT w.id AS w, COALESCE(SUM(u.input_tokens),0) AS input, COALESCE(SUM(u.output_tokens),0) AS output, COALESCE(SUM(u.cached_input_tokens),0) AS cached, COALESCE(SUM(${COST}),0) AS micro FROM workspaces w CROSS JOIN usage u ON u.workspace_id = w.id AND u.day=? GROUP BY w.id`).all(day) as Array<{ w: string; input: number; output: number; cached: number; micro: number }>) {
    const workspace = named(row.w);
    page.gauge("brain_tokens_today", "Model tokens used today (UTC), by workspace and direction.", row.input, { workspace, direction: "input" });
    page.gauge("brain_tokens_today", "", row.output, { workspace, direction: "output" });
    page.gauge("brain_tokens_today", "", row.cached, { workspace, direction: "cached_input" });
    page.gauge("brain_micro_usd_today", "Model cost today (UTC) in millionths of a dollar, by workspace.", row.micro, { workspace });
  }
  page.gauge("brain_approvals_pending", "Approvals waiting for a person.", one(gov, "SELECT COUNT(*) AS n FROM approvals WHERE state='pending'"));

  for (const [kind, n] of waitKinds(gov)) page.gauge("brain_tasks_waiting", "Tasks that wait to start, by why (docs/model.md, the queue).", n, { wait: kind });
  const oldest = (db.prepare("SELECT MIN(created_at_ms) AS at FROM attempts WHERE state='queued' AND available_at_ms <= ?").get(now) as { at: number | null }).at;
  page.gauge("brain_oldest_queued_seconds", "Age of the longest-queued attempt that is due; 0 when none is. One that waits for its next try is left out.", oldest === null ? 0 : Math.max(0, Math.round((now - oldest) / 1000)));
  page.gauge("brain_schedules_overdue", "Scheduled Plays whose time passed more than five minutes ago and that have not started.", one(gov, "SELECT COUNT(*) AS n FROM triggers WHERE kind='schedule' AND next_run_at_ms IS NOT NULL AND next_run_at_ms < ?", now - OVERDUE_MS));

  const runners = listRunners(gov);
  const online = runners.filter((runner) => runner.online);
  page.gauge("brain_runners", "Enrolled runners, and how many are online.", runners.length, { state: "enrolled" });
  page.gauge("brain_runners", "", online.length, { state: "online" });
  page.gauge("brain_runner_slots", "Slots of the online runners.", online.reduce((sum, runner) => sum + runner.slots, 0));
  page.gauge("brain_runner_free_slots", "Free slots of the online runners.", online.reduce((sum, runner) => sum + runner.freeSlots, 0));
  const memory = (state: "capacity" | "reserved"): number => online.reduce((sum, runner) => sum + (runner.resources ? (state === "capacity" ? runner.resources.memoryMb : runner.resources.reservedMemoryMb) : 0), 0);
  page.gauge("brain_runner_memory_mb", "Memory of the online runners, in MB: what they may hold at once and what their attempts hold.", memory("capacity"), { state: "capacity" });
  page.gauge("brain_runner_memory_mb", "", memory("reserved"), { state: "reserved" });

  const file = join(gov.dataDir, "brain.db");
  kpiSamples(page, kpis);
  page.gauge("brain_sqlite_bytes", "Size of the SQLite file and of its write-ahead log.", sizeOf(file), { file: "db" });
  page.gauge("brain_sqlite_bytes", "", sizeOf(`${file}-wal`), { file: "wal" });
  page.gauge("brain_audit_events", "Length of the audit chain.", one(gov, "SELECT MAX(seq) AS n FROM events"));
  for (const [kind, n] of Object.entries(slowCounts())) page.counter("brain_slow_total", "Timers and transactions that took over a second since the Governor started.", n, { kind });

  page.head("brain_http_request_duration_seconds", "Time to answer a request, by route class and status class.", "histogram");
  for (const [key, own] of [...requests].sort(([a], [b]) => a.localeCompare(b))) {
    const [route, status] = key.split("\n") as [string, string];
    page.histogram("brain_http_request_duration_seconds", BUCKETS, own, { route, status });
  }
  page.gauge("brain_gateway_streams", "Model answers the gateway is relaying now.", gateway.streams);
  page.head("brain_gateway_bytes_total", "Bytes of model answers the gateway relayed since the Governor started.", "counter");
  page.raw(`brain_gateway_bytes_total ${gateway.bytes}`);
  page.head("brain_gateway_overhead_seconds", "Work on a model call before the model is asked: the token, the limits, the body and the database.", "histogram");
  page.histogram("brain_gateway_overhead_seconds", GATEWAY_BUCKETS, gateway.overhead);
  return page.text();
}

const cached = new WeakMap<Gov, { at: number; text: string }>();

/** The route's answer. It does not exist (404) without BRAIN_METRICS_TOKEN, nor for a request that came through a proxy: a scraper reaches the Governor directly. */
export async function metricsResponse(gov: Gov, c: Context, build: Build): Promise<Response> {
  const token = process.env["BRAIN_METRICS_TOKEN"];
  if (!token || c.req.header("x-forwarded-for") !== undefined || c.req.header("x-real-ip") !== undefined) {
    return c.json({ error: { code: "NOT_FOUND", message: "There is nothing at this address" } }, 404);
  }
  const given = Buffer.from(/^Bearer (.+)$/u.exec(c.req.header("authorization") ?? "")?.[1] ?? "");
  const wanted = Buffer.from(token);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return c.json({ error: { code: "UNAUTHENTICATED", message: "A metrics token is required" } }, 401);
  if (!measuring) { lag.enable(); measuring = true; }
  const now = gov.clock.nowMs();
  let hit = cached.get(gov);
  if (!hit || now - hit.at >= CACHE_MS) {
    const kpis = await kpisOfBrain(gov, now);
    cached.set(gov, (hit = { at: now, text: collect(gov, build, now, kpis) }));
  }
  return new Response(hit.text, { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" } });
}
