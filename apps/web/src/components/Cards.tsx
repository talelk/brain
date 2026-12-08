import { createMemo, createSignal, ErrorBoundary, For, Match, Show, Switch, type JSX } from "solid-js";
import type { JsonValue } from "@brain/contracts";
import { usePlace } from "../data/session";
import { intlLocale, t } from "../i18n";
import { cardOf, cardOfValue, diffOf, MAX_PARSE, SEVERITIES, type Card, type Declared, type Field, type Figure, type Finding, type Severity, type Step } from "../lib/cards";
import { isNamedKind, humanise, jsonText } from "../lib/answer";
import { Code } from "./bits";
import { Diff } from "./Diff";
import { Icon } from "./ui/Icon";
import { intl } from "../lib/intl";

/**
 * Results as cards (docs/model.md, "Results as cards"): a tool's output, a step's answer and a deliverable as the card their data fits,
 * drawn from fixed components. Every text is a text node, never markup, and a long one is cut with "Show all".
 */

/** How many records a list shows before "Show all". */
const FIRST_ROWS = 12;
/** How long a text is before "Show all". */
const FIRST_CHARS = 280;

/** A small text button under a card ("Show all", "Raw"): a target of at least 32 px. */
const MORE = "inline-flex min-h-8 items-center rounded-control px-1.5 t-meta text-ink-3 underline-offset-2 hover:text-ink hover:underline";

const numberText = (value: number, grouped = true): string => intl(Intl.NumberFormat, intlLocale(), { maximumFractionDigits: 2, useGrouping: grouped }).format(value);

/** A text that may be long: the start of it, and the rest on request. */
function Bounded(props: { text: string; class?: string; limit?: number }): JSX.Element {
  const [all, setAll] = createSignal(false);
  const limit = (): number => props.limit ?? FIRST_CHARS;
  const long = (): boolean => props.text.length > limit();
  return (
    <>
      <span class={`whitespace-pre-wrap break-words ${props.class ?? ""}`} dir="auto">{all() || !long() ? props.text : `${props.text.slice(0, limit())}…`}</span>
      <Show when={long()}><button type="button" class={`ms-2 ${MORE}`} aria-expanded={all()} onClick={() => setAll(!all())}>{t(all() ? "cards.less" : "cards.all")}</button></Show>
    </>
  );
}

/** More of a list than the card keeps, said once. */
const Omitted = (props: { n: number }): JSX.Element => <Show when={props.n > 0}><p class="t-meta text-ink-3">{t("cards.omitted", { n: numberText(props.n) })}</p></Show>;

/** A list of which only the first are shown until a person asks for the rest. */
function Listed<T>(props: { items: readonly T[]; children: (item: T, index: number) => JSX.Element }): JSX.Element {
  const [all, setAll] = createSignal(false);
  const shown = createMemo(() => (all() ? props.items : props.items.slice(0, FIRST_ROWS)));
  return (
    <>
      <For each={shown()}>{(item, index) => props.children(item, index())}</For>
      <Show when={props.items.length > FIRST_ROWS}><button type="button" class={`self-start ${MORE}`} aria-expanded={all()} onClick={() => setAll(!all())}>{all() ? t("cards.less") : t("cards.showAll", { n: numberText(props.items.length) })}</button></Show>
    </>
  );
}

// --- one value inside a card ---

const isPlain = (item: unknown): boolean => item === null || typeof item !== "object";

function Value(props: { value: unknown; depth?: number }): JSX.Element {
  const value = (): unknown => props.value;
  const text = (): string => (typeof value() === "string" ? (value() as string) : value() === null || value() === undefined ? "" : typeof value() === "object" ? jsonText(value(), 2) : String(value()));
  const grid = (): Card | null => (Array.isArray(value()) ? cardOfValue(value() as JsonValue, { only: "table" }) : null);
  /** A list of plain values is said as words; a record is its own facts, two levels deep, and anything deeper is code. */
  const list = (): string | null => { const one = value(); return Array.isArray(one) && one.length <= 20 && one.every(isPlain) ? one.map((item) => String(item ?? "")).join(", ") : null; };
  const record = (): Field[] | null => { const one = value(); return typeof one === "object" && one !== null && !Array.isArray(one) && (props.depth ?? 0) < 2 && Object.keys(one).length <= 20 ? Object.entries(one).map(([key, item]) => ({ key, label: humanise(key), value: item })) : null; };
  return (
    <Switch fallback={<Show when={typeof value() === "object" && value() !== null || text().includes("\n") || text().length > FIRST_CHARS} fallback={<span class="break-words" dir="auto">{typeof value() === "boolean" ? t(value() ? "cards.yes" : "cards.no") : typeof value() === "number" ? numberText(value() as number, false) : text()}</span>}>
      <Show when={typeof value() === "string" && !text().includes("\n")} fallback={<Code text={text()} class="max-h-60" />}><Bounded text={text()} /></Show>
    </Show>}>
      <Match when={grid()?.kind === "table" ? (grid() as Extract<Card, { kind: "table" }>) : null}>{(card) => <Table card={card()} />}</Match>
      <Match when={list()}>{(words) => <Bounded text={words()} />}</Match>
      <Match when={record()}>{(fields) => <Facts fields={fields()} depth={(props.depth ?? 0) + 1} />}</Match>
    </Switch>
  );
}

function Facts(props: { fields: readonly Field[]; label?: string; depth?: number }): JSX.Element {
  return (
    <dl class="grid grid-cols-[minmax(6rem,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-card border border-rule px-3.5 py-3 t-text" aria-label={props.label}>
      <For each={props.fields}>{(field) => <><dt class="font-medium text-ink-3" title={field.hint} dir="auto">{field.label}</dt><dd class="min-w-0 text-ink"><Value value={field.value} depth={props.depth ?? 0} /></dd></>}</For>
    </dl>
  );
}

// --- the cards ---

function Table(props: { card: Extract<Card, { kind: "table" }> }): JSX.Element {
  const [all, setAll] = createSignal(false);
  const rows = createMemo(() => (all() ? props.card.rows : props.card.rows.slice(0, FIRST_ROWS * 2)));
  const numeric = createMemo(() => props.card.columns.map((_name, at) => props.card.rows.every((row) => row[at] === "" || /^-?\d[\d.,]*%?$/u.test(row[at] ?? ""))));
  return (
    <div class="flex flex-col gap-1.5">
      <div class="prose-table max-h-96 overflow-auto" data-flush tabindex="0" role="region" aria-label={t("cards.table")}>
        <table>
          <thead><tr><For each={props.card.header}>{(head, at) => <th scope="col" data-num={numeric()[at()] ? "" : undefined} dir="auto">{head}</th>}</For></tr></thead>
          <tbody><For each={rows()}>{(row) => <tr><For each={row}>{(item, at) => <td data-num={numeric()[at()] ? "" : undefined} dir="auto" title={item.length > 140 ? item : undefined}>{item.length > 140 ? `${item.slice(0, 140)}…` : item}</td>}</For></tr>}</For></tbody>
        </table>
      </div>
      <Show when={props.card.rows.length > FIRST_ROWS * 2}><button type="button" class={`self-start ${MORE}`} aria-expanded={all()} onClick={() => setAll(!all())}>{all() ? t("cards.less") : t("cards.showAll", { n: numberText(props.card.rows.length) })}</button></Show>
    </div>
  );
}

/** How a figure stands beside the limit it has, in words as well as in colour. */
const standing = (figure: Figure): { readonly text: string; readonly tone: string } | null => {
  const limit = figure.limit;
  if (!limit) return null;
  const said = (value: number): string => (figure.unit === "%" ? intl(Intl.NumberFormat, intlLocale(), { style: "percent", maximumFractionDigits: 2 }).format(value / 100) : `${numberText(value)}${figure.unit ? ` ${figure.unit}` : ""}`);
  if (limit.kind === "most") return { text: `${t(figure.value > limit.value ? "cards.over" : "cards.within")} · ${t("cards.most")} ${said(limit.value)}`, tone: figure.value > limit.value ? "text-bad" : "text-ink-3" };
  if (limit.kind === "least") return { text: `${t(figure.value < limit.value ? "cards.under" : "cards.within")} · ${t("cards.least")} ${said(limit.value)}`, tone: figure.value < limit.value ? "text-bad" : "text-ink-3" };
  return { text: `${t("cards.target")} ${said(limit.value)}`, tone: "text-ink-3" };
};

function Metrics(props: { figures: readonly Figure[] }): JSX.Element {
  return (
    <dl class="grid grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))] gap-2.5" data-testid="card-metrics">
      <For each={props.figures}>
        {(figure) => (
          <div class="flex min-w-0 flex-col gap-0.5 rounded-card border border-rule bg-sheet px-3.5 py-3">
            <dt class="t-meta font-medium text-ink-3" title={figure.hint} dir="auto">{figure.label}</dt>
            <dd class="m-0 flex flex-col">
              <span class="t-title tabular text-ink"><bdi>{numberText(figure.value, figure.unit !== undefined)}</bdi>{figure.unit ? <span class="ms-1 t-text font-normal text-ink-3" dir="auto">{figure.unit}</span> : null}</span>
              <Show when={standing(figure)}>{(state) => <span class={`t-meta ${state().tone}`}>{state().text}</span>}</Show>
            </dd>
          </div>
        )}
      </For>
    </dl>
  );
}

const SEVERITY_TONE: Record<Severity, string> = { critical: "bg-bad-soft text-bad", high: "bg-bad-soft text-bad", medium: "bg-needs-soft text-needs-text", low: "bg-wash text-ink-2", info: "bg-wash text-ink-3" };
const SeverityMark = (props: { severity: Severity }): JSX.Element => (
  <span class={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 t-meta font-medium ${SEVERITY_TONE[props.severity]}`}>
    {props.severity === "critical" ? <Icon name="lucide-octagon-alert" class="size-3" /> : props.severity === "high" ? <Icon name="lucide-circle-alert" class="size-3" /> : props.severity === "medium" ? <Icon name="lucide-triangle-alert" class="size-3" /> : <Icon name="lucide-info" class="size-3" />}
    {t(`cards.severity.${props.severity}`)}
  </span>
);

function Findings(props: { findings: readonly Finding[]; counts: Readonly<Record<Severity, number>> }): JSX.Element {
  return (
    <div class="flex flex-col gap-2.5" data-testid="card-findings">
      <ul class="flex flex-wrap gap-1.5" aria-label={t("cards.counts")}>
        <For each={SEVERITIES.filter((severity) => props.counts[severity] > 0)}>
          {(severity) => <li class="flex items-center gap-1.5"><SeverityMark severity={severity} /><span class="t-text font-medium tabular text-ink">{numberText(props.counts[severity])}</span></li>}
        </For>
      </ul>
      <ol class="flex flex-col border-t border-rule pt-2.5">
        <Listed items={props.findings}>
          {(finding) => (
            <li class="flex flex-col gap-1 border-b border-rule py-2.5 first:pt-0 last:border-b-0 last:pb-0" data-severity={finding.severity}>
              <p class="flex flex-wrap items-baseline gap-x-2 gap-y-1 t-text"><SeverityMark severity={finding.severity} /><span class="min-w-0 font-medium text-ink"><Bounded text={finding.title} limit={200} /></span></p>
              <Show when={finding.where}><p class="t-code code-ltr break-all text-ink-3" dir="ltr">{finding.where}</p></Show>
              <Show when={finding.detail}><p class="t-text text-ink-2"><Bounded text={finding.detail ?? ""} /></p></Show>
            </li>
          )}
        </Listed>
      </ol>
    </div>
  );
}

const STEP_MARK: Record<Step["state"] & string, { readonly word: string; readonly tone: string }> = {
  done: { word: "cards.step.done", tone: "text-ok" },
  running: { word: "cards.step.running", tone: "text-accent-text" },
  open: { word: "cards.step.open", tone: "text-ink-3" },
  failed: { word: "cards.step.failed", tone: "text-bad" },
};
function StepMark(props: { state: Step["state"] }): JSX.Element {
  const mark = (): (typeof STEP_MARK)[keyof typeof STEP_MARK] => STEP_MARK[props.state ?? "open"];
  return (
    <span class={`mt-0.5 ${mark().tone}`}>
      {props.state === "done" ? <Icon name="lucide-circle-check" /> : props.state === "failed" ? <Icon name="lucide-circle-x" /> : props.state === "running" ? <Icon name="lucide-loader-circle" /> : <Icon name="lucide-circle" />}
      <span class="sr-only">{t(mark().word as "cards.step.done")}</span>
    </span>
  );
}
function Steps(props: { steps: readonly Step[] }): JSX.Element {
  const stated = (): boolean => props.steps.some((step) => step.state !== null);
  return (
    <ol class="flex flex-col gap-1.5" data-testid="card-steps">
      <Listed items={props.steps}>
        {(step, at) => (
          <li class="flex items-start gap-2.5 t-text" data-state={step.state ?? undefined}>
            <Show when={stated()} fallback={<span class="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-wash t-meta font-medium tabular text-ink-2" aria-hidden="true">{numberText(at + 1)}</span>}><StepMark state={step.state} /></Show>
            <span class={`min-w-0 ${step.state === "done" ? "text-ink-2" : "text-ink"}`}><Bounded text={step.text} limit={240} /></span>
          </li>
        )}
      </Listed>
    </ol>
  );
}

function Body(props: { card: Card }): JSX.Element {
  const card = (): Card => props.card;
  const rest = (): readonly Field[] => (card().kind === "text" ? [] : (card() as Exclude<Card, { kind: "text" }>).rest);
  const omitted = (): number => (card().kind === "text" ? 0 : (card() as Exclude<Card, { kind: "text" }>).omitted);
  return (
    <div class="flex flex-col gap-2.5" data-card={card().kind}>
      <Switch>
        <Match when={card().kind === "error" ? (card() as Extract<Card, { kind: "error" }>) : null}>{(c) => <p class="rounded-card bg-bad-soft px-3.5 py-2.5 t-text font-medium text-bad" role="alert" dir="auto"><Bounded text={c().message} /></p>}</Match>
        <Match when={card().kind === "empty"}><p class="t-text text-ink-3" role="status">{t("cards.empty")}</p></Match>
        <Match when={card().kind === "metrics" ? (card() as Extract<Card, { kind: "metrics" }>) : null}>{(c) => <Metrics figures={c().figures} />}</Match>
        <Match when={card().kind === "table" ? (card() as Extract<Card, { kind: "table" }>) : null}>{(c) => <Table card={c()} />}</Match>
        <Match when={card().kind === "diff" ? (card() as Extract<Card, { kind: "diff" }>) : null}>{(c) => <Diff text={c().text} />}</Match>
        <Match when={card().kind === "findings" ? (card() as Extract<Card, { kind: "findings" }>) : null}>{(c) => <Findings findings={c().findings} counts={c().counts} />}</Match>
        <Match when={card().kind === "steps" ? (card() as Extract<Card, { kind: "steps" }>) : null}>{(c) => <Steps steps={c().steps} />}</Match>
        <Match when={card().kind === "facts" ? (card() as Extract<Card, { kind: "facts" }>) : null}>{(c) => <Facts fields={c().fields} />}</Match>
      </Switch>
      <Show when={rest().length > 0}><Facts fields={rest()} /></Show>
      <Omitted n={omitted()} />
    </div>
  );
}

// --- where cards are used ---

/** What the open workspace says a tool's result holds: the outputs of its `tool.toml`. Read when a card is first drawn for a tool. */
function declaredOf(tool: string | undefined): Declared | undefined {
  const place = usePlace();
  if (tool === undefined) return undefined;
  const found = place.workspace.data()?.snapshot.tools[tool]?.outputs;
  return found as Declared | undefined;
}
/** The same for a step of a Play: what its `outputs` say. */
function declaredOfStep(play: string | null | undefined, step: string | null | undefined): Declared | undefined {
  const place = usePlace();
  if (!play || !step) return undefined;
  return place.brief.data()?.snapshot.plays[play]?.step.find((one) => one.id === step)?.outputs as Declared | undefined;
}

/**
 * A result as a person wants to read it: the card its data fits (text where none does), with the raw text one click away. `text`: an output
 * or input as it was recorded; `value`: a step's answer as the record holds it.
 */
function Drawn(props: { /** What stands in place of a text that fits no card. */ otherwise?: JSX.Element; text?: string; value?: JsonValue | null; tool?: string; play?: string | null; step?: string | null; declared?: Declared | undefined }): JSX.Element {
  const [raw, setRaw] = createSignal(false);
  const declared = (): Declared | undefined => props.declared ?? (props.tool ? declaredOf(props.tool) : props.play ? declaredOfStep(props.play, props.step) : undefined);
  const source = (): string => props.text ?? jsonText(props.value ?? null, 2);
  const card = createMemo((): Card => (props.text !== undefined ? cardOf(props.text, { declared: declared() }) : (cardOfValue(props.value ?? undefined, { declared: declared() }) ?? { kind: "text", text: source() })));
  return (
    <div class="flex flex-col gap-2" data-testid="card">
      <Show when={card().kind !== "text" && !raw()} fallback={<Show when={props.otherwise && card().kind === "text"} fallback={<Code text={source()} />}>{props.otherwise}</Show>}><Body card={card()} /></Show>
      <Show when={card().kind !== "text"}><button type="button" class={`self-start ${MORE}`} aria-pressed={raw()} onClick={() => setRaw(!raw())}>{raw() ? t("evidence.formatted") : t("evidence.raw")}</button></Show>
    </div>
  );
}

/** A result that cannot be drawn as a card, whatever its data, is shown as its text. */
export function Result(props: Parameters<typeof Drawn>[0]): JSX.Element {
  return <ErrorBoundary fallback={<Code text={props.text ?? jsonText(props.value ?? null, 2)} />}><Drawn {...props} /></ErrorBoundary>;
}

/** A deliverable whose manifest names a card (`kind`): that card when its file's data has the shape, the preview (`children`) otherwise. */
export function Delivery(props: { kind: string; text: string; children: JSX.Element }): JSX.Element {
  const card = createMemo((): Card | null => {
    const kind = props.kind.trim().toLowerCase();
    if (!isNamedKind(kind)) return null;
    if (props.text.length > MAX_PARSE) return null;
    if (kind === "diff") return diffOf(props.text);
    try { return cardOfValue(JSON.parse(props.text) as JsonValue, { only: kind }); } catch { return null; }
  });
  return <ErrorBoundary fallback={props.children}><Show when={card()} fallback={props.children}>{(one) => <Body card={one()} />}</Show></ErrorBoundary>;
}
