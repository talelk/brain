import { For, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import type { PackInfo, PackScore } from "@brain/contracts";
import { usePlace } from "../data/session";
import { intlLocale, t, tn } from "../i18n";
import { count, duration, exactMoney, isolate } from "../lib/format";
import { Verdict } from "./Evaluation";
import { Table, type Column } from "./ui/Table";
import { Icon } from "./ui/Icon";
import { intl } from "../lib/intl";

/**
 * Scorecards (docs/model.md, "Scorecards"): how the work of each version of a pack went over the last 30 days. Under five goals a version
 * says so and shows no share.
 */

/** A version of a pack in words: a release, the one Brain ships, or one an earlier Brain shipped. */
export const versionName = (release: number, current = true): string => (release > 0 ? `v${release}` : t(current ? "packs.version.shipped" : "packs.version.earlier"));
const scoreName = (score: Pick<PackScore, "release" | "current">): string => versionName(score.release, score.current !== false);
/** The scorecard that holds a release back: of the version it names, the one with enough goals, today's shipped version first. */
export const heldBy = (pack: PackInfo, score: PackScore | undefined): PackScore | undefined => (score?.behind === undefined ? undefined : pack.scores.find((one) => one.enough && one.release === score.behind));
/** The scorecard of a release, or of the version Brain ships now (0). */
export const scoreOf = (pack: PackInfo, release: number): PackScore | undefined => pack.scores.find((score) => score.release === release && (release > 0 || score.current === true));

export const share = (part: number, whole: number): string => intl(Intl.NumberFormat, intlLocale(), { style: "percent", maximumFractionDigits: 0 }).format(whole === 0 ? 0 : part / whole);
/** What a goal cost: money where it has a price, else the tokens it used. */
const cost = (score: PackScore): string => (score.microUsd > 0 ? exactMoney(score.microUsd) : t("eval.used.tokens", { n: count(score.tokens) }));
const perGoal = (score: PackScore): string => intl(Intl.NumberFormat, intlLocale(), { maximumFractionDigits: 1 }).format(score.goals === 0 ? 0 : score.interventions / score.goals);

/** A figure of a version that did enough work; a dash otherwise. */
const Figure = (props: { score: PackScore; children: JSX.Element }): JSX.Element => <Show when={props.score.enough} fallback={<span class="text-ink-3" aria-label={t("packs.score.few")}>–</span>}>{props.children}</Show>;

/** The share of goals checked, and in words when it is well under the version before. */
function Checked(props: { score: PackScore }): JSX.Element {
  return (
    <Figure score={props.score}>
      {/* At the end of its column in the table; at the start of its block on a phone. */}
      <div class="flex flex-col items-start sm:items-end">
        <span class={`tabular ${props.score.behind === undefined ? "text-ink" : "font-semibold text-bad"}`}>{share(props.score.verified, props.score.goals)}</span>
        <Show when={props.score.behind !== undefined}>
          <span class="inline-flex items-center gap-1 t-meta text-bad" data-testid="score-behind"><Icon name="lucide-trending-down" class="size-4 shrink-0" />{t("packs.score.behind", { version: versionName(props.score.behind ?? 0) })}</span>
        </Show>
      </div>
    </Figure>
  );
}

/** One line for each version that is in use, is the latest or did work: what a rollout is decided on. */
export function PackScorecard(props: { pack: PackInfo }): JSX.Element {
  /** The column of cost is headed by what it holds: money where any version has a price, else tokens. */
  const priced = (): boolean => props.pack.scores.some((score) => score.microUsd > 0);
  const columns = (): Column<PackScore>[] => [
    {
      id: "version", header: t("packs.score.version"), phone: "title",
      cell: (score) => (
        <div class="flex flex-col">
          <span class="t-text font-medium text-ink">{scoreName(score)}</span>
          <Show when={!score.enough}><span class="t-meta text-ink-3">{t("packs.score.few")}</span></Show>
          <Show when={score.waiting > 0}><span class="t-meta text-needs-text" data-testid="score-waiting">{tn("packs.score.waiting.of", score.waiting)}</span></Show>
        </div>
      ),
    },
    { id: "goals", header: t("packs.score.goals"), align: "end", cell: (score) => <span class="tabular">{count(score.goals)}</span> },
    { id: "verified", header: t("packs.score.verified"), align: "end", cell: (score) => <Checked score={score} /> },
    { id: "first", header: t("packs.score.firstPass"), align: "end", cell: (score) => <Figure score={score}><span class="tabular">{share(score.firstPass, score.goals)}</span></Figure> },
    { id: "cost", header: t(priced() ? "packs.score.cost" : "packs.score.tokens"), align: "end", cell: (score) => <Figure score={score}><span class="tabular">{priced() ? cost(score) : count(score.tokens)}</span></Figure> },
  ];
  return (
    <Show when={props.pack.scores.some((score) => score.goals > 0 || score.heals > 0)}>
      <div class="mt-3" data-testid="pack-scores">
        <h3 class="mb-1.5 t-meta font-semibold text-ink-3">{t("packs.score.title")}</h3>
        <Table<PackScore> label={t("packs.score.table", { name: props.pack.name })} rows={props.pack.scores} by={(score) => `${score.release} ${score.digest ?? ""}`} columns={columns()} />
      </div>
    </Show>
  );
}

interface Line { readonly id: string; readonly label: string; readonly said: (score: PackScore) => JSX.Element; /** Says something under five goals too. */ readonly always?: boolean }

/** One side of a comparison. `copy`: the pack's files, which nothing runs on until they are released; `nothing`: no version at all. */
export interface Side { readonly name: string; readonly score: PackScore | undefined; readonly of?: "copy" | "nothing" }

/** The figures a rollout is decided on, shown where the whole comparison would push the choice out of sight. */
const BRIEF: ReadonlySet<string> = new Set(["goals", "verified", "first", "waiting", "cost", "tokens", "test"]);

/** Two versions of a pack side by side, the figures of their scorecards (the main ones with `brief`); a version nothing has run on says so. */
export function ScoreCompare(props: { pack: PackInfo; from: Side; to: Side; brief?: boolean }): JSX.Element {
  const place = usePlace();
  const lines = (): Line[] => [
    { id: "goals", label: t("packs.score.goals"), always: true, said: (score) => count(score.goals) },
    { id: "verified", label: t("packs.score.verified"), said: (score) => `${share(score.verified, score.goals)} (${count(score.verified)})` },
    { id: "first", label: t("packs.score.firstPass"), said: (score) => share(score.firstPass, score.goals) },
    { id: "failed", label: t("packs.score.failed"), said: (score) => share(score.failed, score.goals) },
    { id: "waiting", label: t("packs.score.waiting"), always: true, said: (score) => count(score.waiting) },
    { id: "heals", label: t("packs.score.heals"), always: true, said: (score) => count(score.heals) },
    { id: "person", label: t("packs.score.interventions"), said: perGoal },
    { id: "cost", label: t("packs.score.cost"), said: cost },
    { id: "tokens", label: t("packs.score.tokens"), said: (score) => count(score.tokens) },
    { id: "time", label: t("packs.score.time"), said: (score) => duration(score.activeMs) },
    { id: "calls", label: t("packs.score.calls"), said: (score) => count(score.calls) },
    {
      id: "test", label: t("packs.score.test"), always: true, said: (score) => (
        <Show when={score.evaluation} fallback={<span class="text-ink-3">{t("packs.test.never")}</span>}>
          {(test) => (
            <A class="link inline-flex" href={place.to(`/tasks/${test().run}`)}>
              <Verdict state={test().failed > 0 ? "failed" : "passed"} words={test().failed > 0 ? t("packs.test.failed", { failed: test().failed, total: test().passed + test().failed }) : tn("packs.test.passed", test().passed)} />
            </A>
          )}
        </Show>
      ),
    },
  ];
  const cell = (line: Line, score: PackScore | undefined): JSX.Element => (
    <Show when={score && (line.always || score.enough) ? score : undefined} fallback={<span class="text-ink-3">–</span>}>{(held) => line.said(held())}</Show>
  );
  const sides = (): Side[] => [props.from, props.to];
  return (
    <Show when={sides().some((side) => (side.score?.goals ?? 0) > 0)} fallback={<p class="t-text text-ink-3" data-testid="score-compare">{t("packs.score.none")}</p>}>
      <div class="flex flex-col gap-1.5" data-testid="score-compare">
        <table class="compare">
          <caption class="sr-only">{t("packs.score.compare", { name: props.pack.name })}</caption>
          <thead>
            <tr>
              <th scope="col" class="compare-name"><span class="sr-only">{t("packs.score.figure")}</span></th>
              <For each={sides()}>{(side) => <th scope="col" class="compare-side">{side.name}</th>}</For>
            </tr>
          </thead>
          <tbody>
            <For each={lines().filter((line) => (!props.brief || BRIEF.has(line.id)) && (line.id !== "cost" || sides().some((side) => (side.score?.microUsd ?? 0) > 0)))}>
              {(line) => (
                <tr>
                  <th scope="row" class="compare-figure">{line.label}</th>
                  <For each={sides()}>{(side) => <td class="compare-value">{cell(line, side.score)}</td>}</For>
                </tr>
              )}
            </For>
          </tbody>
        </table>
        <For each={sides().filter((side) => !side.score?.enough && side.of !== "nothing")}>
          {(side) => <p class="t-meta text-ink-3">{t(side.of === "copy" ? "packs.score.unreleased" : "packs.score.few.of", { version: isolate(side.name) })}</p>}
        </For>
      </div>
    </Show>
  );
}
