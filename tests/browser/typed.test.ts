import AxeBuilder from "@axe-core/playwright";
import { expect, signIn, starter, test } from "./stack";

const writer = 'description = "Writes."\nengine = ["pi"]\nnative = "none"\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
const SAID = "First the plan comes together, then the work goes on, word by word, until it is done.";
const ARABIC = "نبدأ بالخطة ثم يستمر العمل كلمة بعد كلمة حتى ينتهي كل شيء على ما يرام.";
/** The message is written a word at a time, then the run waits: what shows in the meantime is the draft, and only the record's message is kept. */
const play = (words: string, pause: number) => `title = "Type"\n[[step]]\nid = "type"\nagent = "writer"\ngoal = "Say it.\\nFIXTURE @work stream ${pause} ${words}\\nFIXTURE @work sleep 7000"\n`;

test("the message of a running attempt types out, a refresh shows the draft so far, a screen reader is told once, and the stored message takes its place @phone", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "agents/writer/agent.toml": writer, "agents/writer/prompt.md": "You are the writer.\n", "plays/type.toml": play(SAID, 300) });
  const goal = (await api.command("task.create", { workspaceId: workspace.id, play: "type", inputs: {} })).taskId;
  const attempt = async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: goal })).attempts.find((one) => one.kind === "work");
  await expect.poll(async () => (await attempt())?.state, { timeout: 30_000 }).toBe("running");

  await signIn(page, stack);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(`${stack.url}/w/starter/tasks/${goal}`);
  const live = page.getByTestId("said");
  const draft = live.getByTestId("said-draft");
  await expect(draft).toContainText("First");
  // It is still being written: not all of it is here, and the record holds none of it yet.
  const early = (await draft.textContent()) ?? "";
  expect(early.length).toBeLessThan(SAID.length);
  expect(await live.getByTestId("said-entry").filter({ hasText: "word by word" }).count()).toBe(0);
  expect(await api.query("task.events", { workspaceId: workspace.id, taskId: goal, attemptId: (await attempt())?.id ?? "" }).then((read) => JSON.stringify(read.events))).not.toContain("First the plan");
  // A caret ends the last line; it blinks only for a person who has not asked for less motion.
  const blinking = () => draft.locator(".draft-typing").evaluate((element) => getComputedStyle(element, "::after").animationName);
  expect(await blinking()).not.toBe("none");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await blinking()).toBe("none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  // A screen reader is told nothing while words arrive: the announcement is for a message that is complete.
  await expect(live.getByRole("region")).toHaveAttribute("aria-busy", "true");
  await expect(draft).toHaveAttribute("aria-hidden", "true");
  expect((await live.locator('[role="status"]').first().textContent())?.trim()).toBe("");

  // A refresh in the middle of the message shows the draft so far (it was never stored), and the work is not touched.
  await page.reload();
  await expect(page.getByTestId("said").getByTestId("said-draft")).toContainText("First");
  expect((await attempt())?.state).toBe("running");
  await expect.poll(async () => ((await page.getByTestId("said").getByTestId("said-draft").textContent()) ?? "").length, { timeout: 15_000 }).toBeGreaterThan(early.length);

  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const violations = (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations.filter((violation) => violation.impact === "serious" || violation.impact === "critical");
    expect(violations.map((violation) => violation.id), scheme).toEqual([]);
  }
  await page.screenshot({ path: test.info().outputPath("typing.png") });

  // The run ends: the record's message is the whole of it, once, and there is no draft left.
  await expect.poll(async () => (await attempt())?.state, { timeout: 30_000 }).toBe("succeeded");
  const run = page.getByTestId("said").getByTestId("said-run").first();
  await expect(page.getByTestId("said-draft")).toHaveCount(0);
  await run.getByText("finished").click();
  await expect(run.getByTestId("said-entry").filter({ hasText: SAID })).toHaveCount(1);
});

test("in Arabic the message types out from the right", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "agents/writer/agent.toml": writer, "agents/writer/prompt.md": "You are the writer.\n", "plays/type.toml": play(ARABIC, 300) });
  const goal = (await api.command("task.create", { workspaceId: workspace.id, play: "type", inputs: {} })).taskId;
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter/tasks/${goal}?lang=ar`);
  const draft = page.getByTestId("said-draft");
  await expect(draft).toContainText("نبدأ", { timeout: 30_000 });
  await expect(draft.locator(".draft-typing")).toHaveCSS("direction", "rtl");
  // The text grows toward the left, from the right edge of its box.
  const box = await draft.locator(".draft-typing").boundingBox();
  const frame = await page.getByTestId("said").locator('[role="region"]').boundingBox();
  expect(box && frame && Math.abs(box.x + box.width - (frame.x + frame.width)) < 40).toBe(true);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await page.screenshot({ path: test.info().outputPath("arabic.png") });
});
