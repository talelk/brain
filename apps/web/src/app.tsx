import { createEffect, createSignal, lazy, Show, Suspense, type JSX } from "solid-js";
import { Navigate, Route, Router, useLocation, useParams, type RouteSectionProps } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { QueryOutputs } from "@brain/contracts";
import { useQuery } from "./data/api";
import { connectLive } from "./data/live";
import { PlaceProvider, SessionProvider, useSession } from "./data/session";
import { t } from "./i18n";
import { Empty, Failure, Loading, type LoadingShape } from "./components/ui/states";
import { Page } from "./components/ui/Page";
import { Shell } from "./components/Shell";
import { whereabouts } from "./lib/destinations";
import { SignIn } from "./screens/SignIn";
import { linkFromAddress } from "./lib/link";
import { pages, preloadPages } from "./lib/preload";

const Home = lazy(pages.home);
const Work = lazy(pages.work);
const Inbox = lazy(pages.inbox);
const Insights = lazy(pages.insights);
const Live = lazy(pages.live);
const Task = lazy(pages.task);
const Knowledge = lazy(pages.knowledge);
const Settings = lazy(pages.settings);
const NewWorkspace = lazy(pages.newWorkspace);
const Users = lazy(pages.users);
const Profile = lazy(pages.profile);
/** The page an invitation or a reset link opens, which nobody else downloads. */
const redeemPage = () => import("./components/Redeem");
const Redeem = lazy(async () => ({ default: (await redeemPage()).Redeem }));

preloadPages();

const ME_KEY = "brain.me";
/** The last `me` this tab saw, so a reload paints the signed-in page at once and asks again behind it. */
const rememberedMe = (): QueryOutputs["me"] | undefined => { try { return JSON.parse(sessionStorage.getItem(ME_KEY) ?? "null") ?? undefined; } catch { return undefined; } };
// A link in the address always opens its own page.
if (linkFromAddress()) void redeemPage().catch(() => undefined);

/** Everything under `/w/:slug`: finds the workspace among the person's own and gives its pages the workspace to work in. */
function InWorkspace(props: RouteSectionProps): JSX.Element {
  const session = useSession();
  const params = useParams<{ slug: string }>();
  const summary = () => session.workspaces().find((workspace) => workspace.slug === params.slug);
  return (
    <Show when={summary()} fallback={<Page title={t("workspace.missing.title")}><Empty bordered icon="lucide-folder-x" title={t("workspace.missing.text")} action={<Button variant="outline" size="md" route="/">{t("workspace.missing.back")}</Button>} /></Page>}>
      {(found) => (
        <PlaceProvider summary={() => summary() ?? found()}>
          {props.children}
        </PlaceProvider>
      )}
    </Show>
  );
}

/** The signed-in app: the shell around whichever page the address names. */
function Frame(props: RouteSectionProps): JSX.Element {
  const location = useLocation();
  /** Which grey shape stands in for the page while its code and first answer come: by the address. */
  const shape = (): LoadingShape => {
    const { destination, rest, slug } = whereabouts(location.pathname);
    if (rest.startsWith("/live") || rest.startsWith("/insights")) return "cards";
    if (destination === "work" || destination === "inbox") return "table";
    if (destination === "knowledge" || destination === "settings") return slug === undefined ? "cards" : "split";
    return destination === "home" ? "form" : "lines";
  };
  return <Shell><Suspense fallback={<Loading shape={shape()} />}>{props.children}</Suspense></Shell>;
}

export function App(): JSX.Element {
  const setup = useQuery("setup.status", () => ({}));
  const live = useQuery("me", () => ({}));
  const before = rememberedMe();
  /** The answer, else what this tab saw last, until the answer comes. */
  const me = (): QueryOutputs["me"] | undefined => live.data() ?? before;
  const overview = useQuery("overview", () => (me()?.user ? {} : undefined));
  createEffect(() => { const answer = live.data(); if (answer) try { if (answer.user) sessionStorage.setItem(ME_KEY, JSON.stringify(answer)); else sessionStorage.removeItem(ME_KEY); } catch { /* a convenience only */ } });
  createEffect(() => connectLive(Boolean(live.data()?.user)));
  const refetch = (): void => { setup.refetch(); live.refetch(); overview.refetch(); };
  // An invitation or reset link opens its own page, signed in or not.
  const [link, setLink] = createSignal(linkFromAddress());
  return (
    <Show when={link()} fallback={
    <Show when={me()?.user ? me() : setup.data() && live.data()} fallback={<div class="mx-auto max-w-md px-4 py-24"><Show when={setup.error() ?? live.error()} fallback={<Loading />}><Failure error={setup.error() ?? live.error()} retry={refetch} /></Show></div>}>
      <Show when={me()?.user} fallback={<SignIn setupRequired={setup.data()?.setupRequired ?? false} onDone={refetch} />}>
        {(user) => (
          <SessionProvider value={{ user, workspaces: () => me()?.workspaces ?? [], startedIn: () => me()?.startedIn, overview, bot: () => me()?.chat !== undefined, refetch }}>
            {/* `lib/preload.ts` fetches pages ahead: the router would keep a fetch that failed for good, and the page would never open. */}
            <Router root={Frame} preload={false}>
              <Route path="/" component={Home} />
              <Route path="/work/:tab?" component={Work} />
              <Route path="/inbox" component={Inbox} />
              <Route path="/knowledge" component={Knowledge} />
              <Route path="/settings" component={Settings} />
              <Route path="/live" component={Live} />
              <Route path="/insights" component={Insights} />
              <Route path="/new" component={NewWorkspace} />
              <Route path="/users" component={Users} />
              <Route path="/profile" component={Profile} />
              <Route path="/w/:slug" component={InWorkspace}>
                <Route path="/" component={Home} />
                <Route path="/work/:tab?" component={Work} />
                <Route path="/inbox" component={Inbox} />
                <Route path="/knowledge/:tab?/*name" component={Knowledge} />
                <Route path="/settings/:tab?/*name" component={Settings} />
                <Route path="/live" component={Live} />
                <Route path="/insights" component={Insights} />
                <Route path="/tasks/:taskId" component={Task} />
              </Route>
              <Route path="*" component={() => <Navigate href="/" />} />
            </Router>
          </SessionProvider>
        )}
      </Show>
    </Show>
    }>
      {(found) => <Suspense fallback={<div class="mx-auto max-w-md px-4 py-24"><Loading /></div>}><Redeem link={found()} signedInAs={me()?.user?.name} sessionId={me()?.user?.sessionId} onDone={() => { setLink(linkFromAddress()); refetch(); }} /></Suspense>}
    </Show>
  );
}
