import { describe, expect, it } from "vitest";
import { markdownBlocks, parseInline } from "../../apps/web/src/lib/markdown-parse";

/** The Markdown a person reads (docs/architecture.md section 10): results, findings and memory are shown as written. */
const read = (text: string): string[] => parseInline(text).map((part) => `${part.kind}:${part.text}`);

describe("inline Markdown", () => {
  it("keeps the underscores inside names, which are not emphasis", () => {
    for (const text of ["customer_id and created_at", "snake_case_name is read", "the file_ and _tmp parts", "a__b__c", "x_1_y", "اسم_الملف هنا"]) expect(read(text)).toEqual([`text:${text}`]);
    expect(read("Join customer_id to created_at in `order_items`.")).toEqual(["text:Join customer_id to created_at in ", "code:order_items", "text:."]);
    expect(markdownBlocks("customer_id and created_at")).toEqual([{ kind: "paragraph", text: "customer_id and created_at" }]);
  });

  it("reads emphasis where the underscores stand apart from words, and stars anywhere", () => {
    expect(read("_x_ and __b__.")).toEqual(["em:x", "text: and ", "strong:b", "text:."]);
    expect(read("a __very good__ c")).toEqual(["text:a ", "strong:very good", "text: c"]);
    expect(read("(_see created_at_)")).toEqual(["text:(", "em:see created_at", "text:)"]);
    expect(read("**bold** and *thin*, in*side*")).toEqual(["strong:bold", "text: and ", "em:thin", "text:, in", "em:side"]);
    expect(read("2 * 3 * 4")).toEqual(["text:2 * 3 * 4"]);
  });
});
