/**
 * The lines of an evaluation case's draft a person decides in a form (docs/model.md, "Evaluation cases"). Brain writes each on one line, so
 * a field is read from its line and written back to it; where a person rewrote a line in another way, the field is not offered and the text
 * stands. The rest of the file is never touched.
 */
export type CaseField = "kind" | "description" | "acceptance" | "max_tokens" | "max_usd";

const LINE: Record<CaseField, RegExp> = {
  kind: /^kind = (".*")[ \t]*$/mu, description: /^description = (".*")[ \t]*$/mu,
  acceptance: /^acceptance = (\[.*\])[ \t]*$/mu, max_tokens: /^max_tokens = (\d+)[ \t]*$/mu, max_usd: /^max_usd = (\d[\d.]*)[ \t]*$/mu,
};

/** Only the case's own block holds these lines: the frontmatter has a `description` of its own. */
const blockOf = (text: string): { readonly at: number; readonly block: string } => { const at = Math.max(0, text.indexOf("```toml")); return { at, block: text.slice(at) }; };

/** A field's value as the form shows it (the criteria one per line); undefined when the text does not hold it as Brain writes it. */
export function caseField(text: string, field: CaseField): string | undefined {
  const written = LINE[field].exec(blockOf(text).block)?.[1];
  if (written === undefined) return undefined;
  if (field === "max_tokens" || field === "max_usd") return written;
  try {
    const value: unknown = JSON.parse(written);
    if (field === "acceptance") return Array.isArray(value) && value.every((line) => typeof line === "string") ? value.join("\n") : undefined;
    return typeof value === "string" ? value : undefined;
  } catch { return undefined; }
}

/** The text with a field set to what the form holds. */
export function withCaseField(text: string, field: CaseField, value: string): string {
  const number = Number(value);
  const written = field === "acceptance" ? `[${value.split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 12).map((line) => JSON.stringify(line)).join(", ")}]`
    : field === "max_tokens" ? String(Number.isFinite(number) && number > 0 ? Math.round(number) : 0)
    : field === "max_usd" ? String(Number.isFinite(number) && number > 0 ? Math.round(number * 100) / 100 : 0)
    : JSON.stringify(value);
  const { at, block } = blockOf(text);
  return text.slice(0, at) + block.replace(LINE[field], (line: string, held: string) => line.replace(held, () => written));
}

/** The draft as saved: its frontmatter says who checked it, which is the format's record of a review. */
export const reviewed = (text: string, email: string, at: string): string =>
  text.replace(/^---\r?\n/u, () => `---\nverified:\n  - { by: ${JSON.stringify(`human:${email}`)}, at: ${JSON.stringify(at)} }\n`);
