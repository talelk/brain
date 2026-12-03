import { describe, expect, it } from "vitest";
import { markdownBlocks, parseInline, plainText } from "../../apps/web/src/lib/markdown-parse";

/** The Markdown a person reads (docs/architecture.md section 10): results, findings and memory are shown as written. */
const read = (text: string): string[] => parseInline(text).map((part) => `${part.kind}:${part.text}`);

describe("inline Markdown", () => {
  it("keeps the underscores inside names, which are not emphasis", () => {
    for (const text of ["customer_id and created_at", "snake_case_name is read", "the file_ and _tmp parts", "a__b__c", "x_1_y", "اسم_الملف هنا"]) expect(read(text)).toEqual([`text:${text}`]);
    expect(read("Join customer_id to created_at in `order_items`.")).toEqual(["text:Join customer_id to created_at in ", "code:order_items", "text:."]);
    expect(markdownBlocks("customer_id and created_at")).toEqual([{ kind: "paragraph", text: "customer_id and created_at" }]);
  });

  it("keeps the underscores of a name that stands alone: a doubled one word, or one before a file's ending", () => {
    const text = "See __init__.py and _config_.yaml, __pycache__";
    expect(read(text).join("").replaceAll("text:", "")).toBe(text);
    expect(read(text).every((part) => part.startsWith("text:"))).toBe(true);
  });

  it("reads emphasis where the underscores stand apart from words, and stars anywhere", () => {
    expect(read("_x_ and __b b__.")).toEqual(["em:x", "text: and ", "strong:b b", "text:."]);
    expect(read("a __very good__ c")).toEqual(["text:a ", "strong:very good", "text: c"]);
    expect(read("(_see created_at_)")).toEqual(["text:(", "em:see created_at", "text:)"]);
    expect(read("**bold** and *thin*, in*side*")).toEqual(["strong:bold", "text: and ", "em:thin", "text:, in", "em:side"]);
    expect(read("2 * 3 * 4")).toEqual(["text:2 * 3 * 4"]);
  });
});

describe("an excerpt of a result", () => {
  it("says what the text says, with no heading and no mark", () => {
    expect(plainText("## Result\n\nThe slowdown comes from a **missing index** on `orders(customer_id, created_at)`.\n\n- Share spent: **82 %**\n\n```sql\nselect 1;\n```"))
      .toBe("The slowdown comes from a missing index on orders(customer_id, created_at). Share spent: 82 %.");
    expect(plainText("# Done")).toBe("Done.");
    expect(plainText("")).toBe("");
  });

  it("says the figures of a measurement, in a table or a code block too", () => {
    const measured = "## Before\n\n| Screen | p95 |\n|---|---|\n| Stock | **1,850 ms** |\n\n```\n500 requests\n```";
    expect(plainText(measured, true)).toBe("Stock, 1,850 ms. 500 requests.");
    expect(plainText(measured)).toBe("Before.");
  });
});

describe("a person's own text", () => {
  const typed = "Summarise the week.\nKeep customer_id and __init__.py.\n\n- one\n  still one\n> said\n> twice";
  it("keeps its line ends, its names their underscores", () => {
    expect(markdownBlocks(typed, true)).toEqual([
      { kind: "paragraph", text: "Summarise the week.\nKeep customer_id and __init__.py." },
      { kind: "list", list: { ordered: false, items: [{ text: "one\nstill one", children: [] }] } },
      { kind: "quote", text: "said\ntwice" },
    ]);
    expect(parseInline("Keep customer_id and __init__.py.")).toEqual([{ kind: "text", text: "Keep customer_id and __init__.py." }]);
  });
  it("is one flowing paragraph where it is not a person's, as agents wrap their lines", () => {
    expect(markdownBlocks("A line\nwrapped.")).toEqual([{ kind: "paragraph", text: "A line wrapped." }]);
  });
});

describe("a link to a goal", () => {
  it("is drawn as a link where it is the address of a goal of this app, and as words where it is any other address of it", () => {
    expect(parseInline("See [Check](/w/acme/tasks/t_abc-1).")).toEqual([{ kind: "text", text: "See " }, { kind: "link", text: "Check", href: "/w/acme/tasks/t_abc-1" }, { kind: "text", text: "." }]);
    for (const other of ["/w/acme/settings", "/w/acme/tasks/", "//evil.example/w/acme/tasks/t_1", "/settings"]) {
      expect(parseInline(`[x](${other})`).every((part) => part.kind !== "link"), other).toBe(true);
    }
  });
});
