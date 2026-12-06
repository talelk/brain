import { createSignal, For, Show, type Accessor, type JSX } from "solid-js";
import { Button, TextInput } from "@talelk/newui-atoms";
import { DOCUMENT_ACCEPT, MAX_DOCUMENTS } from "@brain/contracts/documents";
import { iconKindOf } from "@brain/contracts/media";
import { t, tn, type MessageKey } from "../i18n";
import { bytes, isolate } from "../lib/format";
import { blocked, encoded, inspected, longPaste, lookedForSecrets, renamed, withFiles, withPaste, type Item, type Refusal } from "../lib/attach";
import { MAX_FILE, MAX_UPLOAD, mb } from "../lib/documents";
import { Icon } from "./ui/Icon";

/**
 * Attaching documents to a goal (docs/model.md, "Documents on a goal"): a button, a place to drop, a pasted long text, and the list of what will
 * be sent, each with its size, what is wrong with it, and a way to remove it. Used by the goal box and by the steer box.
 */

export interface Attachments {
  readonly items: Accessor<readonly Item[]>;
  readonly dragging: Accessor<boolean>;
  /** What the person was last told: a document added, removed or refused, for a screen reader. */
  readonly said: Accessor<string>;
  add(files: readonly File[]): void;
  /** Takes a pasted text: a long one becomes a document and the answer is true; a short one is left to the textbox. */
  paste(text: string): boolean;
  remove(id: number): void;
  rename(id: number, to: string): void;
  allow(id: number): void;
  clear(): void;
  /** What stops sending, if anything. */
  readonly stops: Accessor<"refused" | "secret" | undefined>;
  /** How many documents are read of how many, while they are read to be sent; undefined otherwise. */
  readonly reading: Accessor<{ read: number; of: number } | undefined>;
  /** Reads every document as it is sent. */
  request(): Promise<Array<{ name: string; content: string }> | undefined>;
  /** Handlers for the element that is the drop place. */
  readonly drop: {
    onDragEnter(event: DragEvent): void; onDragOver(event: DragEvent): void; onDragLeave(event: DragEvent): void; onDrop(event: DragEvent): void;
  };
  /** A paste into a textbox: files and long texts become documents; the event is stopped then. */
  onPaste(event: ClipboardEvent): void;
}

/** A phone or a tablet cannot drop a file: the hint then does not say so. */
const touch = (): boolean => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

const hasFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes("Files") === true;

export function createAttachments(): Attachments {
  const [items, setItems] = createSignal<readonly Item[]>([]);
  const [dragging, setDragging] = createSignal(false);
  const [said, setSaid] = createSignal("");
  const [reading, setReading] = createSignal<{ read: number; of: number }>();
  /** The files being looked into: sending waits for them. */
  const looking = new Set<Promise<void>>();
  /** Reads the files just added: their bytes must be what their names say, and a text is looked at, whole, for what looks like a secret. */
  const look = (added: readonly Item[]): void => {
    for (const item of added) {
      if (item.refused || item.secrets > 0) continue;
      const found = inspected(item).then(({ refused, secrets }) => {
        if (refused || secrets > 0) setItems((all) => all.map((one) => (one.id === item.id ? { ...one, ...(refused ? { refused } : {}), secrets } : one)));
      }, () => undefined).finally(() => { looking.delete(found); });
      looking.add(found);
    }
  };
  const add = (files: readonly File[]): void => {
    if (files.length === 0) return;
    const before = items().length;
    const after = withFiles(items(), files);
    setItems(after);
    look(after.slice(before));
    const refused = after.slice(before).filter((item) => item.refused).length;
    setSaid(refused > 0 ? t("attach.said.refused", { count: refused }) : tn("attach.said.added", after.length - before));
  };
  const attach: Attachments = {
    items, dragging, said, reading, add,
    paste(text) {
      if (!longPaste(text)) return false;
      setItems((all) => withPaste(all, text));
      setSaid(t("attach.said.pasted"));
      return true;
    },
    remove(id) {
      const at = items().findIndex((item) => item.id === id);
      setItems((all) => all.filter((item) => item.id !== id));
      setSaid(t("attach.said.removed"));
      // The place of a person who removes by keyboard is kept: the next row's button, the one before it, or the button that adds.
      requestAnimationFrame(() => {
        const buttons = document.querySelectorAll<HTMLElement>("[data-attach-remove]");
        (buttons[at] ?? buttons[at - 1] ?? document.querySelector<HTMLElement>("[data-attach-add]"))?.focus();
      });
    },
    rename(id, to) { setItems((all) => renamed(all, id, to)); },
    allow(id) { setItems((all) => all.map((item) => (item.id === id ? { ...item, allowed: true } : item))); },
    clear() { setItems([]); setSaid(""); },
    stops: () => blocked(items()),
    async request() {
      if (items().length === 0) return undefined;
      // A file still being looked into (sent at once with the keys) is waited for: what it says stops the sending as it would have.
      while (looking.size > 0) await Promise.all([...looking]);
      const list = items();
      if (blocked(list) !== undefined) throw new Error(t(blocked(list) === "refused" ? "attach.blocked.refused" : "attach.blocked.secret"));
      const files: Array<{ name: string; content: string }> = [];
      try {
        for (const item of list) {
          setReading({ read: files.length, of: list.length });
          files.push({ name: item.name, content: await encoded(item) });
        }
      } finally { setReading(undefined); }
      return files;
    },
    drop: {
      onDragEnter(event) { if (hasFiles(event)) { event.preventDefault(); setDragging(true); } },
      onDragOver(event) { if (hasFiles(event)) { event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = "copy"; } },
      onDragLeave(event) { if (event.currentTarget === event.target || !(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) setDragging(false); },
      onDrop(event) { if (!hasFiles(event)) return; event.preventDefault(); setDragging(false); add([...(event.dataTransfer?.files ?? [])]); },
    },
    onPaste(event) {
      const files = [...(event.clipboardData?.files ?? [])];
      if (files.length > 0) { event.preventDefault(); add(files); return; }
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (longPaste(text)) { event.preventDefault(); attach.paste(text); }
    },
  };
  return attach;
}

const ICONS = { text: "lucide-file-text", code: "lucide-file-code", table: "lucide-file-spreadsheet", image: "lucide-file-image", video: "lucide-file-video", archive: "lucide-file-archive", slides: "lucide-presentation", file: "lucide-file" } as const;
const REFUSED: Record<Refusal["why"], MessageKey> = { content: "attach.refused.content", type: "attach.refused.type", size: "attach.refused.size", total: "attach.refused.total", count: "attach.refused.count", empty: "attach.refused.empty", name: "attach.refused.name" };
const refusal = (refused: Refusal): string => t(refused.why === "type" && refused.ext === "" ? "attach.refused.noext" : REFUSED[refused.why], { ext: "ext" in refused ? isolate(refused.ext) : "", limit: "limit" in refused ? (refused.why === "count" ? String(refused.limit) : isolate(mb(refused.limit))) : "" });

/** The file button, with what it takes said beside it. */
export function AttachButton(props: { attach: Attachments; disabled?: boolean; id?: string; /** In a composer: the limits are said to a screen reader, not on the page. */ quiet?: boolean }): JSX.Element {
  let picker: HTMLInputElement | undefined;
  return (
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <input ref={picker} id={props.id} type="file" multiple hidden accept={DOCUMENT_ACCEPT.join(",")} aria-label={t("attach.add")} data-testid="attach-input"
        onChange={(event) => { const chosen = [...(event.currentTarget.files ?? [])]; event.currentTarget.value = ""; props.attach.add(chosen); }} />
      <Button type="button" variant="ghost" theme="blue" size={props.quiet ? "sm" : "md"} iconLeft="lucide-paperclip" data-attach-add disabled={props.disabled === true} onClick={() => picker?.click()} aria-describedby="attach-hint">{props.quiet ? <span class="max-sm:sr-only">{t("attach.add")}</span> : t("attach.add")}</Button>
      <p id="attach-hint" class={props.quiet ? "sr-only" : "t-meta text-ink-3"}>{t(touch() ? "attach.hint.touch" : "attach.hint", { file: isolate(mb(MAX_FILE)), total: isolate(mb(MAX_UPLOAD)), count: String(MAX_DOCUMENTS) })}</p>
    </div>
  );
}

/** What will be sent: one row a document. Nothing when there is none. */
export function AttachList(props: { attach: Attachments; /** A pasted text, given back as the goal's words. */ onUseAsText?: (text: string, id: number) => boolean; busy?: boolean }): JSX.Element {
  const { attach } = props;
  return (
    <>
      <p class="sr-only" role="status" aria-live="polite">{attach.said()}</p>
      <Show when={attach.items().length > 0}>
        <ul class="mt-2 flex flex-col gap-2" aria-label={t("attach.list")} data-testid="attached">
          <For each={attach.items()}>{(item) => <Row item={item} attach={attach} busy={props.busy === true} {...(props.onUseAsText ? { onUseAsText: props.onUseAsText } : {})} />}</For>
        </ul>
        <Show when={attach.items().some((item) => !item.refused && !lookedForSecrets(item))}><p class="mt-2 t-meta text-ink-3" data-testid="attach-unchecked">{t("attach.unchecked")}</p></Show>
        <Show when={attach.stops()}>{(why) => <p class="mt-2 t-meta text-ink-2" data-testid="attach-blocked">{t(why() === "refused" ? "attach.blocked.refused" : "attach.blocked.secret")}</p>}</Show>
      </Show>
    </>
  );
}

function Row(props: { item: Item; attach: Attachments; busy: boolean; onUseAsText?: (text: string, id: number) => boolean }): JSX.Element {
  const { attach } = props;
  const text = (): string | undefined => ("text" in props.item.source ? props.item.source.text : undefined);
  const bad = (): boolean => props.item.refused !== undefined;
  const flagged = (): boolean => props.item.secrets > 0 && !props.item.allowed;
  /** The words did not fit where they were to go: the text stays a document, and the person is told why. */
  const [tooLong, setTooLong] = createSignal(false);
  return (
    <li class="rounded-control border px-3 py-2" classList={{ "border-bad bg-bad-soft": bad(), "border-needs bg-needs-soft": !bad() && flagged(), "border-rule bg-wash": !bad() && !flagged() }} data-testid="attached-item" data-state={bad() ? "refused" : flagged() ? "secret" : "ready"}>
      <div class="flex min-w-0 items-center gap-2">
        <Icon name={props.item.pasted ? "lucide-clipboard-paste" : ICONS[iconKindOf(props.item.name)]} class="size-4 text-ink-3" />
        <Show when={props.item.pasted} fallback={<span class="min-w-0 flex-1 truncate t-text font-medium text-ink" dir="auto" title={props.item.name}>{props.item.name}</span>}>
          <div class="flex min-w-0 flex-1 items-center gap-1">
            {/* The name is edited without its ending: a pasted text is Markdown, and the ending is not the person's to lose. */}
            <TextInput size="sm" class="min-w-0 flex-1" aria-label={t("attach.pasted.name")} value={props.item.name.replace(/\.md$/iu, "")} onInput={(event) => attach.rename(props.item.id, event.currentTarget.value.trim() === "" ? "" : `${event.currentTarget.value}.md`)} disabled={props.busy} dir="auto" />
            <span class="t-meta text-ink-3" dir="ltr">.md</span>
          </div>
        </Show>
        <span class="whitespace-nowrap t-meta text-ink-3" dir="ltr">{bytes(props.item.bytes)}</span>
        <button type="button" data-attach-remove class="relative grid size-8 shrink-0 place-items-center rounded-full text-ink-3 after:absolute after:-inset-2 after:content-[''] hover:bg-paper hover:text-ink disabled:opacity-50" disabled={props.busy} aria-label={t("attach.remove", { name: isolate(props.item.name) })} onClick={() => attach.remove(props.item.id)}><Icon name="lucide-x" /></button>
      </div>
      <Show when={props.item.refused}>{(refused) => <p class="mt-1 t-meta text-bad" role="alert">{refusal(refused())}</p>}</Show>
      <Show when={!bad() && flagged()}>
        <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          <p class="t-meta text-ink-2" role="alert">{tn("attach.secret", props.item.secrets)}</p>
          <Button type="button" variant="outline" size="sm" disabled={props.busy} onClick={() => attach.allow(props.item.id)}>{t("attach.secret.allow")}</Button>
        </div>
      </Show>
      <Show when={!bad() && props.item.secrets > 0 && props.item.allowed}><p class="mt-1 t-meta text-ink-3">{t("attach.secret.allowed")}</p></Show>
      <Show when={props.item.pasted && text()}>
        {(pasted) => (
          <div class="mt-2 flex flex-col gap-2">
            <p class="t-meta text-ink-3">{t("attach.pasted.note")}</p>
            <pre class="t-code code-ltr max-h-24 overflow-hidden whitespace-pre-wrap break-words rounded-control bg-paper px-2.5 py-2 text-ink-2" dir="auto" aria-label={t("attach.pasted.preview")}>{pasted().slice(0, 400)}{pasted().length > 400 ? "…" : ""}</pre>
            <Show when={props.onUseAsText}>
              <Show when={tooLong()}><p class="t-meta text-ink-2" role="alert">{t("attach.pasted.toolong")}</p></Show>
              <div><Button type="button" variant="outline" size="sm" disabled={props.busy} onClick={() => { if (props.onUseAsText?.(pasted(), props.item.id) === false) setTooLong(true); else attach.remove(props.item.id); }}>{t("attach.pasted.use")}</Button></div>
            </Show>
          </div>
        )}
      </Show>
    </li>
  );
}

/** Everything the goal box shows of attached documents: the button, the list, a drop, how far sending has got. */
export function GoalAttachments(props: { attach: Attachments; attachable: boolean; /** The box has no words yet. */ wordless: boolean; busy: boolean; onUseAsText: (text: string) => boolean }): JSX.Element {
  const held = (): Attachments => props.attach;
  return (
    <>
      <Show when={props.attachable} fallback={<Show when={held().items().length > 0}><p class="mt-2 t-meta text-ink-3">{t("attach.notHere")}</p></Show>}>
        <div class="mt-2"><AttachButton attach={held()} disabled={props.busy} /></div>
      </Show>
      <AttachList attach={held()} busy={props.busy} onUseAsText={props.onUseAsText} />
      <Show when={props.attachable && held().items().length > 0 && props.wordless}><p class="mt-2 t-meta text-ink-2">{t("attach.needWords")}</p></Show>
      <Show when={held().dragging() && props.attachable}><p class="mt-2 rounded-control bg-wash px-4 py-3 t-text font-medium text-ink" role="status">{t("attach.drop")}</p></Show>
      <Progress reading={held().reading()} busy={props.busy} count={held().items().length} />
    </>
  );
}

function Progress(props: { reading: { read: number; of: number } | undefined; busy: boolean; count: number }): JSX.Element {
  return (
    <>
      <Show when={props.reading}>{(progress) => <p class="mt-2 t-meta text-ink-2" role="status" data-testid="attach-progress"><progress class="me-2 h-1.5 w-24 align-middle" max={progress().of} value={progress().read} />{t("attach.reading", { done: String(progress().read), total: String(progress().of) })}</p>}</Show>
      <Show when={props.busy && !props.reading && props.count > 0}><p class="mt-2 t-meta text-ink-2" role="status">{tn("attach.sending", props.count)}</p></Show>
    </>
  );
}

/** The same in the steer box. */
export function SteerAttachments(props: { attach: Attachments; busy: boolean; onUseAsText: (text: string) => boolean }): JSX.Element {
  return (
    <div>
      <AttachButton attach={props.attach} disabled={props.busy} />
      <AttachList attach={props.attach} busy={props.busy} onUseAsText={props.onUseAsText} />
      <Show when={props.attach.dragging()}><p class="mt-2 rounded-control bg-wash px-4 py-3 t-text font-medium text-ink" role="status">{t("attach.drop")}</p></Show>
      <Progress reading={props.attach.reading()} busy={false} count={0} />
    </div>
  );
}

/**
 * Makes an element take documents: dropped on it, and pasted into a textarea in it. `active` says whether it takes them now. Returns what
 * undoes it. The listeners are written here so that the page that has the box carries none of this.
 */
export function wire(element: HTMLElement, attach: Attachments, active: () => boolean): () => void {
  const guard = (handle: (event: DragEvent) => void) => (event: DragEvent): void => { if (active()) handle(event); };
  const events: Array<[string, (event: never) => void]> = [
    ["dragenter", guard(attach.drop.onDragEnter)], ["dragover", guard(attach.drop.onDragOver)], ["dragleave", attach.drop.onDragLeave], ["drop", guard(attach.drop.onDrop)],
    ["paste", (event: ClipboardEvent) => { if (active() && event.target instanceof HTMLTextAreaElement) attach.onPaste(event); }],
  ];
  // A file dropped beside the box would be opened by the browser, which leaves the page and its draft: it is kept off.
  const keep = (event: DragEvent): void => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); };
  for (const [name, handle] of events) element.addEventListener(name, handle as EventListener);
  window.addEventListener("dragover", keep);
  window.addEventListener("drop", keep);
  return () => { for (const [name, handle] of events) element.removeEventListener(name, handle as EventListener); window.removeEventListener("dragover", keep); window.removeEventListener("drop", keep); };
}
