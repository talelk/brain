/** The pure Markdown subset parser behind Markdown.tsx: lines in, blocks and inline runs out. No HTML is ever produced. */

export type Inline = { kind: "text" | "strong" | "em" | "code"; text: string } | { kind: "link"; text: string; href: string };

/*
 * Code, strong, emphasis and links. An underscore marks emphasis only where it does not touch a letter, a digit or another underscore on
 * its outer side, so the names people write (`customer_id`, `created_at`) keep theirs. One word between two underscores is a name too when
 * they are doubled (`__init__`, `__pycache__`) or a file's ending follows (`_config_.yaml`).
 */
const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*|(?<![\p{L}\p{N}_])__(?=[^\s_])[^\n]*?(?<=[^\s_])__(?![\p{L}\p{N}_]))|(\*[^*\s][^*\n]*\*|(?<![\p{L}\p{N}_])_(?=[^\s_])[^\n]*?(?<=[^\s_])_(?![\p{L}\p{N}_]))|(\[[^\]\n]+\]\((?:https?:\/\/|mailto:|\/w\/[a-z][a-z0-9-]*\/tasks\/)[^)\s]+\))/gu;

/** Whether an underscore run is part of a name rather than emphasis. `after` is what follows it. */
const isName = (token: string, after: string): boolean =>
  (token.startsWith("__") && !/\s/u.test(token)) || (token.startsWith("_") && !/\s/u.test(token) && /^\.[\p{L}\p{N}]/u.test(after));

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const at = match.index ?? 0;
    const token = match[0];
    // A name stays in the text around it.
    if (isName(token, text.slice(at + token.length))) continue;
    if (at > last) out.push({ kind: "text", text: text.slice(last, at) });
    if (match[1]) out.push({ kind: "code", text: token.slice(1, -1) });
    else if (match[2]) out.push({ kind: "strong", text: token.slice(2, -2) });
    else if (match[3]) out.push({ kind: "em", text: token.slice(1, -1) });
    else {
      const parts = /^\[([^\]]+)\]\(([^)]+)\)$/u.exec(token);
      const href = parts?.[2] ?? "";
      // An address of the app that is not a goal's stays the words it was written in.
      out.push(parts && (!href.startsWith("/w/") || goalLink(href)) ? { kind: "link", text: parts[1] ?? "", href } : { kind: "text", text: token });
    }
    last = at + token.length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

/** A link to a goal of this app (`/w/<workspace>/tasks/<goal>`): the only address that is not a web address and is drawn as a link. */
export const goalLink = (href: string): boolean => /^\/w\/[a-z][a-z0-9-]*\/tasks\/[\w-]+$/u.test(href);

/** The words of a line without their marks. */
const plainInline = (text: string): string => parseInline(text).map((part) => (part.kind === "strong" || part.kind === "em" ? plainInline(part.text) : part.text)).join("");

/**
 * A text as a short excerpt reads: what it says, without headings, code blocks, tables or any mark. With `figures`, for a measurement, the
 * rows of its tables and the lines of its code blocks are said too, since that is where numbers stand.
 */
export function plainText(text: string, figures = false): string {
  const items = (list: ListNode): string[] => list.items.flatMap((item) => [plainInline(item.text), ...item.children.flatMap(items)]);
  const said = markdownBlocks(text).flatMap((block): string[] => {
    if (block.kind === "paragraph" || block.kind === "quote") return [plainInline(block.text)];
    if (block.kind === "list") return items(block.list);
    if (figures && block.kind === "table") return block.rows.map((row) => row.map(plainInline).join(", "));
    return figures && block.kind === "code" ? block.text.split("\n") : [];
  });
  // A text of headings alone says its headings.
  const words = said.length > 0 ? said : markdownBlocks(text).flatMap((block) => (block.kind === "heading" ? [plainInline(block.text)] : []));
  return words.map((line) => line.trim()).filter((line) => line !== "").map((line) => (/[.!?:;،؟。]$/u.test(line) ? line : `${line}.`)).join(" ");
}

interface ListItem { text: string; children: ListNode[] }
export interface ListNode { ordered: boolean; items: ListItem[] }
type Align = "left" | "right" | "center" | undefined;
export type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "code"; text: string }
  | { kind: "list"; list: ListNode }
  | { kind: "table"; header: string[]; align: Align[]; rows: string[][] }
  | { kind: "hr" };

const BULLET = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/u;
const splitRow = (line: string): string[] => line.trim().replace(/^\|/u, "").replace(/\|$/u, "").split(/(?<!\\)\|/u).map((cell) => cell.trim().replaceAll("\\|", "|"));
const isThematicBreak = (line: string) => {
  const marks = line.replaceAll(/\s/gu, "");
  return marks.length >= 3 && /^(-+|\*+|_+)$/u.test(marks);
};
const isRule = (line: string) => line.includes("-") && line.includes("|") && splitRow(line).every((cell) => /^:?-{2,}:?$/u.test(cell));

/** `breaks`: the text is a person's own, whose every line end is meant: lines of a paragraph, a quote or a list item stay apart. */
export function markdownBlocks(text: string, breaks = false): Block[] {
  const join = breaks ? "\n" : " ";
  const blocks: Block[] = [];
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", text: paragraph.join(join) });
    paragraph = [];
  };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (/^\s*```/u.test(line)) {
      flush();
      const body: string[] = [];
      for (index += 1; index < lines.length && !/^\s*```/u.test(lines[index] ?? ""); index += 1) body.push(lines[index] ?? "");
      blocks.push({ kind: "code", text: body.join("\n") });
      index += 1;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/u.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: "heading", level: heading[1]?.length ?? 1, text: heading[2] ?? "" });
      index += 1;
      continue;
    }
    if (isThematicBreak(line)) {
      flush();
      blocks.push({ kind: "hr" });
      index += 1;
      continue;
    }
    if (line.includes("|") && isRule(lines[index + 1] ?? "")) {
      flush();
      const header = splitRow(line);
      const align = splitRow(lines[index + 1] ?? "").map((cell): Align => (cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : cell.startsWith(":") ? "left" : undefined));
      const rows: string[][] = [];
      for (index += 2; index < lines.length && (lines[index] ?? "").includes("|"); index += 1) rows.push(splitRow(lines[index] ?? ""));
      blocks.push({ kind: "table", header, align, rows });
      continue;
    }
    if (/^\s*>/u.test(line)) {
      flush();
      const body: string[] = [];
      for (; index < lines.length && /^\s*>/u.test(lines[index] ?? ""); index += 1) body.push((lines[index] ?? "").replace(/^\s*>\s?/u, ""));
      blocks.push({ kind: "quote", text: body.join(join) });
      continue;
    }
    const first = BULLET.exec(line);
    if (first) {
      flush();
      const root: ListNode = { ordered: /\d/u.test(first[2] ?? ""), items: [] };
      const stack: { indent: number; list: ListNode }[] = [{ indent: (first[1] ?? "").length, list: root }];
      for (; index < lines.length; index += 1) {
        const raw = lines[index] ?? "";
        const match = BULLET.exec(raw);
        if (!match) {
          // A wrapped continuation line belongs to the previous item; a blank or unrelated line ends the list.
          const tail = stack[stack.length - 1]?.list.items.at(-1);
          if (tail && /^\s{2,}\S/u.test(raw) && !/^\s*(```|#|>)/u.test(raw)) { tail.text += `${join}${raw.trim()}`; continue; }
          break;
        }
        const indent = (match[1] ?? "").length;
        while (stack.length > 1 && indent < (stack[stack.length - 1]?.indent ?? 0)) stack.pop();
        const top = stack[stack.length - 1]!;
        if (indent > top.indent) {
          const parent = top.list.items.at(-1) ?? { text: "", children: [] };
          if (!top.list.items.includes(parent)) top.list.items.push(parent);
          const child: ListNode = { ordered: /\d/u.test(match[2] ?? ""), items: [] };
          parent.children.push(child);
          stack.push({ indent, list: child });
        }
        stack[stack.length - 1]!.list.items.push({ text: match[3] ?? "", children: [] });
      }
      blocks.push({ kind: "list", list: root });
      continue;
    }
    if (line.trim() === "") flush();
    else paragraph.push(line.trim());
    index += 1;
  }
  flush();
  return blocks;
}
