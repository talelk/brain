import { describe, expect, it, vi } from "vitest";
import { searchCommands } from "../../apps/web/src/lib/commands";
import { DESTINATIONS, hrefOf, inScope, whereabouts } from "../../apps/web/src/lib/destinations";
import { explain } from "../../apps/web/src/lib/errors";
import { linkState, silent, SILENT_MS } from "../../apps/web/src/lib/link";
import { allVerified, progressOf } from "../../apps/web/src/lib/progress";
import { shapeOf, words } from "../../apps/web/src/lib/schedule";

// The words are checked in English, whatever the language of the machine that runs the test.
vi.hoisted(() => { vi.stubGlobal("navigator", { language: "en-GB", onLine: true }); });

/** The pure helpers of the web app's frame and design system (docs/architecture.md section 10; docs/model.md, "Where things are in the app"). */

describe("the live indicator", () => {
  const now = 1_000_000;
  const current = { online: true, unreachable: false, open: true, heardAt: now - 1000 };
  it("is live only while the stream is heard", () => {
    expect(linkState(current, now)).toBe("live");
    expect(linkState({ ...current, open: false }, now)).toBe("connecting");
    expect(linkState({ ...current, heardAt: now - SILENT_MS - 1 }, now)).toBe("connecting");
    expect(silent({ open: true, heardAt: now - SILENT_MS - 1 }, now)).toBe(true);
    expect(silent({ open: false, heardAt: 0 }, now)).toBe(false);
  });
  it("says offline when the browser is, or when a request did not reach Brain, whatever the stream says", () => {
    expect(linkState({ ...current, online: false }, now)).toBe("offline");
    expect(linkState({ ...current, unreachable: true }, now)).toBe("offline");
  });
});

describe("the five destinations", () => {
  it("are Home, Work, Inbox, Knowledge and Settings, of all workspaces or of one", () => {
    expect(DESTINATIONS.map((destination) => destination.id)).toEqual(["home", "work", "inbox", "knowledge", "settings"]);
    expect(DESTINATIONS.map((destination) => hrefOf(destination.id))).toEqual(["/", "/work", "/inbox", "/knowledge", "/settings"]);
    expect(DESTINATIONS.map((destination) => hrefOf(destination.id, "shop"))).toEqual(["/w/shop", "/w/shop/work", "/w/shop/inbox", "/w/shop/knowledge", "/w/shop/settings"]);
  });
  it("hold every page: a goal, Live and Insights are Work; Users and New workspace are Settings", () => {
    expect(whereabouts("/w/shop/tasks/t_1")).toEqual({ slug: "shop", destination: "work", rest: "/tasks/t_1" });
    expect(["/live", "/w/shop/insights", "/users", "/new", "/profile", "/w/shop/", "/"].map((path) => whereabouts(path).destination)).toEqual(["work", "work", "settings", "settings", undefined, "home", "home"]);
  });
  it("keeps the page when the switcher changes workspace, where the page exists there", () => {
    expect(inScope("/work/queue", "shop")).toBe("/w/shop/work/queue");
    expect(inScope("/w/shop/work/scheduled", undefined)).toBe("/work/scheduled");
    expect(inScope("/w/shop/live", "lab")).toBe("/w/lab/live");
    expect(inScope("/w/shop/inbox", undefined)).toBe("/inbox");
    // A section's item has a name of its own in another workspace; all workspaces ask which one first.
    expect(inScope("/w/shop/settings/agents/writer", "lab")).toBe("/w/lab/settings/agents");
    expect(inScope("/w/shop/knowledge/memory", undefined)).toBe("/knowledge");
    expect(inScope("/knowledge", "lab")).toBe("/w/lab/knowledge");
    expect(inScope("/w/shop/tasks/t_1", "lab")).toBe("/w/lab");
    expect(inScope("/users", "lab")).toBe("/w/lab/settings");
    expect(inScope("/profile", undefined)).toBe("/");
  });
});

describe("a refusal", () => {
  it("is said in plain words, with the code and the server's words apart", () => {
    const broken = explain({ code: "INTERNAL", message: "boom" });
    expect(broken.title).not.toContain("boom");
    expect(broken.detail).toEqual({ code: "INTERNAL", message: "boom" });
    expect(explain({ code: "NETWORK", message: "" })).toEqual({ title: "Brain cannot be reached. Check your connection, then try again.", detail: { code: "NETWORK", message: "" } });
  });
  it("says the kind of refusal where that says it all", () => {
    expect(explain({ code: "INVALID_WORKSPACE", message: "The workspace would not be valid, so nothing was changed" }).title).toMatch(/^Nothing was saved/u);
  });
  it("uses the server's sentence only where the interface has none, and never twice", () => {
    expect(explain({ code: "CONFLICT", message: "This goal waits for its plan." })).toEqual({ title: "This goal waits for its plan.", detail: { code: "CONFLICT", message: "" } });
    expect(explain({ code: "NOT_FOUND", message: "Task not found" }).title).toBe("Task not found.");
  });
});

describe("a goal's chain", () => {
  it("counts its steps done and checked, and is verified only when every step is", () => {
    expect(progressOf(["verified", "done", "running", "waiting"])).toEqual({ total: 4, done: 2, verified: 1 });
    expect(allVerified({ links: ["verified", "verified"] })).toBe(true);
    expect(allVerified({ links: ["verified", "done"] })).toBe(false);
    expect(allVerified({ links: [] })).toBe(false);
    expect(allVerified({})).toBe(false);
    // Every step checked, and a person waived what the goal's own check did not find: done, not verified.
    expect(allVerified({ links: ["verified"], waived: true })).toBe(false);
  });
});

describe("search", () => {
  const entries = [
    { id: "queue", group: "Pages", icon: "i", label: "Queue", keywords: "waiting runners", href: "/work/queue" },
    { id: "memory", group: "Pages", icon: "i", label: "Mémoire", href: "/knowledge" },
    { id: "new", group: "Actions", icon: "i", label: "New goal", href: "/" },
  ];
  it("matches every word in a label or its keywords, without accents, a label that starts with them first", () => {
    expect(searchCommands(entries, "memoire").map((entry) => entry.id)).toEqual(["memory"]);
    expect(searchCommands(entries, "runners wait").map((entry) => entry.id)).toEqual(["queue"]);
    expect(searchCommands(entries, "goal queue")).toEqual([]);
    expect(searchCommands(entries, "").map((entry) => entry.id)).toEqual(["queue", "memory", "new"]);
  });
});

describe("a schedule in words", () => {
  it("says the shapes people write, and never prints the expression", () => {
    expect(words("*/15 * * * *", "UTC")).toBe("Every 15 minutes, UTC");
    expect(words("30 */6 * * *", "UTC")).toBe("Every 6 hours at minute 30, UTC");
    expect(words("0 8,18 * * *", "UTC")).toBe("Every day at 08:00 and 18:00, UTC");
    expect(words("0 8 * * 1,3", "Africa/Tunis")).toBe("Every Monday and Wednesday at 08:00, Africa/Tunis");
    expect(words("0 8 * * 1", "UTC")).toBe("Every Monday at 08:00, UTC");
    const odd = "5 4 */3 2 *";
    expect(words(odd, "UTC")).toBe("On a custom schedule, UTC");
    expect(words(odd, "UTC")).not.toContain(odd);
  });
  it("leaves a shape it cannot say exactly to the custom words", () => {
    for (const cron of ["99 * * * *", "0 8 * * 5-1", "0 8 1 * 1", "*/15 8 * * *", "nonsense"]) expect(shapeOf(cron), cron).toBeUndefined();
    expect(shapeOf("0 8 * * 1-3,6")).toEqual({ kind: "days", days: [1, 2, 3, 6], hour: 8, minute: 0 });
  });
});
