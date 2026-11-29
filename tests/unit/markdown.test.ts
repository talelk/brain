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
