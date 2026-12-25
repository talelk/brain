import { describe, expect, it } from "vitest";
import { bodyWithout } from "../../apps/web/src/lib/documents";
import { homeWorkspace, orderedPlays, playFor, splitGoals, startable } from "../../apps/web/src/lib/home";
import { fixHref, homeItems } from "../../apps/web/src/lib/readiness";
import { stepOfItem } from "../../apps/web/src/lib/inbox";
import { modelLabel } from "../../apps/web/src/lib/model";
import type { InboxItem, TaskState } from "@brain/contracts";
import { knowledgeTabs, settingsTabs } from "../../apps/web/src/lib/sections";
import { isSkillName, skillBody, skillText } from "../../apps/web/src/lib/skills";
import { teamArrows, teamLayout } from "../../apps/web/src/lib/team";

/** The pure helpers of Home, Knowledge and Settings (docs/model.md, "Where things are in the app"). */

const play = (source: string) => ({ source, title: source, description: "", inputs: {}, step: [] });

describe("the Plays Home suggests", () => {
  const snapshot = { packs: ["base", "software-factory", "sre"], plays: { hello: play("base"), "keep-healthy": play("sre"), "fix-issue": play("software-factory"), "build-feature": play("software-factory"), mine: play("workspace"), "set-up": play("base") } };
  it("are those a person started here last, then the workspace's own, then the packs' in their order, base last, never set-up", () => {
    expect(orderedPlays(snapshot, [])).toEqual(["mine", "build-feature", "fix-issue", "keep-healthy", "hello"]);
    const recent = [
      { play: "fix-issue", createdAt: 10, createdByName: "Maya" },
      { play: "hello", createdAt: 30, createdByName: "Maya" },
      // A goal a schedule started says nothing about what the person wants; a Play that is gone is not offered.
      { play: "keep-healthy", createdAt: 40 },
      { play: "removed", createdAt: 50, createdByName: "Maya" },
      { play: null, createdAt: 60, createdByName: "Maya" },
      { play: "fix-issue", createdAt: 20, createdByName: "Maya" },
    ];
    expect(orderedPlays(snapshot, recent as never)).toEqual(["hello", "fix-issue", "mine", "build-feature", "keep-healthy"]);
  });
});

describe("what Home says of a workspace's readiness", () => {
  const item = (id: string, level: string) => ({ id, level, params: {}, fix: null }) as never;
  it("is what stops work and a model that does not answer, not a missing model the connect card says, and no other warning", () => {
    expect(homeItems([item("no-model", "blocker"), item("no-runner", "blocker"), item("record", "blocker"), item("model-silent", "warning"), item("no-cap", "warning"), item("runner", "ok")]).map((one) => one.id)).toEqual(["no-runner", "record", "model-silent"]);
  });
  it("leads to where each item is put right, here or in the workspace it names", () => {
    expect([fixHref({ screen: "general", anchor: "models" }, "shop"), fixHref({ screen: "general", anchor: "models", workspace: "hub" }, "shop"), fixHref({ screen: "files", anchor: "plays/a.toml" }, "shop"), fixHref({ screen: "tools", anchor: "web.any" }, "shop"), fixHref({ screen: "health" }, "shop"), fixHref({ screen: "scheduled" }, "shop")])
      .toEqual(["/w/shop/settings/general?open=models", "/w/hub/settings/general?open=models", "/w/shop/settings/files?path=plays%2Fa.toml", "/w/shop/settings/tools/web.any", "/w/shop/settings/health", "/w/shop/work/scheduled"]);
  });
});

describe("the Play offered while a goal is typed", () => {
  const plays = [
    { name: "fix-issue", title: "Fix an issue", description: "Reproduce, fix and review one GitHub issue." },
    { name: "handle", title: "Handle a customer request", description: "Routes a request from a customer to the right agent." },
    { name: "set-up", title: "Set up the workspace", description: "Say what you want in plain words." },
  ];
  it("is one whose words the goal clearly says, never set-up", () => {
    expect(playFor("Please fix the login issue", plays)).toBe("fix-issue");
    expect(playFor("Handle the request of a customer about an invoice", plays)).toBe("handle");
    expect(playFor("Answer the customer who asked where their invoice is", plays)).toBeUndefined();
    expect(playFor("fix", plays)).toBeUndefined();
    expect(playFor("Set up the workspace in plain words", plays)).toBeUndefined();
  });
});

describe("the goals Home shows", () => {
  it("are those under way apart from those that ended, six and four at most, without one that waits for the person's own decision", () => {
    const states: TaskState[] = ["needs_you", "done", "running", "waiting", "failed", "ready", "running", "running", "running", "stopped", "done", "done"];
    const { ongoing, ended } = splitGoals(states.map((state, id) => ({ id, state, doing: null })));
    expect(ongoing.map((goal) => goal.id)).toEqual([0, 2, 3, 5, 6, 7]);
    expect(ended.map((goal) => goal.id)).toEqual([1, 4, 9, 10]);
    const waits = (mine: boolean) => ({ mine, state: "needs_you" as const, doing: { kind: "needs" as const, taskId: "t", need: { kind: "sign-off" as const }, mine } });
    expect(splitGoals([waits(true), waits(false)]).ongoing.map((goal) => goal.mine)).toEqual([false]);
  });
  it("names a model by its entry and by what the entry calls", () => {
    expect([modelLabel({ name: "main", model: "qwen3" }), modelLabel({ name: "main", model: "main" })]).toEqual(["main (qwen3)", "main"]);
  });
});

describe("the step an inbox item names", () => {
  const item = (title: string, id = "s"): InboxItem => ({ kind: "approval", task: { id, rootId: "g", title, stepId: "post", goalTitle: "Post the summary" } }) as unknown as InboxItem;
  it("is said only when it says more than the goal's title", () => {
    expect(stepOfItem(item("Send it"))?.id).toBe("s");
    expect(stepOfItem(item("Post the summary"))).toBeUndefined();
    expect(stepOfItem(item("Anything", "g"))).toBeUndefined();
  });
});

describe("the workspace Home starts goals in", () => {
  const list = [{ id: "a", status: "active", role: "viewer" }, { id: "b", status: "archived", role: "admin" }, { id: "c", status: "active", role: "member" }, { id: "d", status: "active", role: "admin" }] as const;
  it("is an active one the person is a member of: the one chosen last, else the one they last started a goal in, else the first", () => {
    expect(startable(list).map((workspace) => workspace.id)).toEqual(["c", "d"]);
    expect(homeWorkspace(list, "d")?.id).toBe("d");
    expect(homeWorkspace(list, "a")?.id).toBe("c");
    expect(homeWorkspace(list, undefined)?.id).toBe("c");
    expect(homeWorkspace(list, undefined, "d")?.id).toBe("d");
    expect(homeWorkspace(list, "c", "d")?.id).toBe("c");
    expect(homeWorkspace(list.slice(0, 2), undefined)).toBeUndefined();
  });
});

describe("the parts of Knowledge and Settings", () => {
  it("keep packs for the admin workspace's admins and people for an admin", () => {
    expect(knowledgeTabs({ platform: null, role: "admin" })).toEqual(["memory", "skills", "plays"]);
    expect(knowledgeTabs({ platform: "admin", role: "admin" })).toContain("packs");
    expect(knowledgeTabs({ platform: "admin", role: "member" })).not.toContain("packs");
    expect(settingsTabs({ platform: null, role: "viewer" })).toEqual(["general", "agents", "team", "tools", "projects", "health", "files"]);
    expect(settingsTabs({ platform: null, role: "admin" })).toContain("people");
  });
});

describe("pages read from files", () => {
  it("drops a heading that only repeats the page's own, and keeps any other", () => {
    expect(bodyWithout("# House style\n\nShort sentences.\n", "House style")).toBe("Short sentences.\n");
    expect(bodyWithout("\n# Another\ntext", "House style")).toBe("# Another\ntext");
  });
  it("reads a skill without the frontmatter agents are told it by, and writes a new one with the format's two keys", () => {
    expect(skillBody("---\nname: verify\ndescription: Check it.\n---\n\n# Verify\n\nRun the tests.\n")).toBe("# Verify\n\nRun the tests.\n");
    expect(skillBody("No frontmatter\n---\n")).toBe("No frontmatter\n---\n");
    expect(skillText("verify-first")).toMatch(/^---\nname: verify-first\ndescription: \n---\n/u);
    expect(["verify-first", "a1", "-a", "a--b", "A", "a_b"].map(isSkillName)).toEqual([true, true, false, false, false, false]);
  });
});

describe("the team drawing", () => {
  const edges = [{ from: "worker", to: "editor", kind: "work" as const }, { from: "worker", to: "checker", kind: "check" as const }, { from: "editor", to: "checker", kind: "check" as const }];
  const shape = teamLayout(["checker", "editor", "worker", "scoper"], edges);
  it("draws the connected agents in columns, whoever hands over before whoever receives, and names the others apart", () => {
    expect(shape.lone).toEqual(["scoper"]);
    expect(shape.order.map((spot) => spot.id).sort()).toEqual(["checker", "editor", "worker"]);
    const column = (agent: string): number => shape.placed.get(agent)?.col ?? -1;
    expect([column("worker"), column("editor"), column("checker")]).toEqual([0, 1, 2]);
    // Three columns fit the width of a list page.
    expect(shape.width).toBeLessThanOrEqual(1120);
  });
  it("runs an arrow between drawn agents, none to an agent that is not drawn, and stands each count clear of every box and other count", () => {
    const counted = edges.map((edge) => ({ ...edge, count: 3 }));
    // A pair of agents that hand over both ways has two arrows, each with its own count.
    const both = [...counted, { from: "editor", to: "worker", kind: "work" as const, count: 2 }];
    const { arrows, height } = teamArrows(shape, [...both, { from: "worker", to: "scoper", kind: "work" as const, count: 1 }]);
    expect(arrows).toHaveLength(both.length);
    const spots = arrows.flatMap((arrow) => (arrow.at ? [arrow.at] : []));
    expect(spots).toHaveLength(both.length);
    // The arrow that skips a column dips under the boxes, and the drawing makes room for it.
    expect(height).toBeGreaterThan(shape.height);
    expect(spots.every((spot) => spot.y < height)).toBe(true);
    for (const spot of spots) expect(shape.order.some((box) => spot.x > box.x && spot.x < box.x + 216 && spot.y > box.y && spot.y < box.y + box.h)).toBe(false);
    for (const [index, spot] of spots.entries()) for (const other of spots.slice(index + 1)) expect(Math.abs(spot.x - other.x) >= 28 || Math.abs(spot.y - other.y) >= 18).toBe(true);
    expect(teamArrows(shape, [{ ...counted[0]!, count: 0 }]).arrows[0]?.at).toBeUndefined();
  });
  it("draws no arrow across a box: one that passes a column goes round, however full the columns it leaves and enters are", () => {
    const wide = [["a", "d"], ["b", "d"], ["c", "d"], ["d", "e"], ["a", "e"], ["b", "e"], ["e", "a"], ["a", "b"]].map(([from, to]) => ({ from: from!, to: to!, kind: "work" as const, count: 1 }));
    const full = teamLayout(["a", "b", "c", "d", "e"], wide.slice(0, 6));
    /** Points along a path of `M`, `C` and `L` commands. */
    const trace = (d: string): Array<[number, number]> => {
      const out: Array<[number, number]> = [];
      let at: [number, number] = [0, 0];
      for (const [, command, body] of d.matchAll(/([MCL])([^MCL]+)/gu)) {
        const n = body!.trim().split(/[\s,]+/u).map(Number);
        if (command === "C") for (let t = 0; t <= 1; t += 0.02) out.push([0, 1].map((axis) => (1 - t) ** 3 * at[axis]! + 3 * (1 - t) ** 2 * t * n[axis]! + 3 * (1 - t) * t ** 2 * n[2 + axis]! + t ** 3 * n[4 + axis]!) as [number, number]);
        if (command === "L") for (let t = 0; t <= 1; t += 0.02) out.push([at[0] + (n[0]! - at[0]) * t, at[1] + (n[1]! - at[1]) * t]);
        at = [n.at(-2)!, n.at(-1)!];
      }
      return out;
    };
    for (const arrow of teamArrows(full, wide).arrows) {
      const inside = trace(arrow.d).filter(([x, y]) => full.order.some((box) => x > box.x + 1 && x < box.x + 215 && y > box.y + 1 && y < box.y + box.h - 1));
      expect(inside, `${arrow.edge.from} to ${arrow.edge.to}`).toEqual([]);
    }
  });
});
