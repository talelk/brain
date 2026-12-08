import AxeBuilder from "@axe-core/playwright";
import { expect, PASSWORD, signIn, starter, test } from "./stack";

/** Lists that can grow are read a page at a time (docs/architecture.md, "Long lists"): people, secrets, tokens, and the Users screen's address. */
test("people, secrets and tokens are paged and searchable, and the Users screen keeps its filters in the address @phone", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  for (let i = 0; i < 30; i += 1) await api.command("member.set", { workspaceId: workspace.id, email: `p${String(i).padStart(2, "0")}@example.com`, role: "member", name: `Pat ${String(i).padStart(2, "0")}`, password: PASSWORD });
  for (let i = 0; i < 40; i += 1) await api.command("secret.set", { workspaceId: workspace.id, name: `key-${String(i).padStart(2, "0")}`, value: "v" });
  const made: string[] = [];
  for (let i = 0; i < 30; i += 1) made.push((await api.command("token.create", { workspaceId: workspace.id, name: `ci ${i}`, role: "viewer" })).tokenId);
  for (const id of made.slice(0, 5)) await api.command("token.revoke", { workspaceId: workspace.id, tokenId: id });
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter/settings/people`);

  const members = page.getByRole("table", { name: "Members" });
  await expect(members.getByRole("row")).toHaveCount(26);
  await expect(page.getByText("25 of 31").first()).toBeVisible();
  await page.getByRole("button", { name: "Show more" }).first().click();
  await expect(members.getByRole("row")).toHaveCount(32);

  // A search finds on the server what is not yet read.
  await page.getByRole("searchbox", { name: "Search people by name or email" }).fill("pat 29");
  await expect(members.getByRole("row")).toHaveCount(2);
  await expect(members).toContainText("Pat 29");

  const secrets = page.getByRole("table", { name: "Secrets" });
  await expect(secrets.getByRole("row")).toHaveCount(26);
  await page.getByRole("searchbox", { name: "Search secrets" }).fill("key-3");
  await expect(secrets.getByRole("row")).toHaveCount(11);

  const tokens = page.getByRole("table", { name: "API tokens" });
  await expect(tokens.getByRole("row")).toHaveCount(26);
  await page.getByRole("button", { name: /^Ended/u }).click();
  await expect(tokens.getByRole("row")).toHaveCount(6);
  const issues = (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations.filter((violation) => violation.impact === "serious" || violation.impact === "critical");
  expect(issues.map((violation) => violation.id)).toEqual([]);

  // The Users screen comes back to what was asked.
  await page.goto(`${stack.url}/users?q=pat&page=2`);
  await expect(page.getByRole("searchbox", { name: "Search by name or email" })).toHaveValue("pat");
  await expect(page.getByText("Page 2 of 2")).toBeVisible();
});
