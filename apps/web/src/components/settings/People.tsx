import { createSignal, For, Show, type JSX } from "solid-js";
import { Badge, Button, TextInput } from "@talelk/newui-atoms";
import { Alert, Dialog, Select, toast } from "@talelk/newui-molecules";
import { Section } from "@talelk/newui-organisms";
import type { Member, Role, SecretName } from "@brain/contracts";
import { command, useAction, useQuery } from "../../data/api";
import { createPaged } from "../../data/paged";
import { usePlace, useSession } from "../../data/session";
import { t, tn } from "../../i18n";
import { ago } from "../../lib/format";
import { ROLES } from "../../lib/model";
import { ConfirmButton } from "../bits";
import { Failure, Ready, Empty, NoMatch } from "../ui/states";
import { More } from "../ui/More";
import { createSearch, SearchBox } from "../ui/SearchBox";
import { Table, type Column } from "../ui/Table";
import { Tokens } from "../Tokens";
import { GroupAccess, ShareDialog } from "../Share";

/** The first page of a table is short, and a page more is this long. */
const HEAD = 25, PAGE = 50;
const roleOptions = (): { label: string; value: string; description: string }[] => ROLES.map((role) => ({ label: t(`role.${role}`), value: role, description: t(`role.${role}.help`) }));

/** A role changed or a person removed, from the row that names them. */
function MemberActions(props: { member: Member }): JSX.Element {
  const place = usePlace();
  const session = useSession();
  const remove = useAction(() => command("member.remove", { workspaceId: place.id(), userId: props.member.userId }));
  return (
    <span class="flex items-center justify-end gap-2">
      <Show when={props.member.userId !== session.user().id}><ConfirmButton label={t("people.remove")} confirm={t("people.remove.confirm", { name: props.member.name })} busy={remove.busy()} onConfirm={() => void remove.run()} /></Show>
      <Failure error={remove.error()} />
    </span>
  );
}

function RoleSelect(props: { member: Member }): JSX.Element {
  const place = usePlace();
  const session = useSession();
  const change = useAction((role: Role) => command("member.set", { workspaceId: place.id(), email: props.member.email, role }));
  return (
    <div class="w-36"><Select size="md" aria-label={t("people.role.of", { name: props.member.name })} options={roleOptions()} value={props.member.role} disabled={props.member.userId === session.user().id || change.busy()} onValueChange={(role) => { if (role && role !== props.member.role) void change.run(role as Role); }} /></div>
  );
}

function Secrets(): JSX.Element {
  const place = usePlace();
  const search = createSearch("secrets");
  const feed = createPaged("secrets.list", () => ({ workspaceId: place.id(), ...(search.words() ? { search: search.words() } : {}) }), { head: HEAD, page: PAGE });
  const names = (): SecretName[] => feed.pages().flatMap((page) => page.secrets);
  const [open, setOpen] = createSignal(false);
  const [name, setName] = createSignal("");
  const [value, setValue] = createSignal("");
  const set = useAction(async () => { await command("secret.set", { workspaceId: place.id(), name: name().trim(), value: value() }); toast.success({ title: t("secrets.saved", { name: name().trim() }) }); setName(""); setValue(""); setOpen(false); });
  const remove = useAction((secret: string) => command("secret.delete", { workspaceId: place.id(), name: secret }));
  /** Whether `github`, the usual name, is set: asked by its name, since the list holds a page of the names. */
  const github = useQuery("secrets.list", () => (open() ? { workspaceId: place.id(), names: ["github"], limit: 1 } : undefined));
  /** Names worth setting: the ones the files refer to and the secrets lack, then the usual `github`. */
  const suggestions = (): string[] => [...new Set([...(feed.kept()?.missing ?? []), ...(github.data()?.secrets.length === 0 ? ["github"] : [])])];
  const edit = (secret: string): void => { setName(secret); setOpen(true); };
  const columns: Column<SecretName>[] = [
    { id: "name", header: t("field.name"), phone: "title", sort: (secret) => secret.name, cell: (secret) => <code class="t-code code-ltr block truncate font-medium text-ink">{secret.name}</code> },
    { id: "updated", header: t("secrets.updated.col"), phone: "wide", sort: (secret) => secret.updatedAt, cell: (secret) => t("secrets.updated", { when: ago(secret.updatedAt) }) },
    { id: "actions", header: t("table.actions"), phone: "actions", align: "end", cell: (secret) => <span class="flex items-center justify-end gap-1"><Button variant="ghost" size="sm" onClick={() => edit(secret.name)}>{t("secrets.replace")}</Button><ConfirmButton size="sm" label={t("action.delete")} confirm={t("secrets.delete.confirm", { name: secret.name })} busy={remove.busy()} onConfirm={() => void remove.run(secret.name)} /></span> },
  ];
  return (
    <Section title={t("secrets.title")} description={t("secrets.aside")} headingLevel={2} actions={<Button variant="outline" size="md" iconLeft="lucide-plus" onClick={() => { setName(""); setOpen(true); }}>{t("secrets.set")}</Button>}>
      <Ready shape="table" data={feed.kept()} error={feed.error()} retry={feed.refetch}>
        {(loaded) => (
          <div class="flex flex-col gap-3">
            <Show when={loaded().missing.length > 0}>
              <Alert theme="blue" icon="lucide-key-round" title={t("secrets.missing")} description={t("secrets.missing.text")}>
                <div class="mt-2 flex flex-wrap gap-2"><For each={loaded().missing}>{(missing) => <Button variant="outline" size="sm" onClick={() => edit(missing)}><code class="t-code code-ltr">{missing}</code></Button>}</For></div>
              </Alert>
            </Show>
            <Show when={loaded().total > 0 || search.words() !== ""} fallback={<Empty bordered icon="lucide-key-round" title={t("secrets.none")} description={t("secrets.none.text")} />}>
              <Show when={loaded().total > HEAD || search.words() !== ""}><SearchBox search={search} label={t("secrets.search")} class="max-w-sm" /></Show>
              <Show when={names().length > 0} fallback={<NoMatch title={t("secrets.noMatch")} description={t("secrets.noMatch.text")} count={1} onClear={search.clear} />}>
                <div classList={{ "opacity-60": feed.stale() }} aria-busy={feed.stale()}>
                  <Table label={t("secrets.title")} rows={names()} by={(secret) => secret.name} columns={columns} partial={loaded().total > names().length} {...(loaded().total <= names().length ? { count: tn("table.secrets", loaded().total) } : {})} />
                  <More feed={feed} shown={names().length} total={loaded().total} />
                </div>
              </Show>
            </Show>
            <Failure error={remove.error()} />
          </div>
        )}
      </Ready>
      <Dialog.Root open={open()} onOpenChange={setOpen}>
        <Dialog.Content size="md">
          <Dialog.Header><Dialog.Title>{t("secrets.set")}</Dialog.Title><Dialog.Description>{t("secrets.set.text")}</Dialog.Description></Dialog.Header>
          <form class="mt-4 flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void set.run(); }}>
            <TextInput size="md" class="t-code" label={t("field.name")} placeholder="github" value={name()} onInput={(event) => setName(event.currentTarget.value)} required />
            <Show when={suggestions().length > 0 && name() === ""}>
              <p class="-mt-2 flex flex-wrap items-center gap-2 t-text text-ink-2">{t("secrets.suggest")} <For each={suggestions()}>{(suggested) => <button type="button" class="link t-code code-ltr" onClick={() => setName(suggested)}>{suggested}</button>}</For></p>
            </Show>
            <TextInput size="md" type="password" autocomplete="off" label={t("secrets.value")} value={value()} onInput={(event) => setValue(event.currentTarget.value)} required />
            <Failure error={set.error()} />
            <div class="flex justify-end gap-2"><Button variant="ghost" size="md" onClick={() => setOpen(false)}>{t("action.cancel")}</Button><Button type="submit" variant="solid" theme="blue" size="md" loading={set.busy()}>{t("secrets.set.submit")}</Button></div>
          </form>
        </Dialog.Content>
      </Dialog.Root>
    </Section>
  );
}

/** People, secrets and API tokens: who may do what in this workspace, the secrets its files refer to (names only), and what other systems sign in with. */
export function People(): JSX.Element {
  const place = usePlace();
  const [adding, setAdding] = createSignal(false);
  const search = createSearch("people");
  const feed = createPaged("members.list", () => (place.can("admin") ? { workspaceId: place.id(), ...(search.words() ? { search: search.words() } : {}) } : undefined), { head: HEAD, page: PAGE });
  const people = (): Member[] => feed.pages().flatMap((page) => page.members);
  const columns: Column<Member>[] = [
    { id: "person", header: t("people.col.person"), phone: "title", sort: (member) => member.name, cell: (member) => <span class="flex min-w-0 flex-col"><span class="truncate font-medium text-ink">{member.name}<Show when={!member.active}> <Badge theme="gray" size="sm" label={t("users.status.deactivated")} /></Show></span><span class="truncate text-ink-2">{member.email}</span></span> },
    { id: "role", header: t("people.role"), phone: "wide", sort: (member) => ROLES.indexOf(member.role), cell: (member) => <RoleSelect member={member} /> },
    { id: "actions", header: t("table.actions"), phone: "actions", align: "end", cell: (member) => <MemberActions member={member} /> },
  ];
  return (
    <>
      <p class="mb-4 t-text text-ink-2">{t("people.text", { name: place.summary().name })}</p>
      <Show when={place.can("admin")} fallback={<Empty bordered icon="lucide-lock" title={t("people.adminOnly")} description={t("people.adminOnly.text", { role: t(`role.${place.summary().role}`) })} />}>
        <div class="flex flex-col gap-8">
          <Section title={t("people.members")} headingLevel={2} actions={<Button variant="outline" size="md" iconLeft="lucide-user-plus" onClick={() => setAdding(true)}>{t("people.add")}</Button>}>
            <Ready shape="table" data={feed.kept()} error={feed.error()} retry={feed.refetch}>
              {(loaded) => (
                <div class="flex flex-col gap-3">
                  <Show when={loaded().total > HEAD || search.words() !== ""}><SearchBox search={search} label={t("people.search")} class="max-w-sm" /></Show>
                  <Show when={people().length > 0} fallback={<NoMatch title={t("people.noMatch")} description={t("people.noMatch.text")} count={1} onClear={search.clear} />}>
                    <div classList={{ "opacity-60": feed.stale() }} aria-busy={feed.stale()}>
                      <Table label={t("people.members")} rows={people()} by={(member) => member.userId} columns={columns} partial={loaded().total > people().length} {...(loaded().total <= people().length ? { count: tn("table.members", loaded().total) } : {})} />
                      <More feed={feed} shown={people().length} total={loaded().total} />
                    </div>
                  </Show>
                </div>
              )}
            </Ready>
          </Section>
          <GroupAccess groups={feed.kept()?.groups ?? []} />
          <Secrets />
          <Show when={!place.summary().platform}><Tokens /></Show>
        </div>
        <ShareDialog open={adding()} onOpenChange={setAdding} />
      </Show>
    </>
  );
}
