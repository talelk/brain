import type { JSX } from "solid-js";
import { Icon as GlyphIcon } from "@talelk/newui-atoms";

/** An icon is named by its full `lucide-*` class so the stylesheet build can see it. */
export const Icon = (props: { name: string; class?: string }): JSX.Element => <GlyphIcon icon={props.name} class={`shrink-0 ${props.class ?? "size-4"}`} />;
