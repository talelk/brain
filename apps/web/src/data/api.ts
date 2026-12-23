import { createMemo, createRenderEffect, createSignal, on, onCleanup, type Accessor } from "solid-js";
import type { ApiError, ApiResponse, CommandOutputs, CommandRequest, CommandType, ErrorCode, Problem, QueryOutputs, QueryRequest, QueryType } from "@brain/contracts";
import { ONE_WORKSPACE } from "@brain/contracts/live";
import { changeCount, invalidate, markFresh, reached, subscribe } from "./live";

/** A refusal from the Governor, or a request that never reached it (`NETWORK`). */
export class ApiFailure extends Error {
  constructor(readonly code: ErrorCode | "NETWORK", message: string, readonly problems: readonly Problem[] = []) { super(message); }
}

/** An answer and the name the Governor gave it, or that the answer the page holds under `have` still stands. */
export type Answer<O> = { readonly output: O; readonly name: string | undefined } | "unchanged";

declare global {
  /** What `index.html` asked before the app's code had arrived, by the request's text (lib/first.ts). */
  interface Window { brainFirst?: Map<string, Promise<Response>> | undefined }
}

/** The request `index.html` made, taken once by whoever asks the same; any other, and one that did not arrive, is made now. */
function send(path: string, text: string, have: string | undefined): Promise<Response> {
  const ask = (): Promise<Response> => fetch(path, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", ...(have === undefined ? {} : { "if-none-match": have }) }, body: text });
  const early = typeof window === "undefined" || have !== undefined ? undefined : window.brainFirst?.get(text);
  if (!early) return ask();
  window.brainFirst?.delete(text);
  return early.catch(ask);
}

/** How long an answer serves the next who asks the same: long enough for the parts of one page, which ask as each is drawn. */
const SHARED_MS = 2000;
/**
 * Queries on their way or just answered, by their text: the parts of a page that ask the same question share one request, as long as nothing
 * changed since it was made. What an attempt says grows without a change being told, so it is always asked for.
 */
const answered = new Map<string, Promise<Answer<unknown>>>();
function post<O>(path: string, body: unknown, have?: string): Promise<Answer<O>> {
  if (path !== "/v1/query") return post1<O>(path, body, have);
  const id = `${changeCount()}\n${have ?? ""}\n${JSON.stringify(body)}`;
  const shared = answered.get(id);
  if (shared) return shared as Promise<Answer<O>>;
  const made = post1<O>(path, body, have);
  answered.set(id, made);
  const done = (): void => { answered.delete(id); };
  made.then(() => ((body as { type?: QueryType }).type === "task.events" ? done() : void setTimeout(done, SHARED_MS)), done);
  return made;
}
async function post1<O>(path: string, body: unknown, have?: string): Promise<Answer<O>> {
  let response: Response;
  try {
    response = await send(path, JSON.stringify(body), have);
  } catch {
    reached(false);
    throw new ApiFailure("NETWORK", "");
  }
  reached(true);
  if (response.status === 304) return "unchanged";
  const answer = (await response.json().catch(() => ({ error: { code: "INTERNAL", message: "" } satisfies ApiError }))) as ApiResponse<O>;
  if ("error" in answer) throw new ApiFailure(answer.error.code, answer.error.message, answer.error.problems);
  return { output: answer.output, name: response.headers.get("etag") ?? undefined };
}
/** The output of a request that held no earlier answer, so that it is never told "unchanged". */
const outputOf = async <O>(answer: Promise<Answer<O>>): Promise<O> => (await answer as Exclude<Answer<O>, "unchanged">).output;

export function query<T extends QueryType>(type: T, input: QueryRequest<T>): Promise<QueryOutputs[T]> {
  return outputOf(post("/v1/query", { type, input }));
}

/** Sends a command, then has every screen read again at once. */
export async function command<T extends CommandType>(type: T, input: CommandRequest<T>): Promise<CommandOutputs[T]> {
  const output = await outputOf(post<CommandOutputs[T]>("/v1/command", { type, input, idempotencyKey: crypto.randomUUID() }));
  invalidate(true);
  return output;
}

export interface Loaded<T> {
  /** The last answer; kept while a newer one is on its way. */
  readonly data: Accessor<T | undefined>;
  readonly error: Accessor<ApiFailure | undefined>;
  readonly refetch: () => void;
}

/**
 * Reads now, again whenever `key` changes, and again on each live change that may touch it (`of`: the one workspace it reads; every change
 * without it). `ask` is told the name of the answer on screen, and may answer that it still stands. `key` undefined means "nothing to read
 * yet".
 */
function useRead<T>(asked: Accessor<string | undefined>, ask: (have: string | undefined) => Promise<Answer<T>>, of?: () => string | undefined): Loaded<T> {
  // A memo: `on` runs for every change of what `key` reads, so a new object that asks the same question (the session's `me` answering
  // after the remembered one) would read again and drop the answer on its way. A memo tells only a question that is another.
  const key = createMemo(asked);
  const [data, setData] = createSignal<T>();
  const [error, setError] = createSignal<ApiFailure>();
  let generation = 0;
  let seen = "";
  /** The answer on screen: what it answers and the name the Governor gave it. */
  let held: { readonly key: string; readonly name: string } | undefined;
  const read = (): void => {
    const asked = key();
    if (asked === undefined) return;
    const mine = ++generation;
    ask(held?.key === asked && data() !== undefined ? held.name : undefined).then(
      (answer) => {
        if (mine !== generation) return;
        if (answer !== "unchanged") {
          held = answer.name === undefined ? undefined : { key: asked, name: answer.name };
          // An answer equal to the one on screen changes nothing, so a quiet refresh never redraws the page.
          const text = JSON.stringify(answer.output);
          if (text !== seen || data() === undefined) { seen = text; setData(() => answer.output); }
        }
        setError(undefined);
        markFresh(Date.now());
      },
      (reason: unknown) => { if (mine === generation) setError(reason instanceof ApiFailure ? reason : new ApiFailure("INTERNAL", String(reason))); },
    );
  };
  // A render effect, not an effect: under a page whose code is still downloading, effects wait and the read would start after it.
  createRenderEffect(on(key, (now, before) => {
    if (before !== undefined && now !== before) setData(undefined);
    read();
  }));
  onCleanup(subscribe({ read, ...(of ? { of } : {}) }));
  // Asked again on purpose (a sign-in, a retry): no answer given before serves.
  return { data, error, refetch: () => { answered.clear(); read(); } };
}

/**
 * A list read by pages, kept fresh: `ask` reads the first page with the name of the answer on screen (`askFirst`), and while that page stands
 * (its counts and total move with every page) the pages held stay, so a live change that does not touch the list costs one short request.
 */
export const useAnswered = useRead;
export const askFirst = <T extends QueryType>(type: T, input: QueryRequest<T>, have: string | undefined): Promise<Answer<QueryOutputs[T]>> => post<QueryOutputs[T]>("/v1/query", { type, input }, have);

/** Whether each of these reads has said something, an answer or a refusal: what stands under them is drawn then, so that none of them pushes it down later. */
export const settled = (...reads: ReadonlyArray<Loaded<unknown>>): boolean => reads.every((read) => read.data() !== undefined || read.error() !== undefined);

/** Something read by more than one query, or none, kept fresh as a query is. */
export const useLive = <T>(key: Accessor<string | undefined>, load: () => Promise<T>, of?: () => string | undefined): Loaded<T> =>
  useRead(key, async () => ({ output: await load(), name: undefined }), of);

/**
 * One query, kept fresh. A read tells the Governor which answer the page holds, so an unchanged one is neither worked out nor sent again.
 * `input` undefined means "nothing to read yet".
 */
export function useQuery<T extends QueryType>(type: T, input: Accessor<QueryRequest<T> | undefined>): Loaded<QueryOutputs[T]> {
  const key = (): string | undefined => { const value = input(); return value === undefined ? undefined : JSON.stringify(value); };
  // A query that can show something of another workspace reads again on a change anywhere; an unchanged answer then costs one short request.
  const of = (): string | undefined => (ONE_WORKSPACE.has(type) ? (input() as { workspaceId?: string } | undefined)?.workspaceId : undefined);
  return useRead(key, (have) => post<QueryOutputs[T]>("/v1/query", { type, input: input() }, have), of);
}

export interface Action<A extends unknown[]> {
  /** Resolves true when the work succeeded; a refusal lands in `error`. */
  readonly run: (...args: A) => Promise<boolean>;
  readonly busy: Accessor<boolean>;
  readonly error: Accessor<ApiFailure | undefined>;
  readonly clear: () => void;
}

/** Wraps something a button does: busy while it runs, the refusal kept for the screen to show beside the button. */
export function useAction<A extends unknown[]>(work: (...args: A) => Promise<unknown>): Action<A> {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<ApiFailure>();
  const run = async (...args: A): Promise<boolean> => {
    if (busy()) return false;
    setBusy(true);
    setError(undefined);
    try { await work(...args); return true; }
    catch (reason) { setError(reason instanceof ApiFailure ? reason : new ApiFailure("INTERNAL", reason instanceof Error ? reason.message : String(reason))); return false; }
    finally { setBusy(false); }
  };
  return { run, busy, error, clear: () => setError(undefined) };
}

const artifacts = new Map<string, Promise<string>>();
/** The bytes of an artifact as text (a diff, a file an agent wrote). An artifact never changes, so it is read once. */
export function artifactText(digest: string): Promise<string> {
  let text = artifacts.get(digest);
  if (!text) {
    text = fetch(artifactUrl(digest), { credentials: "same-origin" }).then((response) => {
      if (!response.ok) throw new ApiFailure(response.status === 404 ? "NOT_FOUND" : "INTERNAL", "");
      return response.text();
    });
    text.catch(() => artifacts.delete(digest));
    artifacts.set(digest, text);
  }
  return text;
}
export const artifactUrl = (digest: string): string => `/v1/artifacts/${encodeURIComponent(digest)}`;
