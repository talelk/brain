import type { SnapshotManifest, TaskSummary } from "@brain/contracts";
import { layout, NODE_W, type Layout, type Placed } from "./graph";

/**
 * How agents hand work to each other, read from what the model has: a Play's steps (`after`, `review_by`, `judge`) and the tasks
 * that recently ran (a step after another, a sub-task an agent or the planner created, a check). Agents never message each other, so
 * this is every way one agent's work reaches another.
 */
export interface Handoff {
  /** `work`: the first agent's result is the second's input. `check`: the second agent checks the first's result. */
  readonly kind: "work" | "check";
  readonly from: string;
  readonly to: string;
  /** How often it happened in the tasks given; 0 when only a Play names it. */
  readonly count: number;
  readonly planned: boolean;
}

export function handoffs(snapshot: SnapshotManifest, tasks: readonly TaskSummary[]): Handoff[] {
  const agents = snapshot.agents;
  const edges = new Map<string, { kind: Handoff["kind"]; from: string; to: string; count: number; planned: boolean }>();
  const add = (kind: Handoff["kind"], from: string | null | undefined, to: string | null | undefined, count: number, planned = false): void => {
    if (!from || !to || from === to || !agents[from] || !agents[to]) return;
    const key = `${kind}\n${from}\n${to}`;
    const edge = edges.get(key) ?? { kind, from, to, count: 0, planned: false };
    edges.set(key, { ...edge, count: edge.count + count, planned: edge.planned || planned });
  };

  for (const play of Object.values(snapshot.plays)) {
    for (const step of play.step) {
      for (const before of step.after) add("work", play.step.find((other) => other.id === before)?.agent, step.agent, 0, true);
      add("check", step.agent, step.review_by, 0, true);
      if (step.judge && step.judge !== "person") for (const doer of Array.isArray(step.candidates) ? step.candidates : [step.agent]) add("check", doer, step.judge, 0, true);
    }
  }

  const byId = new Map(tasks.map((task) => [task.id, task]));
  const checker = agents["checker"] ? "checker" : null;
  for (const task of tasks) {
    const step = task.play && task.stepId ? snapshot.plays[task.play]?.step.find((candidate) => candidate.id === task.stepId) : undefined;
    for (const before of step?.after ?? []) {
      for (const earlier of tasks) if (earlier.rootId === task.rootId && earlier.stepId === before && earlier.id !== task.id) add("work", earlier.agent, task.agent, 1);
    }
    if (task.stepId === null && task.parentId !== null) {
      const parent = byId.get(task.parentId);
      if (parent) add("work", parent.agent ?? (parent.id === parent.rootId && parent.play === null ? "planner" : null), task.agent, 1);
    }
    if (task.agent !== null && (task.state === "done" || task.state === "failed" || task.round > 1)) {
      const rounds = task.state === "done" || task.state === "failed" ? Math.max(1, task.round) : task.round - 1;
      add("check", task.agent, step?.review_by ?? checker, rounds);
    }
  }
  return [...edges.values()];
}

/** An agent's box, the room between two columns for the arrows and their counts, and how far apart the arrows of one pair of boxes run. */
const AGENT_H = 64;
const GAP = 88;
const APART = { work: { forth: -18, back: -6 }, check: { forth: 7, back: 19 } } as const;
/** How far under the boxes an arrow dips that passes over a column, how much further each next one, and how wide it turns in the gap. */
const DIP = 30;
const DEEPER = 22;
const TURN = 40;
/** Half the size a count takes, so it is kept clear of the boxes and of the other counts. */
const COUNT = { w: 14, h: 9 } as const;
/** Where along its arrow a count is tried, the middle first. */
const ALONG = [0.5, 0.32, 0.68, 0.2, 0.8, 0.12, 0.88] as const;

/** How wide a box is and how far apart two columns stand: roomy, or close where the drawing has to fit a narrower place. */
export interface TeamSize { readonly w: number; readonly gap: number }
export const ROOMY: TeamSize = { w: NODE_W, gap: GAP };
export const CLOSE: TeamSize = { w: 168, gap: 64 };

export interface TeamLayout extends Layout { readonly size: TeamSize; /** The agents no handoff reaches, by name: they are named beside the drawing, not drawn. */ readonly lone: readonly string[] }

/** The connected agents in columns, whoever hands over or is checked before whoever receives or checks. */
export function teamLayout(agents: readonly string[], edges: readonly Pick<Handoff, "from" | "to">[], size: TeamSize = ROOMY): TeamLayout {
  const connected = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
  const drawn = layout(agents.filter((agent) => connected.has(agent)).map((id) => ({ id, h: AGENT_H })), edges);
  const order = drawn.order.map((box): Placed => ({ ...box, x: box.col * (size.w + size.gap) }));
  const columns = Math.max(1, ...order.map((box) => box.col + 1));
  return { size, placed: new Map(order.map((box) => [box.id, box])), order, width: columns * size.w + (columns - 1) * size.gap, height: drawn.height, lone: agents.filter((agent) => !connected.has(agent)) };
}

interface TeamArrow<E> { readonly edge: E; readonly d: string; /** Where its count stands: on the arrow, clear of every box; none when there is no such place. */ readonly at: { readonly x: number; readonly y: number } | undefined }
export interface TeamDrawing<E> { readonly arrows: readonly TeamArrow<E>[]; /** The height of the boxes and of the arrows under them. */ readonly height: number }

/**
 * The arrows between the drawn agents' boxes; an edge of an agent that is not drawn has none. An arrow to the next column runs from side
 * to side, those of one pair of boxes apart from each other; one in a column bows out beside it; one that would pass behind another box
 * dips under the drawing instead.
 */
export function teamArrows<E extends Pick<Handoff, "from" | "to" | "kind" | "count">>(shape: TeamLayout, edges: readonly E[]): TeamDrawing<E> {
  const { w: NODE, gap: GAPS } = shape.size;
  const taken: Array<{ x: number; y: number }> = [];
  const free = (x: number, y: number): boolean => !shape.order.some((box) => x + COUNT.w > box.x && x - COUNT.w < box.x + NODE && y + COUNT.h > box.y && y - COUNT.h < box.y + box.h)
    && !taken.some((other) => Math.abs(other.x - x) < COUNT.w * 2 && Math.abs(other.y - y) < COUNT.h * 2);
  let dips = 0;
  let height = shape.height;
  const arrows = edges.flatMap((edge): TeamArrow<E>[] => {
    const from: Placed | undefined = shape.placed.get(edge.from);
    const to: Placed | undefined = shape.placed.get(edge.to);
    if (!from || !to) return [];
    const span = to.col - from.col;
    const way = span < 0 || (span === 0 && to.y < from.y) ? "back" : "forth";
    const y1 = from.y + from.h / 2 + APART[edge.kind][way];
    const y2 = to.y + to.h / 2 + APART[edge.kind][way];
    // Out of the side that faces the other box (the far side of its column for two boxes one above the other).
    const sign = span < 0 ? -1 : 1;
    const x1 = sign > 0 ? from.x + NODE : from.x;
    const x2 = span === 0 ? x1 : sign > 0 ? to.x : to.x + NODE;
    let d: string;
    let along: (t: number) => { x: number; y: number };
    if (Math.abs(span) > 1) {
      // Down the gap beside its box, along under every box of the columns it passes, and up the gap beside the other.
      const passed = shape.order.filter((box) => box.col > Math.min(from.col, to.col) && box.col < Math.max(from.col, to.col));
      const under = Math.max(y1, y2, ...passed.map((box) => box.y + box.h)) + DIP + DEEPER * dips;
      dips += 1;
      height = Math.max(height, under + COUNT.h + 2);
      const [near, far] = [x1 + sign * (GAPS / 2), x2 - sign * (GAPS / 2)];
      const [start, end] = [near + sign * Math.min(TURN, GAPS / 2), far - sign * Math.min(TURN, GAPS / 2)];
      d = `M${x1},${y1} C${near},${y1} ${near},${under} ${start},${under} L${end},${under} C${far},${under} ${far},${y2} ${x2},${y2}`;
      along = (t) => ({ x: start + (end - start) * t, y: under });
    } else {
      // In one column the arrow bows out beside the boxes, into the gap after them.
      const [c1, c2] = span === 0 ? [x1 + GAPS / 2, x2 + GAPS / 2] : [x1 + sign * Math.abs(x2 - x1) / 2, x2 - sign * Math.abs(x2 - x1) / 2];
      d = `M${x1},${y1} C${c1},${y1} ${c2},${y2} ${x2},${y2}`;
      along = (t) => {
        const u = 1 - t;
        return { x: u * u * u * x1 + 3 * u * u * t * c1 + 3 * u * t * t * c2 + t * t * t * x2, y: u * u * u * y1 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y2 };
      };
    }
    const at = edge.count > 0 ? ALONG.map(along).find((spot) => free(spot.x, spot.y)) : undefined;
    if (at) taken.push(at);
    return [{ edge, d, at }];
  });
  return { arrows, height };
}
