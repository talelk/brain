import { generateKeyPairSync, sign } from "node:crypto";
import { DEFAULT_SANDBOX, type RunnerResources } from "../../packages/contracts/src/resources";

/** A runner that speaks `/runner/v1` and runs nothing: what the measurements and the checks of statements claim work with. */
export type Send = (path: string, init?: RequestInit) => Promise<Response>;
export interface Runner { post<T>(route: string, body: object): Promise<T> }

const keys = generateKeyPairSync("ed25519");
export const RUNNER_STATE = { capabilities: ["bash", "python3", "curl", "native-tools"], engines: ["fixture", "pi", "claude"], slots: 4, freeSlots: 4, version: "bench" };
export const resourcesFor = (slots: number): RunnerResources => ({ memoryMb: slots * DEFAULT_SANDBOX.memoryMb, cpuMillicores: slots * DEFAULT_SANDBOX.cpuMillicores, sandbox: DEFAULT_SANDBOX });

export async function hello(send: Send, runnerId: string, engines = RUNNER_STATE.engines, slots = RUNNER_STATE.slots): Promise<Runner> {
  let session = "";
  const post = async <T>(route: string, body: object): Promise<T> => {
    const response = await send(`/runner/v1/${route}`, { method: "POST", headers: { "content-type": "application/json", ...(session ? { authorization: `Bearer ${session}` } : {}) }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  };
  const challenge = await post<{ challengeId: string; nonce: string }>("challenge", { runnerId });
  session = (await post<{ sessionToken: string }>("hello", { ...RUNNER_STATE, engines, slots, freeSlots: slots, resources: resourcesFor(slots), runnerId, challengeId: challenge.challengeId, signature: sign(null, Buffer.from(challenge.nonce), keys.privateKey).toString("base64url") })).sessionToken;
  return { post };
}

/** Enrols the runner with a token a person made (`runner.token`), and answers its id. */
export async function enrol(send: Send, token: string, name: string): Promise<string> {
  const response = await send("/runner/v1/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, name, publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString() }) });
  if (!response.ok) throw new Error(`enroll: ${response.status} ${await response.text()}`);
  return ((await response.json()) as { runnerId: string }).runnerId;
}
