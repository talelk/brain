import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runTool } from "../../apps/launcher/src/tool-sandbox";
import { tempDir } from "./git-repo";

/** The launcher's proof run (docs/architecture.md section 7): a tool's `test.sh` in a tool sandbox with no network and no secret. */
const root = tempDir("attempts");
const bin = tempDir("docker");
const log = join(bin, "argv");
const options = { attemptsRoot: root, egressGrantsDir: undefined, user: "1000:1000", verifyImage: async () => undefined };
const path = process.env["PATH"];

beforeAll(() => {
  for (const folder of ["a1/tools/note.send", "a1/work"]) mkdirSync(join(root, folder), { recursive: true });
  // A stand-in for docker that records what it was asked to run.
  writeFileSync(join(bin, "docker"), `#!/bin/sh\nif [ "$1" = run ]; then printf '%s\\n' "$*" >>${log}; echo 'note.send: ok'; fi\n`);
  chmodSync(join(bin, "docker"), 0o755);
  process.env["PATH"] = `${bin}:${path}`;
});
afterAll(() => { process.env["PATH"] = path; });

const body = (more: Record<string, unknown> = {}) => ({ attemptId: "a1", tool: "note.send", requestId: "r1", egressHosts: [], input: "", timeoutMs: 5_000, secretEnv: {}, ...more });
const ran = (): string[] => readFileSync(log, "utf8").trim().split("\n");

describe("a proof run", () => {
  it("runs test.sh with no network, and a plain run runs run.sh", async () => {
    expect(await runTool(options, body({ proof: true }))).toMatchObject({ status: 200, body: { exitCode: 0, stdout: "note.send: ok" } });
    expect(ran().at(-1)).toMatch(/--network none .*\/bin\/bash \/tools\/test\.sh$/u);
    await runTool(options, body({ requestId: "r2" }));
    expect(ran().at(-1)).toMatch(/\/bin\/bash \/tools\/run\.sh$/u);
  });

  it("is refused with a host, a secret or an operation, and nothing is run", async () => {
    const before = ran().length;
    for (const more of [{ egressHosts: ["example.com"] }, { secretEnv: { BRAIN_SECRET_KEY: "value" } }, { operationId: `op_${"a".repeat(32)}` }]) {
      expect(await runTool(options, body({ proof: true, requestId: "r3", ...more }))).toMatchObject({ status: 422 });
    }
    expect(await runTool(options, body({ proof: "yes", requestId: "r4" }))).toMatchObject({ status: 422 });
    expect(ran().length).toBe(before);
  });
});
