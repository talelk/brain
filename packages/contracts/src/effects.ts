import type { Effect } from "./protocol";

/** The effects of a tool call, the least first (docs/model.md, "A tool"). This file runs in a browser: it takes nothing but types. */
export const EFFECTS = ["read", "write", "privileged"] as const satisfies readonly Effect[];

/** The least effect of the tools that change something outside the task whatever their file says: a file may raise it, never lower it. */
export const EFFECT_FLOOR: Readonly<Record<string, Effect>> = { "git.open-pr": "write", "message.send": "write", "workspace.fix": "write" };

/** The effect a call of the tool `name` has when its file, or an earlier record, says `declared`: the higher of that and the tool's floor. */
export function effectOf(name: string, declared: Effect): Effect {
  const floor = Object.hasOwn(EFFECT_FLOOR, name) ? (EFFECT_FLOOR[name] as Effect) : "read";
  return EFFECTS.indexOf(floor) > EFFECTS.indexOf(declared) ? floor : declared;
}
