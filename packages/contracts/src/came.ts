import type { ArtifactLink, Attempt, Check, Task } from "./api";

/**
 * What came of a goal, worked out from its record (docs/model.md, "The page of a goal"): the file that was asked for, the pictures of its
 * pages, the verdict of its last review and its words as a person reads them. Pure and browser-safe: a goal's page, a decision and the chat
 * say the same of a result.
 */

/** A file a person opens by itself: an office document, a PDF, a page or an archive. */
const OPENED = /\.(?:docx|xlsx|pptx|pdf|html?|zip)$/iu;
/** A file a person reads where nothing better was saved. */
const READ = /\.(?:md|markdown|txt)$/iu;
const PICTURE = /\.(?:png|jpe?g|webp)$/iu;

/** The files a goal and what is under it kept as results, from the oldest saved to the newest: a name saved by several attempts once, as the last left it. */
export function resultFiles(record: { readonly artifacts: readonly ArtifactLink[] }): ArtifactLink[] {
  const latest = new Map<string, ArtifactLink>();
  // A file saved again takes its newer place.
  for (const artifact of record.artifacts) if (artifact.kind === "output") { latest.delete(artifact.name); latest.set(artifact.name, artifact); }
  return [...latest.values()];
}

/** What the parts below read of a record. */
export type Kept = Pick<Task, "id" | "artifacts" | "checks" | "outcome"> & { readonly attempts: ReadonlyArray<Pick<Attempt, "id" | "taskId">> };

/** The last check of each task that Brain made by code, the newest first. */
function proven(record: Pick<Task, "checks">): Check[] {
  const last = new Map<string, Check>();
  for (const check of record.checks) if (check.verification) { last.delete(check.taskId); last.set(check.taskId, check); }
  return [...last.values()].reverse();
}

export interface Came {
  /** What was asked for, the first of all first. */
  readonly asked: readonly ArtifactLink[];
  /** The other files a person opens. */
  readonly more: readonly ArtifactLink[];
  /** Data, sources, scripts and pictures. */
  readonly working: readonly ArtifactLink[];
}

/** The files of a goal, by what a person wants of them. */
export function cameOf(record: Kept): Came {
  const files = resultFiles(record);
  const named = [...proven(record).flatMap((check) => check.verification?.filter((row) => row.kind === "file" && row.pass).map((row) => row.name) ?? []), ...(record.outcome?.deliverables.map((entry) => entry.path) ?? [])];
  const pick = (from: readonly string[], kind: RegExp): ArtifactLink[] => [...new Set(from)].flatMap((name) => files.find((file) => file.name === name && kind.test(name)) ?? []);
  const top = files.filter((file) => !file.name.includes("/")).map((file) => file.name).reverse();
  const asked = [pick(named, OPENED), pick(top, OPENED), pick(named, READ), pick(top, READ), pick(named, /./u), pick(top, /./u)].find((found) => found.length > 0) ?? [];
  const more = pick(top, OPENED).filter((file) => !asked.includes(file));
  return { asked, more, working: files.filter((file) => !asked.includes(file) && !more.includes(file)) };
}

/** How many pages a check of code counted of a file, when one did. */
function counted(record: Kept, file: ArtifactLink): number | undefined {
  for (const row of proven(record).flatMap((check) => check.verification ?? [])) {
    if (row.kind !== "tool" || !row.tail) continue;
    try {
      const answer = JSON.parse(row.tail) as { path?: unknown; count?: unknown } | null;
      if (typeof answer?.path === "string" && answer.path.endsWith(`/${file.name}`) && typeof answer.count === "number") return answer.count;
    } catch { /* what was printed is no answer of a tool, or only its end was kept */ }
  }
  return undefined;
}

/** The pictures of a file's pages, in order, that the run that saved it saved too; none where they are not as many as a check counted. `first`: the pictures of no named file are its own. */
export function pagesOf(record: Kept, file: ArtifactLink, first: boolean): ArtifactLink[] {
  const own = resultFiles(record).filter((one) => one.attemptId === file.attemptId && PICTURE.test(one.name));
  const inside = (folder: string): ArtifactLink[] => own.filter((one) => one.name.startsWith(folder) && !one.name.slice(folder.length).includes("/"));
  const named = inside(`pages/${(file.name.split("/").at(-1) ?? "").replace(/\.[^.]+$/u, "")}/`);
  const pages = named.length > 0 || !first ? named : inside("pages/");
  const count = counted(record, file);
  return count !== undefined && count !== pages.length ? [] : pages.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
}

/**
 * The reviews of what came of a goal, the oldest first, so that the last is its verdict: those of the goal as a whole when it was reviewed,
 * else of the task that saved the file that was asked for, else of the task reviewed last. What Brain checked by code is no review.
 */
export function reviewsOf(record: Kept): Check[] {
  const reviews = record.checks.filter((check) => check.by.id !== "brain");
  const of = (taskId: string | undefined): Check[] => reviews.filter((check) => check.taskId === taskId);
  const saved = record.attempts.find((attempt) => attempt.id === cameOf(record).asked[0]?.attemptId)?.taskId;
  return [of(record.id), of(saved), of(reviews.at(-1)?.taskId)].find((found) => found.length > 0) ?? [];
}

/** Words an agent or a person wrote, with each path of the agent's own room read as the name of the file. An address of the web stays as it is. */
export const plainPaths = (text: string): string => text.replace(/(?<![\p{L}\p{N}_.:/-])\/(?:out|work\/\.workspace(?:\/(?:documents|context))?)\/(?=[\p{L}\p{N}_.])/gu, "");
