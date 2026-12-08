import { createEffect, createSignal, For, on, onCleanup, type JSX } from "solid-js";
import { Tree } from "@talelk/newui-molecules";
import type { FolderEntry } from "@brain/contracts";
import { query } from "../data/api";
import { usePlace } from "../data/session";
import { t } from "../i18n";

/** The folders of the workspace as a tree that reads a folder's folders when it is opened: the folder is the only thing it asks for, never the files. */
const WAIT = "\u0000wait";
interface Node { value: string; label: string; children: Node[]; [key: string]: unknown }

export function FolderTree(props: {
  /** The folder that is chosen ("" for the top). */
  selected: string;
  onSelect: (folder: string) => void;
  /** Changes when the folders may have changed: what was read is read again. */
  revision?: () => unknown;
  labelledby?: string;
}): JSX.Element {
  const place = usePlace();
  const [held, setHeld] = createSignal<Readonly<Record<string, readonly FolderEntry[]>>>({});
  const [expanded, setExpanded] = createSignal<string[]>([]);
  let revision = 0;
  const open = (folder: string): void => {
    const mine = revision;
    void query("workspace.files", { workspaceId: place.id(), folder, limit: 1 }).then((answer) => { if (mine === revision) setHeld((was) => ({ ...was, [folder]: answer.folders ?? [] })); }, () => undefined);
  };
  const parts = (folder: string): string[] => folder.split("/").filter(Boolean).map((_, index, all) => all.slice(0, index + 1).join("/"));
  createEffect(on(() => props.revision?.(), () => { revision += 1; setHeld({}); for (const folder of ["", ...expanded()]) open(folder); }));
  createEffect(() => { for (const folder of ["", ...parts(props.selected)]) if (held()[folder] === undefined) open(folder); });
  createEffect(on(() => props.selected, (folder) => setExpanded((was) => [...new Set([...was, ...parts(folder)])])));
  onCleanup(() => { revision += 1; });
  const nodes = (folder: string): Node[] => (held()[folder] ?? []).map((one) => {
    const name = one.path.slice(folder === "" ? 0 : folder.length + 1);
    // A folder that has not been read yet has one placeholder child, so that it can be opened.
    return { value: one.path, label: `${name} (${one.files})`, children: held()[one.path] === undefined ? [{ value: `${one.path}/${WAIT}`, label: "", children: [], disabled: true }] : nodes(one.path) };
  });
  return (
    <Tree.Root items={nodes("")} selectedValue={props.selected ? [props.selected] : []} onSelectionChange={(value) => { if (value[0] !== undefined && !value[0].endsWith(WAIT)) props.onSelect(value[0]); }} expandedValue={expanded()}
      onExpandedChange={(value) => { setExpanded(value); for (const folder of value) if (held()[folder] === undefined) open(folder); }}>
      <Tree.Label class="sr-only">{t("files.tree")}</Tree.Label>
      <Tree.Tree {...(props.labelledby ? { "aria-labelledby": props.labelledby } : {})}><For each={nodes("")}>{(node, index) => <Tree.Node node={node} indexPath={[index()]} />}</For></Tree.Tree>
    </Tree.Root>
  );
}
