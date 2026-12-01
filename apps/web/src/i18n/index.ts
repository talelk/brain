import { createSignal } from "solid-js";
import type { en } from "./en";
import { LOCALE_KEY, localeFrom } from "../lib/first";

/**
 * The message catalogue. Screens ask for a key, never for text, so the vocabulary of GLOSSARY.md lives in one file per language.
 * English is the source: its keys are the type every language must fill. Each language is a chunk of its own, and a page downloads only
 * the one it is read in, which starts coming with the first request (lib/first.ts).
 */
export type Locale = "en" | "fr" | "ar";
export type MessageKey = keyof typeof en;
export type Catalog = Readonly<Record<MessageKey, string>> & Readonly<Record<string, string>>;
/** A counted message: `<base>_one` and `<base>_other` exist (French and Arabic add the forms they need). */
export type PluralBase = { [K in MessageKey]: K extends `${infer B}_other` ? B : never }[MessageKey];
type Params = Readonly<Record<string, string | number>>;

export const LOCALES: readonly { id: Locale; label: string; dir: "ltr" | "rtl" }[] = [
  { id: "en", label: "English", dir: "ltr" },
  { id: "fr", label: "Français", dir: "ltr" },
  { id: "ar", label: "العربية", dir: "rtl" },
];

const loaded: Partial<Record<Locale, Readonly<Record<string, string>>>> = {};
const [ready, setReady] = createSignal(0);

/** `?lang=` (remembered), else the saved choice, else the browser's language, else English. */
function detect(): Locale {
  try {
    const forced = new URLSearchParams(location.search).get("lang");
    const found = localeFrom(forced, localStorage.getItem(LOCALE_KEY), navigator.language);
    if (forced === found) localStorage.setItem(LOCALE_KEY, found);
    return found;
  } catch { return localeFrom(null, null, navigator.language); /* storage blocked: use the browser's language */ }
}

const [locale, setLocaleSignal] = createSignal<Locale>(detect());
export { locale };
export const direction = (): "ltr" | "rtl" => (locale() === "ar" ? "rtl" : "ltr");

export async function loadLocale(next: Locale): Promise<void> {
  if (!loaded[next]) {
    loaded[next] = next === "fr" ? (await import("./fr")).fr : next === "ar" ? (await import("./ar")).ar : (await import("./en")).en;
    setReady((count) => count + 1);
  }
}

export function setLocale(next: Locale): void {
  try { localStorage.setItem(LOCALE_KEY, next); } catch { /* a per-browser convenience only */ }
  void loadLocale(next).then(() => {
    setLocaleSignal(next);
    document.documentElement.lang = next;
    document.documentElement.dir = direction();
  });
}

const catalog = (): Readonly<Record<string, string>> => { ready(); return loaded[locale()] ?? NONE; };
/** Before a language has arrived, which main.tsx waits for before it draws anything. */
const NONE: Readonly<Record<string, string>> = {};
const fill = (template: string, params?: Params): string => (params ? template.replace(/\{(\w+)\}/gu, (whole, name: string) => (name in params ? String(params[name]) : whole)) : template);

/** One message in the current language. */
export function t(key: MessageKey, params?: Params): string {
  return fill(catalog()[key] ?? key, params);
}

/** A message whose key is built at run time (a state, an error code); `fallback` when there is none. */
export function tKey(key: string, fallback: string, params?: Params): string {
  return fill(catalog()[key] ?? fallback, params);
}

/** A counted message, by the language's own plural rules; `{n}` is the count. */
export function tn(base: PluralBase, count: number, params?: Params): string {
  const category = new Intl.PluralRules(locale()).select(count);
  const messages = catalog();
  return fill(messages[`${base}_${category}`] ?? messages[`${base}_other`] ?? base, { n: count, ...params });
}

/** The Intl locale for dates and numbers: Latin digits everywhere, day before month. */
export const intlLocale = (): string => (locale() === "fr" ? "fr-FR" : locale() === "ar" ? "ar-TN" : "en-GB");

/** The text a file wrote for people in the current language (`[translations.fr]`, `[translations.ar]`), else its English. `path` names the key, such as `["description"]` or `["inputs", name, "description"]`. */
export function human(translations: unknown, path: readonly string[], english: string): string {
  let at: unknown = (translations as Record<string, unknown> | undefined)?.[locale()];
  for (const key of path) at = (at as Record<string, unknown> | undefined)?.[key];
  return typeof at === "string" && at !== "" ? at : english;
}
