/**
 * The web app's words are a chunk of their own, which main.tsx waits for before it draws; the tests of its pure parts wait the same way, in
 * English whatever the machine's language.
 */
Object.defineProperty(navigator, "language", { value: "en-GB", configurable: true });
const { loadLocale } = await import("../apps/web/src/i18n");
await loadLocale("en");

export {};
