/** A skill's `SKILL.md` as the Agent Skills format writes it: frontmatter that names and describes it, then the procedure. */

/** Lower-case letters, digits and single dashes, at most 64. */
export const isSkillName = (name: string): boolean => name.length <= 64 && name.split("-").every((part) => /^[a-z0-9]+$/u.test(part));

/** What a person reads: the procedure, without the frontmatter agents are told it by. */
export function skillBody(text: string): string {
  const lines = text.split("\n");
  const end = lines[0]?.trimEnd() === "---" ? lines.findIndex((line, at) => at > 0 && line.trimEnd() === "---") : -1;
  return lines.slice(end + 1).join("\n").replace(/^\s+/u, "");
}

/** A new skill to write: the format's two keys, the name the folder's own. */
export const skillText = (name: string): string => `---\nname: ${name}\ndescription: \n---\n\n# ${name.replaceAll("-", " ")}\n\n`;
