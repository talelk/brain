import type { Gov } from "../dispatch";
import { log } from "../log";

/**
 * Requests to Telegram (docs/model.md, "Talking to Brain from a chat"). The bot's token is part of every address, so all of them are made
 * here: what goes wrong is said in fixed words, and the error of a request, which may quote its address, goes no further.
 */
const SERVER = "https://api.telegram.org";
const TOKEN = /^(\d{5,20}):[\w-]{30,100}$/u;

/** The bot this Brain has: its number and its token; undefined when none is set or what is set is not a bot's token. */
function botOf(): { readonly id: string; readonly token: string } | undefined {
  const token = process.env["BRAIN_TELEGRAM_TOKEN"]?.trim() ?? "";
  const id = TOKEN.exec(token)?.[1];
  return id === undefined ? undefined : { id, token };
}
export const botId = (): string | undefined => botOf()?.id;

/**
 * Telegram did not do what it was asked. `later`: the same may work in a while; `gone`: this chat is closed to the bot (it was blocked);
 * `refused`: asked again, it would be refused again.
 */
export class TelegramRefusal extends Error {
  constructor(message: string, readonly kind: "later" | "gone" | "refused") { super(message); }
}

async function request(gov: Gov, path: (token: string) => string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const bot = botOf();
  if (!bot) throw new TelegramRefusal("this Brain has no Telegram bot", "later");
  try {
    return await gov.fetch(`${SERVER}${path(bot.token)}`, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new TelegramRefusal("it did not answer", "later");
  }
}

/** Calls a method of the bot API. A form is sent as it is, for a file; anything else as JSON. */
export async function askTelegram<T>(gov: Gov, method: string, body: FormData | Readonly<Record<string, unknown>>, timeoutMs = 20_000): Promise<T> {
  const response = await request(gov, (token) => `/bot${token}/${method}`, { method: "POST", ...(body instanceof FormData ? { body } : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }, timeoutMs);
  const answer = await response.json().catch(() => null) as { ok?: unknown; result?: unknown; description?: unknown } | null;
  if (response.ok && answer?.ok === true) return answer.result as T;
  const why = typeof answer?.description === "string" ? answer.description.replaceAll(botOf()?.token ?? "\n", "[token]") : "";
  log("warn", "telegram.refused", { method, status: response.status, why });
  const gone = response.status === 403 || (response.status === 400 && /chat not found/iu.test(why));
  // Of the answers below 500 these say nothing of what was asked: a wrong token (401, 404), another reader of the same bot (409), too much at once (429).
  const later = response.ok || response.status >= 500 || [401, 404, 409, 429].includes(response.status);
  throw new TelegramRefusal(`it answered ${response.status}`, gone ? "gone" : later ? "later" : "refused");
}

/** The bytes of a file a person sent, at most `max` of them; undefined when it is larger. */
export async function fetchFile(gov: Gov, fileId: string, max: number): Promise<Uint8Array | undefined> {
  const { file_path: path } = await askTelegram<{ file_path?: string }>(gov, "getFile", { file_id: fileId });
  if (path === undefined) throw new TelegramRefusal("it did not say where the file is", "refused");
  const response = await request(gov, (token) => `/file/bot${token}/${path.split("/").map(encodeURIComponent).join("/")}`, {}, 60_000);
  if (!response.ok) throw new TelegramRefusal(`it answered ${response.status}`, response.status >= 500 || response.status === 429 ? "later" : "refused");
  const pieces: Uint8Array[] = [];
  const reader = response.body?.getReader();
  try {
    for (let bytes = 0; ;) {
      const piece = (await reader?.read())?.value;
      if (!piece) break;
      bytes += piece.byteLength;
      if (bytes > max) { await reader?.cancel(); return undefined; }
      pieces.push(piece);
    }
  } catch {
    throw new TelegramRefusal("it did not answer", "later");
  }
  return Buffer.concat(pieces);
}

const names = new Map<string, string>();
/** The name of the bot, which the address that links a chat holds. Asked once. */
export async function botName(gov: Gov): Promise<string> {
  const id = botId() ?? "";
  const name = names.get(id) ?? (await askTelegram<{ username: string }>(gov, "getMe", {}, 10_000)).username;
  names.set(id, name);
  return name;
}
