import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL_DEFAULTS, type ModelRoute } from "@brain/contracts";
import type { EngineAdapter, EngineImage } from "./engines/port";
import { chooseImages, imageDelivery, type ImagesChosen } from "./images";
import { DOCUMENTS, type Run, say } from "./run";
import type { ReviewPatch } from "./task-text";
import { ANSWERS, placeContext, placeDocuments, placeFiles, placeSkills, placeWorkspaceFiles } from "./workspace-files";

/**
 * What an agent is given beside its working copy (docs/architecture.md section 8), placed in the attempt's folder before its session starts:
 * the work it checks, its skills, the workspace's definition, what the offer cut, the files of the tasks before, documents and pictures.
 * What cannot be given is said in the attempt's record, and the agent works without it.
 */

/** The folders of an attempt as its engine sees them: under the sandbox's mounts, or where they lie. */
export interface Paths { readonly work: string; readonly out: string; readonly state: string }

export interface Given {
  /** The changes and the files under check, each as a file the agent can read or, for one that reads none, the start of its text. */
  readonly reviewed: ReadonlyMap<string, ReviewPatch>;
  readonly reviewedFiles: ReadonlyMap<string, ReviewPatch>;
  /** Where the workspace's own definition, and what the offer cut, are to be read. */
  readonly workspace: string | undefined;
  readonly context: string | undefined;
  /** The files the tasks this one waits for were accepted with, by task and name. */
  readonly resultFiles: ReadonlyMap<string, string>;
  /** What the round before kept in the output folder. */
  readonly kept: readonly string[] | undefined;
}

const INLINE_PATCH_CHARS = 20_000;
/** The kinds of document the tool `doc.extract` reads. */
const DOC_EXTRACT_KINDS: ReadonlySet<string> = new Set(["pdf", "word", "excel", "powerpoint", "image"]);

const work = (run: Run, ...path: string[]): string => join(run.attemptDir, "work", ...path);
/** The agent sees the working copy only through its own tools, so only an agent that has them is shown where it is. */
export const seesFiles = (run: Run): boolean => run.offer.agent.native !== "none";

function sayMissing(run: Run, which: string, missing: readonly string[]): void {
  if (missing.length > 0) say(run, `files ${which} that could not be given to the agent, because the stored bytes are gone or damaged: ${missing.slice(0, 20).join(", ")}`);
}

/** A text put in the task itself, for an agent that reads no files: its start, and what was cut said here and in the record. */
function inline(run: Run, what: string, text: string): ReviewPatch {
  if (text.length <= INLINE_PATCH_CHARS) return { inline: text };
  say(run, `${what} longer than an agent that reads no files is given`, { omitted: { part: "review", why: "long", count: 1, chars: text.length - INLINE_PATCH_CHARS } });
  return { inline: `${text.slice(0, INLINE_PATCH_CHARS)}\n[cut: ${text.length} characters in all]` };
}

/** The work under check: the files each reviewed attempt kept, and its changes. */
async function placeReviewed(run: Run, paths: Paths): Promise<Pick<Given, "reviewed" | "reviewedFiles">> {
  const { client, offer } = run;
  const reviewed = new Map<string, ReviewPatch>();
  const reviewedFiles = new Map<string, ReviewPatch>();
  for (const { attemptId, files, diff } of offer.context.review ?? []) {
    if (seesFiles(run)) {
      const { placed, missing } = await placeFiles(client, files, work(run, ".brain", attemptId, "files"));
      for (const [name, at] of placed) reviewedFiles.set(`${attemptId}/${name}`, { path: `${paths.work}/.brain/${attemptId}/files/${at}` });
      sayMissing(run, "to check", missing);
    } else {
      for (const file of files) reviewedFiles.set(`${attemptId}/${file.name}`, inline(run, `${file.name} is`, new TextDecoder().decode(await client.blob(file))));
    }
    if (!diff) continue;
    // The diff is `git diff` text with every path under its project's folder, as the files lie in the working copy.
    const text = new TextDecoder().decode(await client.blob(diff));
    if (!text) continue;
    if (!seesFiles(run)) { reviewed.set(attemptId, inline(run, "the changes under check are", text)); continue; }
    mkdirSync(work(run, ".brain"), { recursive: true });
    writeFileSync(work(run, ".brain", `${attemptId}.patch`), text);
    reviewed.set(attemptId, { path: `${paths.work}/.brain/${attemptId}.patch` });
  }
  return { reviewed, reviewedFiles };
}

/** The documents people gave the goal, beside the workspace's copy; one that cannot be fetched is named in the record, and the agent is not told of a file it lacks. */
async function placeGoalDocuments(run: Run): Promise<void> {
  const { client, offer, documents } = run;
  // An agent that reads no files but has `doc.extract` is given what that tool reads (it runs on the attempt's working copy, which is mounted at `/work`).
  if (!offer.context.documents || !(seesFiles(run) || offer.agent.tools.includes("doc.extract"))) return;
  const { placed, failed } = await placeDocuments(client, offer.context.documents.filter((document) => seesFiles(run) || DOC_EXTRACT_KINDS.has(document.kind)), work(run, ".workspace", DOCUMENTS), documents.names);
  if (failed.length > 0) say(run, `these documents could not be given to the agent: ${failed.join(", ")}`, { omitted: { part: "documents", why: "unreadable", count: failed.length, chars: 0 } });
  documents.placed.push(...placed);
}

/** Places all of it but the pictures, which wait for what the engine says it carries. */
export async function placeGiven(run: Run, paths: Paths): Promise<Given> {
  const { client, offer } = run;
  const reads = seesFiles(run);
  const review = await placeReviewed(run, paths);
  // Its skills stand beside the workspace's own files, which are never part of the working copy and never kept.
  if (reads) await placeSkills(client, offer.skills, work(run, ".workspace", "skills"));
  // An agent that reads files is given the workspace's own definition to read, beside the working copy and never part of it.
  const workspace = reads && (await placeWorkspaceFiles(client, offer.snapshotDigest, work(run, ".workspace")).then(() => true, (error: unknown) => {
    say(run, `the workspace's definition files could not be given to the agent: ${error instanceof Error ? error.message.slice(0, 300) : "unknown error"}`, { omitted: { part: "workspace", why: "unreadable", count: 1, chars: 0 } });
    return false;
  }));
  // What the offer cut is placed beside them, whole.
  const referenced = reads ? offer.context.referenced : undefined;
  if (referenced) await placeContext(client, referenced, work(run, ".workspace", "context"));
  // Made before the agent runs: nothing is made later along a path it may have changed.
  if (reads) mkdirSync(work(run, ANSWERS), { recursive: true });
  // The files the tasks this one waits for were accepted with, each task's in a folder of its own.
  const resultFiles = new Map<string, string>();
  for (const result of reads ? offer.context.results : []) {
    const folder = `.workspace/results/${result.taskId}`;
    const { placed, missing } = await placeFiles(client, result.files ?? [], work(run, folder));
    for (const [name, at] of placed) resultFiles.set(`${result.taskId}/${name}`, `${paths.work}/${folder}/${at}`);
    sayMissing(run, `of the task ${result.taskId}`, missing);
  }
  // What the round before kept goes on from where it was; a save point of this round has it already.
  const kept = offer.kept && !offer.resume ? await placeFiles(client, offer.kept, join(run.attemptDir, "out")) : undefined;
  if (kept) sayMissing(run, "of the round before", kept.missing);
  await placeGoalDocuments(run);
  return { ...review, resultFiles, workspace: workspace ? `${paths.work}/.workspace` : undefined, context: referenced ? `${paths.work}/.workspace/context` : undefined, kept: kept && [...kept.placed.values()] };
}

/**
 * The pictures people gave the goal reach the model as pictures only when its model declares that it accepts them and the engine carries them
 * (docs/model.md, "Images and scanned pages"); copies without the metadata of their files are placed in the state folder, where the engine reads them.
 */
export async function placePictures(run: Run, paths: Paths, engine: EngineAdapter, route: ModelRoute | undefined, engineCarries: boolean): Promise<{ readonly seen: readonly EngineImage[]; readonly chosen: ImagesChosen | undefined }> {
  const pictures = [...new Map((run.offer.context.documents ?? []).filter((document) => document.kind === "image").map((one) => [one.digest, one])).values()];
  if (pictures.length === 0) return { seen: [], chosen: undefined };
  const accepts = route?.images === true;
  const how = imageDelivery(accepts, engineCarries || (accepts && (await engine.probe()).images === true));
  // Pictures no model will be sent are not fetched (their bytes decide nothing then); the others are fetched one at a time.
  const fetched: Array<{ name: string; digest: string; bytes: Uint8Array }> = [];
  for (const { name, digest } of pictures) fetched.push({ name, digest, bytes: how === "pictures" ? await run.client.blob({ digest }) : new Uint8Array() });
  const chosen = chooseImages(fetched, how, route?.contextTokens ?? MODEL_DEFAULTS.context_tokens);
  const dir = join(run.attemptDir, "state", "images");
  mkdirSync(dir, { recursive: true });
  const seen = chosen.sent.map((image, at): EngineImage => {
    const file = `${at + 1}.${image.mediaType.slice(6).replace("jpeg", "jpg")}`;
    writeFileSync(join(dir, file), image.bytes);
    return { name: image.name, file: `${paths.state}/images/${file}`, mediaType: image.mediaType };
  });
  if (chosen.kept.size > 0) say(run, `${chosen.kept.size} of the pictures given to the goal are not sent to the model as pictures: ${[...new Set(chosen.kept.values())].join("; ")}`);
  return { seen, chosen };
}
