import { cleanDocumentName, documentProblem, pastedName, PASTE_AS_DOCUMENT_CHARS, placedName } from "@brain/contracts/documents";
import { secretsIn } from "@brain/contracts/private";
import { describe, expect, it } from "vitest";
import { blocked, longPaste, renamed, reviewed, withFiles, withPaste } from "../../apps/web/src/lib/attach";

/** Documents on a goal (docs/model.md, "Documents on a goal"): what a long paste becomes, what is flagged as a secret, what a name and its bytes may be. */
const file = (name: string, size: number): File => new File([new Uint8Array(size).fill(0x61)], name);

describe("a pasted text", () => {
  it("becomes a document only above 4,000 characters, named from its first line", () => {
    expect(PASTE_AS_DOCUMENT_CHARS).toBe(4000);
    expect(longPaste("x".repeat(4000))).toBe(false);
    expect(longPaste("x".repeat(4001))).toBe(true);
    expect(pastedName("# Supplier handbook\n\nbody")).toBe("Supplier handbook.md");
    expect(pastedName("\n\n   \n")).toBe("pasted.md");
    expect(pastedName("../../etc/passwd")).toBe("etc passwd.md");
    const items = withPaste([], `Quarterly notes\n${"words ".repeat(1000)}`);
    expect(items[0]).toMatchObject({ name: "Quarterly notes.md", pasted: true, kind: "text", secrets: 0 });
  });

  it("is turned back into words by removing it, and can be renamed, but not to a type Brain does not take", () => {
    const [pasted] = withPaste([], "y".repeat(5000));
    expect(renamed([pasted!], pasted!.id, "handbook.txt")[0]).toMatchObject({ name: "handbook.txt" });
    expect(renamed([pasted!], pasted!.id, "handbook.exe")[0]?.refused).toMatchObject({ why: "type" });
    expect(renamed([pasted!], pasted!.id, "")[0]?.refused).toMatchObject({ why: "name" });
    // A pasted text is text: a name for a picture would be refused by the Governor.
    expect(renamed([pasted!], pasted!.id, "handbook.png")[0]?.refused).toMatchObject({ why: "content", ext: ".png" });
  });
});

describe("a secret in a document", () => {
  it("is looked for in linear time, even in a very long line, and in all of a text", () => {
    const started = performance.now();
    expect(secretsIn("a-".repeat(200_000))).toBe(0);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(secretsIn(`${"x ".repeat(3000)}password = "hunter2hunter2"`)).toBe(1);
  });

  it("is flagged by the patterns Brain scrubs, and sending waits for the person", () => {
    expect(secretsIn("nothing here\nfruit: apple\n")).toBe(0);
    expect(secretsIn("contact ana@example.com")).toBe(0);
    expect(secretsIn("key = ghp_abcdefghijklmnopqrstuvwxyz0123456789")).toBeGreaterThan(0);
    expect(secretsIn("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----")).toBeGreaterThan(0);
    expect(secretsIn("postgres://admin:hunter2hunter2@db.internal/app")).toBeGreaterThan(0);
    expect(secretsIn("password: correct-horse-battery")).toBeGreaterThan(0);
    const [flagged] = withPaste([], `${"safe ".repeat(900)}\nAPI_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789`);
    expect(blocked([flagged!])).toBe("secret");
    expect(blocked([{ ...flagged!, allowed: true }])).toBeUndefined();
    // The document itself is never changed.
    expect("text" in flagged!.source && flagged!.source.text).toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });
});

describe("what may be attached", () => {
  it("refuses by type, size, count and total, each file with its own reason", () => {
    const MB = 1024 * 1024;
    expect(reviewed("a.txt", 10, { count: 0, bytes: 0 })).toBeUndefined();
    expect(reviewed("a.exe", 10, { count: 0, bytes: 0 })).toMatchObject({ why: "type" });
    expect(reviewed("a", 10, { count: 0, bytes: 0 })).toMatchObject({ why: "type" });
    expect(reviewed("a.txt", 0, { count: 0, bytes: 0 })).toMatchObject({ why: "empty" });
    expect(reviewed("a.pdf", 5 * MB + 1, { count: 0, bytes: 0 })).toMatchObject({ why: "size" });
    expect(reviewed("a.pdf", 5 * MB, { count: 10, bytes: 0 })).toMatchObject({ why: "count" });
    expect(reviewed("a.pdf", 5 * MB, { count: 3, bytes: 16 * MB })).toMatchObject({ why: "total" });
    const items = withFiles([], [file("ok.txt", 100), file("bad.exe", 100), file("huge.pdf", 6 * MB)]);
    expect(items.map((item) => item.refused?.why)).toEqual([undefined, "type", "size"]);
    expect(blocked(items)).toBe("refused");
  });

  it("takes the formats of the model and no others", () => {
    for (const name of ["a.txt", "a.md", "a.csv", "a.xlsx", "a.pdf", "a.docx", "a.pptx", "a.png", "a.JPG", "a.webp"]) expect(withFiles([], [file(name, 5)])[0]?.refused, name).toBeUndefined();
    for (const name of ["a.svg", "a.html", "a.exe", "a.zip", "a.sh"]) expect(withFiles([], [file(name, 5)])[0]?.refused, name).toBeDefined();
  });
});

describe("a name and its bytes", () => {
  it("a name is only a name, and bytes must be what it says", () => {
    expect(cleanDocumentName("../../etc/passwd")).toBe("passwd");
    expect(cleanDocumentName("C:\\Users\\a\\b.txt")).toBe("b.txt");
    expect(cleanDocumentName("a\u2028b\u2029c.txt")).toBe("abc.txt");
    expect(cleanDocumentName(".env")).toBe("env");
    expect(cleanDocumentName(`a${String.fromCharCode(0x202e)}b.txt`)).toBe("ab.txt");
    expect(cleanDocumentName(`${"n".repeat(300)}.pdf`)).toHaveLength(120);
    expect(cleanDocumentName(`${"n".repeat(300)}.pdf`).endsWith(".pdf")).toBe(true);
    expect(documentProblem("a.pdf", new TextEncoder().encode("%PDF-1.7\n"))).toBeUndefined();
    expect(documentProblem("a.pdf", new TextEncoder().encode("hello"))).toContain("not a real PDF");
    expect(documentProblem("a.png", new TextEncoder().encode("%PDF-1.7"))).toContain("not a real PNG");
    expect(documentProblem("a.docx", new TextEncoder().encode("PK\u0003\u0004 word/document.xml"))).toBeUndefined();
    expect(documentProblem("a.pptx", new TextEncoder().encode("PK\u0003\u0004 word/document.xml"))).toContain("not a real PPTX");
    expect(placedName("notes.txt", "sha256:abcdef0123456789", new Set(["notes.txt"]))).toBe("abcdef01-notes.txt");
    expect(placedName("notes.txt", "sha256:abcdef0123456789", new Set())).toBe("notes.txt");
  });
});
