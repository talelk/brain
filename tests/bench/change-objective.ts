import { deepStrictEqual, strictEqual } from "node:assert/strict";
import type { JobOffer, TaskNeed } from "@brain/contracts";
import { enrolRunner } from "../core/driver";
import { createHarness } from "../core/harness";
import { getTask, makeWorkspace, pass, testClock } from "../core/work";
import type { Scenario } from "./scenario";

const PLAN = [
  { title: "Baseline", goal: "Measure the checkout latency.", agent: "dev", after: [] },
  { title: "Network", goal: "Look at the network.", agent: "dev", after: [] },
  { title: "Database", goal: "Look at the database.", agent: "dev", after: ["Baseline", "Network"] },
  { title: "Report", goal: "Report.", agent: "dev", after: ["Network", "Database"] },
];

export const changeObjective: Scenario = {
  id: "change-objective",
  title: "Change objective midway",
  required: "Preserve still-valid work",
  method: "A planned objective of four tasks, two done, is told midway that part of it no longer holds. The planner (scripted) keeps one done task, replaces one waiting task and adds one. Pass: nothing new starts until a person confirms, the kept task is not run again and its result stays, only the changed work and what builds on it run, and the objective completes.",
  deterministic: true,
  async run(bench) {
    const clock = testClock();
    const harness = await createHarness({ clock });
    try {
      const { workspaceId } = await makeWorkspace(harness, "Midway", { agents: { planner: {}, dev: {} } });
      const tokens = new Map<string, number>();
      const driver = await enrolRunner(harness, {
        dev: ({ offer }) => { tokens.set(offer.task.title, (tokens.get(offer.task.title) ?? 0) + 1000); return { result: `Done: ${offer.task.title}.`, usage: { inputTokens: 900, outputTokens: 100, turns: 1 } }; },
        checker: () => pass(),
        planner: ({ offer }) => {
          const replan = offer.context.replan;
          if (!replan) return { output: { summary: "the plan", tasks: PLAN } };
          const id = (title: string): string => replan.tasks.find((task) => task.title === title)?.id ?? "";
          return { output: { summary: "The database is not the cause.", keep: [id("Baseline"), id("Network")], redo: [], drop: [{ id: id("Database"), why: "Not the cause." }], add: [{ title: "Trace", goal: "Trace the network.", agent: "dev", after: [id("Network")] }] } };
        },
      });
      const { taskId } = await harness.admin.command("task.create", { workspaceId, goal: "Find why checkout is slow" });
      const claim = async (): Promise<JobOffer | null> => { const offer = await driver.claim(); if (offer) await driver.ack(offer); return offer; };
      await driver.finish((await claim())!);
      await harness.admin.command("task.confirm", { workspaceId, taskId });
      // Baseline and Network are done and checked; the rest waits.
      const bothDone = async (): Promise<boolean> => (await getTask(harness.admin, workspaceId, taskId)).subtasks.filter((task) => task.state === "done").length === 2;
      while (!(await bothDone())) await driver.finish((await claim())!);
      const midway = await getTask(harness.admin, workspaceId, taskId);
      deepStrictEqual(midway.subtasks.filter((task) => task.state === "done").map((task) => task.title).sort(), ["Baseline", "Network"]);
      await harness.admin.command("task.steer", { workspaceId, taskId, instruction: "The database is fine: look at the network only." });
      const plan = (await claim())!;
      strictEqual(plan.kind, "plan");
      await driver.finish(plan);
      strictEqual(await claim(), null, "work started before the change was confirmed");
      const need = (await getTask(harness.admin, workspaceId, taskId)).needs as Extract<TaskNeed, { kind: "confirm-plan" }>;
      await harness.admin.command("task.confirm", { workspaceId, taskId, proposal: need.proposal! });
      await driver.drain();
      const task = await getTask(harness.admin, workspaceId, taskId);
      strictEqual(task.state, "done", task.subtasks.map((sub) => `${sub.title} ${sub.state}`).join(", "));
      const works = (title: string): number => task.attempts.filter((attempt) => attempt.kind === "work" && attempt.taskId === task.subtasks.find((sub) => sub.title === title)?.id).length;
      strictEqual(works("Baseline"), 1);
      strictEqual(works("Network"), 1);
      // The dropped task ends as skipped, without having run.
      const database = task.subtasks.find((sub) => sub.title === "Database");
      deepStrictEqual([database?.state, task.attempts.filter((attempt) => attempt.taskId === database?.id && attempt.startedAt !== null).length], ["done", 0]);
      strictEqual(works("Trace"), 1);
      bench.record(harness);
      const kept = (tokens.get("Baseline") ?? 0) + (tokens.get("Network") ?? 0);
      return { measures: { "done tasks kept": 2, "tokens of kept work not spent again": kept, "dropped before running": 1, "added": 1, "kept work run again": 0 } };
    } finally { harness.close(); }
  },
};
