import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { JobOffer } from "../../packages/contracts/src";
import { createGovernor } from "../../apps/governor/src/app";
import { takeDue } from "../../apps/governor/src/tasks/store";
import { enrol, hello, type Send } from "./runner";
import { seed } from "./seed";

/**
 * Attempts that stream their messages and pages that watch them (docs/architecture.md, "drafts"): a runner holds `--attempts` running
 * attempts, each posting a draft every 500 ms, while `--viewers` pages read the events of one goal the way the goal page does (once a second, and
 * after each change), and a person creates goals and claims. It prints the p95 of each and the Governor's resident memory. Usage:
 *
 *   pnpm exec tsx scripts/bench/stream.ts --dir <empty folder> [--attempts 200] [--viewers 30] [--seconds 20] [--port 3174]
 *
 * No model is called and nothing is started but the Governor, in this process.
 */
const { values } = parseArgs({ options: { dir: { type: "string" }, attempts: { type: "string", default: "200" }, viewers: { type: "string", default: "30" }, seconds: { type: "string", default: "20" }, port: { type: "string", default: "3174" } } });
if (!values.dir) throw new Error("--dir names the folder to make the Brain in");
const dir = resolve(values.dir);
if (existsSync(dir) && readdirSync(dir).length > 0 && !existsSync(join(dir, "brain.db"))) throw new Error(`${dir} holds something else than a Brain: name another folder`);
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const [attempts, viewers, seconds, port] = [values.attempts, values.viewers, values.seconds, values.port].map(Number) as [number, number, number, number];
const base = `http://127.0.0.1:${port}`;
const governor = await createGovernor({ dataDir: dir, baseUrl: base, fetch: (async () => Response.json({ data: [] })) as typeof fetch });
const send: Send = (path, init = {}) => Promise.resolve(governor.app.fetch(new Request(`${base}${path}`, init)));
let cookie = "";
async function api<T>(kind: "command" | "query", type: string, input: object): Promise<T> {
  const response = await send(`/v1/${kind}`, { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ type, input, ...(kind === "command" ? { idempotencyKey: randomUUID() } : {}) }) });
  if (!cookie) cookie = response.headers.getSetCookie().map((one) => one.split(";")[0]).join("; ");
  const answer = (await response.json()) as { output?: T; error?: { message: string } };
  if (answer.error) throw new Error(`${type}: ${answer.error.message}`);
  return answer.output as T;
}
const percentile = (sorted: readonly number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? 0;
const report = (name: string, times: number[]): void => { times.sort((a, b) => a - b); console.log(`${name.padEnd(34)} n=${String(times.length).padStart(6)}  p50 ${percentile(times, 0.5).toFixed(1).padStart(7)}  p95 ${percentile(times, 0.95).toFixed(1).padStart(7)}  max ${(times.at(-1) ?? 0).toFixed(1).padStart(7)} ms`); };
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

await api("command", "setup.create", { token: readFileSync(join(dir, "setup.token"), "utf8").trim(), name: "Maya", email: "maya@example.com", password: "correct horse battery" });
const { workspaceId } = await api<{ workspaceId: string }>("command", "workspace.create", { name: "Stream", packs: ["base"] });
const { content } = await api<{ content: string }>("query", "file.read", { workspaceId, path: "brain.toml" });
await api("command", "file.write", { workspaceId, files: [{ path: "brain.toml", content: `${content.replace(/daily_spend_usd = \d+/u, "daily_spend_usd = 0")}\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "https://model.example/v1"\nmodel = "bench"\n` }] });
const token = (await api<{ token: string }>("command", "runner.token", { name: "stream" })).token;
const runner = await hello(send, await enrol(send, token, "stream"), undefined, attempts);
const me = await api<{ user: { id: string } }>("query", "me", {});
const goals = seed(governor.gov, { workspaceId, person: me.user.id, agent: "worker", queued: attempts + 50 }).queued;
takeDue(governor.gov.db);

const claimTimes: number[] = [];
const held: Array<{ offer: JobOffer; after: number }> = [];
for (let at = 0; at < attempts; at += 1) {
  const began = performance.now();
  const claimed = await runner.post<{ offer: JobOffer | null }>("claim", { freeSlots: 1 });
  claimTimes.push(performance.now() - began);
  if (!claimed.offer) throw new Error(`only ${held.length} attempts could be claimed`);
  await runner.post(`attempts/${claimed.offer.attemptId}/ack`, { fence: claimed.offer.fence, engine: claimed.offer.agent.engines[0] ?? "pi" });
  held.push({ offer: claimed.offer, after: 0 });
}
report("claim, attempts being taken", claimTimes);

const memory = (): number => process.memoryUsage().rss / 1048576;
const rssBefore = memory();
const text = "A message being written, word by word. ".repeat(40);
let running = true;
const draftTimes: number[] = [];
const eventTimes: number[] = [];
const commandTimes: number[] = [];
const claimDuring: number[] = [];
const drafting = held.map(async (one, at) => {
  await wait((at * 500) / held.length);
  let words = 1;
  while (running) {
    const began = performance.now();
    await runner.post(`attempts/${one.offer.attemptId}/events`, { fence: one.offer.fence, events: [], draft: { after: one.after, text: text.slice(0, (words += 7) % text.length || 7) } });
    draftTimes.push(performance.now() - began);
    await wait(500);
  }
});
// A page: one goal's running attempt read once a second, as the goal page does while it is open (the same goal for all of them, as a public workspace's viewers).
const watching = Array.from({ length: viewers }, async (_, at) => {
  const one = held[at % Math.min(held.length, 5)] as { offer: JobOffer; after: number };
  const taskId = one.offer.task.id;
  while (running) {
    const began = performance.now();
    await api("query", "task.events", { workspaceId, taskId, attemptId: one.offer.attemptId, after: 0, limit: 200 });
    eventTimes.push(performance.now() - began);
    await wait(1000);
  }
});
const person = (async () => {
  let next = 0;
  while (running) {
    let began = performance.now();
    await api("command", "task.steer", { workspaceId, taskId: goals[next++ % goals.length], priority: "high" });
    commandTimes.push(performance.now() - began);
    began = performance.now();
    await runner.post("claim", { freeSlots: 1 });
    claimDuring.push(performance.now() - began);
    await wait(250);
  }
})();
await wait(seconds * 1000);
running = false;
await Promise.all([...drafting, ...watching, person]);
report("draft post", draftTimes);
report(`task.events (${viewers} pages)`, eventTimes);
report("command task.steer", commandTimes);
report("claim, with drafts coming", claimDuring);
const size = (await import("../../apps/governor/src/attempts/drafts")).draftsOf(governor.gov.db).size;
console.log(`${held.length} attempts streaming ${(draftTimes.length / seconds).toFixed(0)} drafts a second; drafts held ${size.drafts} (${(size.chars / 1048576).toFixed(2)} MB of text); resident ${rssBefore.toFixed(0)} to ${memory().toFixed(0)} MB (this process, with the load generator)`);
governor.close();
