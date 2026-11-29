/** A signed-in person's access to a running Brain over its public API, for the operator's scripts. */
export interface BrainClient {
  command(type: string, input: unknown): Promise<unknown>;
  query(type: string, input?: unknown): Promise<unknown>;
}
type Answer = { output?: unknown; error?: { code: string; message: string; problems?: unknown } };

/** Signs in at `url` with an e-mail and a password. */
export async function signIn(url: string, email: string, password: string): Promise<BrainClient> {
  const base = url.replace(/\/$/u, "");
  let cookie = "";
  const call = async (path: string, body: unknown): Promise<unknown> => {
    const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify(body) });
    const set = response.headers.getSetCookie();
    if (set.length > 0) cookie = set.map((entry) => entry.split(";")[0]).join("; ");
    const text = await response.text();
    try { return JSON.parse(text) as unknown; } catch { return text; }
  };
  await call("/api/auth/sign-in/email", { email, password });
  if (cookie === "") throw new Error(`could not sign in to ${base}`);
  return {
    async command(type, input) {
      const answer = (await call("/v1/command", { type, input, idempotencyKey: crypto.randomUUID() })) as Answer;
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
