import { createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import type { SnapshotManifest, TaskSummary } from "@brain/contracts";
import { human, t, tn } from "../i18n";
import { CLOSE, handoffs, ROOMY, teamArrows, teamLayout, type Handoff } from "../lib/team";
import { Empty } from "./ui/states";

/** The smallest the drawing is shrunk to before it scrolls sideways instead. */
const SMALLEST = 0.7;

const words = (edge: Handoff): string => {
  const what = t(edge.kind === "work" ? "team.work" : "team.check", { from: edge.from, to: edge.to });
  return edge.count > 0 ? `${what}: ${tn(edge.kind === "work" ? "team.times.work" : "team.times.check", edge.count)}` : `${what}: ${t("team.planned")}`;
};

/**
 * The workspace's agents as boxes and the handoffs between them as arrows: solid "hands over", dashed "checks"; faint when only a Play
 * names it. Agents stand in columns, whoever hands over before whoever receives, and the drawing is fitted to its place; an agent with no
 * handoff is named under it, so the drawing holds only what is connected. A phone reads the handoffs as a list.
 */
export function TeamGraph(props: { snapshot: SnapshotManifest; tasks: readonly TaskSummary[]; href: (agent: string) => string }): JSX.Element {
  const [near, setNear] = createSignal<string>();
  const edges = createMemo(() => handoffs(props.snapshot, props.tasks));
  const seen = (): boolean => edges().some((edge) => edge.count > 0);
  const [pane, setPane] = createSignal(0);
  const fits = (width: number): boolean => pane() === 0 || width * SMALLEST <= pane() - 2;
  /** Roomy where that fits the place, if need be shrunk; else with narrower boxes. */
  const shape = createMemo(() => {
    const agents = Object.keys(props.snapshot.agents);
    const roomy = teamLayout(agents, edges(), ROOMY);
    return fits(roomy.width) ? roomy : teamLayout(agents, edges(), CLOSE);
  });
  /** A team too wide for the place even so is read as its handoffs: a drawing is never cut. */
  const drawn = (): boolean => fits(shape().width);
  const drawing = createMemo(() => teamArrows(shape(), edges()));
  const scale = (): number => (pane() > 0 && shape().width > pane() - 2 ? Math.max(SMALLEST, (pane() - 2) / shape().width) : 1);
  let scroller: HTMLDivElement | undefined;
  onMount(() => {
    const watch = new ResizeObserver(() => setPane(scroller?.clientWidth ?? 0));
    if (scroller) watch.observe(scroller);
    onCleanup(() => watch.disconnect());
  });
  const about = (agent: string): string => human(props.snapshot.agents[agent]?.translations, ["description"], props.snapshot.agents[agent]?.description ?? "");
  const lit = (edge: Handoff): boolean => near() === edge.from || near() === edge.to;
  const marker = (edge: Handoff): string => (lit(edge) ? "active" : edge.count > 0 ? "solid" : "quiet");
  return (
    <div>
      <Show when={edges().length > 0} fallback={<Empty bordered icon="lucide-network" title={t("team.empty.title")} description={t("team.empty.text")} />}>
        <div class={`max-w-full rounded-card border-rule bg-sheet max-sm:hidden ${drawn() ? "border p-4" : "px-4"}`}>
          <div ref={scroller} class="max-w-full overflow-hidden" data-testid="team-graph">
            <div class="graph mx-auto" classList={{ "!hidden": !drawn() }} style={{ width: `${shape().width}px`, height: `${drawing().height}px`, zoom: scale() === 1 ? undefined : scale() }}>
              <svg class="graph-edges" width={shape().width} height={drawing().height} aria-hidden="true">
                <defs>
                  <For each={["quiet", "solid", "active"]}>{(kind) => <marker id={`team-arrow-${kind}`} class={`arrow-${kind}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M1,1 L9,5 L1,9 z" /></marker>}</For>
                </defs>
                <For each={drawing().arrows}>
                  {(arrow) => (
                    <g class="team-edge" data-kind={arrow.edge.kind} data-planned={arrow.edge.count === 0}>
                      <path class={`link edge-${marker(arrow.edge)}`} d={arrow.d} marker-end={`url(#team-arrow-${marker(arrow.edge)})`} />
                    </g>
                  )}
                </For>
              </svg>
              {/* How often, on the arrow: words of the page, so they read the right way round in Arabic too. */}
              <For each={drawing().arrows}>
                {(arrow) => <Show when={arrow.at}>{(at) => <span class="team-count" data-lit={lit(arrow.edge)} style={{ "inset-inline-start": `${at().x}px`, top: `${at().y}px` }} aria-hidden="true">{arrow.edge.count}</span>}</Show>}
              </For>
              <ol class="graph-nodes" aria-label={t("team.agents")}>
                <For each={shape().order}>
                  {(spot) => (
                    <li class="gnode gnode-agent-box" style={{ "inset-inline-start": `${spot.x}px`, top: `${spot.y}px`, width: `${shape().size.w}px`, height: `${spot.h}px` }} onPointerEnter={() => setNear(spot.id)} onPointerLeave={() => setNear(undefined)} onFocusIn={() => setNear(spot.id)} onFocusOut={() => setNear(undefined)}>
                      <A class="gnode-main" href={props.href(spot.id)} title={about(spot.id)}>
                        <span class="gnode-title t-code"><bdi>{spot.id}</bdi></span>
                        <span class="t-meta text-ink-2 gnode-phrase" dir="auto">{about(spot.id)}</span>
                      </A>
                    </li>
                  )}
                </For>
              </ol>
            </div>
          </div>
        </div>
        <ul class={`flex flex-col gap-2 ${drawn() ? "sm:sr-only" : ""}`} aria-label={t("team.handoffs")}><For each={edges()}>{(edge) => <li class="rounded-control border border-rule bg-sheet px-3 py-2 t-text text-ink">{words(edge)}</li>}</For></ul>
        <p class="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 t-meta text-ink-2" classList={{ "!hidden": !drawn() }}>
          <span class="inline-flex items-center gap-2"><svg width="28" height="8" aria-hidden="true" class="team-key"><path d="M0,4 H28" class="edge-solid" /></svg>{t("team.key.work")}</span>
          <span class="inline-flex items-center gap-2"><svg width="28" height="8" aria-hidden="true" class="team-key team-key-check"><path d="M0,4 H28" class="edge-solid" /></svg>{t("team.key.check")}</span>
          <Show when={!seen()}><span>{t("team.key.planned")}</span></Show>
        </p>
      </Show>
      <Show when={shape().lone.length > 0}>
        <div class="mt-4">
          <p class="mb-2 t-text font-medium text-ink-2">{t("team.lone")}</p>
          <ul class="flex flex-wrap gap-2" aria-label={t("team.lone")}>
            <For each={shape().lone}>{(agent) => <li><A class="chip t-code" href={props.href(agent)} title={about(agent)}><bdi>{agent}</bdi></A></li>}</For>
          </ul>
        </div>
      </Show>
      <p class="mt-3 t-meta text-ink-3">{t("team.never")}</p>
    </div>
  );
}
