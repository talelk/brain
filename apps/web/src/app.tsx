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
import { linkFromAddress, Redeem } from "./components/Redeem";

const load = {
  overview: () => import("./screens/Overview"),
  today: () => import("./screens/Today"),
  work: () => import("./screens/Work"),
  inbox: () => import("./screens/Inbox"),
  task: () => import("./screens/Task"),
  workspace: () => import("./screens/Workspace"),
  newWorkspace: () => import("./screens/NewWorkspace"),
  users: () => import("./screens/Users"),
  profile: () => import("./screens/Profile"),
  insights: () => import("./screens/Insights"),
  live: () => import("./screens/Live"),
};
const Overview = lazy(load.overview);
const Today = lazy(load.today);
const Work = lazy(load.work);
const Inbox = lazy(load.inbox);
const Insights = lazy(load.insights);
const Live = lazy(load.live);
const Task = lazy(load.task);
const Workspace = lazy(load.workspace);
const NewWorkspace = lazy(load.newWorkspace);
const Users = lazy(load.users);
const Profile = lazy(load.profile);

/** The page's own code starts downloading with the first request, beside the questions of who is signed in, instead of after them. */
void (() => {
  const { destination, rest, slug } = whereabouts(location.pathname);
  const first = rest.split("/")[1] ?? "";
  const chunk = first === "tasks" ? load.task : first === "live" ? load.live : first === "insights" ? load.insights : first === "new" ? load.newWorkspace : first === "users" ? load.users : first === "profile" ? load.profile
    : destination === "work" ? load.work : destination === "inbox" ? load.inbox : destination === "knowledge" || destination === "settings" ? load.workspace : slug === undefined ? load.overview : load.today;
  void chunk().catch(() => undefined);
})();

/** Once the page is up and the browser is idle, the other destinations' code comes down too, so moving around never waits on a download. */
const idle = (work: () => void): void => { if ("requestIdleCallback" in window) window.requestIdleCallback(work); else setTimeout(work, 1500); };
idle(() => { for (const chunk of [load.overview, load.today, load.work, load.inbox, load.task, load.workspace]) void chunk().catch(() => undefined); });

const ME_KEY = "brain.me";
/** The last `me` this tab saw, so a reload paints the signed-in page at once and asks again behind it. */
const rememberedMe = (): QueryOutputs["me"] | undefined => { try { return JSON.parse(sessionStorage.getItem(ME_KEY) ?? "null") ?? undefined; } catch { return undefined; } };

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
    if (rest.startsWith("/tasks/")) return "split";
    if (rest.startsWith("/live") || rest.startsWith("/insights")) return "cards";
    if (destination === "work" || destination === "inbox") return "table";
    if (destination === "knowledge" || destination === "settings") return slug === undefined ? "cards" : "split";
    return destination === "home" ? (slug === undefined ? "cards" : "form") : "lines";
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
          <SessionProvider value={{ user, workspaces: () => me()?.workspaces ?? [], overview, refetch }}>
            <Router root={Frame}>
              <Route path="/" component={Overview} />
              <Route path="/work/:tab?" component={Work} />
              <Route path="/inbox" component={Inbox} />
              <Route path="/knowledge" component={Workspace} />
              <Route path="/settings" component={Workspace} />
              <Route path="/live" component={Live} />
              <Route path="/insights" component={Insights} />
              <Route path="/new" component={NewWorkspace} />
              <Route path="/users" component={Users} />
              <Route path="/profile" component={Profile} />
              <Route path="/w/:slug" component={InWorkspace}>
                <Route path="/" component={Today} />
                <Route path="/work/:tab?" component={Work} />
                <Route path="/inbox" component={Inbox} />
                <Route path="/knowledge/:tab?/*name" component={Workspace} />
                <Route path="/settings/:tab?/*name" component={Workspace} />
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
      {(found) => <Redeem link={found()} signedInAs={me()?.user?.name} sessionId={me()?.user?.sessionId} onDone={() => { setLink(linkFromAddress()); refetch(); }} />}
    </Show>
  );
}
