import { parse as parseYaml } from "yaml";

/** What the frontmatter of a `SKILL.md` holds, or why it cannot be read. */
function frontmatter(text: string): { readonly fields: { readonly name?: unknown; readonly description?: unknown } } | { readonly problem: string } {
  const found = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?(?:\n|$)/u.exec(text);
  if (!found) return { problem: "a SKILL.md starts with its frontmatter: a line ---, the fields name and description, a line ---" };
  try { return { fields: (parseYaml(found[1] as string) ?? {}) as object }; } catch (e) { return { problem: `the frontmatter is not valid YAML: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}` }; }
}

/** The name a `SKILL.md` gives its skill, for one that stands in no folder of that name yet. */
export function skillNamed(text: string): string | undefined {
  const read = frontmatter(text);
  return "fields" in read && typeof read.fields.name === "string" ? read.fields.name : undefined;
}

/**
 * A skill as the Agent Skills format writes it (agentskills.io/specification): a folder whose `SKILL.md` starts with YAML frontmatter that
 * names it and says what it is for. Fields Brain does not use are another tool's business and are left alone.
 */
export function readSkill(folder: string, text: string): { readonly description: string } | { readonly problem: string } {
  const read = frontmatter(text);
  if ("problem" in read) return read;
  const { name, description } = read.fields;
  if (name !== folder) return { problem: `name must be the folder's name, ${folder}` };
  if (typeof description !== "string" || description.trim() === "" || description.length > 1024) return { problem: "description says what the skill is for, in 1 to 1024 characters" };
  return { description: description.trim() };
}
