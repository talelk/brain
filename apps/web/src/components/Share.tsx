import { createEffect, createSignal, For, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { generatedPassword, nameFromEmail } from "../lib/people";
import { Badge, Button, TextInput } from "@talelk/newui-atoms";
import { Dialog, Select, toast } from "@talelk/newui-molecules";
import type { Member, MemberGroup, Role } from "@brain/contracts";
import { command, query, useAction } from "../data/api";
import { usePlace, useSession } from "../data/session";
import { t } from "../i18n";
import { brainOf, brainToml, paths } from "../lib/files";
import { ROLES } from "../lib/model";
import { ConfirmButton } from "./bits";
import { Failure, Ready, NoMatch } from "./ui/states";
import { More } from "./ui/More";
import { createSearch, SearchBox } from "./ui/SearchBox";
import { createPaged } from "../data/paged";
import { PlatformBadge, VisibilityBadge } from "./ui/Badges";
import { Icon } from "./ui/Icon";
import { Choice } from "./fields";

const roleOptions = (): { label: string; value: string; description: string }[] => ROLES.map((role) => ({ label: t(`role.${role}`), value: role, description: t(`role.${role}.help`) }));

/** The groups drawn before the person asks for more. */
const GROUPS_SHOWN = 8;

/** The groups that have a role in this workspace, and the people who have it through them. An instance admin changes groups on the Users screen. */
export function GroupAccess(props: { groups: readonly MemberGroup[] }): JSX.Element {
  const session = useSession();
  const [drawn, setDrawn] = createSignal(GROUPS_SHOWN);
  return (
    <Show when={props.groups.length > 0}>
      <section aria-label={t("share.groups")}>
        <div class="flex flex-wrap items-baseline justify-between gap-2"><h3 class="t-head text-ink">{t("share.groups")}</h3><Show when={session.user().instanceAdmin}><A href="/users" class="link t-text">{t("share.groups.manage")}</A></Show></div>
        <p class="t-text text-ink-2">{t("share.groups.text")}</p>
        <ul class="mt-1 divide-y divide-(--rule)">
          <For each={props.groups.slice(0, drawn())}>
            {(group) => (
              <li class="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
                <Icon name="lucide-users" class="size-4 text-ink-3" />
                <span class="min-w-0 flex-1 basis-48"><span class="block truncate t-text font-medium text-ink">{group.name}</span><span class="block truncate t-text text-ink-2">{group.members.map((member) => member.name).join(", ") || t("share.groups.empty")}{group.people > group.members.length ? ` ${t("share.groups.more", { n: group.people - group.members.length })}` : ""}</span></span>
                <Badge theme={group.role === "admin" ? "blue" : group.role === "member" ? "blue" : "gray"} size="md" label={t(`role.${group.role}`)} />
              </li>
            )}
          </For>
        </ul>
        <Show when={props.groups.length > drawn()}>
          <div class="mt-2 flex flex-wrap items-center justify-between gap-2"><p class="t-meta text-ink-3" role="status">{t("memory.found", { n: drawn(), total: props.groups.length })}</p><Button variant="outline" size="sm" data-more onClick={() => setDrawn(drawn() + GROUPS_SHOWN)}>{t("files.more")}</Button></div>
        </Show>
      </section>
    </Show>
  );
}

function PersonRow(props: { member: Member }): JSX.Element {
  const place = usePlace();
  const session = useSession();
  const me = (): boolean => props.member.userId === session.user().id;
  const change = useAction((role: Role) => command("member.set", { workspaceId: place.id(), email: props.member.email, role }));
  const remove = useAction(() => command("member.remove", { workspaceId: place.id(), userId: props.member.userId }));
  return (
    <li class="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
      <span class="min-w-0 flex-1 basis-48"><span class="block truncate t-text font-medium text-ink">{props.member.name}{me() ? ` (${t("share.you")})` : ""}<Show when={!props.member.active}> <Badge theme="gray" size="sm" label={t("users.status.deactivated")} /></Show></span><span class="block truncate t-text text-ink-2">{props.member.email}</span></span>
      <div class="w-36"><Select size="md" aria-label={t("people.role.of", { name: props.member.name })} options={roleOptions()} value={props.member.role} disabled={me() || change.busy()} onValueChange={(role) => { if (role && role !== props.member.role) void change.run(role as Role); }} /></div>
      <Show when={!me()}><ConfirmButton label={t("people.remove")} confirm={t("people.remove.confirm", { name: props.member.name })} busy={remove.busy()} onConfirm={() => void remove.run()} /></Show>
      <Failure error={change.error() ?? remove.error()} class="basis-full" />
    </li>
  );
}

/** Who can see and work in this workspace: the people with a role, adding by email, and whether everyone in this Brain may read it. An admin's dialog. */
export function ShareDialog(props: { open: boolean; onOpenChange: (open: boolean) => void }): JSX.Element {
  const place = usePlace();
  const search = createSearch();
  const feed = createPaged("members.list", () => (props.open && place.can("admin") ? { workspaceId: place.id(), ...(search.words() ? { search: search.words() } : {}) } : undefined), { head: 25, page: 50 });
  const people = (): Member[] => feed.pages().flatMap((page) => page.members);
  const [email, setEmail] = createSignal("");
  const [name, setName] = createSignal("");
  const [password, setPassword] = createSignal("");
  const [role, setRole] = createSignal<Role>("member");
  const add = useAction(async () => {
    const result = await command("member.set", { workspaceId: place.id(), email: email(), role: role(), ...(name().trim() ? { name: name() } : {}), ...(password() ? { password: password() } : {}) });
    toast.success({ title: result.created ? t("people.add.created", { email: email() }) : t("people.add.added", { email: email() }) });
    setEmail(""); setName(""); setPassword("");
  });
  // A person without an account needs a name and a first password: the refusal says so, and only then are they asked for.
  const [generated, setGenerated] = createSignal(false);
  const newAccount = (): boolean => (add.error()?.problems ?? []).some((problem) => problem.path === "name" || problem.path === "password") || name() !== "" || password() !== "";
  // The refusal that asks for a name is answered with one made from the address, which the person can change.
  createEffect(() => { if ((add.error()?.problems ?? []).some((problem) => problem.path === "name") && name() === "") setName(nameFromEmail(email())); });
  const visibility = useAction(async (next: "private" | "public") => {
    // Read as it is now, so that the file is written from the latest of it.
    const workspace = await query("workspace.get", { workspaceId: place.id(), view: "brief" });
    await command("file.write", { workspaceId: place.id(), files: [{ path: paths.brain, content: brainToml({ ...brainOf(workspace.snapshot), visibility: next }) }], message: `Make the workspace ${next}` });
  });
  return (
    <Dialog.Root open={props.open} onOpenChange={props.onOpenChange}>
      <Dialog.Content size="lg">
        <Dialog.Header><Dialog.Title>{t("share.title", { name: place.summary().name })}</Dialog.Title><Dialog.Description>{t("share.text")}</Dialog.Description></Dialog.Header>
        <div class="mt-4 flex flex-col gap-6">
          <section aria-label={t("visibility.title")}>
            <Choice label={t("visibility.title")} value={place.summary().visibility} onChange={(next) => { if (next !== place.summary().visibility) void visibility.run(next); }}
              options={[{ value: "private", label: t("visibility.private"), help: t("visibility.private.help") }, { value: "public", label: t("visibility.public"), help: t("visibility.public.help") }]} />
            <Failure error={visibility.error()} class="mt-2" />
          </section>
          <section aria-label={t("share.people")}>
            <h3 class="t-head text-ink">{t("share.people")}</h3>
            <Ready data={feed.kept()} error={feed.error()} retry={feed.refetch}>
              {(loaded) => (<>
                <Show when={loaded().total > 25 || search.words() !== ""}><SearchBox search={search} label={t("people.search")} class="mt-2 max-w-sm" /></Show>
                <Show when={people().length > 0} fallback={<NoMatch title={t("people.noMatch")} description={t("people.noMatch.text")} count={1} onClear={search.clear} />}>
                  <ul class="mt-1 divide-y divide-(--rule)" classList={{ "opacity-60": feed.stale() }}><For each={people()}>{(member) => <PersonRow member={member} />}</For></ul>
                  <More feed={feed} shown={people().length} total={loaded().total} />
                </Show>
              </>)}
            </Ready>
          </section>
          <GroupAccess groups={feed.kept()?.groups ?? []} />
          <form class="flex flex-col gap-3 border-t border-rule pt-5" onSubmit={(event) => { event.preventDefault(); void add.run(); }}>
            <h3 class="t-head text-ink">{t("people.add")}</h3>
            <div class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
              <TextInput size="md" type="email" label={t("signin.email")} value={email()} onInput={(event) => setEmail(event.currentTarget.value)} required />
              <Select size="md" label={t("people.role")} options={roleOptions()} value={role()} onValueChange={(value) => { if (value) setRole(value as Role); }} />
            </div>
            <Show when={newAccount()}>
              <p class="t-text text-ink-2">{t("share.newAccount")}</p>
              <div class="grid gap-3 sm:grid-cols-2">
                <TextInput size="md" label={t("people.add.name")} value={name()} onInput={(event) => setName(event.currentTarget.value)} maxlength={100} required />
                <div>
                  <TextInput size="md" type={generated() ? "text" : "password"} class={generated() ? "t-code" : ""} label={t("people.add.password")} description={t("setup.password.help")} autocomplete="new-password" minlength={12} maxlength={128} value={password()} onInput={(event) => { setGenerated(false); setPassword(event.currentTarget.value); }} required />
                  <button type="button" class="link mt-1 t-text" onClick={() => { setPassword(generatedPassword()); setGenerated(true); }}>{t("people.add.generate")}</button>
                </div>
              </div>
            </Show>
            <Failure error={add.error()} />
            <div><Button type="submit" variant="solid" theme="blue" size="md" loading={add.busy()}>{t("people.add.submit")}</Button></div>
          </form>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** What is true of the open workspace at a glance, for the top of its page: private or public, whether the person only reads it because it is public, and Share for an admin. */
export function WorkspaceActions(): JSX.Element {
  const place = usePlace();
  const [sharing, setSharing] = createSignal(false);
  return (
    <div class="flex flex-wrap items-center gap-2">
      <VisibilityBadge visibility={place.summary().visibility} />
      <Show when={place.summary().platform}><PlatformBadge /></Show>
      <Show when={place.summary().viaPublic}><span class="t-text text-ink-2">{t("visibility.viaPublic")}</span></Show>
      <Show when={place.can("admin")}>
        <Button variant="outline" size="md" iconLeft="lucide-share-2" onClick={() => setSharing(true)}>{t("share.action")}</Button>
        <ShareDialog open={sharing()} onOpenChange={setSharing} />
      </Show>
    </div>
  );
}
