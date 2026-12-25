import { createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { ArtifactLink, Check, Task } from "@brain/contracts";
import { cameOf, pagesOf, plainPaths, resultFiles, reviewsOf } from "@brain/contracts/came";
import { iconKindOf, previewOf } from "@brain/contracts/media";
import { artifactUrl } from "../data/api";
import { t, tn } from "../i18n";
import { bytes, sentenceStart } from "../lib/format";
import { Keyed } from "../lib/keyed";
import { Markdown } from "./Markdown";
import { FileRows, ICONS, Outputs, ZipAll, type OutFile } from "./Outputs";
import { Preview } from "./Preview";
import { CheckLine } from "./Records";
import { Disclosure } from "./ui/Disclosure";
import { Icon } from "./ui/Icon";

/** What came of a goal, as its page and a decision about it show it alike (docs/model.md, "The page of a goal"): the file that was asked for, the verdict of its last review, and the words. */

const outFile = (file: ArtifactLink): OutFile => ({ name: file.name, bytes: file.bytes, url: artifactUrl(file.digest) });
const baseOf = (name: string): string => name.split("/").at(-1) ?? name;

/** Something long to read: its opening, and the whole of it when asked for. */
export function Opening(props: { children: JSX.Element }): JSX.Element {
  const [whole, setWhole] = createSignal(false);
  const [cut, setCut] = createSignal(false);
  let words: HTMLDivElement | undefined;
  let toggle: HTMLButtonElement | undefined;
  onMount(() => {
    // Only what is cut by more than a line is folded: a fold that hides a line hides more than it saves.
    const measure = new ResizeObserver(() => { if (!whole() && words) setCut(words.offsetHeight > 184); });
    if (words) measure.observe(words);
    onCleanup(() => measure.disconnect());
  });
  return (
    // The keyboard may reach a link in what is folded: it is unfolded, so that what has the focus is seen.
    <div onFocusIn={(event) => { if (event.target !== toggle) setWhole(true); }}>
      <div class={cut() && !whole() ? "max-h-40 overflow-hidden" : ""} style={cut() && !whole() ? { "mask-image": "linear-gradient(#000 70%, transparent)" } : undefined}><div ref={words}>{props.children}</div></div>
      <Show when={cut()}><button ref={toggle} type="button" class="link mt-1 t-text font-medium" aria-expanded={whole()} onClick={() => setWhole(!whole())}>{t(whole() ? "cards.less" : "cards.all")}</button></Show>
    </div>
  );
}

/** The verdict of the last review, what it found, and the rounds before it: nothing where no one reviewed the result. */
export function Reviewed(props: { record: Task }): JSX.Element {
  const reviews = createMemo(() => reviewsOf(props.record));
  const before = (): Check[] => reviews().slice(0, -1);
  return (
    <Show when={reviews().at(-1)}>
      {(last) => (
        <section class="flex flex-col gap-2" aria-label={t(last().pass ? "check.passed" : "check.sentBack")} data-testid="verdict" data-pass={last().pass ? "" : undefined}>
          <CheckLine check={last()} />
          <Show when={before().length > 0}>
            <ol class="flex flex-wrap gap-x-4 t-meta text-ink-3"><For each={before()}>{(check) => <li>{[sentenceStart(t("graph.round", { round: check.round })), t(check.pass ? "check.passed" : "check.sentBack"), ...(check.score === null ? [] : [t("check.score", { score: Math.round(check.score * 100) })])].join(" · ")}</li>}</For></ol>
          </Show>
          <Show when={last().findings}><h3 class="t-text font-semibold text-ink">{t(last().pass ? "came.before" : "came.wrong")}</h3><Opening><Markdown text={plainPaths(last().findings)} breaks={last().by.kind === "person"} /></Opening></Show>
        </section>
      )}
    </Show>
  );
}

/** One file that was asked for: its name, its download, and the pictures of its pages, or itself where it can be shown and has none. */
function Asked(props: { record: Task; file: ArtifactLink; first: boolean; open: boolean }): JSX.Element {
  const base = (): string => baseOf(props.file.name);
  const pages = createMemo(() => pagesOf(props.record, props.file, props.first));
  const [page, setPage] = createSignal<string>();
  const [shown, setShown] = createSignal(props.open && props.first);
  const viewable = (): boolean => pages().length === 0 && previewOf(props.file.name) !== "file";
  const large = (): ArtifactLink | undefined => pages().find((one) => one.name === page());
  const pictured = (at: number): string => t("came.page", { n: at + 1, name: base() });
  return (
    <li class="flex min-w-0 flex-col gap-3" data-testid="asked-file">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Icon name={ICONS[iconKindOf(props.file.name)]} class="size-6 shrink-0 text-ink-3" />
        <div class="min-w-0 flex-1 basis-40">
          <p class="break-words t-read font-semibold text-ink [overflow-wrap:anywhere]"><bdi>{base()}</bdi></p>
          <p class="t-meta text-ink-3">{bytes(props.file.bytes)}</p>
        </div>
        <Show when={viewable()}><Button variant="ghost" size="md" aria-expanded={shown()} onClick={() => setShown(!shown())}>{t(shown() ? "outputs.hide" : "outputs.preview")}</Button></Show>
        <a class="inline-flex min-h-9 items-center gap-1.5 rounded-control bg-accent px-3 text-interface-medium text-white hover:opacity-90 dark:text-paper" href={artifactUrl(props.file.digest)} download={base()} aria-label={t("outputs.download", { name: base() })}><Icon name="lucide-download" class="size-4" />{t("files.download")}</a>
      </div>
      <Show when={pages().length > 0}>
        <ol class="flex gap-3 overflow-x-auto pb-2" aria-label={base()} data-testid="page-pictures">
          <For each={pages()}>
            {(one, at) => (
              <li class="shrink-0">
                <button type="button" class="block rounded-control border border-rule-2 bg-white hover:border-accent" aria-pressed={page() === one.name} onClick={() => setPage(page() === one.name ? undefined : one.name)}>
                  <img src={`${artifactUrl(one.digest)}?view=1`} alt={pictured(at())} loading="lazy" decoding="async" class="h-40 w-auto rounded-control" style={{ "min-width": "6rem" }} />
                </button>
              </li>
            )}
          </For>
        </ol>
        <Show when={large()}>{(one) => <img src={`${artifactUrl(one().digest)}?view=1`} alt={pictured(pages().indexOf(one()))} class="w-full rounded-card border border-rule-2 bg-white" />}</Show>
      </Show>
      <Show when={viewable() && shown()}><Preview name={props.file.name} url={artifactUrl(props.file.digest)} /></Show>
    </li>
  );
}

/** The files of a goal: what was asked for, what else a person opens, and the working files, closed. */
export function CameFiles(props: { record: Task; /** The first file is shown at once where it has no pictures. */ open?: boolean }): JSX.Element {
  const came = createMemo(() => cameOf(props.record));
  const all = createMemo(() => resultFiles(props.record).map(outFile));
  return (
    <Show when={all().length > 0}>
      {/* A folder with a manifest says itself what it delivers and how it is drawn. */}
      <Show when={!all().some((file) => file.name === "manifest.json")} fallback={<Outputs files={all()} />}>
        <div class="flex flex-col gap-4" data-testid="came-files">
          <ul class="flex flex-col gap-5"><Keyed each={came().asked} by={(file) => file.name}>{(file) => <Asked record={props.record} file={file()} first={file().name === came().asked[0]?.name} open={props.open === true} />}</Keyed></ul>
          <Show when={came().more.length > 0}><ul class="border-t border-rule"><FileRows files={came().more.map(outFile)} /></ul></Show>
          <Show when={all().length > 1}>
            <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
              <Show when={came().working.length > 0}><Disclosure class="min-w-0 flex-1 basis-56" lazy summary={tn("came.working", came().working.length)}><ul><FileRows files={came().working.map(outFile)} /></ul></Disclosure></Show>
              <ZipAll files={all()} />
            </div>
          </Show>
        </div>
      </Show>
    </Show>
  );
}
