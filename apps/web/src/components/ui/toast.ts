import { toast } from "@talelk/newui-molecules";

/** Says once that something a person did was done; the item also moves to its new state. A refusal is shown where it happened instead. */
export const done = (title: string): void => { toast.success({ title }); };
