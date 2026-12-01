import { beforeAll, describe, expect, it, vi } from "vitest";
import { costWords } from "../../apps/governor/src/trust/usage";
import { loadLocale, locale, setLocale } from "../../apps/web/src/i18n";
import { cpusUsed, memoryUsed, span } from "../../apps/web/src/lib/amounts";
import { costOf, duration, exactMoney, money, spentSentence } from "../../apps/web/src/lib/format";

/** How money, time and capacity read (docs/model.md, "Cost"): what was priced or took time never reads as nothing. */
beforeAll(() => loadLocale("en"));

describe("money and time", () => {
  it("says under a cent and under a second, and keeps a true nothing as nothing", () => {
    expect([money(0), money(1), money(9_999), money(10_000), money(1_234_500_000)]).toEqual(["$0.00", "under $0.01", "under $0.01", "$0.01", "$1,234.50"]);
    // An amount somebody set, or one read beside another, is said in full.
    expect([exactMoney(0), exactMoney(1), exactMoney(3_000), exactMoney(5_000_000)]).toEqual(["$0.00", "$0.000001", "$0.003", "$5.00"]);
    expect([duration(0), duration(1), duration(999), duration(1_000), span(400), span(90_000)]).toEqual(["0 seconds", "under a second", "under a second", "1 second", "under a second", "2 minutes"]);
  });

  it("says the same in the documents Brain writes itself, to as many places as they give", () => {
    expect([costWords(0), costWords(1), costWords(10_000), costWords(0, 4), costWords(99, 4), costWords(300, 4)]).toEqual(["$0.00", "under $0.01", "$0.01", "$0.0000", "under $0.0001", "$0.0003"]);
  });

  it("never says at least under a cent, and starts a sentence with a capital", () => {
    expect([costOf({ microUsd: 400, unpriced: true }), costOf({ microUsd: 20_000, unpriced: true }), costOf({ microUsd: 0, unpriced: true }), costOf({ microUsd: 400 })])
      .toEqual(["under $0.01, not all priced", "at least $0.02", "not priced", "under $0.01"]);
    expect([spentSentence({ microUsd: 400 }, "2 seconds"), spentSentence({ microUsd: 20_000, unpriced: true }, "2 seconds"), spentSentence({ microUsd: 0, unpriced: true }, "2 seconds"), spentSentence({ microUsd: 400 }, undefined), spentSentence({ microUsd: 400, unpriced: true }, undefined), spentSentence({ microUsd: 0 }, undefined)])
      .toEqual(["Under $0.01, 2 seconds of work.", "At least $0.02, 2 seconds of work.", "2 seconds of work, cost not priced.", "Under $0.01 spent.", "Spent under $0.01, not all priced.", undefined]);
  });

  it("says a unit once where one serves what is used and what there is", () => {
    expect([cpusUsed(0, 4_000), cpusUsed(500, 4_000)]).toEqual([{ used: "0", total: "4 CPUs" }, { used: "0.5", total: "4 CPUs" }]);
    expect([memoryUsed(0, 8_192), memoryUsed(2_048, 8_192), memoryUsed(512, 4_096), memoryUsed(256, 512)].map((one) => `${one.used} of ${one.total}`))
      .toEqual(["0 of 8 GB", "2 of 8 GB", "512 MB of 4 GB", "256 of 512 MB"]);
  });

  it("keeps money in one left-to-right piece in Arabic, with none of the marks that carry the dollar sign away", async () => {
    await loadLocale("ar");
    vi.stubGlobal("document", { documentElement: {} });
    setLocale("ar");
    await vi.waitFor(() => expect(locale()).toBe("ar"));
    for (const said of [exactMoney(0), exactMoney(-2_000_000)]) {
      expect(said.startsWith("\u2066")).toBe(true);
      expect(said.endsWith("\u2069")).toBe(true);
      expect(said).not.toMatch(/[\u061c\u200e\u200f]/u);
      expect(said).toContain("US$");
    }
    expect(money(1)).toMatch(/^أقل من \u2066/u);
    expect(duration(1)).toBe("أقل من ثانية");
  });
});
