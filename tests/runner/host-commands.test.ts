import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { loadHostCommands, resolveHostCommand } from "../../apps/launcher/src/host-commands";
import type { Launcher } from "../../apps/runner/src/launcher-client";
import { tempDir } from "./git-repo";
import { runnerWorld } from "./world";

/** Host commands (docs/model.md, "A tool"): only those the operator's file lists exist, and no value of a call ever becomes shell text. */
const here = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const fileOf = (commands: Record<string, unknown>): string => {
  const path = join(tempDir("host-commands"), "host-commands.json");
  writeFileSync(path, JSON.stringify({ commands }));
  return path;
};
const command = (argv: readonly string[], args: Record<string, string> = { value: "^[a-z]+$" }) => ({ argv, effect: "read", args });

describe("the operator's host-command file", () => {
  it("is the only source of commands: without it, or when it is not there, there is none", () => {
    expect([loadHostCommands(undefined).size, loadHostCommands(join(tempDir("none"), "absent.json")).size]).toEqual([0, 0]);
    for (const name of ["host.run", "host.status", "host.restart"]) expect(resolveHostCommand(loadHostCommands(undefined), name, {}, "read")).toEqual({ ok: false, status: 404, error: `host command ${name} is not declared by the operator` });
  });

  it("offers exactly the commands it lists, with arguments that match its patterns", () => {
    const table = loadHostCommands(fileOf({ "disk.free": { argv: ["df", "-h", "{path}"], effect: "read", args: { path: "^/[a-z]+$" } } }));
    expect([...table.keys()]).toEqual(["disk.free"]);
    expect(resolveHostCommand(table, "disk.free", { path: "/srv" }, "read")).toMatchObject({ ok: true, argv: ["df", "-h", "/srv"] });
    expect(resolveHostCommand(table, "disk.free", { path: "/srv; rm -rf /" }, "read")).toMatchObject({ ok: false, status: 422 });
    expect(resolveHostCommand(table, "host.status", {}, "read")).toMatchObject({ ok: false, status: 404 });
  });

  it.each<[string, string[]]>([
    ["sh -c", ["sh", "-c", "{value}"]],
    ["a shell by its path, in a longer command line", ["/bin/bash", "-c", "systemctl status {value}"]],
    ["grouped options", ["bash", "-lc", "echo {value}"]],
    ["options between -c and the command", ["bash", "-c", "-o", "pipefail", "cat {value}"]],
    ["a shell inside a container", ["docker", "exec", "web", "sh", "-c", "cat {value}"]],
    ["a shell started by env", ["env", "LANG=C", "zsh", "-c", "{value}"]],
    ["su", ["su", "nobody", "--command=cat {value}"]],
  ])("refuses a placeholder inside a shell command line: %s", (_name, argv) => {
    expect(() => loadHostCommands(fileOf({ bad: command(argv) }))).toThrow(/inside a shell command line/u);
  });

  it("refuses a placeholder as the program, and keeps a script whose arguments are placeholders", () => {
    expect(() => loadHostCommands(fileOf({ bad: command(["{value}", "-h"]) }))).toThrow(/the file names the program/u);
    const table = loadHostCommands(fileOf({ fine: command(["sh", "-c", 'du -sh "$1"', "sh", "{value}"]), plain: command(["grep", "-c", "{value}", "/etc/hosts"]) }));
    expect(resolveHostCommand(table, "fine", { value: "srv" }, "read")).toMatchObject({ ok: true, argv: ["sh", "-c", 'du -sh "$1"', "sh", "srv"] });
    expect(table.size).toBe(2);
  });

  it("as shipped for the demo, holds every command of the sre pack and never touches Brain's containers; the example loads too", () => {
    const demo = loadHostCommands(here("deploy/demo/host-commands.json"));
    const tools = here("packs/sre/io.github.talelk.brain/tools");
    const named = readdirSync(tools).flatMap((name) => { const tool = parseToml(readFileSync(join(tools, name, "tool.toml"), "utf8")) as { host_command?: string; effect: string }; return tool.host_command ? [[tool.host_command, tool.effect]] : []; });
    expect([...demo].map(([name, entry]) => [name, entry.effect]).sort()).toEqual(named.sort());
    for (const container of ["brain-governor-1", "brain-egress-proxy", "0123456789ab"]) expect(resolveHostCommand(demo, "host.restart", { container }, "privileged")).toMatchObject({ ok: false, status: 422 });
    expect(resolveHostCommand(demo, "host.restart", { container: "web-1" }, "privileged")).toMatchObject({ ok: true, argv: ["docker", "restart", "web-1"] });
    expect(resolveHostCommand(demo, "host.redeploy", { stack: "brain" }, "privileged")).toMatchObject({ ok: false });
    expect(loadHostCommands(here("deploy/host-commands.example.json")).size).toBeGreaterThan(0);
  });
});

describe("a runner", () => {
  const launcher = (hostCommands: string[]): Launcher => ({ health: async () => ({ docker: false, missingImages: [], hostCommands }), runTool: async () => { throw new Error("unused"); }, hostCommand: async () => { throw new Error("unused"); }, openEngine: async () => { throw new Error("unused"); } });

  it("states the host commands its launcher offers, and none that its own settings claim", async () => {
    const { gov } = await runnerWorld({ capabilities: ["bash", "host:host.run"], launcher: launcher(["host.status", "disk.free"]) });
    expect(gov.hellos[0]?.capabilities).toEqual(["bash", "native-tools", "host:host.status", "host:disk.free"]);
    const { gov: none } = await runnerWorld({ capabilities: ["bash", "host:host.run"] });
    expect(none.hellos[0]?.capabilities).toEqual(["bash", "native-tools"]);
  });
});
