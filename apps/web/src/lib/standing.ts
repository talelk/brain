/** A regular expression that matches `text` as it is. */
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * A standing approval written into the text of `brain.toml` (docs/model.md, "A tool"): the table of that tool is replaced, or added at the end,
 * and every other line stays as the admin wrote it, the comments and blank lines after the table included. Undefined when the file gives
 * the tool's approval in a form other than its own table (a key of `[approvals]`, or a dotted key), which this does not rewrite.
 */
export function withStanding(text: string, tool: string, rule: { readonly targets: readonly string[]; readonly per_day: number; readonly until: string }): string | undefined {
  const name = `(?:"${literal(tool)}"|'${literal(tool)}'|${literal(tool)})`;
  const header = new RegExp(`^\\s*\\[\\s*approvals\\s*\\.\\s*${name}\\s*\\]\\s*(?:#.*)?$`, "u");
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  // `[approvals]` with the tool as a key, or `approvals."tool" = ...` at the top: another form of the same table.
  const plain = lines.findIndex((line) => bare(line) === "[approvals]");
  const keyed = new RegExp(`^\\s*${name}\\s*(?:=|\\.)`, "u");
  if (plain !== -1 && lines.slice(plain + 1, nextHeader(lines, plain)).some((line) => keyed.test(line))) return undefined;
  if (lines.some((line) => new RegExp(`^\\s*approvals\\s*\\.\\s*${name}\\s*(?:=|\\.)`, "u").test(line))) return undefined;
  const start = lines.findIndex((line) => header.test(line));
  const table = [`[approvals.${JSON.stringify(tool)}]`, `targets = [${rule.targets.map((target) => JSON.stringify(target)).join(", ")}]`, `per_day = ${rule.per_day}`, `until = ${rule.until}`];
  if (start === -1) return `${text.replace(/\s*$/u, "")}\n\n${table.join("\n")}\n`;
  // The table ends at its last key: the comments and blank lines before the next header belong to what follows.
  let last = start;
  for (let at = start + 1; at < nextHeader(lines, start); at += 1) if (bare(lines[at] ?? "") !== "") last = at;
  const rest = lines.slice(last + 1);
  return [...lines.slice(0, start), ...table, ...(rest.length > 0 && (rest[0] ?? "").trim() !== "" ? [""] : []), ...rest].join("\n");
}

/** A line without its comment and its spaces (a `#` in a quoted string is not met on the lines this reads). */
const bare = (line: string): string => line.replace(/#.*$/u, "").replace(/\s+/gu, "");

/** The line of the next table header after `from`, or the end. */
function nextHeader(lines: readonly string[], from: number): number {
  const at = lines.findIndex((line, index) => index > from && /^\s*\[/u.test(line));
  return at === -1 ? lines.length : at;
}
