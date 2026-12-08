import type { JSX } from "solid-js";
import type { FileEntry } from "@brain/contracts";
import { useQuery } from "../../data/api";
import { usePlace } from "../../data/session";
import { Ready } from "../ui/states";

/** The files of the one thing that is open (a path prefix names them), read when it opens: a list of things never reads the folder. */
export function OwnFiles(props: { prefix: string; children: (files: readonly FileEntry[]) => JSX.Element }): JSX.Element {
  const place = usePlace();
  const listed = useQuery("workspace.files", () => ({ workspaceId: place.id(), prefix: props.prefix }));
  return <Ready shape="split" data={listed.data()} error={listed.error()} retry={listed.refetch}>{(loaded) => props.children(loaded().files)}</Ready>;
}
