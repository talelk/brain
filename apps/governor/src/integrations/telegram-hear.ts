import { BrainError, MAX_FILE_BYTES, RETRY_DELAYS_MS, roleAtLeast, type CommandInput, type CommandRequest, type CommandType, type Task, type TaskNeed, type User, type WorkspaceSummary } from "@brain/contracts";
import { asksOfGoal, asksOfWork } from "@brain/contracts/question";
import { ASK_INPUT, ASK_PLAY } from "@brain/contracts/setup";
import { setTimeout as delay } from "node:timers/promises";
import { visibleWorkspaces } from "../access";
import type { Governor } from "../app";
import { getInstance, setInstance, tx } from "../db";
import { prepareQuery, runCommand, type Gov } from "../dispatch";
import { errorFields, log } from "../log";
import { activeManifest } from "../workspace/store";
import { askTelegram, botId, fetchFile, TelegramRefusal } from "./telegram";
import { endLink, keepChat, linkedChats, personOf, useCode, type Chat, type Material } from "./telegram-link";
import { cutAt, languageOf, WORDS, type Words } from "./telegram-words";

/**
 * What people say to Brain from a chat (docs/model.md, "Talking to Brain from a chat"). Each message becomes one of the commands the app
 * sends, made as the person it is from, so that what they may do is read again each time and by the same rules. The number Telegram gave the
 * message is the command's key: a message read again, after a stop, finds what it did.
 */
interface Message {
  readonly date: number;
  readonly chat: { readonly id: number; readonly type: string };
  readonly from?: { readonly id: number; readonly language_code?: string };
  readonly text?: string;
  readonly caption?: string;
  readonly document?: { readonly file_id: string; readonly file_name?: string; readonly file_size?: number };
  /** One picture in several sizes, the smallest first. */
  readonly photo?: ReadonlyArray<{ readonly file_id: string; readonly file_size?: number }>;
  readonly media_group_id?: string;
  readonly forward_origin?: object;
  readonly reply_to_message?: Message;
}
interface Update { readonly update_id: number; readonly message?: Message }

/** How long one question for new messages is held open by Telegram, and how long after the first message the ones sent with it are waited for. */
const HOLD_SECONDS = 50;
const TOGETHER_MS = 1000;
/** A quiet week starts Telegram's numbers anew, so a number this old says nothing of the next one. */
const NUMBERED_MS = 6 * 24 * 3600_000;
const WAITING_MS = 3600_000;
/** Telegram cuts a longer text into several messages. */
const LONG = 4000;
/** How often one message is tried when Telegram fails while it is handled, before the next ones are read. */
const TRIES = 5;

/** Whether a message goes on from the one before it: pictures sent together, a text Telegram cut, or words with what they forward. */
const goesOn = (before: Message, after: Message): boolean => before.chat.id === after.chat.id && (
  (after.media_group_id !== undefined && after.media_group_id === before.media_group_id) ||
  (after.date - before.date <= 2 && (after.forward_origin !== undefined || (before.forward_origin === undefined && (before.text?.length ?? 0) >= LONG && after.text !== undefined))));

/** The messages as they were sent: those that belong together as one. */
function together(updates: readonly Update[]): Update[][] {
  const groups: Update[][] = [];
  for (const update of updates) {
    const last = groups.at(-1);
    const before = last?.at(-1)?.message;
    if (last && before && update.message && goesOn(before, update.message)) last.push(update);
    else groups.push([update]);
  }
  return groups;
}

/** What came with the words: files, and what was forwarded from someone else, which is never taken as the person's own words. */
function materialOf(messages: readonly Message[]): Material[] {
  const found: Material[] = [];
  const photos = messages.filter((message) => message.photo).length;
  for (const message of messages) {
    const { document } = message;
    if (document) found.push({ name: document.file_name ?? "document", file: document.file_id, bytes: document.file_size ?? 0 });
    const picture = message.photo?.filter((size) => (size.file_size ?? 0) <= MAX_FILE_BYTES).at(-1);
    if (picture) found.push({ name: photos > 1 ? `photo-${found.length + 1}.jpg` : "photo.jpg", file: picture.file_id, bytes: picture.file_size ?? 0 });
  }
  const forwarded = messages.flatMap((message) => (message.forward_origin ? message.text ?? message.caption ?? [] : []));
  return forwarded.length > 0 ? [...found, { name: "forwarded.txt", text: forwarded.join("\n\n") }] : found;
}
const ownWords = (messages: readonly Message[]): string => messages.flatMap((message) => (message.forward_origin ? [] : message.text ?? message.caption ?? [])).join("\n").trim();

/** The task a message of Brain is about: its address ends the message, and the address of a question names the question. */
function taskNamed(message: Message | undefined): { readonly slug: string; readonly taskId: string; readonly question?: number } | undefined {
  if (String(message?.from?.id) !== botId()) return undefined;
  const last = (message?.text ?? message?.caption ?? "").trimEnd().split(/\s/u).at(-1) ?? "";
  if (!URL.canParse(last)) return undefined;
  const { pathname, hash } = new URL(last);
  const [w, slug, tasks, taskId] = pathname.split("/").slice(-4);
  return w === "w" && tasks === "tasks" && slug && taskId ? { slug, taskId, ...(hash.startsWith("#q") ? { question: Number(hash.slice(2)) } : {}) } : undefined;
}

/** The workspaces a person may speak to from a chat: active, open to chats, and theirs to start work in. */
const spoken = (gov: Gov, userId: string): WorkspaceSummary[] =>
  visibleWorkspaces(gov, userId).filter((one) => one.status === "active" && roleAtLeast(one.role, "member") && activeManifest(gov, one.id).telegram === true);

/** One message of a linked person, with what is needed to act on it and to answer it. */
class Turn {
  readonly say: Words;
  constructor(readonly gov: Gov, readonly user: User, readonly chat: Chat, readonly key: string) { this.say = WORDS[chat.language]; }

  answer(text: string, more: Readonly<Record<string, unknown>> = {}): Promise<void> { return send(this.gov, this.chat.chatId, text, more); }
  keep(change: Partial<Chat>): void { keepChat(this.gov.db, this.user.id, { ...this.chat, ...change }); }
  run<T extends CommandType>(type: T, input: CommandRequest<T>): Promise<unknown> { return runCommand(this.gov, { user: this.user, ip: "telegram" }, { type, input, idempotencyKey: this.key }); }
  read(workspaceId: string, taskId: string): Promise<Task> { return prepareQuery(this.gov, { user: this.user }, { type: "task.get", input: { workspaceId, taskId, view: "summary" } }).read() as Promise<Task>; }

  /** The command this message became, and what it answered, when the message was read before. */
  before(): { readonly command: string; readonly taskId?: string } | undefined {
    const row = this.gov.db.prepare("SELECT command, response_json AS response FROM idempotency WHERE actor_id=? AND key=?").get(this.user.id, this.key) as { command: string; response: string } | undefined;
    return row && { command: row.command, ...(JSON.parse(row.response) as { taskId?: string }) };
  }

  /** Says that a goal or a question was started. */
  async started(workspaceId: string, taskId: string): Promise<void> {
    const goal = await this.read(workspaceId, taskId);
    const { slug, name } = this.gov.db.prepare("SELECT slug, name FROM workspaces WHERE id=?").get(workspaceId) as { slug: string; name: string };
    await this.answer(`${goal.play === ASK_PLAY ? this.say.asked : this.say.started(name, goal.title)}\n${this.gov.baseUrl}/w/${slug}/tasks/${taskId}`);
  }
  async ask(workspaceId: string, question: string, about?: string, documents?: Documents): Promise<void> {
    const line = question.replace(/\s+/gu, " ");
    const { taskId } = await this.run("task.create", { workspaceId, play: ASK_PLAY, goal: question, title: cutAt(line, 120), inputs: { [ASK_INPUT]: question, ...(about === undefined ? {} : { about }) }, ...(documents ? { documents } : {}) }) as { taskId: string };
    await this.started(workspaceId, taskId);
  }
  async create(workspaceId: string, goal: string, documents?: Documents): Promise<void> {
    const { taskId } = await this.run("task.create", { workspaceId, goal, ...(documents ? { documents } : {}) }) as { taskId: string };
    await this.started(workspaceId, taskId);
  }
}
type Documents = NonNullable<CommandInput<"task.create">["documents"]>;

/** Says something in a chat. What Telegram refuses for good is passed: the person is told nothing, and the next message is read. */
async function send(gov: Gov, chatId: number, text: string, more: Readonly<Record<string, unknown>> = {}): Promise<void> {
  try {
    await askTelegram(gov, "sendMessage", { chat_id: chatId, text: cutAt(text, 4096), link_preview_options: { is_disabled: true }, ...more });
  } catch (e) {
    if (!(e instanceof TelegramRefusal) || e.kind === "later") throw e;
  }
}

/** Fetches what goes with a command; a file that is too large or gone is said, and nothing is started without it. */
async function documentsOf(turn: Turn, material: readonly Material[]): Promise<Documents | undefined | "said"> {
  if (material.length === 0) return undefined;
  const documents: Documents = [];
  for (const one of material) {
    if ("text" in one) { documents.push({ name: one.name, content: Buffer.from(one.text).toString("base64") }); continue; }
    let bytes: Uint8Array | undefined;
    if (one.bytes <= MAX_FILE_BYTES) {
      try {
        bytes = await fetchFile(turn.gov, one.file, MAX_FILE_BYTES);
      } catch (e) {
        if (!(e instanceof TelegramRefusal) || e.kind === "later") throw e;
        await turn.answer(turn.say.unfetched(one.name));
        return "said";
      }
    }
    if (!bytes) { await turn.answer(turn.say.tooLarge(one.name, MAX_FILE_BYTES / 1024 / 1024)); return "said"; }
    documents.push({ name: one.name, content: Buffer.from(bytes).toString("base64") });
  }
  return documents;
}

/** What is said to a goal: an answer when it asked, a question about it, or a direction. */
async function toGoal(turn: Turn, named: NonNullable<ReturnType<typeof taskNamed>>, words: string, material: readonly Material[]): Promise<void> {
  const { gov, say } = turn;
  const workspace = spoken(gov, turn.user.id).find((one) => one.slug === named.slug);
  if (!workspace) throw new BrainError("NOT_FOUND", "this goal's workspace is not open to chats, or not to you");
  const workspaceId = workspace.id;
  const task = await turn.read(workspaceId, named.taskId);
  const goal = task.rootId === task.id ? task : await turn.read(workspaceId, task.rootId);
  const asked = (gov.db.prepare("SELECT id, needs_json AS needs FROM tasks WHERE root_id=? AND state='needs_you'").all(goal.id) as Array<{ id: string; needs: string }>).filter((one) => (JSON.parse(one.needs) as TaskNeed).kind === "answer");
  if (named.question !== undefined) {
    const last = gov.db.prepare("SELECT MAX(seq) AS seq FROM events WHERE subject=? AND type='task.needs_you'").get(`task:${task.id}`) as { seq: number | null };
    if (last.seq !== named.question || !asked.some((one) => one.id === task.id)) return turn.answer(say.late);
  } else if (asksOfGoal(words) && activeManifest(gov, workspaceId).plays[ASK_PLAY]?.inputs["about"]) {
    const documents = await documentsOf(turn, material);
    // A question about an answer goes on about the goal that one was about, when there is one.
    return documents === "said" ? undefined : turn.ask(workspaceId, words, goal.asked?.id ?? goal.id, documents);
  }
  if (asked.length > 0) {
    const waits = asked.find((one) => one.id === task.id) ?? (asked.length === 1 ? asked[0] : undefined);
    if (!waits) return turn.answer(say.several);
    if (material.length > 0 || words === "") return turn.answer(say.wordsOnly);
    await turn.run("task.answer", { workspaceId, taskId: waits.id, answer: words });
    return turn.answer(say.answered(goal.title));
  }
  if (goal.finishedAt !== null) return turn.answer(say.ended);
  const documents = await documentsOf(turn, material);
  if (documents === "said") return;
  await turn.run("task.steer", { workspaceId, taskId: goal.id, ...(words === "" ? {} : { instruction: words }), ...(documents ? { documents } : {}) });
  return turn.answer(say.directed(goal.title));
}

/** Chooses the workspace a chat speaks to, or offers those there are: a button that writes the command, with the address that names it. */
async function choose(turn: Turn, slug: string): Promise<void> {
  const open = spoken(turn.gov, turn.user.id);
  const chosen = open.find((one) => one.slug === slug) ?? (open.length === 1 ? open[0] : undefined);
  if (open.length === 0) return turn.answer(turn.say.none);
  if (!chosen) return turn.answer(turn.say.choose, { reply_markup: { keyboard: open.slice(0, 50).map((one) => [{ text: `/workspace ${one.slug}` }]), one_time_keyboard: true, resize_keyboard: true } });
  turn.keep({ workspaceId: chosen.id });
  return turn.answer(turn.say.speaks(chosen.name), { reply_markup: { remove_keyboard: true } });
}

/** One thing a linked person sent. */
async function hearPerson(turn: Turn, messages: readonly Message[]): Promise<void> {
  const { gov, say, chat } = turn;
  const named = taskNamed(messages[0]?.reply_to_message);
  const before = turn.before();
  if (before) {
    // It was done before Brain stopped: only what it was answered may be missing.
    turn.keep({ waiting: undefined });
    const about = gov.db.prepare("SELECT t.workspace_id AS workspaceId, r.title FROM tasks t JOIN tasks r ON r.id = t.root_id WHERE t.id=?").get(before.taskId ?? named?.taskId) as { workspaceId: string; title: string } | undefined;
    if (!about) return;
    return before.taskId ? turn.started(about.workspaceId, before.taskId) : turn.answer((before.command === "task.answer" ? say.answered : say.directed)(about.title));
  }
  const words = ownWords(messages);
  // In a menu Telegram writes a command with the bot's name after it.
  const [first = "", given = ""] = words.split(/\s+/u);
  const command = /^\/(\w+)/u.exec(first)?.[1];
  if (command === "stop") {
    tx(gov.db, () => endLink(gov.db, turn.user.id, "stopped", { kind: "person", id: turn.user.id }));
    return turn.answer(say.unlinked, { reply_markup: { remove_keyboard: true } });
  }
  if (command === "workspace") return choose(turn, given);
  if (command !== undefined) return turn.answer(say.help);

  const sent = materialOf(messages);
  const replied = messages[0]?.reply_to_message;
  if (named) return toGoal(turn, named, words, sent);
  // A reply to one's own words says nothing Brain can place, unless a file waits for words.
  const waited = chat.waiting && gov.clock.nowMs() - chat.waiting.at < WAITING_MS ? chat.waiting.material : [];
  if (words === "") {
    if (sent.length === 0) return turn.answer(say.unread);
    const material = [...waited, ...sent];
    turn.keep({ waiting: { material, at: gov.clock.nowMs() } });
    return turn.answer(say.material(material.map((one) => one.name).join(", ")));
  }
  if (replied && waited.length === 0 && String(replied.from?.id) !== botId()) return turn.answer(say.which);
  const open = spoken(gov, turn.user.id);
  const workspace = open.find((one) => one.id === chat.workspaceId) ?? (open.length === 1 ? open[0] : undefined);
  if (!workspace) return open.length === 0 ? turn.answer(say.none) : choose(turn, "");
  const documents = await documentsOf(turn, [...waited, ...sent]);
  if (chat.waiting) turn.keep({ waiting: undefined });
  if (documents === "said") return;
  await (asksOfWork(words) && activeManifest(gov, workspace.id).plays[ASK_PLAY] ? turn.ask(workspace.id, words, undefined, documents) : turn.create(workspace.id, words, documents));
}

/** One thing somebody sent: a code that links a chat, a linked person's words, or a stranger's, who is told one line that says nothing of this Brain. */
async function hearOne(gov: Gov, bot: string, group: readonly Update[]): Promise<void> {
  const messages = group.flatMap((update) => update.message ?? []);
  const [first] = messages;
  if (!first) return;
  const language = languageOf(first.from?.language_code);
  const chatId = first.chat.id;
  // Said once or not at all: nobody Brain does not know holds up what linked people say.
  const stranger = (): Promise<void> => send(gov, chatId, WORDS[language].stranger).catch((e: unknown) => { if (!(e instanceof TelegramRefusal)) throw e; });
  if (first.chat.type !== "private") return stranger();
  const code = /^\/start\s+([\w-]{20,64})$/u.exec(first.text?.trim() ?? "")?.[1];
  const key = `telegram:${bot}:${group[0]?.update_id}`;
  if (code !== undefined) {
    const user = tx(gov.db, () => useCode(gov, code, { chatId, workspaceId: null, language }));
    if (user) {
      const turn = new Turn(gov, user, { chatId, workspaceId: null, language }, key);
      await turn.answer(`${turn.say.linked(user.name)}\n\n${turn.say.help}`);
      return choose(turn, "");
    }
  }
  const linked = linkedChats(gov.db).find((one) => one.chat.chatId === chatId);
  const user = linked && personOf(gov.db, linked.userId);
  if (!linked || !user) return stranger();
  if (linked.chat.language !== language) keepChat(gov.db, user.id, { ...linked.chat, language });
  const turn = new Turn(gov, user, { ...linked.chat, language }, key);
  try {
    await hearPerson(turn, messages);
  } catch (e) {
    if (e instanceof TelegramRefusal) throw e;
    if (!(e instanceof BrainError)) log("error", "telegram.message_failed", errorFields(e));
    await turn.answer(e instanceof BrainError ? turn.say.refused(e.message) : turn.say.broken);
  }
}

const tried = new WeakMap<Gov, { readonly id: number; readonly times: number }>();

/** Asks Telegram once for what people said, and acts on it: each thing is done and answered before the place in the messages moves past it. */
export async function hear(gov: Gov, hold = HOLD_SECONDS, wait = TOGETHER_MS): Promise<void> {
  const bot = botId();
  if (bot === undefined) return;
  const kept = JSON.parse(getInstance(gov.db, "telegram_next") ?? "{}") as { bot?: string; next?: number; at?: number };
  const offset = kept.bot === bot && gov.clock.nowMs() - (kept.at ?? 0) < NUMBERED_MS ? { offset: kept.next } : {};
  const ask = (timeout: number): Promise<Update[]> => askTelegram(gov, "getUpdates", { ...offset, timeout, allowed_updates: ["message"] }, (timeout + 10) * 1000);
  if ((await ask(hold)).length === 0) return;
  await delay(wait);
  for (const group of together(await ask(0))) {
    const last = (group.at(-1) as Update).update_id;
    if (!gov.db.open) return;
    try {
      await hearOne(gov, bot, group);
    } catch (e) {
      const times = (tried.get(gov)?.id === last ? tried.get(gov)?.times ?? 0 : 0) + 1;
      tried.set(gov, { id: last, times });
      if (times < TRIES) throw e;
      log("error", "telegram.message_passed", errorFields(e));
    }
    if (!gov.db.open) return;
    setInstance(gov.db, "telegram_next", JSON.stringify({ bot, next: last + 1, at: gov.clock.nowMs() }));
  }
}

/** Listens for as long as the Governor runs, more slowly while Telegram cannot be reached. */
async function listen(gov: Gov): Promise<void> {
  for (let failures = 0; gov.db.open;) {
    const began = performance.now();
    try {
      await hear(gov);
      failures = 0;
      // Telegram holds an empty answer back; anything that gives one at once is still asked only once a second.
      await delay(Math.max(0, 1000 - (performance.now() - began)));
    } catch (e) {
      if (!gov.db.open) return;
      log("warn", "telegram.unheard", e instanceof TelegramRefusal ? { why: e.message } : errorFields(e));
      await delay(Math.min(RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)] as number, 300_000));
      failures += 1;
    }
  }
}

export function registerTelegram({ gov, atStart }: Governor): void {
  if (botId() !== undefined) atStart("telegram.listen", () => listen(gov));
  else if (process.env["BRAIN_TELEGRAM_TOKEN"]) log("error", "telegram.not_a_token", { variable: "BRAIN_TELEGRAM_TOKEN" });
}
