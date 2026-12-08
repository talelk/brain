import { createEffect, createSignal, on, Show, type JSX } from "solid-js";
import { useSearchParams } from "@solidjs/router";
import { Button, TextInput } from "@talelk/newui-atoms";
import { Dialog, Select } from "@talelk/newui-molecules";
import { Section } from "@talelk/newui-organisms";
import type { ApiToken, TokenRole } from "@brain/contracts";
import { command, useAction } from "../data/api";
import { createPaged } from "../data/paged";
import { usePlace } from "../data/session";
import { t, tn } from "../i18n";
import { day } from "../lib/format";
import { ROLES } from "../lib/model";
import { ConfirmButton } from "./bits";
import { Failure, Ready, Empty, NoMatch } from "./ui/states";
import { More } from "./ui/More";
import { Table, type Column } from "./ui/Table";
import { CopyBox } from "./UserAdmin";

/** A token never has the admin role. */
const choices = (): TokenRole[] => ROLES.filter((role): role is TokenRole => role !== "admin");
const holds = (token: ApiToken): boolean => token.revokedAt === null && token.expiresAt > Date.now();
const standing = (token: ApiToken): string => (token.revokedAt !== null ? t("tokens.revoked", { when: day(token.revokedAt) }) : holds(token) ? t("tokens.until", { when: day(token.expiresAt) }) : t("tokens.expired", { when: day(token.expiresAt) }));

/** The name, role and lifetime of a new token; once made, the token itself, shown this one time. */
function NewToken(props: { open: boolean; onOpenChange: (open: boolean) => void }): JSX.Element {
  const place = usePlace();
  const [name, setName] = createSignal("");
  const [role, setRole] = createSignal<TokenRole>("viewer");
  const [days, setDays] = createSignal("90");
  const [made, setMade] = createSignal<{ token: string; expiresAt: number }>();
  const create = useAction(async () => { setMade(await command("token.create", { workspaceId: place.id(), name: name(), role: role(), days: Number(days()) })); });
  // The token leaves the page with the dialog.
  const change = (open: boolean): void => {
    props.onOpenChange(open);
    if (!open) { setMade(undefined); setName(""); setRole("viewer"); setDays("90"); create.clear(); }
  };
  return (
    <Dialog.Root open={props.open} onOpenChange={change}>
      <Dialog.Content size="md">
        <Dialog.Header><Dialog.Title>{made() ? t("tokens.made") : t("tokens.new")}</Dialog.Title><Dialog.Description>{made() ? t("tokens.made.text", { when: day(made()?.expiresAt ?? 0) }) : t("tokens.new.text")}</Dialog.Description></Dialog.Header>
        <Show when={made()} fallback={
          <form class="mt-4 flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void create.run(); }}>
            <TextInput size="md" label={t("field.name")} description={t("tokens.name.help")} maxLength={60} value={name()} onInput={(event) => setName(event.currentTarget.value)} required />
            <Select size="md" label={t("people.role")} options={choices().map((value) => ({ label: t(`role.${value}`), value, description: t(`tokens.role.${value}`) }))} value={role()} onValueChange={(value) => { if (value) setRole(value as TokenRole); }} />
            <TextInput size="md" type="number" min={1} max={365} step={1} label={t("tokens.days")} value={days()} onInput={(event) => setDays(event.currentTarget.value)} required />
            <Failure error={create.error()} />
            <div class="flex justify-end gap-2"><Button variant="ghost" size="md" onClick={() => change(false)}>{t("action.cancel")}</Button><Button type="submit" variant="solid" theme="blue" size="md" loading={create.busy()}>{t("tokens.new.submit")}</Button></div>
          </form>
        }>
          {(token) => (
            <div class="mt-4 flex flex-col gap-4">
              <CopyBox value={token().token} label={t("tokens.token")} action={t("tokens.copy")} done={t("tokens.copied")} />
              <div class="flex justify-end"><Button variant="solid" theme="blue" size="md" onClick={() => change(false)}>{t("tokens.close")}</Button></div>
            </div>
          )}
        </Show>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** The workspace's API tokens, for its admins (docs/model.md, API tokens). */
export function Tokens(): JSX.Element {
  const place = usePlace();
  // The standing asked for is in the address, so a reload or a shared link comes back to it.
  const [address, setAddress] = useSearchParams<{ tokens?: string }>();
  const [only, setOnly] = createSignal<"live" | "ended" | undefined>(address.tokens === "live" || address.tokens === "ended" ? address.tokens : undefined);
  createEffect(on(only, (now) => setAddress({ tokens: now }, { replace: true, scroll: false }), { defer: true }));
  const feed = createPaged("tokens.list", () => ({ workspaceId: place.id(), ...(only() ? { standing: only() as "live" } : {}) }), { head: 25, page: 50 });
  const listed = (): ApiToken[] => feed.pages().flatMap((page) => page.tokens);
  const [adding, setAdding] = createSignal(false);
  const revoke = useAction((tokenId: string) => command("token.revoke", { workspaceId: place.id(), tokenId }));
  const columns: Column<ApiToken>[] = [
    { id: "name", header: t("field.name"), phone: "title", sort: (token) => token.name, cell: (token) => <span class="flex min-w-0 flex-col"><span class="truncate font-medium text-ink">{token.name}</span><Show when={token.createdByName}>{(by) => <span class="truncate text-ink-2">{t("tokens.by", { name: by() })}</span>}</Show></span> },
    { id: "role", header: t("people.role"), sort: (token) => token.role, cell: (token) => t(`role.${token.role}`) },
    { id: "standing", header: t("tokens.state"), sort: (token) => token.expiresAt, cell: (token) => standing(token) },
    { id: "actions", header: t("table.actions"), phone: "actions", align: "end", cell: (token) => <Show when={holds(token)}><ConfirmButton size="sm" label={t("tokens.revoke")} confirm={t("tokens.revoke.confirm", { name: token.name })} busy={revoke.busy()} onConfirm={() => void revoke.run(token.id)} /></Show> },
  ];
  return (
    <Section title={t("tokens.title")} description={t("tokens.aside")} headingLevel={2} actions={<Button variant="outline" size="md" iconLeft="lucide-plus" onClick={() => setAdding(true)}>{t("tokens.new")}</Button>}>
      <Ready shape="table" data={feed.kept()} error={feed.error()} retry={feed.refetch}>
        {(loaded) => (
          <div class="flex flex-col gap-3">
            <Show when={loaded().counts.live + loaded().counts.ended > 0} fallback={<Empty bordered icon="lucide-plug" title={t("tokens.none")} description={t("tokens.none.text")} />}>
              <Show when={loaded().counts.ended > 0 || only() !== undefined}>
                <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("tokens.state")}>
                  <button type="button" class="chip" aria-pressed={only() === undefined} onClick={() => setOnly(undefined)}>{t("inbox.filter.all")}<span class="tabular text-ink-3">{loaded().counts.live + loaded().counts.ended}</span></button>
                  <button type="button" class="chip" aria-pressed={only() === "live"} onClick={() => setOnly("live")}>{t("tokens.filter.live")}<span class="tabular text-ink-3">{loaded().counts.live}</span></button>
                  <button type="button" class="chip" aria-pressed={only() === "ended"} onClick={() => setOnly("ended")}>{t("tokens.filter.ended")}<span class="tabular text-ink-3">{loaded().counts.ended}</span></button>
                </div>
              </Show>
              <Show when={listed().length > 0} fallback={<NoMatch title={t("tokens.noMatch")} onClear={() => setOnly(undefined)} />}>
                <div classList={{ "opacity-60": feed.stale() }} aria-busy={feed.stale()}>
                  <Table label={t("tokens.title")} rows={listed()} by={(token) => token.id} columns={columns} partial={loaded().total > listed().length} {...(loaded().total <= listed().length ? { count: tn("table.tokens", loaded().total) } : {})} />
                  <More feed={feed} shown={listed().length} total={loaded().total} />
                </div>
              </Show>
            </Show>
            <Failure error={revoke.error()} />
          </div>
        )}
      </Ready>
      <NewToken open={adding()} onOpenChange={setAdding} />
    </Section>
  );
}
