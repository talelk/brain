import { createContext, createEffect, getOwner, onCleanup, runWithOwner, useContext, type Accessor, type JSX } from "solid-js";
import type { Health, Overview, Role, User, Workspace, WorkspaceBrief, WorkspaceSummary } from "@brain/contracts";
import { roleAtLeast } from "../lib/model";
import { useQuery, type Loaded } from "./api";

/** Who is signed in and which workspace the page is in. Screens read these instead of asking again. */
export interface Session {
  readonly user: Accessor<User>;
  readonly workspaces: Accessor<readonly WorkspaceSummary[]>;
  /** The workspace the person last started a goal in. */
  readonly startedIn: Accessor<string | undefined>;
  /** What all the person's workspaces are doing: Home, the Inbox, and the counts of the navigation. */
  readonly overview: Loaded<Overview>;
  /** Whether this Brain has a bot a chat can be linked to. */
  readonly bot: Accessor<boolean>;
  readonly refetch: () => void;
}
const SessionContext = createContext<Session>();
export const SessionProvider = (props: { value: Session; children: JSX.Element }): JSX.Element => <SessionContext.Provider value={props.value}>{props.children}</SessionContext.Provider>;
export function useSession(): Session {
  const value = useContext(SessionContext);
  if (!value) throw new Error("no session");
  return value;
}

export interface Place {
  readonly summary: Accessor<WorkspaceSummary>;
  readonly id: Accessor<string>;
  /** The active snapshot: agents, tools, Plays, memory, projects and settings. Asked when a page first reads it. */
  readonly workspace: Loaded<Workspace>;
  /** The same without the contents of tools, memory, skills and documents, for the pages that show none (Home, a goal). */
  readonly brief: Loaded<WorkspaceBrief>;
  /** The workspace's health, read again shortly while a model has not answered yet: until then it is neither well nor silent. One read, whoever asks. */
  readonly health: Loaded<Health>;
  /** An address inside this workspace. */
  readonly to: (path?: string) => string;
  readonly can: (need: Role) => boolean;
}
/** How long a model that has not answered is given before it is asked about again. */
const ASK_AGAIN_MS = 3000;
const PlaceContext = createContext<Place>();
export function PlaceProvider(props: { summary: Accessor<WorkspaceSummary>; children: JSX.Element }): JSX.Element {
  const id = (): string => props.summary().id;
  const owner = getOwner();
  /** A read made the first time it is asked for, kept for as long as the workspace's pages are. */
  const once = <T,>(make: () => T): (() => T) => { let made: T | undefined; return () => (made ??= runWithOwner(owner, make) as T); };
  const full = once(() => useQuery("workspace.get", () => ({ workspaceId: id() })));
  const brief = once(() => useQuery("workspace.get", () => ({ workspaceId: id(), view: "brief" as const })) as Loaded<WorkspaceBrief>);
  const health = once(() => {
    const read = useQuery("health", () => ({ workspaceId: id() }));
    createEffect(() => {
      if (!read.data()?.models.some((model) => model.pending)) return;
      const timer = setTimeout(() => read.refetch(), ASK_AGAIN_MS);
      onCleanup(() => clearTimeout(timer));
    });
    return read;
  });
  const place: Place = {
    summary: props.summary,
    id,
    get workspace() { return full(); },
    get brief() { return brief(); },
    get health() { return health(); },
    to: (path = "") => `/w/${props.summary().slug}${path}`,
    can: (need) => roleAtLeast(props.summary().role, need),
  };
  return <PlaceContext.Provider value={place}>{props.children}</PlaceContext.Provider>;
}
/** The place the page stands in, when it stands in one: a card shown on Home among all workspaces may also be in the workspace chosen. */
export function useOptionalPlace(): Place | undefined { return useContext(PlaceContext); }
export function usePlace(): Place {
  const value = useContext(PlaceContext);
  if (!value) throw new Error("no workspace");
  return value;
}
