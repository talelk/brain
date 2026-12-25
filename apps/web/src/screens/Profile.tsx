import { createEffect, createSignal, on, onCleanup, Show, type JSX } from "solid-js";
import { Avatar, Button, Switch, Textarea, TextInput } from "@talelk/newui-atoms";
import { TabButtons } from "@talelk/newui-molecules";
import { Section } from "@talelk/newui-organisms";
import { command, useAction, useQuery } from "../data/api";
import { useSession } from "../data/session";
import { LOCALES, locale, setLocale, t, type Locale, tn } from "../i18n";
import { density, setDensity, type Density } from "../lib/density";
import { setTheme, theme } from "../lib/theme";
import { Failure, Ready } from "../components/ui/states";
import { Page } from "../components/ui/Page";
import { done } from "../components/ui/toast";
import { InstanceRole, SessionList, SignInLog } from "../components/UserAdmin";

/** One's own account: name, language and theme, password, and the sessions and sign-ins of this account. */
export default function ProfileScreen(): JSX.Element {
  const session = useSession();
  const detail = useQuery("user.get", () => ({}));
  const [name, setName] = createSignal(session.user().name);
  const [current, setCurrent] = createSignal("");
  const [next, setNext] = createSignal("");
  createEffect(on(() => session.user().name, (value) => setName(value)));
  const savePassword = useAction(async () => {
    await command("profile.set", { currentPassword: current(), newPassword: next() });
    setCurrent(""); setNext("");
    done(t("profile.password.saved"));
  });
  /** Whether the daily digest heads the Inbox: one's own, kept on the server. */
  const me = useQuery("me", () => ({}));
  /** What the agents of one's goals are told of oneself: as it is kept until it is written over here. */
  const [about, setAbout] = createSignal<string>();
  const saveYou = useAction(async () => {
    await command("profile.set", { name: name(), ...(about() === undefined ? {} : { about: about() ?? "" }) });
    session.refetch(); me.refetch(); done(t("profile.saved"));
  });
  const changed = (): boolean => name().trim() !== session.user().name || (about() ?? me.data()?.about ?? "").trim() !== (me.data()?.about ?? "");
  const setDigest = useAction(async (on: boolean) => { await command("profile.set", { digest: on }); me.refetch(); done(t(on ? "profile.digest.on" : "profile.digest.off")); });
  /** The chat the person talks to Brain from: the address that links one works once, and the page looks whether it was used while it is shown. */
  const [link, setLink] = createSignal<string>();
  const linkChat = useAction(async () => setLink((await command("profile.set", { telegram: "link" })).chat));
  const unlinkChat = useAction(async () => { await command("profile.set", { telegram: "unlink" }); setLink(undefined); me.refetch(); });
  createEffect(() => {
    if (link() === undefined) return;
    if (me.data()?.chat === "linked") return void setLink(undefined);
    const looking = setInterval(() => me.refetch(), 3000);
    const over = setTimeout(() => setLink(undefined), 10 * 60_000);
    onCleanup(() => { clearInterval(looking); clearTimeout(over); });
  });
  const others = useAction(async () => { const answer = await command("session.revoke", { keepCurrent: true }); done(tn("profile.sessions.ended", answer.revoked)); });
  return (
    <Page width="reading" title={t("profile.title")} description={t("profile.text")}>
      <div class="flex flex-col gap-8">
        <Section title={t("profile.you")} headingLevel={2}>
          <div class="flex flex-col gap-5 rounded-card border border-rule bg-sheet p-5">
            <div class="flex items-center gap-4">
              <Avatar size="xl" theme="gray" label={session.user().name} />
              <div class="min-w-0"><p class="truncate t-head text-ink">{session.user().name}</p><p class="truncate t-text text-ink-2">{session.user().email}</p><div class="mt-1.5"><InstanceRole admin={session.user().instanceAdmin} /></div></div>
            </div>
            <form class="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void saveYou.run(); }}>
              <TextInput size="md" label={t("profile.name")} value={name()} onInput={(event) => setName(event.currentTarget.value)} required maxlength={100} autocomplete="name" />
              <Textarea size="md" class="min-h-20" label={t("profile.about")} description={t("profile.about.help")} value={about() ?? me.data()?.about ?? ""} onInput={(event) => setAbout(event.currentTarget.value)} disabled={me.data() === undefined} maxlength={2000} dir="auto" />
              <div><Button type="submit" variant="outline" size="md" loading={saveYou.busy()} disabled={name().trim() === "" || !changed()}>{t("action.save")}</Button></div>
            </form>
            <Failure error={saveYou.error()} />
            <div class="flex flex-wrap gap-x-8 gap-y-4 border-t border-rule pt-5">
              <div class="flex flex-col gap-1.5"><span class="t-text font-medium text-ink-2" id="profile-language">{t("nav.language")}</span><TabButtons aria-labelledby="profile-language" label={t("nav.language")} value={locale()} onValueChange={(value) => setLocale(value as Locale)} options={LOCALES.map((entry) => ({ value: entry.id, label: entry.label }))} /></div>
              <div class="flex flex-col gap-1.5"><span class="t-text font-medium text-ink-2" id="profile-theme">{t("nav.theme")}</span><TabButtons aria-labelledby="profile-theme" label={t("nav.theme")} value={theme()} onValueChange={(value) => setTheme(value as "light" | "dark" | "system")} options={[{ value: "light", label: t("theme.light") }, { value: "dark", label: t("theme.dark") }, { value: "system", label: t("theme.system") }]} /></div>
              <div class="flex flex-col gap-1.5"><span class="t-text font-medium text-ink-2" id="profile-density">{t("nav.density")}</span><TabButtons aria-labelledby="profile-density" label={t("nav.density")} value={density()} onValueChange={(value) => setDensity(value as Density)} options={[{ value: "comfortable", label: t("density.comfortable") }, { value: "compact", label: t("density.compact") }]} /></div>
            </div>
            <p class="t-meta text-ink-3">{t("profile.browser")}</p>
            <div class="border-t border-rule pt-5" id="digest">
              <Switch label={t("profile.digest")} description={t("profile.digest.help")} checked={me.data()?.digest ?? true} disabled={me.data() === undefined || setDigest.busy()} onCheckedChange={(on) => void setDigest.run(on)} data-testid="digest-switch" />
              <Failure error={setDigest.error()} />
            </div>
            <Show when={me.data()?.chat}>
              {(chat) => (
                <div class="border-t border-rule pt-5" id="chat" data-testid="chat">
                  <div class="flex flex-wrap items-center justify-between gap-3">
                    <div class="min-w-0 flex-1 basis-56">
                      <p class="t-text font-medium text-ink">{t("health.delivery.telegram")}</p>
                      <p class="t-text text-ink-2" role="status">{t(chat() === "linked" ? "profile.chat.linked" : link() ? "profile.chat.once" : "profile.chat.help")}</p>
                    </div>
                    <Show when={chat() === "none"} fallback={<Button variant="outline" size="md" loading={unlinkChat.busy()} onClick={() => void unlinkChat.run()}>{t("profile.chat.unlink")}</Button>}>
                      <Show when={link()} fallback={<Button variant="outline" size="md" loading={linkChat.busy()} onClick={() => void linkChat.run()}>{t("profile.chat.make")}</Button>}>
                        {(address) => <a class="link t-text font-medium" href={address()} target="_blank" rel="noreferrer">{t("profile.chat.open")}</a>}
                      </Show>
                    </Show>
                  </div>
                  <Failure error={linkChat.error() ?? unlinkChat.error()} />
                </div>
              )}
            </Show>
          </div>
        </Section>

        <Section title={t("profile.password")} description={t("profile.password.text")} headingLevel={2}>
          <form class="flex flex-col gap-4 rounded-card border border-rule bg-sheet p-5" onSubmit={(event) => { event.preventDefault(); void savePassword.run(); }}>
            <TextInput size="md" type="password" label={t("profile.password.current")} value={current()} onInput={(event) => setCurrent(event.currentTarget.value)} required autocomplete="current-password" maxlength={128} />
            <TextInput size="md" type="password" label={t("profile.password.new")} description={t("setup.password.help")} value={next()} onInput={(event) => setNext(event.currentTarget.value)} required minlength={12} maxlength={128} autocomplete="new-password" />
            <Failure error={savePassword.error()} />
            <div><Button type="submit" variant="solid" theme="blue" size="md" loading={savePassword.busy()}>{t("profile.password.submit")}</Button></div>
          </form>
        </Section>

        <Section title={t("detail.sessions")} description={t("profile.sessions.text")} headingLevel={2}
          actions={<Show when={(detail.data()?.sessions.length ?? 0) > 1}><Button variant="outline" size="md" iconLeft="lucide-log-out" loading={others.busy()} onClick={() => void others.run()}>{t("profile.sessions.others")}</Button></Show>}>
          <Ready data={detail.data()} error={detail.error()} retry={detail.refetch} shape="lines">
            {(loaded) => <div class="rounded-card border border-rule bg-sheet px-5 py-2"><SessionList sessions={loaded().sessions} userId={session.user().id} self /></div>}
          </Ready>
          <Failure error={others.error()} class="mt-3" />
        </Section>

        <Section title={t("detail.signins")} description={t("profile.signins.text")} headingLevel={2}>
          <Ready data={detail.data()} error={detail.error()} retry={detail.refetch} shape="lines">
            {(loaded) => <div class="rounded-card border border-rule bg-sheet px-5 py-2"><SignInLog entries={loaded().signIns} /></div>}
          </Ready>
        </Section>
      </div>
    </Page>
  );
}
