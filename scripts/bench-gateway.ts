import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { JobOffer, ModelTokenResponse } from "../packages/contracts/src/index";
import { bundle } from "./bundle.mjs";
import { connectModel, freePort, signedIn, startBrain, wait } from "./bench/processes";
import { enrol, hello, resourcesFor, RUNNER_STATE, type Send } from "./bench/runner";
import { seedInto } from "./bench/seed";

/**
 * What the model gateway costs the rest of the Governor (docs/wiki/plan-reliability-and-weight.md, "The model gateway"): a bundled Governor
 * with seeded goals, a model that answers every call with a stream of a hundred pieces a second, and that many runs calling it at once,
 * while a person's queries go on. For each number of streams it reports the 95th percentile of `v1/query`, the 99th of the event loop's
 * delay and the processor the Governor used.
 *
 *   pnpm exec tsx scripts/bench-gateway.ts [--streams 0,4,8,16,32] [--seconds 30] [--goals 1000] [--out bench/gateway.json]
 */
const { values } = parseArgs({ options: { streams: { type: "string", default: "0,4,8,16,32" }, seconds: { type: "string", default: "30" }, goals: { type: "string", default: "1000" }, out: { type: "string" } } });
const counts = values.streams.split(",").map(Number);
// The page of measures is kept for fifteen seconds, so a window shorter than that would read the one before.
const seconds = Math.max(20, Number(values.seconds));
const goals = Number(values.goals);
const slots = Math.max(...counts, 1);
const TOKEN = "bench-metrics-token";
const CHUNK = `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "Seeded words of a streamed answer, about as long as a few tokens. " } }] })}\n\n`;

/** A model: every call is a stream of a piece every 10 ms until the window ends, then the usage and the end. */
function fakeModel(until: () => number): Server {
  return createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      if (!request.url?.endsWith("/chat/completions")) { response.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}'); return; }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const timer = setInterval(() => {
        if (Date.now() < until()) { response.write(CHUNK); return; }
        clearInterval(timer);
        response.end(`data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n`);
      }, 10);
      response.on("close", () => clearInterval(timer));
    });
  });
}

const percentile = (list: number[], p: number): number => { const sorted = [...list].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? 0; };
const round = (n: number): number => Math.round(n * 10) / 10;

const home = mkdtempSync(join(tmpdir(), "brain-gateway-"));
let windowEnds = 0;
const model = fakeModel(() => windowEnds);
try {
  await bundle(["governor"]);
  const modelPort = await freePort();
  await new Promise<void>((done) => model.listen(modelPort, "127.0.0.1", done));
  const env = { BRAIN_METRICS_TOKEN: TOKEN };
  let brain = await startBrain(home, { parts: ["governor"], env });
  let api = await signedIn(brain);
  const workspaceId = (await api.query("me", {})).workspaces[0]!.id;
  await connectModel(api, workspaceId, `http://127.0.0.1:${modelPort}/v1`);
  await brain.stop();
  await seedInto(brain.data, workspaceId, { suspended: goals, finished: goals });
  brain = await startBrain(home, { parts: ["governor"], env });
  api = await signedIn(brain);

  const send: Send = (path, init) => fetch(`${brain.url}${path}`, init);
  const { token } = await api.command("runner.token", { name: "gateway" });
  const runnerId = await enrol(send, token, "gateway");
  const runner = await hello(send, runnerId, RUNNER_STATE.engines, slots);
  for (let at = 0; at < slots; at += 1) await api.command("task.create", { workspaceId, goal: `Stream number ${at}` });
  const held: Array<{ offer: JobOffer; token: string }> = [];
  while (held.length < slots) {
    const { offer } = await runner.post<{ offer: JobOffer | null }>("claim", { freeSlots: slots - held.length });
    if (!offer) throw new Error(`only ${held.length} of ${slots} runs could be claimed`);
    await runner.post(`attempts/${offer.attemptId}/ack`, { fence: offer.fence, engine: "fixture" });
    const { token: modelToken } = await runner.post<ModelTokenResponse>(`attempts/${offer.attemptId}/model-token`, { fence: offer.fence });
    held.push({ offer, token: modelToken });
  }
  // The runs keep their leases for as long as the bench goes on.
  const renew = setInterval(() => {
    for (const run of held) void runner.post(`attempts/${run.offer.attemptId}/renew`, { fence: run.offer.fence }).catch(() => undefined);
    void runner.post("heartbeat", { ...RUNNER_STATE, slots, resources: resourcesFor(slots), freeSlots: 0, running: held.map((run) => run.offer.attemptId) }).catch(() => undefined);
  }, 15_000);

  const metrics = async (): Promise<(name: string) => number> => {
    const text = await (await fetch(`${brain.url}/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } })).text();
    return (name) => Number(text.split("\n").find((line) => line.startsWith(`${name} `))?.slice(name.length + 1) ?? Number.NaN);
  };
  const task = held[0]!.offer.task.id;
  const queries = [
    () => api.query("overview", {}), () => api.query("inbox", {}), () => api.query("tasks.list", { workspaceId, rootsOnly: true, limit: 50 }),
    () => api.query("task.get", { workspaceId, taskId: task, view: "summary" }), () => api.query("queue", { workspaceId }),
  ];
  const rows: Array<Record<string, number>> = [];
  for (const streams of counts) {
    await wait(16_000 - 1000);
    await metrics();
    await wait(1000);
    const before = await metrics();
    windowEnds = Date.now() + seconds * 1000;
    const calls = held.slice(0, streams).map(async (run) => {
      const answer = await fetch(`${brain.url}/model/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${run.token}`, "content-type": "application/json" }, body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "x".repeat(40_000) }] }) });
      if (!answer.ok) throw new Error(`model call: ${answer.status} ${await answer.text()}`);
      await answer.arrayBuffer();
    });
    const times: number[] = [];
    for (let at = 0; Date.now() < windowEnds; at += 1) {
      const began = performance.now();
      await queries[at % queries.length]!();
      times.push(performance.now() - began);
      await wait(40);
    }
    await Promise.all(calls);
    const after = await metrics();
    rows.push({
      streams, queries: times.length, queryP50Ms: round(percentile(times, 0.5)), queryP95Ms: round(percentile(times, 0.95)),
      lagP99Ms: round(after('brain_event_loop_lag_seconds{quantile="0.99"}') * 1000), lagMaxMs: round(after('brain_event_loop_lag_seconds{quantile="1"}') * 1000),
      relayedMB: round((after("brain_gateway_bytes_total") - before("brain_gateway_bytes_total")) / 1_048_576),
    });
    console.log(rows.at(-1));
  }
  clearInterval(renew);
  console.table(rows);
  if (values.out) { const out = resolve(values.out); mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), seconds, goals, rows }, null, 2)}\n`); console.log(`written to ${out}`); }
  await brain.stop();
} finally {
  model.closeAllConnections();
  model.close();
  rmSync(home, { recursive: true, force: true });
}
