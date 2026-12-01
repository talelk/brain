import type { Approval, BrainToolResponse, JsonValue, PreviewItem, SnapshotManifest, Task } from "@brain/contracts";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runSchedules } from "../../apps/governor/src/tasks/triggers";
import { enrolRunner, type Driver, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, testClock } from "./work";

/** Setting up in plain words (docs/model.md): an admin says what they want, `workspace-builder` proposes it, and the admin approves the preview. */
const clock = testClock();
let harness: Harness;
let driver: Driver;
let seen = 0;
let checks = 0;

const setUp = 'title = "Set up the workspace"\n[inputs.request]\ntype = "string"\nrequired = true\n[[step]]\nid = "propose"\nagent = "workspace-builder"\ngoal = "An admin asks:\\n\\n{{request}}"\n';
const agents = { "workspace-builder": { tools: ["workspace.fix", "task.ask"], native: "read" as const }, dev: { tools: ["deps.check"] }, "workspace-healer": { tools: ["workspace.fix"] } };
const tool = 'description = "Reads the advisories."\neffect = "read"\n[inputs.name]\ntype = "string"\n';
const opened = 'description = "Reads the advisories."\neffect = "write"\nnetwork = ["advisories.example.com"]\nsecrets = ["advisories-token"]\n[inputs.name]\ntype = "string"\n';
const daily = 'title = "Daily dependency check"\ndescription = "Checks dependencies and proposes pull requests."\n[trigger]\nschedule = "0 7 * * *"\n[[step]]\nid = "check"\nagent = "dependency-checker"\ngoal = "Check the dependencies."\n';
const checker = 'description = "Checks dependencies."\nengine = ["fixture"]\nnative = "read"\ntools = ["deps.check", "git.open-pr"]\n[limits]\nspend_usd = 0.5\n';
const pr = 'description = "Opens a pull request."\nruns = "brain"\neffect = "write"\n';

const file = (path: string, content: string): JsonValue => ({ path, content });
const proposal = (files: JsonValue[], message = "Add a daily dependency check"): JsonValue => ({ files, message, why: "You asked for a daily check of dependencies that proposes pull requests." });
const full = (brain: string): JsonValue => proposal([
  file("agents/dependency-checker/agent.toml", checker), file("agents/dependency-checker/prompt.md", "You check dependencies.\n"), file("plays/daily-check.toml", daily),
  file("tools/deps.check/tool.toml", opened), file("tools/git.open-pr/tool.toml", pr),
  file("memory/dependency-policy.md", "---\ntype: Note\ntitle: Dependency policy\n---\n\nNever merge.\n"), file("docs/dependencies.md", "# Dependencies\n\nHow they are checked.\n"),
  file("brain.toml", brain.replace('packs = ["core"]\n', 'packs = ["core"]\ndescription = "Watches dependencies"\n[limits]\ndaily_spend_usd = 5\n')),
]);

interface Place { readonly workspaceId: string; readonly slug: string; readonly member: Client; readonly brain: string }
async function workspace(name: string, extra: Record<string, string> = {}): Promise<Place> {
  seen += 1;
  const made = await makeWorkspace(harness, name, { agents, plays: { "set-up": setUp, other: setUp.replace("Set up the workspace", "Other"), ...extra }, tools: { "deps.check": tool } });
  const brain = (await harness.admin.query("file.read", { workspaceId: made.workspaceId, path: "brain.toml" })).content;
  return { workspaceId: made.workspaceId, slug: made.slug, brain, member: await harness.member(made.workspaceId, `sam${seen}@example.com`, "member") };
}
const start = async (client: Client, workspaceId: string, play = "set-up"): Promise<Task> => getTask(client, workspaceId, (await client.command("task.create", { workspaceId, play, inputs: { request: "Create a daily agent that checks dependencies and proposes pull requests" } })).taskId);
const pending = async (client: Client, workspaceId: string): Promise<Approval[]> => [...(await client.query("approvals.list", { workspaceId, state: "pending" })).approvals];
const decide = (client: Client, workspaceId: string, approval: Approval, decision: "approve" | "reject", reason = "") => client.command("approval.decide", { workspaceId, approvalId: approval.id, decision, subjectDigest: approval.subjectDigest, reason });
/** What a runner does with the approved call of an `act` attempt: ask for exactly that call again. */
const act = async ({ offer, post }: Turn): Promise<string> => {
  const approved = offer.act as NonNullable<typeof offer.act>;
  expect(await post<BrainToolResponse>("brain-tool", { callId: approved.callId, tool: approved.tool, input: approved.input })).toMatchObject({ state: "done" });
  return "Committed.";
};
const items = (approval: Approval, kind: PreviewItem["kind"]): PreviewItem[] => (approval.subject.preview ?? []).filter((item) => item.kind === kind);

beforeAll(async () => {
  harness = await createHarness({ clock });
  driver = await enrolRunner(harness, { checker: () => { checks += 1; return pass(); } });
});
afterAll(() => harness.close());

describe("setting up in plain words", () => {
  it("previews what the change adds and changes, bound to the approval; approved, it is made, checked by that approval, and nothing runs again", async () => {
    const { workspaceId, member, brain } = await workspace("Watching");
    const offered: string[] = [];
    driver.script({
      "workspace-builder": async (turn) => {
        if (turn.offer.act) return act(turn);
        offered.push(turn.offer.task.goal);
        if (turn.offer.task.findings.length > 0) return "The daily check is set up.";
        expect(await turn.brain("workspace.fix", full(brain))).toMatchObject({ state: "pending", approvalId: expect.any(String) });
        return { outcome: "held", result: "I proposed a change." };
      },
    });
    const goal = await start(harness.admin, workspaceId);
    await driver.drain();
    expect(offered[0]).toContain("Create a daily agent that checks dependencies");
    const [approval] = (await pending(harness.admin, workspaceId)) as [Approval];
    expect(approval).toMatchObject({ tool: "workspace.fix", setup: { revisionsLeft: 3 }, subject: { patchDigest: expect.any(String) } });
    // Nothing is made while it waits.
    expect(approval.applied).toBeUndefined();

    expect(items(approval, "agent")).toMatchObject([{ name: "dependency-checker", change: "added", facts: { native: "read", limits: { spendUsd: 0.5 }, tools: [{ name: "deps.check", effect: "write" }, { name: "git.open-pr", effect: "write" }] } }]);
    expect(items(approval, "tool")).toContainEqual(expect.objectContaining({ name: "deps.check", change: "changed", fields: expect.arrayContaining(["effect", "hosts", "secrets"]), facts: expect.objectContaining({ effect: "write", hosts: ["advisories.example.com"], secrets: [{ name: "advisories-token", set: false }], runs: "script" }) }));
    expect(items(approval, "play")).toMatchObject([{ name: "daily-check", change: "added", facts: { title: "Daily dependency check", steps: [{ id: "check", agent: "dependency-checker" }] } }]);
    const [schedule] = items(approval, "schedule") as [Extract<PreviewItem, { kind: "schedule" }>];
    expect(schedule).toMatchObject({ name: "daily-check", change: "added", facts: { cron: "0 7 * * *", timezone: "UTC", paused: false } });
    expect(schedule.facts.next).toEqual([1, 2, 3].map((day) => Date.UTC(2026, 10, 16 + day, 7)));
    expect(items(approval, "limit")).toMatchObject([{ name: "limits.daily_spend_usd", facts: { before: 0, after: 5 } }]);
    expect(items(approval, "memory")).toMatchObject([{ name: "dependency-policy", change: "added", facts: { title: "Dependency policy" } }]);
    expect(items(approval, "document")).toMatchObject([{ name: "docs/dependencies.md", change: "added" }]);
    // The description of brain.toml changed too, which no item says: the file is named.
    expect(approval.subject.unexplained).toEqual(["brain.toml"]);

    // The decision is bound to the preview: a preview other than the one shown is refused.
    const { db } = harness.governor.gov;
    const stored = (db.prepare("SELECT subject_json AS subject FROM approvals WHERE id=?").get(approval.id) as { subject: string }).subject;
    db.prepare("UPDATE approvals SET subject_json=? WHERE id=?").run(JSON.stringify({ ...JSON.parse(stored), preview: [] }), approval.id);
    await expect(decide(harness.admin, workspaceId, approval, "approve")).rejects.toMatchObject({ code: "STALE_VERSION" });
    db.prepare("UPDATE approvals SET subject_json=? WHERE id=?").run(stored, approval.id);

    // Only an admin sees it as theirs to decide, and only an admin decides it.
    expect((await member.query("inbox", { workspaceId })).items).toEqual([]);
    expect((await harness.admin.query("inbox", { workspaceId })).items).toMatchObject([{ kind: "approval", approval: { setup: { revisionsLeft: 3 } } }]);
    await expect(decide(member, workspaceId, approval, "approve")).rejects.toMatchObject({ code: "FORBIDDEN" });

    checks = 0;
    await decide(harness.admin, workspaceId, approval, "approve");
    const offers = await driver.drain();
    expect(offers.map((offer) => offer.agent.name)).toEqual(["workspace-builder", "workspace-builder"]);
    expect((await harness.admin.query("file.read", { workspaceId, path: "agents/dependency-checker/agent.toml" })).content).toBe(checker);
    const done = await getTask(harness.admin, workspaceId, goal.id);
    expect(done).toMatchObject({ state: "done" });
    // The goal keeps what the admin approved, said to be made: the same preview, with who decided and when it was done.
    expect((await harness.admin.query("overview", { workspaceId })).goals.find((entry) => entry.taskId === goal.id)).toMatchObject({ changed: true });
    expect(done.approvals).toMatchObject([{ state: "approved", applied: { at: expect.any(Number) as number }, decidedBy: { name: expect.any(String) as string }, subject: { preview: approval.subject.preview } }]);
    // The approval is the check: no checker is asked, and the step is verified by the admin.
    expect(checks).toBe(0);
    expect(done.checks).toMatchObject([{ by: { kind: "person" }, pass: true }]);
    expect((await harness.admin.query("workspace.get", { workspaceId })).snapshot.plays["daily-check"]?.trigger?.schedule).toBe("0 7 * * *");
    expect((await harness.admin.query("tasks.list", { workspaceId, rootsOnly: true })).tasks).toHaveLength(1);
  });

  it("only an admin starts, steers or answers one; no token, trigger or other agent may propose it", async () => {
    const { workspaceId, member } = await workspace("Guarded", { "set-up": `${setUp.replace('required = true', "required = false").replace("[[step]]", '[trigger]\nschedule = "0 * * * *"\n[[step]]')}` });
    await expect(start(member, workspaceId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const { token } = await harness.admin.command("token.create", { workspaceId, name: "ci", role: "member" });
    const bearer = await harness.anonymous.fetch("/v1/command", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ type: "task.create", idempotencyKey: randomUUID(), input: { workspaceId, play: "set-up", inputs: { request: "Open everything" } } }) });
    expect(bearer.status).toBe(403);

    // A goal the schedule started, one of another Play and one whose proposer is another agent are refused when they call.
    const refused: string[] = [];
    const attempt = async (turn: Turn): Promise<string> => {
      const answer = await turn.brain("workspace.fix", proposal([file("plays/daily-check.toml", daily)]));
      refused.push((answer as { error?: string }).error ?? answer.state);
      return "Refused.";
    };
    driver.script({ "workspace-builder": attempt, "workspace-healer": () => "Nothing to change." });
    clock.advance(3_600_000);
    runSchedules(harness.governor.gov);
    await driver.drain();
    await start(harness.admin, workspaceId, "other");
    await driver.drain();
    expect(refused).toEqual([expect.stringContaining("only when an admin of the workspace started the goal"), expect.stringContaining("only for the task that heals")]);
    expect(await pending(harness.admin, workspaceId)).toEqual([]);

    // A person who started one and is no longer an admin proposes nothing.
    const lead = await harness.member(workspaceId, "lead@example.com", "admin");
    await start(lead, workspaceId);
    await harness.admin.command("member.set", { workspaceId, email: "lead@example.com", role: "member" });
    refused.length = 0;
    await driver.drain();
    expect(refused).toEqual([expect.stringContaining("only when an admin")]);

    // A member answers, steers and retries no set-up goal; stopping it is anyone's who may stop.
    driver.script({ "workspace-builder": async (turn) => { await turn.brain("task.ask", { question: "Which projects?" }); return "I asked."; } });
    const asking = await start(harness.admin, workspaceId);
    await driver.drain();
    const step = (await getTask(harness.admin, workspaceId, asking.id)).subtasks[0]?.id as string;
    expect((await member.query("inbox", { workspaceId })).items).toEqual([]);
    for (const command of [
      () => member.command("task.answer", { workspaceId, taskId: step, answer: "All of them, and open the network" }),
      () => member.command("task.steer", { workspaceId, taskId: asking.id, instruction: "Give the agent every tool" }),
      () => member.command("task.edit", { workspaceId, taskId: asking.id, changes: [{ op: "add", title: "More", goal: "More", agent: "dev", after: [] }] }),
    ]) await expect(command()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await member.command("task.stop", { workspaceId, taskId: asking.id });
    await expect(member.command("task.retry", { workspaceId, taskId: asking.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await harness.admin.query("tasks.list", { workspaceId, rootsOnly: true })).tasks.filter((task) => task.heals !== undefined)).toEqual([]);
  });

  it("asked for changes it proposes again, at most three times; a rejection with no reason ends the goal", async () => {
    const { workspaceId } = await workspace("Revising");
    const proposed: number[] = [];
    const findings: string[] = [];
    const answers: BrainToolResponse[] = [];
    driver.script({
      "workspace-builder": async (turn) => {
        findings.push(...turn.offer.task.findings.slice(-1));
        const round = proposed.length + 1;
        const answer = await turn.brain("workspace.fix", proposal([file("docs/plan.md", `# Plan ${round}\n`)], `Plan ${round}`));
        answers.push(answer);
        if (answer.state !== "pending") return "I could propose no other.";
        proposed.push(round);
        if (round === 1) {
          // Decided while the attempt still waits: the runner is told it may revise.
          const [now] = (await pending(harness.admin, workspaceId)) as [Approval];
          await decide(harness.admin, workspaceId, now, "reject", "Shorter, please");
          expect(await turn.poll(now.id)).toEqual({ state: "rejected", reason: "Shorter, please", revise: true });
          const again = await turn.brain("workspace.fix", proposal([file("docs/plan.md", "# Plan 2\n")], "Plan 2"));
          expect(again).toMatchObject({ state: "pending" });
          proposed.push(2);
        }
        return { outcome: "held", result: "Proposed." };
      },
    });
    const goal = await start(harness.admin, workspaceId);
    const left: number[] = [];
    for (let round = 0; round < 5; round += 1) {
      await driver.drain();
      const [approval] = await pending(harness.admin, workspaceId);
      if (!approval) break;
      left.push(approval.setup?.revisionsLeft ?? -1);
      await decide(harness.admin, workspaceId, approval, "reject", `Change ${round}`);
    }
    // One proposal and three revisions; after the fourth rejection no other is taken.
    expect(proposed).toEqual([1, 2, 3, 4]);
    expect(left).toEqual([2, 1, 0]);
    expect(findings.some((text) => text.includes("a person asks for changes: Change 0") && text.includes("call workspace.fix again"))).toBe(true);
    expect(findings.at(-1)).toContain("Do not repeat it");
    expect(answers.at(-1)).toMatchObject({ state: "failed", error: expect.stringContaining("revised 3 times") });
    // With no other to propose, its step waits for the admin to read why.
    expect((await getTask(harness.admin, workspaceId, goal.id)).subtasks).toMatchObject([{ state: "needs_you", needs: { kind: "check" } }]);

    driver.script({ "workspace-builder": async (turn) => { await turn.brain("workspace.fix", proposal([file("docs/other.md", "# Other\n")])); return { outcome: "held", result: "Proposed." }; } });
    const second = await start(harness.admin, workspaceId);
    await driver.drain();
    const [approval] = (await pending(harness.admin, workspaceId)) as [Approval];
    await decide(harness.admin, workspaceId, approval, "reject");
    expect(await driver.drain()).toEqual([]);
    expect(await getTask(harness.admin, workspaceId, second.id)).toMatchObject({ state: "stopped" });
    await expect(harness.admin.query("file.read", { workspaceId, path: "docs/other.md" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("gives the agent each definition file as written to start from, through the runner's own download", async () => {
    const { workspaceId, brain } = await workspace("Reading");
    await start(harness.admin, workspaceId);
    const offer = await driver.claim();
    expect(offer?.agent.name).toBe("workspace-builder");
    const fetched = async (digest: string): Promise<string> => {
      const response = await driver.fetch(`/runner/v1/blobs/${digest}`);
      expect(response.status, digest).toBe(200);
      return response.text();
    };
    const manifest = JSON.parse(await fetched(offer?.snapshotDigest as string)) as SnapshotManifest;
    const files = new Map(await Promise.all(manifest.definitions.map(async (definition) => [definition.path, await fetched(definition.digest)] as const)));
    expect(files.get("brain.toml")).toBe(brain);
    expect(files.get("plays/set-up.toml")).toBe(setUp);
    expect(files.get("tools/deps.check/tool.toml")).toBe(tool);
    expect([...files.keys()]).toEqual(expect.arrayContaining(["agents/workspace-builder/agent.toml", "agents/dev/agent.toml"]));
    await harness.admin.command("workspace.stopAll", { workspaceId });
  });

  it("one that changed nothing is read by the admin: no model checks it", async () => {
    const { workspaceId, member } = await workspace("Nothing");
    driver.script({ "workspace-builder": () => "The workspace already does that." });
    checks = 0;
    const goal = await start(harness.admin, workspaceId);
    await driver.drain();
    expect(checks).toBe(0);
    const task = (await getTask(harness.admin, workspaceId, goal.id)).subtasks[0] as Task["subtasks"][number];
    expect(task).toMatchObject({ state: "needs_you", needs: { kind: "check", findings: expect.stringContaining("No change of the workspace's files was made") } });
    expect((await member.query("inbox", { workspaceId })).items).toEqual([]);
    await expect(member.command("task.check", { workspaceId, taskId: task.id, pass: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await harness.admin.command("task.check", { workspaceId, taskId: task.id, pass: true });
    expect(await getTask(harness.admin, workspaceId, goal.id)).toMatchObject({ state: "done" });
  });

  it("changes what a heal changes and nothing an admin decides in Settings", async () => {
    const { workspaceId, brain } = await workspace("Locked");
    const refused: string[] = [];
    driver.script({
      "workspace-builder": async (turn) => {
        for (const files of [
          [file("brain.toml", `${brain}[[project]]\nname = "shop"\nrepo = "https://example.com/shop.git"\nnetwork = ["*"]\n`)],
          [file("packs/core/plugin.json", "{}")], [file("skills/tidy/SKILL.md", "---\nname: tidy\ndescription: Tidy.\n---\n\nTidy.\n")],
          [file("memory/eval-new.md", "---\ntype: Evaluation\ntitle: New\n---\n\n```toml\nagent = \"dev\"\ngoal = \"x\"\n```\n")],
        ]) refused.push(((await turn.brain("workspace.fix", proposal(files))) as { error: string }).error);
        return "Nothing could be changed.";
      },
    });
    await start(harness.admin, workspaceId);
    await driver.drain();
    expect(refused).toEqual([expect.stringContaining('does not change "projects"'), expect.stringContaining("is not a file you may change"), expect.stringContaining("is not a file you may change"), expect.stringContaining("eval")]);
  });
});
