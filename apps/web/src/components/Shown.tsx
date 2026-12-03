import { lazy, Suspense, type JSX } from "solid-js";
import type { JsonValue } from "@brain/contracts";
import { jsonText } from "../lib/answer";
import { Code } from "./bits";

/** The cards (docs/model.md, "Results as cards") are a chunk of their own, read when a result is first drawn; the text is shown meanwhile. */
const Result = lazy(() => import("./Cards").then((chunk) => ({ default: chunk.Result })));
const Delivery = lazy(() => import("./Cards").then((chunk) => ({ default: chunk.Delivery })));

/** A recorded input or output as a card; `tool`: the tool whose declared outputs say what its result holds. */
export const Shown = (props: { text: string; tool?: string | undefined; /** What a text that fits no card is shown as; the text in code when none. */ otherwise?: JSX.Element }): JSX.Element => (
  <Suspense fallback={props.otherwise ?? <Code text={props.text} />}><Result text={props.text} {...(props.tool ? { tool: props.tool } : {})} {...(props.otherwise ? { otherwise: props.otherwise } : {})} /></Suspense>
);

/** The chunk is read as soon as a call whose text could be a card is on screen, so a card opens drawn and does not swap in place of the text. */
export const preload = (...texts: readonly (string | null)[]): void => { if (texts.some((text) => text !== null && (/^\s*[{[]|^(?:diff --git |--- )/u.test(text) || text.includes("\t")))) void import("./Cards"); };

/** A step's answer as the record holds it, as the card its declared outputs and its shape say. */
export const Answered = (props: { value: JsonValue; play: string | null; step: string | null }): JSX.Element => (
  <Suspense fallback={<Code text={jsonText(props.value, 2)} />}><Result value={props.value} play={props.play} step={props.step} /></Suspense>
);

/** A deliverable the manifest names a card for, as that card when its data has the shape; otherwise `children`, the preview. */
export const Delivered = (props: { kind: string; text: string; children: JSX.Element }): JSX.Element => (
  <Suspense fallback={props.children}><Delivery kind={props.kind} text={props.text}>{props.children}</Delivery></Suspense>
);
