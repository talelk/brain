import AxeBuilder from "@axe-core/playwright";
import { EMAIL, expect, goTo, home, NAME, PASSWORD, test } from "./stack";

test("from the setup link to a checked result @phone", async ({ page, stack }) => {
  await page.goto(stack.setupLink);
  await expect(page.getByRole("heading", { name: "Set up Brain" })).toBeVisible();
  // The link carries the token, so the first-time user only says who they are: the address first, then the name made from it, then a password. The logo is there once.
  await expect(page.getByLabel("Setup token")).toHaveCount(0);
  await expect(page.getByText("Brain", { exact: true }).filter({ visible: true })).toHaveCount(1);
  const order = await page.locator("form input").evaluateAll((fields) => fields.map((field) => (field as HTMLInputElement).autocomplete));
  expect(order).toEqual(["username", "name", "new-password"]);
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Your name").fill(NAME);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create the account" }).click();

  // The first page asks what to accomplish. With no model, the card that connects one stands where the goal box will be, and the sample goal waits under it.
  await expect(home(page)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Your goal" })).toHaveCount(0);
  await expect(page.getByTestId("suggested")).toHaveCount(0);
  await expect(page.getByRole("button", { name: 'Start "Say hello"' })).toBeDisabled();
  await expect(page.getByTestId("goal-card")).toHaveCount(0);
  const violations = (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations.filter((violation) => violation.impact === "serious" || violation.impact === "critical");
  expect(violations.map((violation) => violation.id)).toEqual([]);

  await page.getByLabel("Address").fill("http://127.0.0.1:9/v1");
  await page.getByLabel("Model name").fill("fixture-model");
  await page.getByRole("button", { name: "Connect the model" }).click();
  await expect(page.getByRole("textbox", { name: "Your goal" })).toBeVisible();
  await expect(page.getByText("The model main (fixture-model) is set up but not answering.")).toBeVisible();

  await page.getByRole("button", { name: 'Start "Say hello"' }).click();
  // A goal started from a Play is on its own page, and the page follows it until the result is checked.
  await expect(page.getByRole("heading", { level: 1, name: "Say hello" })).toBeVisible();
  // The page's sentence is for a screen wider than a phone.
  await expect(page.getByText(`Started by ${NAME}`)).toBeAttached();
  await expect(page.getByRole("heading", { name: "Result" }).first()).toBeVisible();

  await expect(page.getByTestId("goal-status")).toContainText("Done and checked. 1 of 1 step checked.");
  // The step: who checked it in the list, and beside the page what it produced, its check and its cost.
  const step = page.getByTestId("step").filter({ hasText: /Describe/iu });
  await expect(step).toContainText("by checker");
  await step.getByRole("button", { name: /Describe/iu }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("heading", { name: "Result" })).toBeVisible();
  await expect(sheet.getByRole("heading", { name: "Check", exact: true })).toBeVisible();
  await expect(sheet.getByText("Passed", { exact: true })).toBeVisible();
  await expect(sheet.getByText(/Each run \(\d\)/u)).toBeVisible();
  await sheet.getByRole("button", { name: "Close" }).click();

  // Home shows the goal as a card with its one step checked; the first run is over. Insights counts it as done today.
  await goTo(page, "Home");
  const card = page.getByTestId("goal-card").filter({ hasText: "Say hello" });
  await expect(card).toContainText("Checked");
  await expect(card).toContainText("1 of 1 step checked");
  await expect(page.getByTestId("sample-goal")).toHaveCount(0);
  await page.goto(`${stack.url}/insights`);
  await expect(page.getByTestId("done-today")).toContainText("1");
});
