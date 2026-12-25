import { RETRY_DELAYS_MS, type DailyDigest, type DeliveryHealth, type JsonValue, type TaskNeed } from "@brain/contracts";
import type { Governor } from "../app";
import { getInstance, setInstance, tx } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { errorFields, log } from "../log";
import { isTrying } from "../evaluation/proposal";
import { progressOf, progressWords } from "../tasks/progress";
import { BY_RULE } from "../trust/approvals";
import type { TaskRow } from "../tasks/rows";
import { activeManifest } from "../workspace/store";
import { sendCard, sendDigest } from "./teams";
import { botId } from "./telegram";
import { tellChats } from "./telegram-tell";
import { sendEvent } from "./webhook";

/**
 * What a workspace's Teams channel, its webhook and the linked chats are told (docs/architecture.md section 9): every task that comes to need a person and every goal that is
 * done or failed. The audit log is what is to be sent. Each workspace keeps, for each channel, the number of the last event it delivered
 * (`instance` keys `<channel>_cursor:<workspace>`), and moves it only once the other side has taken the event: a stop, a crash
 * or a receiver that is down loses nothing, and an event is delivered at least once, in order. One delivery is under way for each workspace and channel, so a
 * receiver that is slow or silent holds up its own events alone. A delivery that fails is tried again with growing waits. An event that is a day old, on a
 * channel that has been failing for a day, is recorded as `webhook.failed` and given up, and the next one goes: a receiver that is down never holds an event
 * back for more than about a day.
 */
type Channel = DeliveryHealth["channel"];
const CHANNELS: readonly Channel[] = ["teams", "webhook", "telegram"];
const GIVE_UP_AFTER_MS = 24 * 3600_000;
/** The most events one page of the reader looks at, and the most Health counts. */
const PAGE = 1000;
/** The events that are sent. Nothing of an evaluation is told: its tasks are not real work. */
const TOLD = "((type = 'task.needs_you' OR (type IN ('task.done', 'task.failed') AND json_extract(payload_json, '$.root') = 1)) AND json_type(payload_json, '$.evaluation') IS NULL)";
/** What a channel is sent: Teams is also sent the daily digest, which is for people (docs/model.md, "The daily digest"). */
const sentOn = (channel: Channel): string => (channel === "teams" ? `(${TOLD} OR type = 'workspace.digest')` : TOLD);
/** Whatever is sent on some channel. */
const SENT = sentOn("teams");

interface Cursor {
  /** The last event delivered, or given up. */
  readonly seq: number;
  /** Failed tries of the event after it. */
  readonly tries: number;
  readonly nextAt: number;
  /** When the channel last began to fail; null once a delivery gets through. */
  readonly since: number | null;
  /** Why the last try that failed did, until one gets through. */
  readonly error: string | null;
  /** Of an event for several people whose try failed: who was told already. */
  readonly told?: readonly string[];
}
const fresh = (seq: number): Cursor => ({ seq, tries: 0, nextAt: 0, since: null, error: null });
const keyOf = (channel: Channel, workspaceId: string): string => `${channel}_cursor:${workspaceId}`;
const cursorOf = (gov: Gov, key: string): Cursor | undefined => { const value = getInstance(gov.db, key); return value === undefined ? undefined : JSON.parse(value) as Cursor; };
const save = (gov: Gov, key: string, cursor: Cursor): void => setInstance(gov.db, key, JSON.stringify(cursor));
const drop = (gov: Gov, key: string): void => void gov.db.prepare("DELETE FROM instance WHERE key=?").run(key);
const headOf = (gov: Gov): number => (gov.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM events").get() as { seq: number }).seq;

/** Whether a workspace is told anything through a channel: it is active and its `brain.toml` names it; for Telegram this Brain has a bot too. */
function named(gov: Gov, workspaceId: string, channel: Channel): boolean {
  const row = gov.db.prepare("SELECT status FROM workspaces WHERE id=?").get(workspaceId) as { status: string } | undefined;
  return row?.status === "active" && Boolean(activeManifest(gov, workspaceId)[channel]) && (channel !== "telegram" || botId() !== undefined);
}

/**
 * Reads what was recorded since it last looked (`cards_through`), to find the workspaces with something new to send. A channel that has no cursor yet starts just
 * before the first such event: a channel that is newly named is sent no history. A page and the place it was read to are written together.
 */
function notice(gov: Gov): void {
  for (let more = true; more;) {
    const through = Number(getInstance(gov.db, "cards_through") ?? 0);
    const head = headOf(gov);
    if (head <= through) return;
    more = tx(gov.db, () => {
      const page = gov.db.prepare(`SELECT seq, workspace_id AS workspaceId FROM events WHERE seq > ? AND seq <= ? AND ${SENT} ORDER BY seq LIMIT ${PAGE}`).all(through, head) as Array<{ seq: number; workspaceId: string | null }>;
      const seen = new Set<string>();
      for (const { seq, workspaceId } of page) {
        if (workspaceId === null || seen.has(workspaceId)) continue;
        seen.add(workspaceId);
        for (const channel of CHANNELS) {
          const key = keyOf(channel, workspaceId);
          if (!named(gov, workspaceId, channel)) drop(gov, key);
          else if (!cursorOf(gov, key)) save(gov, key, fresh(seq - 1));
        }
      }
      const full = page.length === PAGE;
      setInstance(gov.db, "cards_through", String(full ? (page.at(-1) as { seq: number }).seq : head));
      return full;
    });
  }
}

interface Row { readonly seq: number; readonly type: string; readonly subject: string; readonly payload: string; readonly at: number }

/**
 * The longest a card of a decision Brain may still take by itself is held back: the channel's later cards wait behind it, so a trial that
 * runs longer is told of as any decision is.
 */
const HOLD_MAX_MS = 5 * 60_000;

/**
 * A decision Brain may take by itself (docs/model.md, "What Brain accepts by itself") is no person's to be told of while its trial runs:
 * `hold` while a safe change waits for its trial where the workspace's rule is on, for at most `HOLD_MAX_MS`; `skip` once the rule decided
 * it; nothing otherwise. The trial is started in the transaction that asks for the approval, so it is there before the card is.
 */
function ruleMayDecide(gov: Gov, workspaceId: string, row: Row): "hold" | "skip" | undefined {
  if (row.type !== "task.needs_you") return undefined;
  const need = (JSON.parse(row.payload) as { need?: TaskNeed }).need;
  if (need?.kind !== "approval") return undefined;
  const approval = gov.db.prepare("SELECT state, decided_by AS by, json_extract(subject_json, '$.safe') AS safe FROM approvals WHERE id=?").get(need.approvalId) as { state: string; by: string | null; safe: number | null } | undefined;
  if (approval?.by === BY_RULE) return "skip";
  if (approval?.state !== "pending" || approval.safe !== 1 || !activeManifest(gov, workspaceId).learning.auto_accept) return undefined;
  return gov.clock.nowMs() - row.at < HOLD_MAX_MS && isTrying(gov, need.approvalId) ? "hold" : undefined;
}

/**
 * Whether the goal that this event ended came out in part: the proof of that very ending, written in the transaction that ended it and so
 * the next of the goal in the log, leaves a call with an effect open.
 */
const doneInPart = (gov: Gov, ended: Row): boolean => (gov.db.prepare("SELECT json_type(payload_json, '$.calls') AS calls FROM events WHERE subject = ? AND type = 'task.proved' AND seq > ? ORDER BY seq LIMIT 1").get(ended.subject, ended.seq) as { calls: string | null } | undefined)?.calls != null;

/** Sends one event through a channel; the reason when the other side did not take it. `told`: the people told of it, who are not told again. */
async function send(gov: Gov, workspaceId: string, channel: Channel, row: Row, told: Set<string>): Promise<string | null> {
  const { slug } = gov.db.prepare("SELECT slug FROM workspaces WHERE id=?").get(workspaceId) as { slug: string };
  if (row.type === "workspace.digest") return sendDigest(gov, workspaceId, JSON.parse(row.payload) as DailyDigest, `${gov.baseUrl}/w/${slug}/inbox`);
  const payload = JSON.parse(row.payload) as { title: string; root: boolean; need?: TaskNeed };
  const taskId = row.subject.slice("task:".length);
  const url = `${gov.baseUrl}/w/${slug}/tasks/${taskId}`;
  const inPart = row.type === "task.done" && doneInPart(gov, row) ? { inPart: true as const } : {};
  if (channel === "telegram") {
    const goal = gov.db.prepare("SELECT r.* FROM tasks t JOIN tasks r ON r.id = t.root_id WHERE t.id=?").get(taskId) as TaskRow | undefined;
    return goal ? tellChats(gov, goal, { seq: row.seq, type: row.type, taskId, need: payload.need, inPart: "inPart" in inPart, url }, told) : null;
  }
  const { webhook } = activeManifest(gov, workspaceId);
  // What the goal has achieved by now, as the record counts it: said of a goal's end and of a goal that paused for a person.
  const root = payload.root || payload.need?.kind === "checkpoint" ? gov.db.prepare("SELECT r.* FROM tasks t JOIN tasks r ON r.id = t.root_id WHERE t.id=?").get(taskId) as TaskRow | undefined : undefined;
  const progress = root ? progressOf(gov, root) : undefined;
  if (channel === "teams" || !webhook) return sendCard(gov, workspaceId, { type: row.type, title: payload.title, ...(payload.need ? { need: payload.need } : {}), ...inPart, ...(progress ? { progress: progressWords(progress) } : {}), url });
  return sendEvent(gov, webhook, { id: row.seq, type: row.type, atMs: row.at, workspaceId, workspaceSlug: slug, taskId, data: { title: payload.title, goal: payload.root, ...(payload.need ? { need: payload.need.kind } : {}), ...inPart, ...(progress ? { progress } : {}), url } });
}

/** How far each channel was looked through without finding an event to send, so that nothing is read twice. Kept in memory: it only saves reading. */
const looked = new WeakMap<Gov, Map<string, number>>();

/** Delivers, one after the other, what a workspace has waiting on a channel, until nothing waits or a try fails. */
async function deliver(gov: Gov, workspaceId: string, channel: Channel): Promise<void> {
  const key = keyOf(channel, workspaceId);
  const through = looked.get(gov) ?? new Map<string, number>();
  looked.set(gov, through);
  // A Governor that is closing writes nothing more; what was under way is sent again by the next one.
  while (gov.db.open) {
    const cursor = cursorOf(gov, key);
    if (!cursor || cursor.nextAt > gov.clock.nowMs()) return;
    if (!named(gov, workspaceId, channel)) return drop(gov, key);
    const head = headOf(gov);
    const row = gov.db.prepare(`SELECT seq, type, subject, payload_json AS payload, created_at_ms AS at FROM events WHERE workspace_id=? AND seq > ? AND ${sentOn(channel)} ORDER BY seq LIMIT 1`)
      .get(workspaceId, Math.max(cursor.seq, through.get(key) ?? 0)) as Row | undefined;
    if (!row) { through.set(key, head); return; }
    const rule = ruleMayDecide(gov, workspaceId, row);
    if (rule === "skip") { save(gov, key, { ...cursor, seq: row.seq }); continue; }
    // Looked at again at the next round of deliveries (every 3 s), with nothing written: Health sees no channel failing.
    if (rule === "hold") return;
    const told = new Set(cursor.told);
    const problem = await send(gov, workspaceId, channel, row, told);
    if (!gov.db.open) return;
    const latest = cursorOf(gov, key);
    // The channel was dropped, or dropped and named again, while the event was under way.
    if (!latest || latest.seq !== cursor.seq) return;
    if (problem === null) { save(gov, key, fresh(row.seq)); continue; }
    const now = gov.clock.nowMs();
    const since = latest.since ?? now;
    if (now - since < GIVE_UP_AFTER_MS || now - row.at < GIVE_UP_AFTER_MS) {
      const wait = RETRY_DELAYS_MS[Math.min(latest.tries, RETRY_DELAYS_MS.length - 1)] as number;
      return save(gov, key, { seq: latest.seq, tries: latest.tries + 1, nextAt: now + wait, since, error: problem, ...(told.size > 0 ? { told: [...told] } : {}) });
    }
    const failed: JsonValue = { channel, event: row.seq, type: row.type, ...(row.subject.startsWith("task:") ? { taskId: row.subject.slice("task:".length) } : {}), message: problem };
    tx(gov.db, () => {
      append(gov.db, { type: "webhook.failed", workspaceId, subject: `workspace:${workspaceId}`, payload: failed, actor: SYSTEM });
      // The channel is failing still: the next one is tried at once, and given up at once only if it too has waited a day.
      save(gov, key, { seq: row.seq, tries: latest.tries, nextAt: 0, since, error: problem });
    });
  }
}

const underWay = new WeakMap<Gov, Map<string, Promise<void>>>();

/**
 * Looks at what is new and starts every delivery that is due and not already under way. It returns at once: nothing waits for a receiver.
 */
export function deliverNotifications(gov: Gov): void {
  notice(gov);
  const mine = underWay.get(gov) ?? new Map<string, Promise<void>>();
  underWay.set(gov, mine);
  for (const channel of CHANNELS) {
    const prefix = `${channel}_cursor:`;
    // `;` is the character after `:`, so this is every key of the channel.
    for (const { key } of gov.db.prepare("SELECT key FROM instance WHERE key >= ? AND key < ?").all(prefix, `${channel}_cursor;`) as Array<{ key: string }>) {
      if (mine.has(key)) continue;
      mine.set(key, deliver(gov, key.slice(prefix.length), channel)
        .catch((e: unknown) => log("error", "delivery.failed", { channel, workspaceId: key.slice(prefix.length), ...errorFields(e) }))
        .finally(() => mine.delete(key)));
    }
  }
}

/** Resolves when every delivery under way has ended. */
export const deliveriesSettled = async (gov: Gov): Promise<void> => { await Promise.all([...(underWay.get(gov)?.values() ?? [])]); };

/** How each channel a workspace names is doing, for Health. */
export function deliveryHealth(gov: Gov, workspaceId: string): DeliveryHealth[] {
  return CHANNELS.filter((channel) => named(gov, workspaceId, channel)).map((channel) => {
    const cursor = cursorOf(gov, keyOf(channel, workspaceId));
    const waiting = cursor ? (gov.db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM events WHERE workspace_id=? AND seq > ? AND ${sentOn(channel)} LIMIT ${PAGE})`).get(workspaceId, cursor.seq) as { n: number }).n : 0;
    return { channel, waiting, lastError: cursor?.error ?? null, failingSince: cursor?.since ?? null, nextTryAt: cursor && cursor.nextAt > 0 ? cursor.nextAt : null };
  });
}

/** What waits for this workspace is tried at once: its files or a secret changed, which may be the repair. */
export function retryNow(gov: Gov, workspaceId: string): void {
  for (const channel of CHANNELS) {
    const key = keyOf(channel, workspaceId);
    const cursor = cursorOf(gov, key);
    if (cursor && cursor.nextAt > 0) save(gov, key, { ...cursor, nextAt: 0 });
  }
}

export function registerOutbox(governor: Governor): void {
  const { gov } = governor;
  gov.onActivate.push((workspaceId, manifest) => {
    // A channel `brain.toml` no longer names forgets where it was.
    for (const channel of CHANNELS) if (!manifest[channel]) drop(gov, keyOf(channel, workspaceId));
    retryNow(gov, workspaceId);
  });
  governor.every("notifications.deliver", 3_000, () => deliverNotifications(gov));
}
