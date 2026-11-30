import { describe, expect, it } from "vitest";
import { readConcept } from "@brain/contracts";
import { readCase } from "../../apps/governor/src/evaluation/case";
import { scrubPrivate, scrubPrivateValue } from "../../apps/governor/src/evaluation/scrub";
import { caseField, reviewed, withCaseField } from "../../apps/web/src/lib/casedraft";

/** The form of "Keep as evaluation case" (docs/model.md, "Evaluation cases"): it changes the lines a person decides and nothing else. */
const draft = `---
type: Evaluation
title: Fix the total
description: Drawn from a task.
generated:
  by: brain
  at: 2027-01-01T00:00:00.000Z
---

A past task kept as a test.

\`\`\`toml
description = "Drawn from the task \\"Fix the total\\"."
kind = "success-cheap"
goal = "Fix it."
repeat = 1

[expect]
acceptance = ["The total is right"]
max_tokens = 3000
max_usd = 0.05

[[recorded]]
tool = "ledger.read"
input = '{}'
output = '{"kind":"unusual"}'
\`\`\`
`;

describe("the fields of a drafted case", () => {
  it("are read from the case's block, never from the frontmatter", () => {
    expect(caseField(draft, "description")).toBe('Drawn from the task "Fix the total".');
    expect(caseField(draft, "kind")).toBe("success-cheap");
    expect(caseField(draft, "acceptance")).toBe("The total is right");
    expect([caseField(draft, "max_tokens"), caseField(draft, "max_usd")]).toEqual(["3000", "0.05"]);
    expect(caseField(draft.replace('kind = "success-cheap"', "kind = 'success-cheap'"), "kind")).toBeUndefined();
  });

  it("write back to their line, and the case stays one Brain reads, reviewed by the person who saved it", () => {
    let text = withCaseField(draft, "kind", "unusual");
    text = withCaseField(text, "description", 'Costs "$1" and \\ more.');
    text = withCaseField(text, "acceptance", "The total is right\n\n It costs $& less ");
    text = withCaseField(text, "max_tokens", "-4");
    text = withCaseField(text, "max_usd", "0.126");
    const saved = reviewed(text, "ada@example.com", "2027-02-01T10:00:00.000Z");
    const read = readCase(saved);
    expect(read).toMatchObject({ file: { kind: "unusual", description: 'Costs "$1" and \\ more.', expect: { acceptance: ["The total is right", "It costs $& less"], max_tokens: 0, max_usd: 0.13 }, recorded: [{ output: '{"kind":"unusual"}' }] } });
    expect(readConcept(saved)).toMatchObject({ facts: { type: "Evaluation", trust: "human-reviewed" } });
  });
});

describe("what a draft takes out", () => {
  it("removes e-mail addresses, keys, bearer strings, private keys and passwords, and leaves digests and paths", () => {
    const private_ = ["amira@client.example", "Bearer abc123def456ghi789", "sk-live-1234567890abcdef", "ghp_0123456789abcdefghij0123", "https://bob:hunter2secret@git.example/x.git", "password: correct-horse-9", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0dFxx", "-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----"];
    const kept = ["sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "4efc6727a1b2c3d4e5f60718293a4b5c6d7e8f90", "apps/governor/src/evaluation/draft.ts", "The release v12 passed 40 checks.", "t_Ab12Cd34Ef56"];
    for (const text of private_) expect(scrubPrivate(`x ${text} y`), text).toContain("[");
    expect(scrubPrivate(private_.join(" "))).not.toMatch(/hunter2|amira@|abc123def456|sk-live-1234|ghp_0123|correct-horse|aB3dE6gH9j|MIIB/u);
    for (const text of kept) expect(scrubPrivate(text)).toBe(text);
    expect(scrubPrivateValue({ api_key: "short", note: "fine", list: [{ password: "p" }] }, (text) => text)).toEqual({ api_key: "[redacted]", note: "fine", list: [{ password: "[redacted]" }] });
  });
});
