import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";

/**
 * How long a page takes to show its heading with nothing kept from before, on a throttled network and processor (Chromium), and how busy a
 * page that stands open keeps the processor. Used by `scripts/bench-resources.ts`.
 */
export interface Profile { readonly name: string; readonly latencyMs: number; readonly downMbit: number; readonly cpu: number }
export const PROFILES = {
  /** The profile of the audit: a good connection and a modest machine. */
  audit: { name: "10 Mbit/s, 40 ms, CPU x4", latencyMs: 40, downMbit: 10, cpu: 4 },
  /** The reference slow connection of the screen budget. */
  slow: { name: "1.6 Mbit/s, 150 ms", latencyMs: 150, downMbit: 1.6, cpu: 1 },
} as const satisfies Record<string, Profile>;

export interface Screen { readonly name: string; readonly path: string; readonly signedOut?: boolean }
export interface Shown { readonly screen: string; readonly headingMs: number; readonly kilobytes: number; readonly requests: number }

export const browser = (): Promise<Browser> => chromium.launch();

async function context(on: Browser, url: string, cookie: string | undefined): Promise<BrowserContext> {
  const made = await on.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-GB" });
  if (cookie) await made.addCookies(cookie.split("; ").map((one) => ({ name: one.slice(0, one.indexOf("=")), value: one.slice(one.indexOf("=") + 1), url })));
  // The first heading drawn, in the page's own time since the navigation began. Written as text: a function handed over would carry the
  // helpers tsx adds to it, which the page does not have.
  await made.addInitScript({ content: `(() => {
    const seen = () => { if (document.querySelector("h1")?.getClientRects().length) window.heading = performance.now(); else requestAnimationFrame(seen); };
    requestAnimationFrame(seen);
  })();` });
  return made;
}

async function throttle(page: Page, profile: Profile): Promise<void> {
  const session = await page.context().newCDPSession(page);
  await session.send("Network.enable");
  await session.send("Network.emulateNetworkConditions", { offline: false, latency: profile.latencyMs, downloadThroughput: (profile.downMbit * 1_000_000) / 8, uploadThroughput: (profile.downMbit * 1_000_000) / 16 });
  await session.send("Emulation.setCPUThrottlingRate", { rate: profile.cpu });
}

/** The median of `runs` cold loads of each screen. */
export async function firstScreens(on: Browser, url: string, cookie: string, screens: readonly Screen[], profile: Profile, runs = 3): Promise<Shown[]> {
  const shown: Shown[] = [];
  for (const screen of screens) {
    const times: Array<Omit<Shown, "screen">> = [];
    for (let run = 0; run < runs; run += 1) {
      const own = await context(on, url, screen.signedOut ? undefined : cookie);
      const page = await own.newPage();
      await throttle(page, profile);
      await page.goto(`${url}${screen.path}`, { waitUntil: "commit" });
      try { await page.waitForFunction("window.heading !== undefined", undefined, { timeout: 60_000 }); } catch (error) {
        throw new Error(`${screen.name} showed no heading under ${profile.name}: ${(await page.textContent("body"))?.slice(0, 400)}`, { cause: error });
      }
      times.push(await page.evaluate<Omit<Shown, "screen">>(`(() => {
        const heading = window.heading;
        const loaded = [...performance.getEntriesByType("navigation"), ...performance.getEntriesByType("resource")].filter((entry) => entry.responseEnd <= heading);
        return { headingMs: Math.round(heading), kilobytes: Math.round(loaded.reduce((sum, entry) => sum + entry.transferSize, 0) / 1024), requests: loaded.length };
      })()`));
      await own.close();
    }
    times.sort((a, b) => a.headingMs - b.headingMs);
    shown.push({ screen: screen.name, ...(times[Math.floor(times.length / 2)] as Omit<Shown, "screen">) });
  }
  return shown;
}

/** The share of one throttled core a page takes while it stands open, in percent: the time its tasks run, over `seconds`. */
export async function steadyCpu(on: Browser, url: string, cookie: string, path: string, rate = 4, seconds = 10): Promise<number> {
  const own = await context(on, url, cookie);
  const page = await own.newPage();
  const session = await own.newCDPSession(page);
  await session.send("Performance.enable");
  await session.send("Emulation.setCPUThrottlingRate", { rate });
  await page.goto(`${url}${path}`);
  await page.locator("h1").first().waitFor();
  await page.waitForTimeout(6000);
  const busy = async (): Promise<number> => (await session.send("Performance.getMetrics")).metrics.find((metric) => metric.name === "TaskDuration")?.value ?? 0;
  const before = await busy();
  const from = Date.now();
  await page.waitForTimeout(seconds * 1000);
  const share = ((await busy()) - before) / ((Date.now() - from) / 1000);
  await own.close();
  return Math.round(share * 1000) / 10;
}
