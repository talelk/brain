import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { expect, signIn, starter, test, type Stack } from "./stack";

/** Documents on a goal (docs/model.md, "Documents on a goal"): dropped, chosen and pasted with the goal, read by its agent, kept in Files, and given while it runs. */
const brain = 'name = "Starter"\npacks = ["base"]\n[limits]\nconfirm_plans = "auto"\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "fixture-model"\n';
const shots = process.env.DOCUMENT_SHOTS ?? "test-results";
const review = 'title = "Review the notes"\ndescription = "Reads the attached notes and says what they say."\n[inputs.topic]\ntype = "string"\nrequired = true\ndescription = "What to look for"\n'
  + '[[step]]\nid = "read"\nagent = "worker"\ngoal = """Review: {{topic}}\nFIXTURE @work read .workspace/documents/notes.txt\nFIXTURE @work reply The notes say: %last%"""\n';
const waiting = 'title = "Wait for figures"\ndescription = "Waits."\n[[step]]\nid = "wait"\nagent = "worker"\ngoal = """Wait for the figures.\nFIXTURE @work sleep 60000\nFIXTURE @work reply done"""\n';
const NOTES = "Quarterly notes: the supplier moves on Friday.\n";
const FIGURES = "month,total\njan,10\nfeb,12\n";
/** A 1 x 1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const TOKEN_FILE = "deploy notes\nAPI_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n";
const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);
const scheme = (page: Page, value: "light" | "dark"): Promise<void> => page.emulateMedia({ colorScheme: value, reducedMotion: "reduce" });
const sideways = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);

/** Drops files on an element the way a browser does. */
async function drop(page: Page, target: Locator, files: Array<{ name: string; type: string; content: string | Buffer }>): Promise<void> {
  const transfer = await page.evaluateHandle((list) => {
    const data = new DataTransfer();
    for (const file of list) data.items.add(new File([Uint8Array.from(atob(file.content), (c) => c.charCodeAt(0))], file.name, { type: file.type }));
    return data;
  }, files.map((file) => ({ ...file, content: (typeof file.content === "string" ? Buffer.from(file.content) : file.content).toString("base64") })));
  await target.dispatchEvent("dragenter", { dataTransfer: transfer });
  await target.dispatchEvent("dragover", { dataTransfer: transfer });
  await target.dispatchEvent("drop", { dataTransfer: transfer });
}
/** Pastes a text into an element. */
async function paste(_page: Page, target: Locator, text: string): Promise<void> {
  await target.evaluate((element, value) => {
    const data = new DataTransfer();
    data.setData("text/plain", value);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}
const longText = (first: string): string => `${first}\n\n${"The supplier agreed to the new terms and the schedule. ".repeat(90)}`;

async function setUp(stack: Stack): Promise<{ id: string; api: Awaited<ReturnType<Stack["setUp"]>> }> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.write({ "brain.toml": brain, "plays/review.toml": review, "plays/waiting.toml": waiting });
  return { id: workspace.id, api };
}

test("documents are dropped, chosen and pasted with a goal, read by its agent, shown on the goal and kept in Files @phone", async ({ page, stack }) => {
  test.setTimeout(240_000);
  const { id, api } = await setUp(stack);
  await scheme(page, "light");
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter?play=review`);
  const box = page.getByRole("textbox", { name: "topic" });
  const attached = page.getByTestId("attached");
  const start = page.getByRole("button", { name: "Start", exact: true });
  await box.fill("the supplier's dates");

  // Choose files: a type Brain does not take is refused on its own row with the reason, and holds the start until it is removed.
  const choose = page.getByTestId("attach-input");
  await choose.setInputFiles([
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from(NOTES) },
    { name: "tool.exe", mimeType: "application/octet-stream", buffer: Buffer.from("MZ") },
    { name: "figures.csv", mimeType: "text/csv", buffer: Buffer.from(FIGURES) },
  ]);
  await expect(attached.getByTestId("attached-item")).toHaveCount(3);
  const refused = attached.getByTestId("attached-item").filter({ hasText: "tool.exe" });
  await expect(refused).toContainText("Brain does not take this type of file");
  await expect(refused).toHaveAttribute("data-state", "refused");
  await expect(start).toBeDisabled();
  await expect(page.getByTestId("attach-blocked")).toContainText("Remove the documents Brain refused");
  await page.screenshot({ path: `${shots}/documents-refused-${test.info().project.name}.png` });
  await refused.getByRole("button", { name: "Remove tool.exe" }).click();
  await expect(attached.getByTestId("attached-item")).toHaveCount(2);
  await expect(start).toBeEnabled();

  // Drop one on the box: an image, with a keyboard-reachable button for the same thing above.
  await drop(page, page.getByTestId("goal-form"), [{ name: "photo.png", type: "image/png", content: PNG }]);
  await expect(attached.getByTestId("attached-item")).toHaveCount(3);
  await expect(attached).toContainText("photo.png");

  // A secret in a document is flagged before anything is sent, and the document is never changed: the person says to send it or removes it.
  await choose.setInputFiles([{ name: "deploy.txt", mimeType: "text/plain", buffer: Buffer.from(TOKEN_FILE) }]);
  const flagged = attached.getByTestId("attached-item").filter({ hasText: "deploy.txt" });
  await expect(flagged).toHaveAttribute("data-state", "secret");
  await expect(flagged).toContainText("looks like it holds a secret");
  await expect(start).toBeDisabled();
  await expect(page.getByTestId("attach-blocked")).toContainText("Send the documents flagged above anyway, or remove them");
  await flagged.getByRole("button", { name: "Remove deploy.txt" }).click();
  await expect(start).toBeEnabled();

  // A long paste becomes a document named from its first line, with a preview, a name that can be edited and a way back to words.
  await paste(page, box, longText("Supplier handbook"));
  const pasted = attached.getByTestId("attached-item").filter({ hasText: "A long text became a document" });
  await expect(pasted).toHaveCount(1);
  await expect(pasted.getByRole("textbox", { name: "Document name" })).toHaveValue("Supplier handbook.md");
  await expect(box).not.toHaveValue(/supplier agreed/u);
  await pasted.getByRole("textbox", { name: "Document name" }).fill("handbook.md");
  await page.screenshot({ path: `${shots}/documents-attached-${test.info().project.name}.png` });
  expect(await violations(page)).toEqual([]);
  await scheme(page, "dark");
  expect(await violations(page)).toEqual([]);
  await page.screenshot({ path: `${shots}/documents-attached-dark-${test.info().project.name}.png` });
  await scheme(page, "light");
  await pasted.getByRole("button", { name: "Use as text" }).click();
  await expect(box).toHaveValue(/The supplier agreed to the new terms/u);
  await expect(attached.getByTestId("attached-item")).toHaveCount(3);
  // A short paste stays words.
  await paste(page, box, "short words");
  await expect(attached.getByTestId("attached-item")).toHaveCount(3);
  await box.fill("the supplier's dates");
  // One more long paste is kept as a document: it goes with the goal.
  await paste(page, box, longText("Meeting minutes"));
  await expect(attached.getByTestId("attached-item")).toHaveCount(4);

  await start.click();
  await expect(page).toHaveURL(/\/w\/starter\/tasks\/t_/u);
  await expect(page.getByTestId("goal-status")).toContainText(/Done/u, { timeout: 90_000 });
  // The agent read the document: what it said is in the result.
  await expect(page.getByRole("region", { name: "Result" })).toContainText("The notes say: Quarterly notes: the supplier moves on Friday.");

  // The goal lists what it was given, with sizes, the image in the page, a table for the spreadsheet, and a link to each file in Files.
  const documents = page.getByTestId("goal-documents");
  await expect(documents).toBeVisible();
  await expect(documents.getByTestId("goal-document")).toHaveCount(4);
  await expect(documents).toContainText("notes.txt");
  await expect(documents).toContainText("Meeting minutes.md");
  await expect(documents.getByRole("img", { name: "photo.png" })).toBeVisible();
  await documents.getByRole("button", { name: "figures.csv" }).click();
  await expect(documents.getByRole("table").first()).toContainText("feb");
  await documents.getByRole("button", { name: "notes.txt" }).click();
  await expect(documents).toContainText("the supplier moves on Friday");
  await documents.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/documents-goal-${test.info().project.name}.png` });
  expect(await violations(page)).toEqual([]);
  await scheme(page, "dark");
  expect(await violations(page)).toEqual([]);
  await documents.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/documents-goal-dark-${test.info().project.name}.png` });
  await scheme(page, "light");
  expect(await sideways(page)).toBe(false);

  // After the goal, the documents are in Files, listed under attached/, and the link of each opens it there.
  const goal = (await api.query("tasks.list", { workspaceId: id, rootsOnly: true, limit: 5 })).tasks[0];
  const record = await api.query("task.get", { workspaceId: id, taskId: goal?.id as string });
  expect(record.documents).toHaveLength(4);
  await documents.getByRole("link", { name: "Open notes.txt in Files" }).click();
  await expect(page).toHaveURL(/\/settings\/files\?path=attached/u);
  await expect(page.getByTestId("files")).toContainText("notes.txt");
});

test("a document is given while a goal runs, with or without words @phone", async ({ page, stack }) => {
  test.setTimeout(180_000);
  const { id, api } = await setUp(stack);
  await scheme(page, "light");
  await signIn(page, stack);
  const { taskId } = await api.command("task.create", { workspaceId: id, play: "waiting", inputs: {} });
  await page.goto(`${stack.url}/w/starter/tasks/${taskId}`);
  await expect(page.getByTestId("goal-status")).toContainText(/Running/u, { timeout: 60_000 });
  await page.getByRole("button", { name: "Steer" }).click();
  const steer = page.getByRole("dialog", { name: "Steer this goal" });
  const send = steer.getByRole("button", { name: "Send the direction" });
  await expect(send).toBeDisabled();
  // Dropped in the dialog, with words.
  await drop(page, steer.getByTestId("steer-form"), [{ name: "figures.csv", type: "text/csv", content: FIGURES }]);
  await expect(steer.getByTestId("attached-item")).toHaveCount(1);
  await expect(send).toBeEnabled();
  await steer.getByLabel("Your direction").fill("Use the figures I attached.");
  await page.screenshot({ path: `${shots}/documents-steer-${test.info().project.name}.png` });
  expect(await violations(page)).toEqual([]);
  await send.click();
  await expect(steer).toHaveCount(0);
  await expect(page.getByTestId("goal-documents")).toContainText("figures.csv");
  await expect(page.getByTestId("goal-documents")).toContainText("Came with a direction");
  // Documents alone are a direction.
  await page.getByRole("button", { name: "Steer" }).click();
  await page.getByRole("dialog", { name: "Steer this goal" }).getByTestId("attach-input").setInputFiles([{ name: "more.md", mimeType: "text/markdown", buffer: Buffer.from("# More\n") }]);
  await page.getByRole("dialog", { name: "Steer this goal" }).getByRole("button", { name: "Send the direction" }).click();
  await expect(page.getByTestId("goal-documents").getByTestId("goal-document")).toHaveCount(2);
  const record = await api.query("task.get", { workspaceId: id, taskId });
  expect(record.documents.map((one) => one.name)).toEqual(["figures.csv", "more.md"]);
  await api.command("task.stop", { workspaceId: id, taskId });
});

test("in Arabic the attach list and the documents of a goal read right to left and nothing runs off the edge", async ({ page, stack }) => {
  test.setTimeout(180_000);
  const { id, api } = await setUp(stack);
  await scheme(page, "light");
  await signIn(page, stack);
  const { taskId } = await api.command("task.create", { workspaceId: id, goal: "Read.\nFIXTURE @work reply done", documents: [{ name: "notes.txt", content: Buffer.from(NOTES).toString("base64") }, { name: "figures.csv", content: Buffer.from(FIGURES).toString("base64") }] });
  await page.goto(`${stack.url}/w/starter?lang=ar`);
  await page.getByTestId("attach-input").setInputFiles([{ name: "tool.exe", mimeType: "application/octet-stream", buffer: Buffer.from("MZ") }, { name: "تقرير.txt", mimeType: "text/plain", buffer: Buffer.from("نص\n") }]);
  await expect(page.getByTestId("attached-item")).toHaveCount(2);
  expect(await sideways(page)).toBe(false);
  await page.screenshot({ path: `${shots}/documents-attached-ar-${test.info().project.name}.png` });
  expect(await violations(page)).toEqual([]);
  await page.goto(`${stack.url}/w/starter/tasks/${taskId}?lang=ar`);
  const documents = page.getByTestId("goal-documents");
  await expect(documents).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(documents.getByTestId("goal-document")).toHaveCount(2);
  expect(await sideways(page)).toBe(false);
  await documents.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/documents-goal-ar-${test.info().project.name}.png` });
  expect(await violations(page)).toEqual([]);
});
