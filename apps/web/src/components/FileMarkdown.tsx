import type { JSX } from "solid-js";
import { readConcept } from "@brain/contracts/okf";
import { Markdown } from "./Markdown";

/** A file that is an Open Knowledge Format concept is read as its title and body, without the rest of its frontmatter. */
const bodyOf = (text: string): string => {
  const read = readConcept(text);
  if ("problem" in read) return text;
  return read.title === undefined || read.body.split("\n")[0] === `# ${read.title}` ? read.body : `# ${read.title}\n\n${read.body}`;
};

/** A file's Markdown. The reader of frontmatter is a library of its own size, so this part is loaded only where a file is shown. */
export default function FileMarkdown(props: { text: string }): JSX.Element {
  return <Markdown text={bodyOf(props.text)} />;
}
