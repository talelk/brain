import { expect, goTo, signIn, starter, switchTo, test } from "./stack";

const PLAY = (title: string, trigger: string) => `title = "${title}"\n${trigger}\n[[step]]\nid = "write"\nagent = "worker"\ngoal = "Write the report."\n`;

test("schedules: one list of every Play that starts by itself, a form to schedule one in plain words, pause and remove @phone", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.write({
    "brain.toml": 'name = "Starter"\ntimezone = "Africa/Tunis"\npacks = ["base"]\n',
    "plays/report.toml": PLAY("Weekly report", '[trigger]\nschedule = "0 8 * * 1"'),
    "plays/on-issue.toml": PLAY("Triage issues", '[trigger]\nwebhook = "github.issues.opened"'),
    "plays/digest.toml": PLAY("Daily digest", ""),
  });
  await signIn(page, stack);
  await goTo(page, "Work");
  await page.getByRole("navigation", { name: "Parts of Work" }).getByRole("link", { name: "Scheduled" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Work" })).toBeVisible();

  // The scheduled Play says when in words, once, with its next start; what it does, and the expression, are under Details.
  const row = (title: string) => page.getByTestId("schedule-row").filter({ hasText: title });
  const report = row("Weekly report");
  await expect(report.getByText("Every Monday at 08:00, Africa/Tunis")).toHaveCount(1);
  await expect(page.getByText("0 8 * * 1")).toBeHidden();
  // A schedule that has not started says nothing of its last start.
  await expect(report.getByText("Last start")).toHaveCount(0);
  await expect(report.getByText("write")).toBeHidden();
  await report.getByText("Details", { exact: true }).click();
  await expect(report.getByText("write")).toBeVisible();
  await expect(report.getByTestId("schedule-expression")).toHaveText("0 8 * * 1");
  await expect(report.getByText("Paused")).toHaveCount(0);
  expect((await api.query("schedules.list", {})).schedules.find((item) => item.play === "report")?.nextRunAt).toBeGreaterThan(Date.now());
  const hook = row("Triage issues");
  await expect(hook.getByText("On GitHub issues opened")).toBeVisible();

  // Schedule a Play: a preset, a live preview of the next three times, and the file is written and committed.
  await page.getByRole("button", { name: "Schedule a Play" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Play" }).click();
  await page.getByRole("option", { name: "Daily digest" }).click();
  await dialog.getByRole("combobox", { name: "Repeat" }).click();
  await page.getByRole("option", { name: "Every month" }).click();
  await dialog.getByLabel("Day of the month").fill("15");
  await dialog.getByLabel("At", { exact: true }).fill("09:30");
  await expect(dialog.getByText("On day 15 of every month at 09:30, Africa/Tunis")).toBeVisible();
  await expect(dialog.getByRole("list", { name: /Next three times/u }).getByRole("listitem")).toHaveCount(3);
  // The advanced field checks as it is typed.
  await dialog.getByRole("combobox", { name: "Repeat" }).click();
  await page.getByRole("option", { name: "Advanced (cron)" }).click();
  await dialog.getByLabel("Cron expression").fill("99 * * * *");
  await expect(dialog.getByText("This is not a schedule that ever comes.").first()).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
  await dialog.getByLabel("Cron expression").fill("30 9 15 * *");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  await expect(row("Daily digest").getByText("On day 15 of every month at 09:30, Africa/Tunis")).toBeVisible();
  expect((await api.query("file.read", { workspaceId: workspace.id, path: "plays/digest.toml" })).content).toContain('schedule = "30 9 15 * *"');

  // Pause keeps the Play listed and says nothing is next; resume brings the next time back; remove takes the trigger out.
  const digest = row("Daily digest");
  await digest.getByRole("button", { name: "Pause" }).click();
  await expect(digest.getByText("Paused").first()).toBeVisible();
  expect((await api.query("file.read", { workspaceId: workspace.id, path: "plays/digest.toml" })).content).toContain("paused = true");
  await digest.getByRole("button", { name: "Resume" }).click();
  await expect(digest.getByText("Paused", { exact: true })).toHaveCount(0);
  await digest.getByRole("button", { name: "Change" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove the schedule" }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(row("Daily digest")).toHaveCount(0);
  expect((await api.query("file.read", { workspaceId: workspace.id, path: "plays/digest.toml" })).content).not.toContain("trigger");
  // Choosing a workspace keeps the tab, now of that workspace alone.
  await switchTo(page, "Starter");
  await expect(page).toHaveURL(/\/w\/starter\/work\/scheduled/u);
  await expect(row("Weekly report")).toBeVisible();
});
