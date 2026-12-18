/**
 * A standing approval written into the text of `brain.toml` (docs/model.md, "A tool"): the table of that tool is replaced, or added at the end,
 * and every other line stays as the admin wrote it.
 */
export function withStanding(text: string, tool: string, rule: { readonly targets: readonly string[]; readonly per_day: number; readonly until: string }): string {
  const header = new RegExp(`^\\s*\\[\\s*approvals\\s*\\.\\s*(?:"${tool.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}"|${tool.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")})\\s*\\]\\s*(?:#.*)?$`, "u");
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const start = lines.findIndex((line) => header.test(line));
  const table = [`[approvals.${JSON.stringify(tool)}]`, `targets = [${rule.targets.map((target) => JSON.stringify(target)).join(", ")}]`, `per_day = ${rule.per_day}`, `until = ${rule.until}`];
  if (start === -1) return `${text.replace(/\s*$/u, "")}\n\n${table.join("\n")}\n`;
  const after = lines.findIndex((line, at) => at > start && /^\s*\[/u.test(line));
  const end = after === -1 ? lines.length : after;
  return [...lines.slice(0, start), ...table, ...(after === -1 ? [""] : ["", ...lines.slice(end)])].join("\n").replace(/\n{3,}/gu, "\n\n");
}
