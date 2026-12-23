import { createContext, createMemo, For, Show, useContext, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { useOptionalPlace, type Place } from "../data/session";
import { goalLink, markdownBlocks, parseInline, type Block, type ListNode } from "../lib/markdown-parse";

/**
 * Markdown a person reads: a result, findings, a prompt. A small, safe subset parsed into text nodes (headings, paragraphs, emphasis,
 * code, http links, lists, quotes, fenced code, rules, tables). It never injects HTML. Headings start at h3, under the page's own.
 */
/** Text an agent wrote: a link is shown as its label and its address in words, never as something to click, since the label may say anything. */
const PlainLinks = createContext(false);

/** A goal's address is a link only within the workspace the page is of: an address of another is shown in words, as an agent's text may name any. */
const ofHere = (href: string, place: Place | undefined): boolean => !goalLink(href) || (place !== undefined && href.startsWith(place.to("/tasks/")));

function Inline(props: { text: string }): JSX.Element {
  const plain = useContext(PlainLinks);
  const place = useOptionalPlace();
  return (
    <For each={parseInline(props.text)}>
      {(part) => {
        if (part.kind === "strong") return <strong><Inline text={part.text} /></strong>;
        if (part.kind === "em") return <em><Inline text={part.text} /></em>;
        if (part.kind === "code") return <code class="code-ltr">{part.text}</code>;
        if (part.kind === "link") return plain || !ofHere(part.href, place) ? <>{part.text}{part.text === part.href ? "" : ` (${part.href})`}</> : <a href={part.href} {...(goalLink(part.href) ? {} : { target: "_blank", rel: "noreferrer noopener" })}>{part.text}</a>;
        return part.text;
      }}
    </For>
  );
}

function List(props: { list: ListNode }): JSX.Element {
  const items = (): JSX.Element => <For each={props.list.items}>{(item) => <li><Inline text={item.text} /><For each={item.children}>{(child) => <List list={child} />}</For></li>}</For>;
  return <Show when={props.list.ordered} fallback={<ul>{items()}</ul>}><ol>{items()}</ol></Show>;
}

const HEADINGS = ["h3", "h4", "h5", "h6", "h6", "h6"] as const;

/** `above`: how many heading levels the text starts below the first, taken off so its headings follow the page's. */
function block(item: Block, above = 0): JSX.Element {
  switch (item.kind) {
    case "heading": return <Dynamic component={HEADINGS[Math.min(item.level - above, 6) - 1] ?? "h6"}><Inline text={item.text} /></Dynamic>;
    case "paragraph": return <p><Inline text={item.text} /></p>;
    case "quote": return <blockquote><Inline text={item.text} /></blockquote>;
    case "code": return <pre tabindex="0"><code>{item.text}</code></pre>;
    case "list": return <List list={item.list} />;
    case "hr": return <hr />;
    case "table":
      return (
        <div class="prose-table">
          <table>
            <thead><tr><For each={item.header}>{(cell) => <th><Inline text={cell} /></th>}</For></tr></thead>
            <tbody><For each={item.rows}>{(row) => <tr><For each={row}>{(cell) => <td><Inline text={cell} /></td>}</For></tr>}</For></tbody>
          </table>
        </div>
      );
  }
}

/**
 * A file's content goes through `FileMarkdown`, which reads past its frontmatter. `page`: the text is a page of its own under a
 * heading, so its highest heading stands right under that one, whatever its level in the file. `titled`: the names that heading above it
 * goes by; a text that opens by saying one of them again opens without it. `breaks`: a person typed it, so its line ends are kept.
 */
export function Markdown(props: { text: string; page?: boolean; titled?: readonly string[]; breaks?: boolean; plainLinks?: boolean; class?: string }): JSX.Element {
  const blocks = createMemo(() => {
    const all = markdownBlocks(props.text, props.breaks);
    const first = all[0];
    const again = first?.kind === "heading" && props.titled?.some((title) => title.toLocaleLowerCase() === first.text.trim().toLocaleLowerCase());
    // A text that says nothing but that heading keeps it: an empty place would say less.
    return again && all.length > 1 ? all.slice(1) : all;
  });
  const above = (): number => (props.page ? Math.max(0, Math.min(6, ...blocks().flatMap((item) => (item.kind === "heading" ? [item.level] : []))) - 1) : 0);
  return <PlainLinks.Provider value={props.plainLinks === true}><div class={`prose-brain ${props.class ?? ""}`} data-breaks={props.breaks ? "" : undefined} dir="auto"><For each={blocks()}>{(item) => block(item, above())}</For></div></PlainLinks.Provider>;
}
