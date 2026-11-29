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

  it.each<[string, string[]]>([
    ["behind env", ["env", "{value}"]],
    ["behind sudo and its options", ["sudo", "-u", "nobody", "-n", "{value}"]],
    ["behind timeout", ["timeout", "5", "{value}"]],
    ["run as another user", ["runuser", "-u", "nobody", "--", "{value}"]],
    ["behind two wrappers", ["nice", "-n", "5", "env", "LANG=C", "{value}"]],
    ["run by find", ["find", "/tmp", "-exec", "{value}", ";"]],
    ["run in a container", ["docker", "exec", "web", "{value}"]],
    ["the image that runs", ["docker", "run", "--rm", "{value}"]],
    ["run in a pod", ["kubectl", "exec", "web", "--", "{value}"]],
    ["a remote shell", ["ssh", "host", "docker logs {value}"]],
    ["python code", ["python3", "-c", "import os; os.system('ls {value}')"]],
    ["perl code behind grouped options", ["perl", "-ne", "print if /{value}/", "/etc/hosts"]],
    ["node code", ["docker", "exec", "web", "node", "--eval=console.log('{value}')"]],
    ["an awk program", ["awk", "/{value}/", "/etc/hosts"]],
    ["a script a shell runs", ["bash", "{value}"]],
  ])("refuses a value that would choose what runs or be read as code: %s", (_name, argv) => {
    expect(() => loadHostCommands(fileOf({ bad: command(argv) }))).toThrow(/choose what runs or be read as code|the file names the program/u);
  });

  it("keeps values that are only arguments of a program the file names", () => {
    const argvs = [
      ["docker", "exec", "{value}", "cat", "/etc/hostname"], ["docker", "compose", "--project-directory", "/srv/{value}", "exec", "web", "ls"], ["timeout", "{value}", "df", "-h"], ["sudo", "-u", "{value}", "id"],
      ["env", "LANG=C", "grep", "{value}", "/etc/hosts"], ["python3", "/opt/check.py", "{value}"], ["find", "/srv", "-name", "{value}", "-exec", "cat", "{}", ";"], ["awk", "-v", "name={value}", "BEGIN { print name }"],
    ];
    expect(loadHostCommands(fileOf(Object.fromEntries(argvs.map((argv, at) => [`fine.${at}`, command(argv)])))).size).toBe(argvs.length);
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
    const example = loadHostCommands(here("deploy/host-commands.example.json"));
    // Docker takes any unambiguous start of a container id, so no value of hexadecimal digits alone is a container's name.
    for (const table of [demo, example]) {
      for (const container of ["brain-governor-1", "brain-egress-proxy", "3", "3f", "3f9a2c1b7d4", "0123456789ab", "3F9A"]) {
        expect(resolveHostCommand(table, "host.restart", { container }, "privileged")).toMatchObject({ ok: false, status: 422 });
        expect(resolveHostCommand(table, "host.logs", { container, lines: "10" }, "read")).toMatchObject({ ok: false, status: 422 });
      }
      for (const container of ["web-1", "cvinsights-web-1", "teknova-nao", "newqlik-build-1", "cafe-web"]) expect(resolveHostCommand(table, "host.restart", { container }, "privileged")).toMatchObject({ ok: true, argv: ["docker", "restart", container] });
    }
    expect(resolveHostCommand(demo, "host.redeploy", { stack: "brain" }, "privileged")).toMatchObject({ ok: false });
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
