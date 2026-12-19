import { describe, expect, it } from "vitest";
import { parse } from "smol-toml";
import { withStanding } from "../../apps/web/src/lib/standing";

/** A suggested standing approval is saved as an edit of brain.toml (docs/model.md, "A tool"): only its table changes. */
describe("a standing approval written into brain.toml", () => {
  const rule = { targets: ["handbook", "faq"], per_day: 5, until: "2027-03-16" };
  it("is added at the end, every other line kept", () => {
    const text = 'name = "Docs" # ours\npacks = ["core"]\n\n[limits]\npaused = false\n';
    const written = withStanding(text, "notes.write", rule) as string;
    expect(written.startsWith(text.trimEnd())).toBe(true);
    expect(parse(written)).toMatchObject({ name: "Docs", limits: { paused: false }, approvals: { "notes.write": { targets: ["handbook", "faq"], per_day: 5 } } });
  });
  it("replaces the table the tool already has, and nothing after it", () => {
    const text = 'name = "Docs"\n[approvals."notes.write"]\ntargets = ["old"]\nper_day = 1\nuntil = 2026-01-01\n\n[teams]\nwebhook = "secret:teams"\n';
    const written = withStanding(text, "notes.write", rule) as string;
    const file = parse(written) as { approvals: Record<string, { targets: string[] }>; teams: { webhook: string } };
    expect(file.approvals["notes.write"]?.targets).toEqual(["handbook", "faq"]);
    expect(file.teams.webhook).toBe("secret:teams");
    expect(written.match(/\[approvals/gu)).toHaveLength(1);
  });
  it("keeps the comments and blank lines that follow the table, and finds a table named in single quotes", () => {
    const text = 'name = "Docs"\n[approvals.\'notes.write\']\ntargets = ["old"]\nper_day = 1\nuntil = 2026-01-01\n\n# the teams channel\n[teams]\nwebhook = "secret:teams"\n';
    const written = withStanding(text, "notes.write", rule) as string;
    expect(written).toContain("\n\n# the teams channel\n[teams]");
    expect((parse(written) as { approvals: Record<string, { targets: string[] }> }).approvals["notes.write"]?.targets).toEqual(["handbook", "faq"]);
    expect(written.match(/\[approvals/gu)).toHaveLength(1);
  });
  it("writes nothing where the tool's approval is a key of [approvals] or a dotted key, rather than a second table", () => {
    expect(withStanding('[approvals]\n"notes.write" = { targets = ["x"], per_day = 1, until = 2026-01-01 }\n', "notes.write", rule)).toBeUndefined();
    expect(withStanding('approvals."notes.write".targets = ["x"]\n', "notes.write", rule)).toBeUndefined();
    // Another tool under [approvals] is no reason not to add this one.
    expect(parse(withStanding('[approvals]\n"other.tool" = { targets = ["x"], per_day = 1, until = 2026-01-01 }\n', "notes.write", rule) as string)).toMatchObject({ approvals: { "other.tool": { targets: ["x"] }, "notes.write": { per_day: 5 } } });
  });
});
