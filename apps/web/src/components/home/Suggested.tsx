import { createSignal, For, Show, type JSX } from "solid-js";
import { Button, TextInput } from "@talelk/newui-atoms";
import { Dialog } from "@talelk/newui-molecules";
import type { SnapshotManifest } from "@brain/contracts";
import { human, t, tn } from "../../i18n";
import { searchCommands } from "../../lib/commands";
import { SUGGESTED } from "../../lib/home";
import { Icon } from "../ui/Icon";

type Plays = SnapshotManifest["plays"];
const titleOf = (plays: Plays, name: string): string => human(plays[name]?.translations, ["title"], plays[name]?.title ?? name);
const aboutOf = (plays: Plays, name: string): string => human(plays[name]?.translations, ["description"], plays[name]?.description ?? "");

function Row(props: { title: string; about: string; chosen?: boolean; onPick: () => void }): JSX.Element {
  return (
    <button type="button" class="flex h-full min-h-11 w-full items-start gap-2.5 rounded-card border border-rule bg-sheet px-3 py-2.5 text-start transition-colors hover:border-accent aria-pressed:border-accent aria-pressed:bg-accent-soft" aria-pressed={props.chosen === true} onClick={() => props.onPick()}>
      <Icon name="lucide-play" class="mt-0.5 size-4 shrink-0 text-accent-text rtl:rotate-180" />
      <span class="min-w-0">
        <span class="block t-text font-medium text-ink" dir="auto"><bdi>{props.title}</bdi></span>
        <Show when={props.about}><span class="line-clamp-1 t-meta text-ink-3 max-sm:hidden" dir="auto">{props.about}</span></Show>
      </span>
    </button>
  );
}

/** Every Play, searched by its title and what it does. */
function AllPlays(props: { plays: Plays; names: readonly string[]; open: boolean; onOpenChange: (open: boolean) => void; onPick: (name: string) => void }): JSX.Element {
  const [typed, setTyped] = createSignal("");
  const found = (): string[] => searchCommands(props.names.map((name) => ({ id: name, group: "", icon: "", href: "", label: titleOf(props.plays, name), keywords: `${name} ${aboutOf(props.plays, name)}` })), typed()).map((entry) => entry.id);
  return (
    <Dialog.Root open={props.open} onOpenChange={(open) => { if (!open) setTyped(""); props.onOpenChange(open); }}>
      <Dialog.Content size="lg">
        <Dialog.Header><Dialog.Title>{t("home.plays.all")}</Dialog.Title><Dialog.Description>{tn("home.plays.count", props.names.length)}</Dialog.Description></Dialog.Header>
        <div class="mt-3 flex flex-col gap-3">
          <TextInput size="md" type="search" aria-label={t("home.plays.search")} placeholder={t("home.plays.search")} value={typed()} onInput={(event) => setTyped(event.currentTarget.value)} autofocus />
          <ul class="flex max-h-[50dvh] flex-col gap-2 overflow-y-auto p-0.5" aria-label={t("home.plays.all")}>
            <For each={found()} fallback={<li class="px-1 py-3 t-text text-ink-2">{t("home.plays.none.match")}</li>}>
              {(name) => <li><Row title={titleOf(props.plays, name)} about={aboutOf(props.plays, name)} onPick={() => { props.onOpenChange(false); props.onPick(name); }} /></li>}
            </For>
          </ul>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** "Suggested work": at most four Plays, and "All Plays". Picking one turns the goal box into it. */
export function Suggested(props: { plays: Plays; names: readonly string[]; chosen: string | undefined; onPick: (name: string) => void }): JSX.Element {
  const [all, setAll] = createSignal(false);
  return (
    <Show when={props.names.length > 0}>
      <section aria-labelledby="suggested" data-testid="suggested">
        <div class="mb-2 flex items-center justify-between gap-3">
          <h2 id="suggested" class="t-head text-ink">{t("home.suggested")}</h2>
          <Button variant="ghost" size="md" onClick={() => setAll(true)}>{t("home.plays.all")}</Button>
        </div>
        <ul class="grid grid-cols-2 gap-2">
          <For each={props.names.slice(0, SUGGESTED)}>
            {(name) => <li><Row title={titleOf(props.plays, name)} about={aboutOf(props.plays, name)} chosen={props.chosen === name} onPick={() => props.onPick(name)} /></li>}
          </For>
        </ul>
        <AllPlays plays={props.plays} names={props.names} open={all()} onOpenChange={setAll} onPick={props.onPick} />
      </section>
    </Show>
  );
}
