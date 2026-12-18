import { BrainError, ERROR_STATUS, hmacSha256Hex, isDigest, MAX_UPLOAD_STRING, parseStrictJson, type ApiError, type Clock } from "@brain/contracts";
import { Hono, type Context } from "hono";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { extname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, brotliCompressSync, constants as zlib, gzip, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { visibleWorkspaces } from "./access";
import { registerGateway } from "./attempts/gateway";
import { registerAttempts, renewLeases } from "./attempts/routes";
import { offerLocalRunnerToken, registerRunners } from "./attempts/runners";
import { createAuth } from "./auth/auth";
import { ensureSetupToken, registerAuth } from "./auth/handlers";
import { registerTokens, tokenUser } from "./auth/tokens";
import { registerUsers } from "./auth/users";
import { idleCheckpoint, openDb, optimize } from "./db";
import { noteSlow } from "./slow";
import { errorFields, log } from "./log";
import { prepareQuery, Registry, runCommand, type Gov } from "./dispatch";
import { dateEventsBy, onChanged } from "./events";
import { registerHealth } from "./health/health";
import { observe } from "./health/metrics";
import { registerGithub } from "./integrations/github";
import { registerWake } from "./tasks/wait";
import { registerOutbox } from "./integrations/outbox";
import { registerDigest } from "./integrations/digest";
import { registerMemory } from "./memory/memory";
import { registerTasks } from "./tasks/handlers";
import { registerInbox } from "./tasks/inbox";
import { reconcileAtStart } from "./tasks/startup";
import { registerInsights } from "./tasks/insights";
import { registerOverview } from "./tasks/overview";
import { registerTriggers } from "./tasks/triggers";
import { registerApprovals } from "./trust/approvals";
import { registerLookups } from "./tools/lookup";
import { registerRetention } from "./trust/retention";
import { clearIncoming, fileResponse, openArtifact, readableLink } from "./trust/artifacts";
import { readCapped } from "./body-limit";
import { createReader } from "./reader/reader";
import { checkpoint, ensureAuditKey } from "./trust/audit";
import { registerTrust } from "./trust/handlers";
import { instanceKeys, storeKey } from "./trust/secrets";
import { registerUsage } from "./trust/usage";
import { registerWorkspace } from "./workspace/handlers";
import { registerPacks, restoreReleases } from "./workspace/packs";
import { reconcile } from "./workspace/store";

export interface GovernorOptions {
  readonly dataDir: string;
  /** The address people reach the Governor at; sign-in cookies and passkeys are bound to it. */
  readonly baseUrl?: string;
  /** The address engines reach the Governor at for the model gateway, when it is not `baseUrl` (a sandbox reaches the host by another name). */
  readonly gatewayUrl?: string;
  /** The address runners reach the git store at (`BRAIN_STORE_URL`). */
  readonly storeUrl?: string;
  readonly packsDir?: string;
  readonly webDist?: string;
  /** Where to leave a one-use runner token while no runner is enrolled (`BRAIN_LOCAL_RUNNER_TOKEN_FILE`): the bundled runner enrols with it, without a person. */
  readonly localRunnerTokenFile?: string;
  readonly clock?: Clock;
  /** Tests answer the Governor's outgoing requests themselves. */
  readonly fetch?: typeof fetch;
}
export interface Governor {
  readonly gov: Gov;
  readonly app: Hono;
  /** Registers work to repeat while the Governor serves (`startTimers`), under the name it is logged by. */
  every(name: string, ms: number, work: () => unknown): void;
  /** Registers work to do once when the Governor starts to serve. */
  atStart(name: string, work: () => unknown): void;
  startTimers(): void;
  close(): void;
}

const repo = (path: string): string => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const systemClock: Clock = { nowMs: () => Date.now(), monotonicMs: () => performance.now() };
const MAX_BODY = 4 * 1024 * 1024;
/** A command from a signed-in person may carry an upload: a bit over 20 MB of files is about 34 MB as base64, */
const MAX_UPLOAD_BODY = 36 * 1024 * 1024;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml",
  ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json",
};

/**
 * What the built web app sends: hashed files under /assets never change, so they are kept for a year. The build leaves a file compressed as
 * far as it goes beside each (`<file>.br`), which is sent where there is one; text with none is compressed once per file version. What is
 * kept in memory is only what compressing cost something for, and at most `PACKED_BYTES` of it: the rest is read from the file again, which
 * the system's own cache of files serves.
 */
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".json", ".svg", ".webmanifest"]);
const PACKED_BYTES = 2 * 1024 * 1024;
const packed = new Map<string, Buffer>();
let packedBytes = 0;
function keepPacked(key: string, body: Buffer): void {
  packed.set(key, body);
  packedBytes += body.byteLength;
  for (const [old, kept] of packed) {
    if (packedBytes <= PACKED_BYTES || old === key) break;
    packed.delete(old);
    packedBytes -= kept.byteLength;
  }
}
function staticResponse(file: string, path: string, acceptEncoding: string): Response {
  const type = extname(file);
  const headers: Record<string, string> = { "content-type": TYPES[type] ?? "application/octet-stream", vary: "accept-encoding", "cache-control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache" };
  if (!COMPRESSIBLE.has(type)) return new Response(Buffer.from(readFileSync(file)), { headers });
  const encoding = /\bbr\b/u.test(acceptEncoding) ? "br" : /\bgzip\b/u.test(acceptEncoding) ? "gzip" : undefined;
  if (encoding) headers["content-encoding"] = encoding;
  const built = `${file}.br`;
  // A file the build compressed is read as it is; nothing is held for it.
  if (encoding === "br" && existsSync(built)) return new Response(Buffer.from(readFileSync(built)), { headers });
  if (!encoding) return new Response(Buffer.from(readFileSync(file)), { headers });
  const key = `${file}:${statSync(file).mtimeMs}:${encoding}`;
  let body = packed.get(key);
  if (body) { packed.delete(key); packed.set(key, body); } else {
    const raw = readFileSync(file);
    body = encoding === "br" ? brotliCompressSync(raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 7 } }) : gzipSync(raw);
    keepPacked(key, body);
  }
  return new Response(Buffer.from(body), { headers });
}

/** An answer smaller than this goes as it is: it fits the first packet, compressed or not. */
const SMALL_ANSWER = 1400;
const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);
/** A JSON answer, compressed beside the event loop when it is worth it: what a page reads shrinks to a fifth or less on the way. */
async function answer(c: Context, value: object, headers: Record<string, string> = {}): Promise<Response> {
  const text = JSON.stringify(value);
  const sent = { ...headers, "content-type": "application/json", vary: "accept-encoding" };
  const accepted = c.req.header("accept-encoding") ?? "";
  const encoding = text.length < SMALL_ANSWER ? undefined : /\bbr\b/u.test(accepted) ? "br" : /\bgzip\b/u.test(accepted) ? "gzip" : undefined;
  if (!encoding) return c.body(text, 200, sent);
  const packedAnswer = encoding === "br" ? await brotli(text, { params: { [zlib.BROTLI_PARAM_QUALITY]: 4 } }) : await gzipped(text, { level: 4 });
  return c.body(new Uint8Array(packedAnswer), 200, { ...sent, "content-encoding": encoding });
}

const requestIds = new WeakMap<Request, string>();

function refusal(c: Context, e: unknown): Response {
  const error: ApiError = e instanceof BrainError ? { code: e.code, message: e.message, ...(e.problems ? { problems: e.problems } : {}) } : { code: "INTERNAL", message: "Something went wrong in Brain" };
  const status = ERROR_STATUS[error.code];
  const requestId = requestIds.get(c.req.raw);
  if (status >= 500) log("error", e instanceof BrainError ? "request.failed" : "request.unhandled", { requestId, method: c.req.method, route: c.req.path, status, ...(e instanceof BrainError ? { code: e.code, message: e.message } : errorFields(e)) });
  else if (e instanceof BrainError && e.code === "LEASE_LOST") log("warn", "runner.lease_lost", { requestId, route: c.req.path });
  else if (e instanceof BrainError && c.req.path.startsWith("/runner/") && (status === 401 || status === 403)) log("warn", "runner.rejected", { requestId, route: c.req.path, code: e.code });
  return c.json({ error }, status);
}

/** The body of a request, read as strict JSON. */
export async function readJson(request: Request, upload = false): Promise<unknown> {
  const bytes = await readCapped(request, upload ? MAX_UPLOAD_BODY : MAX_BODY);
  if (!bytes) throw new BrainError("INVALID_INPUT", "The request is too large");
  try {
    return parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes), upload ? MAX_UPLOAD_STRING : undefined);
  } catch {
    throw new BrainError("INVALID_INPUT", "The request is not valid JSON");
  }
}

export async function createGovernor(options: GovernorOptions): Promise<Governor> {
  const dataDir = resolve(options.dataDir);
  mkdirSync(join(dataDir, "workspaces"), { recursive: true, mode: 0o700 });
  const baseUrl = options.baseUrl ?? "http://localhost:3100";
  const origin = new URL(baseUrl).origin;
  const db = openDb(dataDir);
  const keys = instanceKeys(dataDir);
  const packsDir = resolve(options.packsDir ?? repo("packs"));
  const clock = options.clock ?? systemClock;
  const gov: Gov = {
    db, dataDir, baseUrl, gatewayUrl: (options.gatewayUrl ?? baseUrl).replace(/\/+$/u, ""), keys, ...(options.storeUrl ? { store: { url: options.storeUrl.replace(/\/+$/u, ""), privateKeyPem: storeKey(dataDir) } } : {}), packsDir, clock, fetch: options.fetch ?? ((input, init) => fetch(input, init)),
    auth: createAuth(db, { secret: hmacSha256Hex(keys.digests, Buffer.from("better-auth")), baseUrl }), registry: new Registry(), reader: createReader(dataDir, clock), onActivate: [], onSignedOut: [],
  };
  dateEventsBy(db, gov.clock);
  const app = new Hono();
  const timers: Array<{ name: string; ms: number; work: () => unknown }> = [];
  const starts: Array<{ name: string; work: () => unknown }> = [];
  /** Runs one piece of timed work; a failure of it is logged under its name. */
  const run = (name: string, work: () => unknown): Promise<unknown> => Promise.resolve().then(work).catch((e: unknown) => log("error", "timer.failed", { name, ...errorFields(e) }));
  const running = new Set<NodeJS.Timeout>();
  /** The open event streams, each with the person it belongs to. */
  const streams = new Map<() => void, string>();
  const governor: Governor = {
    gov, app,
    every: (name, ms, work) => void timers.push({ name, ms, work }),
    atStart: (name, work) => void starts.push({ name, work }),
    startTimers() {
      for (const { name, work } of starts) void run(name, work);
      for (const { name, ms, work } of timers) {
        // One run of a timer at a time: a run that takes longer than its period is not piled upon.
        let busy = false;
        running.add(setInterval(() => {
          if (busy) return;
          busy = true;
          const began = performance.now();
          void run(name, work).finally(() => { busy = false; noteSlow("timer", name, performance.now() - began); });
        }, ms));
      }
    },
    close() {
      for (const timer of running) clearInterval(timer);
      for (const end of [...streams.keys()]) end();
      gov.reader.close();
      if (!db.open) return;
      try { optimize(db); } catch (e) { log("warn", "db.optimize_failed", errorFields(e)); }
      db.close();
    },
  };
  app.onError((e, c) => refusal(c, e));
  // Every request has an id, sent back as x-request-id and named by the log lines about it.
  app.use("*", async (c, next) => {
    const requestId = randomUUID().slice(0, 8);
    requestIds.set(c.req.raw, requestId);
    c.header("x-request-id", requestId);
    const began = performance.now();
    await next();
    observe(c.req.path, c.res.status, (performance.now() - began) / 1000);
  });

  // A cookie is sent by the browser on its own, so a request that changes something with one must come from Brain's own pages.
  app.use("*", async (c, next) => {
    const headers = c.req.raw.headers;
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && headers.has("cookie")) {
      const from = headers.get("origin");
      const site = headers.get("sec-fetch-site");
      if (from ? from !== origin : site !== "same-origin" && site !== "none") return refusal(c, new BrainError("FORBIDDEN", "This request did not come from Brain's own pages"));
    }
    return next();
  });

  gov.onSignedOut.push((userId) => { for (const [end, owner] of [...streams]) if (owner === userId) end(); });

  // Sign-in. Accounts are made by setup, by an invitation and by a workspace admin (member.set), and what changes an account (name, password, sessions,
  // sign-out) goes through the audited commands `profile.set`, `session.revoke` and the reset links. The one route of the sign-in library the product
  // uses is the password sign-in; every other one (sign-up, passkeys, two-factor, sign-out, linked accounts) is closed.
  app.on(["GET", "POST"], "/api/auth/*", (c) => {
    if (c.req.method === "POST" && c.req.path === "/api/auth/sign-in/email") return gov.auth.handler(c.req.raw);
    return refusal(c, new BrainError("FORBIDDEN", "This is done from the Profile page"));
  });

  /** Where a request came from: when the install trusts a proxy, the last address it appended (the first is whatever the client sent), else the connection. */
  const clientIp = (c: Context): string => {
    if (process.env["BRAIN_AUTH_TRUSTED_PROXIES"]) return c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() || "unknown";
    return (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress ?? "local";
  };
  // Commands and queries also take an API token; one that no longer holds is refused rather than answered as the session beside it.
  const caller = async (c: Context) => {
    const bearer = tokenUser(db, keys.digests, gov.clock.nowMs(), c.req.raw.headers);
    if (bearer === null) throw new BrainError("UNAUTHENTICATED", "This API token is not valid: it is wrong, revoked or expired");
    return { user: bearer ?? await gov.auth.user(c.req.raw.headers), session: bearer === undefined, cookies: [] as string[], ip: clientIp(c) };
  };
  app.post("/v1/command", async (c) => {
    const who = await caller(c);
    const output = await runCommand(gov, who, await readJson(c.req.raw, who.session && who.user !== null));
    for (const cookie of who.cookies) c.header("set-cookie", cookie, { append: true });
    return c.json({ output });
  });
  // An answer carries its name as an ETag; a page that sends the name it holds is told 304, with nothing read, while it still stands.
  app.post("/v1/query", async (c) => {
    const query = prepareQuery(gov, await caller(c), await readJson(c.req.raw));
    const tag = query.revision === undefined ? undefined : `"${query.revision}"`;
    if (tag !== undefined && c.req.header("if-none-match") === tag) return c.body(null, 304, { etag: tag });
    const output = await query.read();
    return answer(c, { output }, tag === undefined ? {} : { etag: tag });
  });

  // One stream per signed-in page: a `changed` frame names a workspace that has something new, and the page reads it again. A `ping` frame
  // every 15 seconds lets the page tell a quiet stream from a dead one.
  app.get("/v1/events", async (c) => {
    const user = await gov.auth.user(c.req.raw.headers);
    if (!user) throw new BrainError("UNAUTHENTICATED", "Sign in first");
    const encoder = new TextEncoder();
    let end = (): void => undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (frame: string): void => {
          try { controller.enqueue(encoder.encode(frame)); } catch { end(); }
        };
        const stop = onChanged(db, (workspaceIds) => {
          // Worked out again only once who may see what changed.
          const mine = visibleWorkspaces(gov, user.id);
          for (const workspaceId of workspaceIds) if (mine.some((workspace) => workspace.id === workspaceId)) send(`event: changed\ndata: ${JSON.stringify({ workspaceId })}\n\n`);
        });
        const keepalive = setInterval(() => send("event: ping\ndata: {}\n\n"), 15_000);
        // The stream ends after a while so the page reconnects and its session is checked again.
        const lifetime = setTimeout(() => end(), 5 * 60_000);
        end = () => {
          stop();
          clearInterval(keepalive);
          clearTimeout(lifetime);
          streams.delete(end);
          try { controller.close(); } catch { /* already closed */ }
        };
        streams.set(end, user.id);
        c.req.raw.signal.addEventListener("abort", () => end(), { once: true });
        send(": connected\n\n");
      },
      cancel: () => end(),
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" } });
  });

  app.get("/v1/artifacts/:digest", async (c) => {
    const user = await gov.auth.user(c.req.raw.headers);
    if (!user) throw new BrainError("UNAUTHENTICATED", "Sign in first");
    const digest = c.req.param("digest");
    const link = isDigest(digest) ? readableLink(gov, digest, user.id) : undefined;
    if (!link) throw new BrainError("NOT_FOUND", "No such file");
    return fileResponse(await openArtifact(gov, digest), link.name, c.req.query("view") === "1");
  });

  // Each module registers its commands, queries, routes and timers here, before the web app's catch-all route below.
  for (const register of [registerAuth, registerUsers, registerTokens, registerWorkspace, registerPacks, registerTrust, registerUsage, registerApprovals, registerRetention, registerMemory, registerTriggers, registerTasks, registerInbox, registerOverview, registerInsights, registerRunners, registerAttempts, registerGateway, registerGithub, registerWake, registerOutbox, registerDigest, registerHealth, registerLookups]) register(governor);
  governor.every("audit.checkpoint", 15 * 60_000, () => checkpoint(gov));
  governor.every("db.checkpoint", 60_000, idleCheckpoint(db));
  governor.every("db.optimize", 24 * 3_600_000, () => optimize(db));

  ensureAuditKey(gov);
  clearIncoming(dataDir);
  ensureSetupToken(db, dataDir);
  if (options.localRunnerTokenFile) offerLocalRunnerToken(gov, resolve(options.localRunnerTokenFile));
  await restoreReleases(gov);
  await reconcile(gov);
  // Runners kept their attempts while the Governor was away: each gets a fresh lease before anything is taken back.
  renewLeases(gov);
  // Calls Brain was carrying out when it stopped are unknown now, and what is unknown goes on being settled.
  reconcileAtStart(gov);
  log("info", "governor.ready", { dataDir, baseUrl });

  // The built web app, when it is there; any other path is a page of it.
  const dist = resolve(options.webDist ?? repo("apps/web/dist"));
  app.get("*", (c) => {
    if (/^\/(?:v1|runner|api|model|hooks)(?:\/|$)/u.test(c.req.path)) return refusal(c, new BrainError("NOT_FOUND", "There is nothing at this address"));
    let path: string;
    try { path = decodeURIComponent(c.req.path); } catch { return refusal(c, new BrainError("NOT_FOUND", "There is nothing at this address")); }
    const asked = resolve(dist, `.${path}`);
    if (c.req.path.startsWith("/assets/") && !(asked.startsWith(dist + sep) && existsSync(asked))) return refusal(c, new BrainError("NOT_FOUND", "There is nothing at this address"));
    const file = asked.startsWith(dist + sep) && existsSync(asked) && statSync(asked).isFile() ? asked : join(dist, "index.html");
    if (!existsSync(file)) return refusal(c, new BrainError("NOT_FOUND", "The web app is not built (pnpm build)"));
    return staticResponse(file, file === asked ? c.req.path : "/", c.req.header("accept-encoding") ?? "");
  });
  app.notFound((c) => refusal(c, new BrainError("NOT_FOUND", "There is nothing at this address")));
  return governor;
}
