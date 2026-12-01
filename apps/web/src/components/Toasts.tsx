import type { JSX } from "solid-js";
import { Toaster } from "@talelk/newui-molecules";

/** The design system's toasts, in a file of their own so that their code is not part of the first download (main.tsx). */
export default function Toasts(): JSX.Element {
  return <Toaster />;
}
