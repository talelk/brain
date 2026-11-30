import { canonicalJsonBytes, fieldSchema, sha256Digest, type JsonValue } from "@brain/contracts";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { packDigest, readPack } from "../../apps/governor/src/workspace/files";
import { loadWorkspace, referencedSecrets } from "../../apps/governor/src/workspace/load";

const packsDir = fileURLToPath(new URL("../fixtures/packs", import.meta.url));
const folder = (files: Record<string, string>) => new Map(Object.entries(files).map(([path, content]) => [path, new TextEncoder().encode(content)]));
const load = (files: Record<string, string>) => loadWorkspace(folder(files), packsDir);
const digestOf = (files: Record<string, string>) => sha256Digest(canonicalJsonBytes(load(files).manifest as unknown as JsonValue));
const problemsOf = (files: Record<string, string>) => load(files).problems.map((problem) => `${problem.path}: ${problem.message}`);

const brain = 'name = "Test"\npacks = ["extra"]\n';
const agentToml = 'description = "Writes."\nengine = ["fixture"]\ntools = ["echo"]\n';
const play = (steps: string, head = "") => `title = "A Play"\n${head}\n${steps}`;

describe("a workspace folder with its packs", () => {
  it("loads a valid folder into a manifest", () => {
    const { manifest, problems } = load({ "brain.toml": brain });
    expect(problems).toEqual([]);
    expect(manifest?.packs).toEqual(["core", "extra"]);
    expect(Object.keys(manifest?.agents ?? {}).sort()).toEqual(["checker", "reviewer", "worker"]);
    expect(Object.keys(manifest?.tools ?? {}).sort()).toEqual(["echo", "task.note"]);
    expect(Object.keys(manifest?.plays ?? {}).sort()).toEqual(["hello", "review"]);
    expect(manifest?.memory).toMatchObject([{ name: "welcome", title: "Welcome", source: "core" }]);
    expect(manifest?.tools["echo"]?.files.map((file) => file.path)).toEqual(["run.sh", "test.sh"]);
    expect(manifest?.tools["task.note"]).toMatchObject({ runs: "brain", files: [] });
  });

  it("a pack pulls in the packs it requires, and its file replaces theirs", () => {
    const loaded = load({ "brain.toml": brain });
    expect(loaded.manifest?.agents["worker"]?.source).toBe("core");
    expect(new TextDecoder().decode(loaded.blobs.get(loaded.manifest?.agents["worker"]?.prompt.digest ?? ""))).toBe("You do the work, the extra way.\n");
  });

  it("a workspace file replaces the pack file of the same path, and only that file", () => {
    const loaded = load({ "brain.toml": brain, "agents/worker/prompt.md": "You work for this workspace." });
    expect(loaded.problems).toEqual([]);
    expect(loaded.files.get("agents/worker/prompt.md")).toMatchObject({ source: "workspace", replaces: "extra" });
    expect(loaded.files.get("agents/worker/agent.toml")).toMatchObject({ source: "core" });
    expect(loaded.manifest?.agents["worker"]?.tools).toEqual(["task.note", "echo"]);
    expect(new TextDecoder().decode(loaded.blobs.get(loaded.manifest?.agents["worker"]?.prompt.digest ?? ""))).toBe("You work for this workspace.");
  });

  it("the same content gives the same snapshot digest, and a changed prompt changes it", () => {
    const files = { "brain.toml": brain, "agents/writer/agent.toml": agentToml, "agents/writer/prompt.md": "Write well." };
    const reordered = { "agents/writer/prompt.md": "Write well.", "agents/writer/agent.toml": agentToml, "brain.toml": brain };
    expect(digestOf(files)).toBe(digestOf(reordered));
    expect(digestOf({ ...files, "agents/writer/prompt.md": "Write very well." })).not.toBe(digestOf(files));
    expect(digestOf({ ...files, "README.md": "Not a file Brain reads." })).toBe(digestOf(files));
  });

  it("reads a standing approval, its end date written as a TOML date", () => {
    const { manifest, problems } = load({ "brain.toml": `${brain}[approvals."echo"]\ntargets = ["staging-1"]\nper_day = 3\nuntil = 2027-01-31\n` });
    expect(problems).toEqual([]);
    expect(manifest?.approvals).toEqual({ echo: { targets: ["staging-1"], per_day: 3, until: "2027-01-31" } });
  });

  it("collects the secrets a snapshot refers to", () => {
    const { manifest } = load({ "brain.toml": `${brain}[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "https://m.example/v1"\nmodel = "m"\nkey = "secret:model-main"\n[teams]\nwebhook = "secret:teams"\n` });
    expect(manifest && referencedSecrets(manifest)).toEqual(["model-main", "teams"]);
  });
});

describe("a folder is refused, with the file and what to fix, when", () => {
  it.each<[string, Record<string, string>, RegExp]>([
    ["it has no brain.toml", {}, /^brain\.toml: the workspace has no brain\.toml/u],
    ["brain.toml is not TOML", { "brain.toml": 'name = "Test' }, /^brain\.toml: not valid TOML at line 1:/u],
    ["brain.toml has an unknown key", { "brain.toml": `${brain}colour = "blue"\n` }, /^brain\.toml: Unrecognized key/u],
    ["a pack does not exist", { "brain.toml": 'name = "T"\npacks = ["nowhere"]\n' }, /^brain\.toml: pack "nowhere" does not exist/u],
    ["an agent names a tool that does not exist", { "brain.toml": brain, "agents/writer/agent.toml": agentToml.replace("echo", "deploy.restart"), "agents/writer/prompt.md": "x" }, /^agents\/writer\/agent\.toml: tool "deploy\.restart" does not exist/u],
    ["an agent names a model that is not configured", { "brain.toml": brain, "agents/writer/agent.toml": `${agentToml}model = "big"\n`, "agents/writer/prompt.md": "x" }, /model "big" is not a \[\[model\]\]/u],
    ["an agent has no prompt", { "brain.toml": brain, "agents/writer/agent.toml": agentToml }, /^agents\/writer\/agent\.toml: agent "writer" has no prompt\.md/u],
    ["an agent has a prompt and no agent.toml", { "brain.toml": brain, "agents/writer/prompt.md": "x" }, /^agents\/writer\/prompt\.md: agent "writer" has no agent\.toml/u],
    ["a tool has no run.sh", { "brain.toml": brain, "tools/deploy.restart/tool.toml": 'description = "x"\neffect = "privileged"\n' }, /^tools\/deploy\.restart\/tool\.toml: the tool needs a run\.sh/u],
    ["a tool Brain does not implement says runs = brain", { "brain.toml": brain, "tools/deploy.restart/tool.toml": 'description = "x"\neffect = "read"\nruns = "brain"\n' }, /runs = "brain" is only for the tools Brain implements/u],
    ["a tool Brain runs has a run.sh", { "brain.toml": brain, "tools/task.note/run.sh": "echo" }, /^packs\/core\/io\.github\.talelk\.brain\/tools\/task\.note\/tool\.toml: a tool Brain runs has no run\.sh/u],
    ["a script has no tool.toml", { "brain.toml": brain, "tools/deploy.restart/run.sh": "echo" }, /tool "deploy\.restart" has no tool\.toml/u],
    ["a standing approval names a tool that does not exist", { "brain.toml": `${brain}[approvals."deploy.restart"]\ntargets = ["a"]\nper_day = 1\nuntil = 2027-01-31\n` }, /approvals names tool "deploy\.restart"/u],
    ["two models share a name", { "brain.toml": `${brain}${'[[model]]\nname = "main"\nprovider = "anthropic"\nurl = "https://m.example"\nmodel = "m"\n'.repeat(2)}` }, /two models are named "main"/u],
    ["a memory entry has no frontmatter", { "brain.toml": brain, "memory/notes.md": "# Notes\n" }, /^memory\/notes\.md: a memory entry starts with frontmatter that says its kind .*: it starts with no frontmatter$/u],
    ["a memory entry has no type", { "brain.toml": brain, "memory/notes.md": "---\ntitle: Notes\n---\n" }, /^memory\/notes\.md: .*: its frontmatter has no `type`$/u],
    ["a step names an agent that does not exist", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "ghost"\n') }, /^plays\/p\.toml: step "a": agent "ghost" does not exist/u],
    ["a step has neither an agent nor a list of candidates", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\n') }, /step "a": needs an agent/u],
    ["review_by does not exist", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\nreview_by = "ghost"\n') }, /agent "ghost" does not exist/u],
    ["review_by is the agent that does the step", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\nreview_by = "worker"\n') }, /review_by must differ from the agent/u],
    ["the judge does not exist", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\ncandidates = 2\njudge = "ghost"\n') }, /agent "ghost" does not exist/u],
    ["the judge is one of the candidates", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\ncandidates = ["worker", "reviewer"]\njudge = "reviewer"\n') }, /judge must differ from the agents that attempt the step/u],
    ["candidates have no judge", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\ncandidates = 3\n') }, /candidates needs a judge/u],
    ["after names a step that is not earlier", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\nafter = ["b"]\n[[step]]\nid = "b"\nagent = "worker"\nafter = ["a"]\n') }, /step "a": after names "b", which is not an earlier step/u],
    ["two steps share an id", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\n[[step]]\nid = "a"\nagent = "worker"\n') }, /another step has the same id/u],
    ["a goal uses an input the Play does not declare", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\ngoal = "Fix {{issue}}"\n') }, /\{\{issue\}\} is not an input of this Play/u],
    ["a goal reads a field of an input that is not an object", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\ngoal = "Fix {{issue.title}}"\n', '[inputs.issue]\ntype = "string"\n') }, /reads a field of input "issue", which is not of type object/u],
    ["a goal reads a step this one does not wait for", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\n[[step]]\nid = "b"\nagent = "worker"\ngoal = "Use {{steps.a.result}}"\n') }, /step "b": \{\{steps\.a\.result\}\} reads step "a", which this step does not wait for/u],
    ["a goal has a placeholder that is not a value", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\ngoal = "Use {{steps.a.output}}"\n') }, /is not a value/u],
    ["{{item}} is used outside a for_each step", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\ngoal = "Do {{item.title}}"\n') }, /only available in a step with for_each/u],
    ["when is not one comparison", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\n[[step]]\nid = "b"\nagent = "worker"\nafter = ["a"]\nwhen = "steps.a.result.ok"\n') }, /when must be one comparison/u],
    ["when reads a step this one does not wait for", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\n[[step]]\nid = "b"\nagent = "worker"\nwhen = "steps.a.result.ok == true"\n') }, /when \(.*\) reads step "a"/u],
    ["for_each does not name an earlier result", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\nfor_each = "issue"\n', '[inputs.issue]\ntype = "array"\n') }, /for_each must name a list in an earlier result/u],
    ["a verify command names a project the workspace has not", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\nverify = [{ command = "make", project = "shop" }]\n') }, /step "a": verify names the project "shop"/u],
    ["a verify tool is one that changes something", { "brain.toml": brain, "tools/deploy.restart/tool.toml": 'description = "x"\neffect = "privileged"\n', "tools/deploy.restart/run.sh": "echo", "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\nverify = [{ tool = "deploy.restart" }]\n') }, /only a read tool that a runner runs can/u],
    ["a verify tool is one Brain runs", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\nverify = [{ tool = "task.note" }]\n') }, /only a read tool that a runner runs can/u],
    ["a verify tool is not given an input it requires", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\nverify = [{ tool = "echo" }]\n') }, /"echo" needs the input "words"/u],
    ["a value is filled into a verify command", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\nverify = [{ command = "git show {{ref}}" }]\n', '[inputs.ref]\ntype = "string"\n') }, /a command is run as it is written: nothing is filled into it/u],
    ["expect is not one comparison of the result", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\nverify = [{ tool = "echo", with = { words = ["a"] }, expect = "words == 1" }]\n') }, /expect must be one comparison of the result/u],
    ["a verify entry is two things", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\nverify = [{ file = "a.md", command = "make" }]\n') }, /one of file, command or tool/u],
    ["a project's verify command is empty", { "brain.toml": `${brain}[[project]]\nname = "shop"\nrepo = "https://x.test/a.git"\nverify = [""]\n` }, /^brain\.toml: project\.0\.verify\.0/u],
    ["what done means reads a step's result", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\n', '[outcome]\nacceptance = ["{{steps.a.result}} holds"]\n') }, /outcome: \{\{steps\.a\.result\}\} is not an input of this Play/u],
    ["what done means has more than twelve criteria", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\n', `[outcome]\nacceptance = ${JSON.stringify(Array.from({ length: 13 }, (_, at) => `c${at}`))}\n`) }, /^plays\/p\.toml: outcome\.acceptance/u],
    ["an input is named like a reserved word", { "brain.toml": brain, "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\n', '[inputs.item]\ntype = "string"\n') }, /an input cannot be named "item"/u],
  ])("%s", (_name, files, expected) => {
    const loaded = load(files);
    expect(loaded.manifest).toBeUndefined();
    expect(problemsOf(files).join("\n")).toMatch(expected);
  });

  it("reads a Play's outcome and a step's verify, with the Play's values where they may stand", () => {
    const files = {
      "brain.toml": `${brain}[[project]]\nname = "shop"\nrepo = "https://x.test/a.git"\nverify = ["pnpm test"]\n`,
      "plays/p.toml": play('[[step]]\nid = "a"\nagent = "worker"\nverify = [{ file = "{{system}}.md" }, { command = "pnpm lint", project = "shop" }, { tool = "echo", with = { words = ["{{system}}"] }, expect = \'result.ok == true\' }]\n', '[inputs.system]\ntype = "string"\n[outcome]\nacceptance = ["{{system}} answers"]\ndeliverables = ["{{system}}.md"]\n'),
    };
    expect(problemsOf(files)).toEqual([]);
    const { manifest } = load(files);
    expect(manifest?.plays["p"]).toMatchObject({ outcome: { acceptance: ["{{system}} answers"], constraints: [], deliverables: ["{{system}}.md"] }, step: [{ verify: [{ file: "{{system}}.md" }, { command: "pnpm lint", project: "shop" }, { tool: "echo" }] }] });
    expect(manifest?.projects).toMatchObject([{ name: "shop", verify: ["pnpm test"] }]);
  });

  it("accepts the template forms a Play may use", () => {
    const steps = [
      '[[step]]\nid = "plan"\nagent = "worker"\ngoal = "Plan {{feature}} for {{delivery.pull_request.title}}"',
      '[[step]]\nid = "build"\nagent = "worker"\nafter = ["plan"]\nfor_each = "steps.plan.result.tasks"\ngoal = "Do {{item.title}}: {{item}}"',
      '[[step]]\nid = "wrap"\nagent = "worker"\nafter = ["build"]\nwhen = \'steps.plan.result.kind != "none"\'\ngoal = "Sum up {{steps.plan.result.summary}} and {{steps.build.result}}"',
    ].join("\n");
    expect(problemsOf({ "brain.toml": brain, "plays/p.toml": play(steps, '[inputs.feature]\ntype = "string"\n[trigger]\nwebhook = "github.pull_request.opened"\n') })).toEqual([]);
  });
});

describe("tool inputs", () => {
  it("compile to the JSON Schema a call must satisfy", () => {
    const { manifest } = load({ "brain.toml": brain });
    expect(manifest?.tools["echo"]?.input_schema).toEqual({
      type: "object",
      properties: { mode: { type: "string", enum: ["plain", "loud"] }, words: { type: "array", description: "Words to return.", items: { type: "string" } } },
      required: ["words"],
      additionalProperties: false,
    });
    expect(fieldSchema({}, "inputs")).toEqual({ type: "object", properties: {}, required: [], additionalProperties: false });
  });
});

describe("a step's declared outputs", () => {
  const play = (rest: string) => `title = "Check"
[[step]]
id = "check"
agent = "dev"
goal = "Check."
outputs.healthy = { type = "boolean", required = true }
outputs.names = { type = "array", items = { type = "string" } }
outputs.kind = { type = "string", enum = ["web", "db"] }
[[step]]
id = "act"
agent = "dev"
after = ["check"]
${rest}`;
  const problems = (rest: string) => problemsOf({ "brain.toml": 'name = "T"\n', "agents/dev/agent.toml": 'description = "Dev."\n', "agents/dev/prompt.md": "Work.\n", "plays/check.toml": play(rest) });

  it("lets later steps read the declared fields, by their types", () => {
    expect(problems('goal = "Fix {{item}} after {{steps.check.result}}"\nfor_each = "steps.check.result.names"\nwhen = "steps.check.result.healthy == false"\n')).toEqual([]);
  });

  it("refuses a field the step does not declare, a list that is none, and a comparison that can never hold", () => {
    expect(problems('goal = "{{steps.check.result.summary}}"\n')).toEqual([expect.stringContaining('reads the field "summary", which step "check" does not declare')]);
    expect(problems('goal = "x"\nfor_each = "steps.check.result.healthy"\n')).toEqual([expect.stringContaining("names a boolean, not a list")]);
    expect(problems('goal = "x"\nwhen = \'steps.check.result.healthy == "no"\'\n')).toEqual([expect.stringContaining("compares a boolean with a string")]);
    expect(problems('goal = "x"\nwhen = \'steps.check.result.kind == "cache"\'\n')).toEqual([expect.stringContaining("a value the field never has")]);
  });

  it("takes an agent's engines as pi and claude when the file names none", () => {
    expect(load({ "brain.toml": 'name = "T"\n', "agents/dev/agent.toml": 'description = "Dev."\n', "agents/dev/prompt.md": "Work.\n" }).manifest?.agents["dev"]?.engine).toEqual(["pi", "claude"]);
  });
});

describe("an MCP tool's files", () => {
  const input = '{"type": "object", "properties": {"title": {"type": "string"}}}';
  const toml = (extra = "") => `description = "Remote."\neffect = "write"\nnetwork = ["mcp.example.com"]\n${extra}[mcp]\nurl = "https://mcp.example.com/mcp"\ntool = "create"\n`;
  const problems = (files: Record<string, string>) => problemsOf({ "brain.toml": 'name = "T"\n', ...files });

  it("are its declaration and the server's schemas", () => {
    expect(problems({ "tools/tickets.create/tool.toml": toml(), "tools/tickets.create/input.schema.json": input })).toEqual([]);
  });

  it("are refused without a readable schema, with a script, with inputs of its own, a second secret or another host", () => {
    expect(problems({ "tools/tickets.create/tool.toml": toml() })).toEqual([expect.stringContaining("needs input.schema.json")]);
    expect(problems({ "tools/tickets.create/tool.toml": toml(), "tools/tickets.create/input.schema.json": "{" })).toEqual([expect.stringContaining("not valid JSON")]);
    expect(problems({ "tools/tickets.create/tool.toml": toml(), "tools/tickets.create/input.schema.json": '{"type": "string"}' })).toEqual([expect.stringContaining('"type": "object"')]);
    expect(problems({ "tools/tickets.create/tool.toml": toml(), "tools/tickets.create/input.schema.json": input, "tools/tickets.create/run.sh": "echo" })).toEqual([expect.stringContaining("no run.sh")]);
    expect(problems({ "tools/tickets.create/tool.toml": toml('secrets = ["a", "b"]\n'), "tools/tickets.create/input.schema.json": input })).toEqual([expect.stringContaining("at most one secret")]);
    expect(problems({ "tools/tickets.create/tool.toml": toml().replace('["mcp.example.com"]', '["*"]'), "tools/tickets.create/input.schema.json": input })).toEqual([expect.stringContaining('network = ["mcp.example.com"]')]);
    expect(problems({ "tools/tickets.create/tool.toml": toml('[inputs.title]\ntype = "string"\n'), "tools/tickets.create/input.schema.json": input })).toEqual([expect.stringContaining("no [inputs]")]);
  });
});

describe("a skill", () => {
  const skill = (front: string) => `---\n${front}\n---\n\n# How\n\nDo it so.\n`;
  const agent = (extra: string) => ({ "agents/dev/agent.toml": `description = "Dev."\n${extra}`, "agents/dev/prompt.md": "Work.\n" });
  const problems = (files: Record<string, string>) => problemsOf({ "brain.toml": 'name = "T"\n', ...files });

  it("is a folder in the Agent Skills format that an agent reading files may list", () => {
    const files = { "brain.toml": 'name = "T"\n', ...agent('native = "read"\nskills = ["ship-it"]\n'), "skills/ship-it/SKILL.md": skill('name: ship-it\ndescription: "Use it: before shipping."\nlicense: MIT'), "skills/ship-it/scripts/run.sh": "echo\n" };
    expect(load(files).problems).toEqual([]);
    expect(load(files).manifest?.skills?.["ship-it"]).toMatchObject({ source: "workspace", description: "Use it: before shipping.", files: [{ path: "SKILL.md" }, { path: "scripts/run.sh" }] });
    expect(load({ "brain.toml": 'name = "T"\n' }).manifest?.skills).toBeUndefined();
  });

  it("is refused without its frontmatter, under another name, with no description, or listed by an agent that cannot read it", () => {
    expect(problems({ "skills/ship-it/notes.md": "x" })).toEqual([expect.stringContaining("has no SKILL.md")]);
    expect(problems({ "skills/ship-it/SKILL.md": "# No frontmatter\n" })).toEqual([expect.stringContaining("starts with its frontmatter")]);
    expect(problems({ "skills/ship-it/SKILL.md": skill("name: other\ndescription: x") })).toEqual([expect.stringContaining("the folder's name")]);
    expect(problems({ "skills/ship-it/SKILL.md": skill("name: ship-it") })).toEqual([expect.stringContaining("description says what the skill is for")]);
    expect(problems(agent('native = "read"\nskills = ["none-such"]\n'))).toEqual([expect.stringContaining('skill "none-such" does not exist')]);
    expect(problems({ ...agent('skills = ["ship-it"]\n'), "skills/ship-it/SKILL.md": skill("name: ship-it\ndescription: x") })).toEqual([expect.stringContaining("needs native")]);
  });
});

describe("the closure of a snapshot", () => {
  const closure = (files: Record<string, string>, held?: Map<string, Map<string, Uint8Array>>) => loadWorkspace(folder(files), packsDir, undefined, held).manifest!.closure;

  it("names every pack in use with its release and a digest of its files, and changes only with them", () => {
    const first = closure({ "brain.toml": brain });
    expect(Object.keys(first).sort()).toEqual(["core", "extra"]);
    expect(first["core"]).toEqual({ pin: 0, digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u) as string });
    // A workspace's own file is no part of a pack.
    expect(closure({ "brain.toml": brain, "agents/worker/prompt.md": "Mine." })).toEqual(first);
    const core = new Map([...readPack(packsDir, "core")!, ["README.md", new TextEncoder().encode("More.")]]);
    const changed = closure({ "brain.toml": brain }, new Map([["core", core]]));
    expect(changed["core"]!.digest).not.toBe(first["core"]!.digest);
    expect(changed["extra"]).toEqual(first["extra"]);
    expect(closure({ "brain.toml": brain }, new Map([["core", new Map([...core].reverse())]]))).toEqual(changed);
  });

  it("is the same for a pack read from a release that holds the same files, but for the release it names", () => {
    expect(packDigest(new Map([["a", new Uint8Array([1])], ["release.digest", new Uint8Array([2])]]))).toBe(packDigest(new Map([["a", new Uint8Array([1])]])));
  });
});

describe("an evaluation case", () => {
  const entry = (toml: string, more = "") => `---\ntype: Evaluation\ntitle: Pay\n---\n\n\`\`\`toml\n${toml}\n\`\`\`\n${more}`;
  const files = (toml: string, more = "") => ({ "brain.toml": brain, "memory/eval-pay.md": entry(toml, more) });
  const good = 'description = "Pays."\nkind = "failure"\nagent = "worker"\ngoal = "Pay."\n[[recorded]]\ntool = "echo"\noutput = \'{"ok": null}\'';

  it("is a memory entry that says what it replays, which the snapshot summarises", () => {
    const loaded = load(files(good));
    expect(loaded.problems).toEqual([]);
    expect(loaded.manifest?.memory.find((one) => one.name === "eval-pay")).toMatchObject({ title: "Pay", concept: { type: "Evaluation" }, evaluation: { kind: "failure", agent: "worker", repeat: 1, recorded: 1, description: "Pays." } });
    expect(load(files('description = "Greets."\nkind = "unusual"\nplay = "hello"\n[inputs]\nname = "Ada"')).problems).toEqual([]);
    expect(load(files('description = "Plans."\nkind = "success-cheap"\ngoal = "Do it."\nrepeat = 3')).problems).toEqual([]);
  });

  it.each<[string, string, RegExp]>([
    ["no toml block", "", /one ```toml block: it has 0/u],
    ["broken TOML", "```toml\nkind =\n```", /not valid TOML/u],
    ["an unknown kind", '```toml\ndescription = "x"\nkind = "great"\ngoal = "g"\n```', /kind:/u],
    ["a Play and an agent", '```toml\ndescription = "x"\nkind = "failure"\nplay = "hello"\nagent = "worker"\n```', /a Play or one agent, not both/u],
    ["no goal", '```toml\ndescription = "x"\nkind = "failure"\nagent = "worker"\n```', /says the goal to replay/u],
    ["a Play that is not there", '```toml\ndescription = "x"\nkind = "failure"\nplay = "none"\n```', /play "none" does not exist/u],
    ["inputs the Play needs left out", '```toml\ndescription = "x"\nkind = "failure"\nplay = "hello"\n```', /"name" is required/u],
    ["an answer that is not JSON", '```toml\ndescription = "x"\nkind = "failure"\ngoal = "g"\n[[recorded]]\ntool = "echo"\noutput = "{"\n```', /JSON/u],
    ["a verification by a tool that writes", '```toml\ndescription = "x"\nkind = "failure"\ngoal = "g"\n[[expect.verify]]\ntool = "task.note"\n```', /cannot verify/u],
  ])("is refused with %s", (_name, body, said) => {
    expect(problemsOf({ "brain.toml": brain, "memory/eval-pay.md": `---\ntype: Evaluation\n---\n\n${body}\n` }).join("\n")).toMatch(said);
  });
});
