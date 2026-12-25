import { mayReceive, roleAtLeast, type Task, type TaskNeed } from "@brain/contracts";
import { cameOf, plainPaths, reviewsOf } from "@brain/contracts/came";
import { ASK_PLAY } from "@brain/contracts/setup";
import { accessOf } from "../access";
import { levelOf } from "../attempts/cleared";
import { tx } from "../db";
import { prepareQuery, type Gov } from "../dispatch";
import { SYSTEM } from "../events";
import { errorFields, log } from "../log";
import type { TaskRow } from "../tasks/rows";
import { hiderOf } from "../tools/hider";
import { openArtifact } from "../trust/artifacts";
import { manifestOf } from "../workspace/store";
import { askTelegram, TelegramRefusal } from "./telegram";
import { endLink, linkedChats, personOf, type Linked } from "./telegram-link";
import { cutAt, needWords, plainWords, WORDS, type Words } from "./telegram-words";

/** What the linked chats are told of a workspace's work (docs/model.md, "Talking to Brain from a chat"): the outbox's channel `telegram`. */

/** What Telegram takes as a message, and as the words of a file. */
const MESSAGE = 4096;
const CAPTION = 1024;
/** What is shown of a result, of a review's findings and of what is asked: the rest is a tap away. */
const OPENING = 1500;
const FINDINGS = 400;
/** A larger file is opened in Brain: it is held in memory while it is sent. */
const FILE_BYTES = 20 * 1024 * 1024;

export interface Told {
  readonly seq: number;
  readonly type: string;
  readonly taskId: string;
  readonly need?: TaskNeed | undefined;
  /** A done goal with a call that did not go through, or may not have. */
  readonly inPart: boolean;
  /** The address of the task in the app. */
  readonly url: string;
}

/** Whether a question was put from a chat: one put in the app is answered there. The command a message became is kept under its own key. */
const askedInChat = (gov: Gov, userId: string, taskId: string): boolean =>
  gov.db.prepare("SELECT 1 FROM idempotency WHERE actor_id=? AND key >= 'telegram:' AND key < 'telegram;' AND CASE command WHEN 'task.create' THEN json_extract(response_json, '$.taskId') END = ?").get(userId, taskId) !== undefined;

/** Who hears of a goal: the person who started it, or, when a schedule did, everyone linked who may decide in its workspace. */
function hearers(gov: Gov, root: TaskRow): Linked[] {
  if (root.play !== null && root.created_by.startsWith("trigger:")) {
    if (manifestOf(gov, root.snapshot_digest).plays[root.play]?.trigger?.schedule === undefined) return [];
    return linkedChats(gov.db).filter(({ userId }) => { const access = accessOf(gov, userId, root.workspace_id); return access !== undefined && roleAtLeast(access.role, "member"); });
  }
  return linkedChats(gov.db).filter(({ userId }) => userId === root.created_by && (root.play !== ASK_PLAY || askedInChat(gov, userId, root.id)));
}

/** What came of a goal, or what is asked of a person, below its title. `clean` takes the secrets out, of a whole text and so before it is cut. */
function wordsOf(record: Task, event: Told, say: Words, clean: (text: string) => string): string[] {
  const { need } = event;
  if (need) {
    const about =
      need.kind === "answer" ? cutAt(clean(need.question), OPENING) :
      need.kind === "approval" ? record.approvals.find((one) => one.id === need.approvalId)?.tool :
      need.kind === "reconcile" ? need.tool :
      need.kind === "check" ? cutAt(clean(need.findings), FINDINGS) :
      need.kind === "checkpoint" ? cutAt(clean(need.summary), FINDINGS) :
      need.kind === "confirm-plan" ? cutAt(clean(record.plan?.summary ?? ""), FINDINGS) : undefined;
    return [about ?? "", need.kind === "answer" ? say.reply : ""];
  }
  if (event.type === "task.failed") return [cutAt(clean(record.attempts.filter((attempt) => attempt.failure !== null).at(-1)?.failure?.detail ?? record.result ?? ""), FINDINGS)];
  const verdict = reviewsOf(record).at(-1);
  return [
    event.inPart ? say.inPartWhy : "",
    record.waived ? say.waived : verdict ? (verdict.pass ? say.passed : `${say.notPassed} ${cutAt(clean(verdict.findings), FINDINGS)}`) : "",
    cutAt(clean(record.result ?? ""), OPENING),
  ];
}

/** The file that was asked for, ready to send; undefined when there is none, it is too large or it is no longer kept. */
async function fileOf(gov: Gov, record: Task): Promise<{ readonly name: string; readonly blob: Blob } | undefined> {
  const file = cameOf(record).asked[0];
  if (!file || file.bytes > FILE_BYTES) return undefined;
  try {
    const { stream } = await openArtifact(gov, file.digest);
    return { name: file.name.split("/").at(-1) ?? file.name, blob: await new Response(stream).blob() };
  } catch {
    return undefined;
  }
}

/** Tells one person, in one request, so that a try repeated says nothing twice. */
async function tell(gov: Gov, { userId, chat }: Linked, root: TaskRow, event: Told): Promise<void> {
  const user = personOf(gov.db, userId);
  if (!user || !accessOf(gov, userId, root.workspace_id)) return;
  const record = await prepareQuery(gov, { user }, { type: "task.get", input: { workspaceId: root.workspace_id, taskId: event.taskId, view: "summary" } }).read() as Task;
  // What changed since is not told: a question answered meanwhile, a goal started again.
  if (event.need ? record.needs?.kind !== event.need.kind : record.state !== event.type.slice("task.".length)) return;
  const say = WORDS[chat.language];
  const open = mayReceive("internal", levelOf(gov, root));
  const hide = hiderOf(gov);
  const clean = (text: string): string => plainWords(plainPaths(hide(root.workspace_id, text)));
  const title = clean(event.need && record.goalTitle !== record.title ? `${record.goalTitle}: ${record.title}` : record.title);
  const head = event.need ? say.needs(title, needWords(say, event.need)) : event.type === "task.failed" ? say.failed(title) : event.inPart ? say.inPart(title) : say.done(title);
  // Of a goal that holds more than `internal`, the title and the address are all that leaves.
  const body = open ? wordsOf(record, event, say, clean).filter((line) => line !== "").join("\n\n") : "";
  // The end of the address of a question names it, so that an answer that comes late is not given to the next one.
  const url = event.need?.kind === "answer" ? `${event.url}#q${event.seq}` : event.url;
  const text = (max: number): string => {
    const first = cutAt(head, max - url.length - 2);
    const room = max - first.length - url.length - 4;
    return [first, room > 1 ? cutAt(body, room) : "", url].filter((part) => part !== "").join("\n\n");
  };
  const file = open && event.type === "task.done" ? await fileOf(gov, record) : undefined;
  if (file) {
    const form = new FormData();
    form.set("chat_id", String(chat.chatId));
    form.set("caption", text(CAPTION));
    form.set("document", file.blob, file.name);
    try {
      return void await askTelegram(gov, "sendDocument", form, 120_000);
    } catch (e) {
      // A file Telegram does not take is opened in Brain: the words go alone.
      if (!(e instanceof TelegramRefusal) || e.kind !== "refused") throw e;
    }
  }
  await askTelegram(gov, "sendMessage", {
    chat_id: chat.chatId, text: text(MESSAGE), link_preview_options: { is_disabled: true },
    ...(event.need?.kind === "answer" ? { reply_markup: { force_reply: true, input_field_placeholder: say.here } } : {}),
  });
}

/**
 * Tells everyone an event is for, one after the other, but for those of `told`, to whom each is added once it was: the reason when Telegram
 * could not be reached, for the outbox to try again. A chat closed to the bot is unlinked, and a message Telegram would never take is passed.
 */
export async function tellChats(gov: Gov, root: TaskRow, event: Told, told: Set<string>): Promise<string | null> {
  for (const one of hearers(gov, root)) {
    if (told.has(one.userId)) continue;
    try {
      await tell(gov, one, root, event);
    } catch (e) {
      if (!(e instanceof TelegramRefusal)) {
        log("error", "telegram.tell_failed", { taskId: event.taskId, ...errorFields(e) });
        return "the message could not be made";
      }
      if (e.kind === "later") return e.message;
      if (e.kind === "gone" && gov.db.open) tx(gov.db, () => endLink(gov.db, one.userId, "blocked", SYSTEM));
    }
    if (!gov.db.open) return null;
    told.add(one.userId);
  }
  return null;
}
