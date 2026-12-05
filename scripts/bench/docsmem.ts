import { randomBytes } from "node:crypto";
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { bundle } from "../bundle.mjs";
import { signedIn, startBrain, wait } from "./processes";

/**
 * What attaching documents costs the Governor, and what holding many of them costs each change of the workspace's folder (docs/architecture.md section 5):
 * the peak and the level after of its anonymous memory, and the time. Usage: pnpm exec tsx scripts/bench/docsmem.ts <seeded folder of resident.ts> <folder to work in> <port> [MB to attach].
 */
const [from, home, port, megabytes] = [resolve(process.argv[2] as string), resolve(process.argv[3] as string), Number(process.argv[4]), Number(process.argv[5] ?? 40)];
rmSync(home, { recursive: true, force: true });
cpSync(from, home, { recursive: true });
await bundle(["governor", "runner"]);
const brain = await startBrain(home, { parts: ["governor"], port, env: {}, slots: 2 });
const anon = (pid: number): number => Number(/RssAnon:\s+(\d+)/u.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) / 1024;
try {
  const api = await signedIn(brain);
  const w = (JSON.parse(readFileSync(join(home, "workspaces.json"), "utf8")) as string[])[0] as string;
  const pid = brain.parts.governor?.pid as number;
  const measure = async (name: string, run: () => Promise<unknown>): Promise<void> => {
    let peak = 0;
    const timer = setInterval(() => { peak = Math.max(peak, anon(pid)); }, 20);
    const began = performance.now();
    for (let n = 0; n < 3; n += 1) { await run(); }
    clearInterval(timer);
    const ms = (performance.now() - began) / 3;
    await wait(3000);
    console.log(`${name.padEnd(28)} peak ${peak.toFixed(0)} MB, after ${anon(pid).toFixed(0)} MB, ${ms.toFixed(0)} ms each`);
  };
  await wait(3000);
  console.log(`start ${anon(pid).toFixed(0)} MB`);
  let at = 0;
  const attach = async (): Promise<void> => {
    const documents = Array.from({ length: 5 }, () => ({ name: `doc-${at++}.md`, content: Buffer.from(randomBytes(1_000_000).toString("hex").slice(0, 1_000_000)).toString("base64") }));
    await api.command("task.create", { workspaceId: w, goal: "Read the documents.", documents } as never);
  };
  await measure("file.write small (no docs)", () => api.command("file.write", { workspaceId: w, files: [{ path: "memory/x.md", content: `---\ntype: Note\n---\n\n${Math.random()}\n` }] }));
  for (let held = 0; held < megabytes; held += 5) await measure(`attach 5 (${held} MB held)`, attach);
  console.log(`attached ${at} documents of 1 MB`);
  await wait(3000);
  await measure("file.write small (docs)", () => api.command("file.write", { workspaceId: w, files: [{ path: "memory/x.md", content: `---\ntype: Note\n---\n\n${Math.random()}\n` }] }));
  await measure("attach 5 more", attach);
  await measure("workspace.files", () => api.query("workspace.files", { workspaceId: w }));
  await measure("task.create plain", () => api.command("task.create", { workspaceId: w, goal: "Look." } as never));
} finally { await brain.stop(); }
