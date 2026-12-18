import { describe, expect, it } from "vitest";
import { parse } from "smol-toml";
import { withStanding } from "../../apps/web/src/lib/standing";

/** A suggested standing approval is saved as an edit of brain.toml (docs/model.md, "A tool"): only its table changes. */
describe("a standing approval written into brain.toml", () => {
  const rule = { targets: ["handbook", "faq"], per_day: 5, until: "2027-03-16" };
  it("is added at the end, every other line kept", () => {
    const text = 'name = "Docs" # ours\npacks = ["core"]\n\n[limits]\npaused = false\n';
    const written = withStanding(text, "notes.write", rule);
    expect(written.startsWith(text.trimEnd())).toBe(true);
    expect(parse(written)).toMatchObject({ name: "Docs", limits: { paused: false }, approvals: { "notes.write": { targets: ["handbook", "faq"], per_day: 5 } } });
  });
  it("replaces the table the tool already has, and nothing after it", () => {
    const text = 'name = "Docs"\n[approvals."notes.write"]\ntargets = ["old"]\nper_day = 1\nuntil = 2026-01-01\n\n[teams]\nwebhook = "secret:teams"\n';
    const written = withStanding(text, "notes.write", rule);
    const file = parse(written) as { approvals: Record<string, { targets: string[] }>; teams: { webhook: string } };
    expect(file.approvals["notes.write"]?.targets).toEqual(["handbook", "faq"]);
    expect(file.teams.webhook).toBe("secret:teams");
    expect(written.match(/\[approvals/gu)).toHaveLength(1);
  });
});
