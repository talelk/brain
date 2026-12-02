import { describe, expect, it } from "vitest";
import { checkoutOf, mayAct } from "../../scripts/brain-owner";

/** docs/architecture.md, "pnpm brain": a command of one checkout does not stop or replace the Brain another checkout started. */
describe("pnpm brain and the checkout that started a Brain", () => {
  const main = "/home/u/brain";
  const tree = "/home/u/brain/.claude/worktrees/a";

  it("recognises a bundle by its working folder and a source start by its absolute path", () => {
    expect(checkoutOf("governor", { cwd: main, cmdline: ["node", "--max-old-space-size=300", "apps/governor/dist/main.mjs"] })).toBe(main);
    expect(checkoutOf("runner", { cwd: `${main}/apps/runner`, cmdline: ["node", `${main}/apps/runner/src/main.ts`] })).toBe(main);
    expect(checkoutOf("store", { cwd: `${tree}/apps/store`, cmdline: ["node", "main.ts"] })).toBe(tree);
  });

  it("refuses another checkout's Brain unless BRAIN_HOME is set or --force is given", () => {
    const running = { governor: main };
    expect(mayAct({ running, root: main, env: {}, force: false })).toEqual({ ok: true });
    const refused = mayAct({ running, root: tree, env: {}, force: false });
    expect(refused.ok).toBe(false);
    expect(refused.ok ? "" : refused.message).toContain(main);
    expect(mayAct({ running, root: tree, env: { BRAIN_HOME: "/x" }, force: false })).toEqual({ ok: true });
    expect(mayAct({ running, root: tree, env: {}, force: true })).toEqual({ ok: true });
    expect(mayAct({ running: {}, root: tree, env: {}, force: false })).toEqual({ ok: true });
  });
});
