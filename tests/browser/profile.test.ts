import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { hear } from "../../apps/governor/src/integrations/telegram-hear";
import { EMAIL, expect, PASSWORD, signIn, test, type Stack } from "./stack";

/** What a person keeps on their profile: what agents should know about them (docs/model.md, "What an agent is given"), and the chat they link (docs/model.md, "Talking to Brain from a chat"), with a Telegram that is only this file. */
const TOKEN = "700123456:an-invented-token-of-no-bot-at-all-0002";
const shots = process.env["TELEGRAM_SHOTS"];
const keep = async (page: Page, name: string): Promise<void> => { if (shots) await page.screenshot({ path: `${shots}/${name}-${test.info().project.name}.png`, fullPage: true }); };

let said: object[] = [];
/** Answers for Telegram in place of the network. The token is there only once this is: the Governor started without one, so it never asks by itself. */
function pretend(stack: Stack): void {
  said = [];
  const answer = (url: string | URL | Request): Promise<Response> => {
    const method = String(url).split("/").at(-1);
    return Promise.resolve(Response.json({ ok: true, result: method === "getMe" ? { username: "invented_brain_bot" } : method === "getUpdates" ? said : {} }));
  };
  (stack.governor.gov as { fetch: typeof fetch }).fetch = answer as typeof fetch;
  process.env["BRAIN_TELEGRAM_TOKEN"] = TOKEN;
}
test.afterEach(() => { delete process.env["BRAIN_TELEGRAM_TOKEN"]; });

test("a person links their chat from their profile and unlinks it @phone", async ({ page, stack }) => {
  pretend(stack);
  const api = await stack.setUp();
  const starter = (await api.query("me", {})).workspaces[0];
  await page.goto(stack.url);
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByLabel("Password")).toHaveCount(0);

  // An admin opens the workspace to chats in Settings, and brain.toml says so.
  await page.goto(`${stack.url}/w/starter/settings/general?open=connections`);
  await page.getByTestId("telegram-switch").click();
  await page.getByRole("button", { name: /^Save/u }).first().click();
  await expect.poll(async () => (await api.query("file.read", { workspaceId: starter?.id ?? "", path: "brain.toml" })).content).toContain("telegram = true");
  await page.getByTestId("telegram-switch").scrollIntoViewIfNeeded();
  await keep(page, "settings");

  await page.goto(`${stack.url}/profile`);
  const chat = page.getByTestId("chat");
  await chat.getByRole("button", { name: "Link a chat" }).click();
  const link = chat.getByRole("link", { name: "Open Telegram" });
  await expect(link).toHaveAttribute("href", /^https:\/\/t\.me\/invented_brain_bot\?start=[\w-]{43}$/u);
  await expect(chat.getByRole("status")).toHaveText("This link works once, for ten minutes.");
  await chat.scrollIntoViewIfNeeded();
  await keep(page, "link");
  // Opened in Telegram, it sends the code, and the page says so by itself.
  const code = new URL(await link.getAttribute("href") ?? "").searchParams.get("start");
  said = [{ update_id: 1, message: { date: 1, chat: { id: 5, type: "private" }, from: { id: 5 }, text: `/start ${code}` } }];
  await hear(stack.governor.gov, 0, 0);
  await expect(chat.getByRole("status")).toHaveText("Your chat is linked.");
  await keep(page, "linked");

  for (const lang of ["fr", "ar"]) {
    await page.goto(`${stack.url}/profile?lang=${lang}`);
    await expect(page.locator("html")).toHaveAttribute("dir", lang === "ar" ? "rtl" : "ltr");
    await chat.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${lang} runs past the page`).toBeLessThanOrEqual(0);
    await keep(page, lang);
  }
  const violations = (await new AxeBuilder({ page }).include("[data-testid=chat]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations;
  expect(violations.map((one) => one.id)).toEqual([]);

  await page.goto(`${stack.url}/profile?lang=en`);
  await chat.getByRole("button", { name: "Unlink it" }).click();
  await expect(chat.getByRole("button", { name: "Link a chat" })).toBeVisible();
});

test("a person writes what agents should know about them, and only what changed can be saved @phone", async ({ page, stack }) => {
  const api = await stack.setUp();
  await signIn(page, stack);
  await page.goto(`${stack.url}/profile`);
  const about = page.getByRole("textbox", { name: "What agents should know about you" });
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(about).toBeEnabled();
  await expect(save).toBeDisabled();
  await about.fill("I sell to banks. Write to me in French, one page at most.");
  await save.click();
  await expect.poll(async () => (await api.query("me", {})).about).toBe("I sell to banks. Write to me in French, one page at most.");
  await expect(save).toBeDisabled();
  await page.reload();
  await expect(about).toHaveValue("I sell to banks. Write to me in French, one page at most.");
  // Every choice of how Brain looks is read whole.
  for (const group of await page.getByRole("group").or(page.getByRole("radiogroup")).or(page.getByRole("tablist")).all()) expect(await group.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await keep(page, "about");
  // Taken back, it is none.
  await about.fill("");
  await save.click();
  await expect.poll(async () => (await api.query("me", {})).about).toBeUndefined();
});
