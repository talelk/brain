import { createSignal, For, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import type { Task, TaskDocument } from "@brain/contracts";
import { iconKindOf, previewOf } from "@brain/contracts/media";
import { usePlace } from "../data/session";
import { t, tn } from "../i18n";
import { ago, bytes, isolate } from "../lib/format";
import { downloadUrl, wordsFound } from "../lib/documents";
import { hasEnded } from "../lib/progress";
import { useQuery } from "../data/api";
import { Icon } from "./ui/Icon";
import { Turn } from "./ui/Thread";
import { Preview } from "./Preview";

/**
 * The documents a goal was given (docs/model.md, "Documents on a goal"): each with its size, who attached it and when, whether it came with
 * a direction, a link to the file in Files, and a preview where the type allows. The record outlives the file: one removed from Files says so.
 */

const ICONS = { text: "lucide-file-text", code: "lucide-file-code", table: "lucide-file-spreadsheet", image: "lucide-file-image", video: "lucide-file-video", archive: "lucide-file-archive", slides: "lucide-presentation", file: "lucide-file" } as const;

/** A goal with more pictures than this shows each folded, so a page is not made of them. */
const OPEN_PICTURES = 3;

function Row(props: { document: TaskDocument; /** Pictures are drawn open only while a goal holds a few: more are opened one by one. */ crowded: boolean; /** The words an agent read in it, for an image or a scan. */ words?: string }): JSX.Element {
  const place = usePlace();
  const document = (): TaskDocument => props.document;
  const url = (): string => downloadUrl(place.id(), document().path);
  const previewable = (): boolean => document().present && previewOf(document().name) !== "file";
  const image = (): boolean => document().present && previewOf(document().name) === "image";
  const [open, setOpen] = createSignal(false);
  const shown = (): boolean => open() || (image() && !props.crowded);
  return (
    <li class="border-b border-rule py-3 first:pt-0 last:border-b-0 last:pb-0" data-testid="goal-document" data-present={document().present}>
      <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <Icon name={ICONS[iconKindOf(document().name)]} class="size-4 text-ink-3" />
        <Show when={previewable() && !(image() && !props.crowded)} fallback={<span class="min-w-0 truncate t-text font-medium text-ink" dir="auto" title={document().name}>{document().name}</span>}>
          <button type="button" class="link min-w-0 truncate text-start t-text font-medium" dir="auto" aria-expanded={open()} title={t(open() ? "outputs.hide" : "outputs.preview")} onClick={() => setOpen(!open())}>{document().name}</button>
        </Show>
        <span class="whitespace-nowrap t-meta text-ink-3" dir="ltr">{bytes(document().bytes)}</span>
        <Show when={document().present} fallback={<span class="rounded-full bg-wash px-2 t-meta text-ink-2" data-testid="goal-document-removed">{t("documents.removed")}</span>}>
          <A href={`${place.to("/settings/files")}?path=${encodeURIComponent(document().path)}`} class="link ms-auto t-text" aria-label={t("documents.inFiles.of", { name: document().name })}>{t("documents.inFiles")}</A>
          <a class="-my-2 rounded-control p-2.5 text-ink-3 hover:text-ink" href={url()} download={document().name} aria-label={t("outputs.download", { name: document().name })} title={t("outputs.download", { name: document().name })}><Icon name="lucide-download" /></a>
        </Show>
      </div>
      <p class="mt-0.5 t-meta text-ink-3">{t(document().direction ? "documents.by.direction" : "documents.by", { who: isolate(document().by), when: ago(document().at) })}</p>
      <Show when={shown() && previewable()}>
        <div class="mt-2 ps-6">
          {/* A picture's text alternative is its name and the start of the words found in it; all of them are in the disclosure below, so a screen reader is not read them all. */}
          <Preview name={document().name} url={url()} alt={image() && props.words ? t("documents.alt.words", { name: document().name, text: props.words.replace(/\s+/gu, " ").slice(0, 120) }) : undefined} />
        </div>
      </Show>
      <Show when={props.words}>
        <details class="mt-2 ps-6" data-testid="goal-document-words">
          <summary class="cursor-pointer t-text font-medium text-ink">{t("documents.words")}</summary>
          <p class="mt-1 t-meta text-ink-3">{t("documents.words.note")}</p>
          <pre class="mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded-card bg-wash px-3 py-2 t-code text-ink" dir="auto">{props.words}</pre>
        </details>
      </Show>
    </li>
  );
}

export function GoalDocuments(props: { record: Task }): JSX.Element {
  const place = usePlace();
  // The words an agent read in a picture or a scan are in the calls of the goal, which the page's summary leaves out: they are read once, for a goal that holds a picture or a PDF, has made calls and has ended (a goal that runs changes every moment; its calls are not re-read with it).
  const scannable = (): boolean => props.record.documents.some((document) => document.present && ["image", "pdf"].includes(document.kind));
  const whole = useQuery("task.get", () => (scannable() && props.record.toolCallCount > 0 && hasEnded(props.record) ? { workspaceId: place.id(), taskId: props.record.id } : undefined));
  return (
    <Show when={props.record.documents.length > 0}>
      <Turn role="document" label={t("thread.you")}>
      <section class="min-w-0" aria-label={t("documents.title")} data-testid="goal-documents">
        <div class="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1"><h2 class="t-text font-semibold text-ink">{t("documents.title")}</h2><span class="t-meta text-ink-3">{tn("documents.count", props.record.documents.length)}</span></div>
        <div class="rounded-card border border-rule bg-sheet p-4 sm:p-5">
          <p class="mb-3 t-meta text-ink-3">{t("documents.note")}</p>
          <ul><For each={props.record.documents}>{(document) => <Row document={document} crowded={props.record.documents.filter((one) => previewOf(one.name) === "image").length > OPEN_PICTURES} words={["image", "pdf"].includes(document.kind) ? wordsFound(whole.data()?.toolCalls ?? [], document.name) : undefined} />}</For></ul>
        </div>
      </section>
      </Turn>
    </Show>
  );
}
