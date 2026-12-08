import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, type JSX } from "solid-js";
import { useSearchParams } from "@solidjs/router";
import { Avatar, Badge, Button } from "@talelk/newui-atoms";
import { toast } from "@talelk/newui-molecules";
import { FilterBar, Section, StatGrid } from "@talelk/newui-organisms";
import type { GroupRow, UserRow, UserState } from "@brain/contracts";
import { command, useAction, useQuery } from "../data/api";
import { useSession } from "../data/session";
import { t, tn } from "../i18n";
import { day } from "../lib/format";
import { Ago } from "../components/ui/Ago";
import { ConfirmButton } from "../components/bits";
import { Failure, Ready, Empty, NoMatch } from "../components/ui/states";
import { Icon } from "../components/ui/Icon";
import { Page } from "../components/ui/Page";
import { Tabs } from "../components/ui/Tabs";
import { hrefOf } from "../lib/destinations";
import { Table, type Column } from "../components/ui/Table";
import { GroupDialog, InstanceRole, InviteDialog, StatusBadge, UserDrawer } from "../components/UserAdmin";

const STATES: readonly UserState[] = ["active", "invited", "deactivated"];
const PAGE = 25;
/** The groups drawn before the person asks for more. */
const GROUPS_SHOWN = 12;

/** What an invitation not yet used lets an admin do: make a new link (the earlier one stops working), or revoke it. */
function InvitedActions(props: { user: UserRow; onResend: () => void }): JSX.Element {
  const revoke = useAction(async () => { await command("invitation.revoke", { invitationId: props.user.invitationId ?? "" }); toast.success({ title: t("users.revoked", { email: props.user.email }) }); });
  return (
    <span class="flex flex-wrap items-center gap-1">
      <Button variant="ghost" size="sm" iconLeft="lucide-send" onClick={props.onResend}>{t("users.action.resend")}</Button>
      <ConfirmButton icon="lucide-ban" label={t("users.action.revoke")} confirm={t("users.revoke.confirm", { email: props.user.email })} busy={revoke.busy()} onConfirm={() => void revoke.run()} />
      <Failure error={revoke.error()} />
    </span>
  );
}

function Groups(props: { groups: readonly GroupRow[]; onEdit: (group: GroupRow | undefined) => void }): JSX.Element {
  const remove = useAction((groupId: string) => command("group.delete", { groupId }));
  const [drawn, setDrawn] = createSignal(GROUPS_SHOWN);
  return (
    <Section title={t("users.tab.groups")} description={t("groups.text")} headingLevel={2} actions={<Button variant="outline" size="md" iconLeft="lucide-plus" onClick={() => props.onEdit(undefined)}>{t("groups.new")}</Button>}>
      <Failure error={remove.error()} class="mb-3" />
      <Show when={props.groups.length > 0} fallback={<Empty bordered icon="lucide-users" title={t("groups.none")} description={t("groups.none.text")} action={<Button variant="solid" theme="blue" onClick={() => props.onEdit(undefined)}>{t("groups.new")}</Button>} />}>
        <ul class="grid gap-3 lg:grid-cols-2">
          <For each={props.groups.slice(0, drawn())}>
            {(group) => (
              <li class="flex flex-col gap-3 rounded-card border border-rule bg-paper p-4">
                <div class="flex items-start gap-2">
                  <span class="grid size-9 shrink-0 place-items-center rounded-card bg-wash text-accent-text"><Icon name="lucide-users" /></span>
                  <div class="min-w-0 flex-1"><h3 class="truncate t-head text-ink">{group.name}</h3><p class="t-text text-ink-2">{tn("groups.people", group.people)}</p></div>
                  <Button variant="ghost" size="sm" onClick={() => props.onEdit(group)}>{t("groups.edit.action")}</Button>
                  <ConfirmButton label={t("action.delete")} confirm={t("groups.delete.confirm", { name: group.name })} busy={remove.busy()} onConfirm={() => void remove.run(group.id)} />
                </div>
                <p class="line-clamp-2 t-text text-ink-2">{group.members.map((member) => member.name).join(", ") || t("share.groups.empty")}{group.people > group.members.length ? ` ${t("share.groups.more", { n: group.people - group.members.length })}` : ""}</p>
                <p class="flex flex-wrap gap-1.5">
                  <For each={group.grants} fallback={<span class="t-meta text-ink-3">{t("groups.grants.none")}</span>}>{(grant) => <Badge theme={grant.role === "admin" ? "blue" : grant.role === "member" ? "blue" : "gray"} size="md" label={`${grant.name} · ${t(`role.${grant.role}`)}`} />}</For>
                </p>
              </li>
            )}
          </For>
        </ul>
        <Show when={props.groups.length > drawn()}>
          <div class="mt-3 flex flex-wrap items-center justify-between gap-2"><p class="t-meta text-ink-3" role="status">{t("memory.found", { n: drawn(), total: props.groups.length })}</p><Button variant="outline" size="md" data-more onClick={() => setDrawn(drawn() + GROUPS_SHOWN)}>{t("files.more")}</Button></div>
        </Show>
      </Show>
    </Section>
  );
}

/** Instance admins: everyone who can sign in to this Brain, invitations, groups, and one person's detail with their access, sessions and sign-ins. */
export default function UsersScreen(): JSX.Element {
  const session = useSession();
  // The address says what is asked (the words, the status, the role and the page), so that a reload or a shared link comes back to it.
  const [address, setAddress] = useSearchParams<{ tab?: string; q?: string; status?: string; role?: string; page?: string }>();
  const [tab, setTab] = createSignal(address.tab === "groups" ? "groups" : "people");
  const [search, setSearch] = createSignal(address.q ?? "");
  const [asked, setAsked] = createSignal((address.q ?? "").trim());
  const [status, setStatus] = createSignal<UserState | "">(STATES.find((state) => state === address.status) ?? "");
  const [role, setRole] = createSignal<"" | "admin" | "member">(address.role === "admin" || address.role === "member" ? address.role : "");
  const [page, setPage] = createSignal(Math.max(0, (Number(address.page) || 1) - 1));
  // The server finds the people: the search waits for a pause in typing, and any change of what is asked starts at the first page.
  createEffect(on(search, (text) => { const wait = setTimeout(() => setAsked(text.trim()), 250); onCleanup(() => clearTimeout(wait)); }));
  createEffect(on([asked, status, role], () => setPage(0), { defer: true }));
  createEffect(on([tab, asked, status, role, page], () => setAddress({ tab: tab() === "groups" ? "groups" : undefined, q: asked() || undefined, status: status() || undefined, role: role() || undefined, page: page() > 0 ? String(page() + 1) : undefined }, { replace: true, scroll: false }), { defer: true }));
  const list = useQuery("users.list", () => (session.user().instanceAdmin ? { ...(asked() ? { search: asked() } : {}), ...(status() ? { status: status() as UserState } : {}), ...(role() ? { role: role() as "admin" | "member" } : {}), page: page(), pageSize: PAGE } : undefined));
  // While another page is on its way the last one stays, so the search box keeps its place.
  const kept = createMemo<ReturnType<typeof list.data>>((last) => list.data() ?? last, undefined);
  // An address from before people were removed can name a page past the last: the page shown is the last.
  createEffect(() => { const answer = list.data(); if (answer && page() > 0 && page() * PAGE >= answer.total) setPage(Math.max(0, Math.ceil(answer.total / PAGE) - 1)); });
  const [inviting, setInviting] = createSignal(false);
  const [prefill, setPrefill] = createSignal<{ email: string; grants: NonNullable<UserRow["grants"]> }>();
  const [open, setOpen] = createSignal<string>();
  const [editing, setEditing] = createSignal<{ group?: GroupRow }>();
  const invite = (user?: UserRow): void => { setPrefill(user?.grants ? { email: user.email, grants: user.grants } : undefined); setInviting(true); };
  const clear = (): void => { setSearch(""); setStatus(""); setRole(""); };
  const columns: Column<UserRow>[] = [
    { id: "person", header: t("users.col.person"), phone: "title", sort: (user) => user.name || user.email, cell: (user) => (
      <button type="button" class="flex min-h-9 w-full min-w-0 items-center gap-3 text-start focus-visible:focus-ring" disabled={user.status === "invited"} onClick={() => setOpen(user.id)}>
        <Avatar size="md" theme="gray" label={user.name || user.email} />
        <span class="flex min-w-0 flex-col"><span class="truncate font-medium text-ink">{user.name || user.email}</span><Show when={user.name}><span class="truncate text-ink-2">{user.email}</span></Show></span>
      </button>
    ) },
    { id: "status", header: t("users.col.status"), phone: "wide", sort: (user) => user.status, cell: (user) => (
      <span class="flex flex-col items-start gap-0.5">
        <StatusBadge status={user.status} />
        <Show when={user.status === "invited"}>
          <span class="t-text text-ink-2">{(user.expiresAt ?? 0) < Date.now() ? t("users.invite.expired") : t("users.invite.expires", { when: day(user.expiresAt ?? 0) })}</span>
          <Show when={user.mail}>{(mail) => <span class={`t-meta ${mail() === "failed" ? "text-bad" : "text-ink-2"}`}>{t(`users.mail.${mail()}`)}</span>}</Show>
          <InvitedActions user={user} onResend={() => invite(user)} />
        </Show>
      </span>
    ) },
    { id: "role", header: t("users.col.role"), sort: (user) => (user.instanceAdmin ? 0 : 1), cell: (user) => <InstanceRole admin={user.instanceAdmin} /> },
    { id: "groups", header: t("users.col.groups"), cell: (user) => <span class="flex flex-wrap gap-1"><For each={user.groups} fallback={<span class="text-ink-3">—</span>}>{(group) => <Badge theme="gray" size="sm" label={group.name} />}</For></span> },
    { id: "workspaces", header: t("users.col.workspaces"), align: "end", sort: (user) => user.workspaces, cell: (user) => <span class="tabular">{user.workspaces}</span> },
    { id: "last", header: t("users.col.lastSignIn"), sort: (user) => user.lastSignInAt ?? 0, cell: (user) => (user.lastSignInAt ? <Ago at={user.lastSignInAt} /> : t("users.never")) },
    { id: "created", header: t("users.col.created"), phone: "hidden", sort: (user) => user.createdAt, cell: (user) => <span class="whitespace-nowrap">{day(user.createdAt)}</span> },
  ];

  return (
    <Page title={t("users.title")} description={t("users.text")} back={{ href: hrefOf("settings"), label: t("nav.settings") }}
      actions={session.user().instanceAdmin ? <Button variant="solid" theme="blue" size="md" iconLeft="lucide-user-plus" onClick={() => invite()}>{t("users.invite")}</Button> : undefined}>
      <Show when={session.user().instanceAdmin} fallback={<Empty bordered icon="lucide-lock" title={t("users.adminOnly")} description={t("users.adminOnly.text")} />}>
        <Ready shape="table" data={kept()} error={list.error()} retry={list.refetch}>
          {(loaded) => {
            const count = (state: UserState): number => loaded().counts[state];
            const pages = (): number => Math.max(1, Math.ceil(loaded().total / PAGE));
            return (
              <div class="flex flex-col gap-6">
                <StatGrid columns={4} stats={[
                  { label: t("users.status.active"), icon: "lucide-user-check", value: count("active"), hint: t("users.stat.active") },
                  { label: t("users.status.invited"), icon: "lucide-mail", value: count("invited"), hint: t("users.stat.invited") },
                  { label: t("users.status.deactivated"), icon: "lucide-user-x", value: count("deactivated"), hint: t("users.stat.deactivated") },
                  { label: t("users.stat.admins.label"), icon: "lucide-shield-check", value: loaded().counts.admins, hint: t("users.stat.admins") },
                ]} class="max-md:grid-cols-2" />
                <Tabs id="users" label={t("users.title")} value={tab()} onChange={setTab} panelClass="pt-5"
                  items={[{ value: "people", label: t("users.tab.people") }, { value: "groups", label: <>{t("users.tab.groups")} <span class="text-ink-3 tabular">{loaded().groups.length}</span></> }]}>
                  <Show when={tab() === "groups"} fallback={<div class="flex flex-col gap-3">
                    <FilterBar surface="bare" query={{ value: search(), placeholder: t("users.search"), onInput: setSearch, width: "20rem" }}
                      selects={[
                        { label: t("users.col.status"), width: "11rem", value: status(), options: [{ label: t("users.filter.all"), value: "" }, ...STATES.map((value) => ({ label: t(`users.status.${value}`), value }))], onValueChange: (value) => setStatus((value ?? "") as UserState | "") },
                        { label: t("users.col.role"), width: "12rem", value: role(), options: [{ label: t("users.filter.all"), value: "" }, { label: t("users.irole.admin"), value: "admin" }, { label: t("users.irole.member"), value: "member" }], onValueChange: (value) => setRole((value ?? "") as "" | "admin" | "member") },
                      ]}
                      chips={[...(status() ? [{ label: `${t("users.col.status")}: ${t(`users.status.${status() as UserState}`)}`, onRemove: () => setStatus("") }] : []), ...(role() ? [{ label: `${t("users.col.role")}: ${t(role() === "admin" ? "users.irole.admin" : "users.irole.member")}`, onRemove: () => setRole("") }] : [])]}
                      onClearAll={clear} />
                    <Show when={loaded().users.length > 0} fallback={<NoMatch title={t("users.none.match")} description={t("users.none.match.text")} count={(search() ? 1 : 0) + (status() ? 1 : 0) + (role() ? 1 : 0)} onClear={clear} />}>
                      <Table label={t("users.title")} rows={loaded().users} by={(user) => user.invitationId ?? user.id} columns={columns} count={tn("table.users", loaded().total)} />
                    </Show>
                    <Show when={pages() > 1}>
                      <nav class="flex items-center justify-end gap-2" aria-label={t("users.page.label")}>
                        <Button variant="outline" size="sm" iconLeft="lucide-chevron-left" disabled={page() === 0} onClick={() => setPage(page() - 1)}>{t("users.page.prev")}</Button>
                        <span class="t-meta tabular text-ink-2" role="status">{t("users.page.of", { page: page() + 1, pages: pages() })}</span>
                        <Button variant="outline" size="sm" iconRight="lucide-chevron-right" disabled={page() + 1 >= pages()} onClick={() => setPage(page() + 1)}>{t("users.page.next")}</Button>
                      </nav>
                    </Show>
                  </div>}>
                    <Groups groups={loaded().groups} onEdit={(group) => setEditing({ ...(group ? { group } : {}) })} />
                  </Show>
                </Tabs>
                <InviteDialog open={inviting()} onOpenChange={setInviting} groups={loaded().groups} workspaces={loaded().workspaces} prefill={prefill()} />
                <GroupDialog open={editing() !== undefined} onOpenChange={(next) => { if (!next) setEditing(undefined); }} group={editing()?.group} workspaces={loaded().workspaces} />
              </div>
            );
          }}
        </Ready>
        <UserDrawer userId={open()} onClose={() => setOpen(undefined)} />
      </Show>
    </Page>
  );
}
