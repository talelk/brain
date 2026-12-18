/** A signed-in person's access to a running Brain over its public API, for the operator's scripts. */
export interface BrainClient {
  command(type: string, input: unknown): Promise<unknown>;
  query(type: string, input?: unknown): Promise<unknown>;
}
type Answer = { output?: unknown; error?: { code: string; message: string; problems?: unknown } };

/** The longest one call is given: a release of a large pack is the slowest there is. */
const CALL_MS = 120_000;

/** The proxy in front of the Governor had no answer from it: trying again later may work. */
class Unreachable extends Error {}

/** Whether an error is one a later try may not meet: a connection that failed or timed out, never an answer of Brain that refuses. */
export function transient(error: unknown): boolean {
  if (error instanceof Unreachable) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  const code = String((error.cause as { code?: unknown } | undefined)?.code ?? (error as { code?: unknown }).code ?? "");
  return ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"].includes(code)
    || (error.message === "fetch failed" && code === "");
}

/** How long to wait before try `n + 1` (from 1): twice as long each time, from `firstMs`. */
export const backoff = (n: number, firstMs = 5000): number => firstMs * 2 ** (n - 1);

/**
 * Runs `work` until it succeeds, at most `tries` times, waiting longer after each try that failed on the connection. Any other error ends it
 * at once. `work` must be safe to repeat.
 */
export async function retrying<T>(work: () => Promise<T>, { tries = 4, firstMs = 5000, wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms)), say = (text: string) => console.error(text) }: { tries?: number; firstMs?: number; wait?: (ms: number) => Promise<void>; say?: (text: string) => void } = {}): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await work();
    } catch (error) {
      if (n >= tries || !transient(error)) throw error;
      const ms = backoff(n, firstMs);
      const code = (error as { cause?: { code?: unknown } }).cause?.code;
      say(`try ${n} of ${tries} failed on the connection (${error instanceof Error ? error.message : String(error)}${typeof code === "string" ? `: ${code}` : ""}); trying again in ${Math.round(ms / 1000)} s`);
      await wait(ms);
    }
  }
}

/**
 * Signs in at `url` with an e-mail and a password. A call that fails on the connection is tried again (`retrying`); a command keeps its
 * idempotency key across its tries, so the Governor makes it once whichever try reached it.
 */
export async function signIn(url: string, email: string, password: string, retry: Parameters<typeof retrying>[1] = {}): Promise<BrainClient> {
  const base = url.replace(/\/$/u, "");
  let cookie = "";
  const call = (path: string, body: unknown): Promise<unknown> => retrying(() => once(path, body), retry);
  const once = async (path: string, body: unknown): Promise<unknown> => {
    const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify(body), signal: AbortSignal.timeout(CALL_MS) });
    if ([502, 503, 504].includes(response.status)) throw new Unreachable(`${base} answered ${response.status}: the Governor behind it does not answer`);
    const set = response.headers.getSetCookie();
    if (set.length > 0) cookie = set.map((entry) => entry.split(";")[0]).join("; ");
    const text = await response.text();
    try { return JSON.parse(text) as unknown; } catch { return text; }
  };
  await call("/api/auth/sign-in/email", { email, password });
  if (cookie === "") throw new Error(`could not sign in to ${base}`);
  return {
    async command(type, input) {
      const idempotencyKey = crypto.randomUUID();
      const answer = (await call("/v1/command", { type, input, idempotencyKey })) as Answer;
      if (answer.error) throw new Error(`${type}: ${answer.error.message} ${JSON.stringify(answer.error.problems ?? "")}`);
      return answer.output;
    },
    async query(type, input = {}) {
      const answer = (await call("/v1/query", { type, input })) as Answer;
      if (answer.error) throw new Error(`${type}: ${answer.error.message}`);
      return answer.output;
    },
  };
}
