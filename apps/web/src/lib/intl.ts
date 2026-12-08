/**
 * A formatter of `Intl` made once for a language and a form. Building one costs far more than using it (a weekday-by-hour grid asked for 1,176 of them in a
 * single draw, 100 ms of a page's first task), and a list of hundreds of rows says a time, an amount or a day in each.
 */
const made = new Map<string, unknown>();
export function intl<T, O extends object>(kind: new (locales?: string | string[], options?: O) => T, locale: string, options?: O): T {
  const key = `${kind.name} ${locale} ${JSON.stringify(options ?? null)}`;
  let found = made.get(key) as T | undefined;
  if (found === undefined) { found = new kind(locale, options); made.set(key, found); }
  return found;
}
