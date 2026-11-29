/** Node-and-edge layout shared by the Task graph and the Team graph: columns by depth, curved edges from one box to the next. */
export interface Box { readonly id: string; readonly h: number }
export interface Link { readonly from: string; readonly to: string }
export interface Placed { readonly id: string; readonly col: number; readonly x: number; readonly y: number; readonly h: number }
export interface Layout { readonly placed: ReadonlyMap<string, Placed>; readonly order: readonly Placed[]; readonly width: number; readonly height: number }

export const NODE_W = 216;
const COL_GAP = 44;
const ROW_GAP = 14;

/**
 * Columns by the longest way in (a link that would close a loop is ignored), rows by the average row of what feeds a box, boxes centred in
 * their column. `down` turns the drawing for a narrow place: each column is a row, read from the top.
 */
export function layout(boxes: readonly Box[], links: readonly Link[], down = false): Layout {
  const ids = new Set(boxes.map((box) => box.id));
  const into = new Map<string, string[]>();
  for (const link of links) if (ids.has(link.from) && ids.has(link.to) && link.from !== link.to) into.set(link.to, [...(into.get(link.to) ?? []), link.from]);
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const value = Math.max(-1, ...(into.get(id) ?? []).map((from) => (visiting.has(from) ? -1 : depthOf(from)))) + 1;
    visiting.delete(id);
    depth.set(id, value);
    return value;
  };
  const columns: Box[][] = [];
  for (const box of boxes) (columns[depthOf(box.id)] ??= []).push(box);
  const rows = new Map<string, number>();
  const sorted = columns.map((column = []) => column);
  sorted.forEach((column, index) => {
    if (index > 0) {
      const mean = (box: Box): number => { const from = (into.get(box.id) ?? []).map((id) => rows.get(id)).filter((row): row is number => row !== undefined); return from.length === 0 ? Number.MAX_SAFE_INTEGER : from.reduce((sum, row) => sum + row, 0) / from.length; };
      const keyed = column.map((box, at) => ({ box, at, key: mean(box) }));
      keyed.sort((a, b) => a.key - b.key || a.at - b.at);
      column.splice(0, column.length, ...keyed.map((entry) => entry.box));
    }
    column.forEach((box, row) => { rows.set(box.id, row); });
  });
  if (down) return topDown(sorted);
  const heights = sorted.map((column) => column.reduce((sum, box) => sum + box.h, 0) + Math.max(0, column.length - 1) * ROW_GAP);
  const height = Math.max(0, ...heights);
  const placed = new Map<string, Placed>();
  const order: Placed[] = [];
  sorted.forEach((column, col) => {
    let y = (height - (heights[col] ?? 0)) / 2;
    for (const box of column) {
      const at: Placed = { id: box.id, col, x: col * (NODE_W + COL_GAP), y, h: box.h };
      placed.set(box.id, at);
      order.push(at);
      y += box.h + ROW_GAP;
    }
  });
  return { placed, order, width: Math.max(1, sorted.length) * NODE_W + Math.max(0, sorted.length - 1) * COL_GAP, height };
}

/** The columns as rows from the top, each centred: the same order, a width a phone can hold. */
function topDown(columns: readonly (readonly Box[])[]): Layout {
  const across = (count: number): number => count * NODE_W + Math.max(0, count - 1) * ROW_GAP;
  const width = across(Math.max(1, ...columns.map((column) => column.length)));
  const placed = new Map<string, Placed>();
  const order: Placed[] = [];
  let y = 0;
  columns.forEach((column, col) => {
    column.forEach((box, at) => {
      const spot: Placed = { id: box.id, col, x: (width - across(column.length)) / 2 + at * (NODE_W + ROW_GAP), y, h: box.h };
      placed.set(box.id, spot);
      order.push(spot);
    });
    y += Math.max(0, ...column.map((box) => box.h)) + (col < columns.length - 1 ? COL_GAP : 0);
  });
  return { placed, order, width, height: y };
}

/** The curve from one box to a box in another column: out of the side facing it, into the side facing this one. Drawn `down`, out of its foot into the other's head. */
export function curve(from: Placed, to: Placed, down = false): string {
  if (down) {
    const x1 = from.x + NODE_W / 2;
    const x2 = to.x + NODE_W / 2;
    const y1 = from.y + from.h;
    const pull = Math.max(16, (to.y - y1) / 2);
    return `M${x1},${y1} C${x1},${y1 + pull} ${x2},${to.y - pull} ${x2},${to.y}`;
  }
  const y1 = from.y + from.h / 2;
  const y2 = to.y + to.h / 2;
  const sign = to.col >= from.col ? 1 : -1;
  const x1 = sign > 0 ? from.x + NODE_W : from.x;
  const x2 = sign > 0 ? to.x : to.x + NODE_W;
  const pull = Math.max(24, Math.abs(x2 - x1) / 2);
  return `M${x1},${y1} C${x1 + sign * pull},${y1} ${x2 - sign * pull},${y2} ${x2},${y2}`;
}
