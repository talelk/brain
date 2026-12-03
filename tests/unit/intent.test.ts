import { describe, expect, it } from "vitest";
import { habitOf, understand, type Known, type Mode, type Reason } from "../../apps/web/src/lib/intent";

/** The composer's reading of typed words (docs/model.md, "The composer"): fixed rules, the same in English, French and Arabic. */
const plays = [
  { name: "dependency-check", title: "Dependency check", description: "Looks up the dependencies and reports the known vulnerabilities." },
  { name: "dependency-check", title: "Vérification des dépendances", description: "Cherche chaque dépendance et signale les vulnérabilités connues." },
  { name: "dependency-check", title: "فحص الاعتماديات", description: "يفحص كل اعتمادية ويبلغ عن الثغرات المعروفة." },
  { name: "fix-issue", title: "Fix an issue", description: "Fix the issue of a project and open a pull request." },
];
const admin: Known = { plays, admin: true, change: true, ask: true };
const member: Known = { plays, admin: false, change: false, ask: true };

type Row = [text: string, known: Known, mode: Mode, reason: Reason, play?: string, cron?: string];
const table: Record<string, Row[]> = {
  english: [
    ["Fix the flaky login test", admin, "goal", "plain"],
    ["Run the dependency check on the billing project", admin, "play", "play", "dependency-check"],
    ["What failed this week and why?", member, "ask", "question"],
    ["Which goals cost the most yesterday", admin, "ask", "question"],
    ["What did the dependency check find", admin, "ask", "question"],
    ["Show me the failed goals of last week", member, "ask", "question"],
    ["Did the backup run today?", admin, "ask", "question"],
    ["Can you fix the login bug?", member, "goal", "plain"],
    ["Please run the dependency check", member, "play", "play", "dependency-check"],
    ["Create a daily agent that checks our projects for vulnerable dependencies and sends a report", admin, "change", "change"],
    ["Add a tool that reads the status page", admin, "change", "change"],
    ["Add a tool that reads the status page", member, "goal", "plain"],
    ["Run the dependency check every Monday at 9", admin, "schedule", "habit", "dependency-check", "0 9 * * 1"],
    ["Run the dependency check every Monday at 9", member, "play", "habitOnce", "dependency-check", "0 9 * * 1"],
    ["Check the backups every weekday morning", admin, "change", "habitChange"],
    ["Check the backups every weekday morning", member, "goal", "habitOnce"],
    ["What did the daily dependency check find?", admin, "ask", "question"],
    ["Add a login page to the project", admin, "goal", "plain"],
    ["Update the README of the project", admin, "goal", "plain"],
    ["Write a report about the models we use", admin, "goal", "plain"],
    ["How does the auth module handle tokens?", admin, "goal", "plain"],
    ["What is the capital of France?", member, "goal", "plain"],
  ],
  french: [
    ["Corrige le test de connexion instable", admin, "goal", "plain"],
    ["Lance la vérification des dépendances du projet facturation", admin, "play", "play", "dependency-check"],
    ["Qu'est-ce qui a échoué cette semaine et pourquoi ?", member, "ask", "question"],
    ["Combien ont coûté les objectifs d'hier", member, "ask", "question"],
    ["Montre-moi les objectifs échoués de la semaine dernière", member, "ask", "question"],
    ["Peux-tu corriger le bug de connexion ?", member, "goal", "plain"],
    ["Crée un agent quotidien qui vérifie nos dépendances et envoie un rapport", admin, "change", "change"],
    ["Je voudrais ajouter un outil qui lit la page d'état", admin, "change", "change"],
    ["Lance la vérification des dépendances chaque lundi à 9h30", admin, "schedule", "habit", "dependency-check", "30 9 * * 1"],
    ["Lance la vérification des dépendances tous les jours", admin, "schedule", "habit", "dependency-check", "0 8 * * *"],
    ["Vérifie les sauvegardes toutes les semaines", member, "goal", "habitOnce"],
  ],
  arabic: [
    ["أصلح اختبار تسجيل الدخول غير المستقر", admin, "goal", "plain"],
    ["شغّل فحص الاعتماديات لمشروع الفوترة", admin, "play", "play", "dependency-check"],
    ["ما الذي فشل هذا الأسبوع ولماذا؟", member, "ask", "question"],
    ["كم كلّفت الأهداف أمس", member, "ask", "question"],
    ["اعرض الأهداف الفاشلة الأسبوع الماضي", member, "ask", "question"],
    ["هل يمكنك إصلاح خطأ تسجيل الدخول؟", member, "goal", "plain"],
    ["أنشئ وكيلًا يوميًا يفحص اعتماداتنا ويرسل تقريرًا", admin, "change", "change"],
    ["من فضلك أضف أداة تقرأ صفحة الحالة", admin, "change", "change"],
    ["شغّل فحص الاعتماديات كل اثنين الساعة 9", admin, "schedule", "habit", "dependency-check", "0 9 * * 1"],
    ["شغّل فحص الاعتماديات كل يوم", member, "play", "habitOnce", "dependency-check", "0 8 * * *"],
  ],
};

describe("the composer's reading of typed words", () => {
  for (const [language, rows] of Object.entries(table)) {
    it(`reads ${language} sentences by fixed rules`, () => {
      for (const [text, known, mode, reason, play, cron] of rows) {
        const read = understand(text, known);
        expect({ text, mode: read.mode, reason: read.reason, ...(play ? { play: read.play } : {}), ...(cron ? { cron: read.cron } : {}) }, text).toEqual({ text, mode, reason, ...(play ? { play } : {}), ...(cron ? { cron } : {}) });
      }
    });
  }

  it("gives the same reading for the same words, and offers every other mode that fits", () => {
    expect(understand("Run the dependency check every Monday at 9", admin)).toEqual(understand("Run the dependency check every Monday at 9", admin));
    const read = understand("Run the dependency check every Monday at 9", admin);
    expect(read.options).toEqual(expect.arrayContaining(["goal", "play", "change", "ask", "schedule"]));
    // A workspace without the Play `ask` or without set-up is not offered them, and a question is then only a goal.
    const bare: Known = { plays, admin: false, change: false, ask: false };
    expect(understand("What failed this week?", bare)).toMatchObject({ mode: "goal", options: ["goal"] });
  });

  it("carries the Play and the schedule the words match whatever the reading, so that choosing another reading has them", () => {
    expect(understand("What did the dependency check find?", admin)).toMatchObject({ mode: "ask", play: "dependency-check", options: expect.arrayContaining(["play"]) });
    expect(understand("Change the dependency check play every Monday at 9", admin)).toMatchObject({ mode: "change", play: "dependency-check", cron: "0 9 * * 1", options: expect.arrayContaining(["schedule"]) });
  });

  it("names the schedule words say, with 8:00 and Monday for what is not said", () => {
    expect(habitOf("every day at 18:15")).toBe("15 18 * * *");
    expect(habitOf("every weekday evening")).toBe("0 18 * * 1-5");
    expect(habitOf("weekly")).toBe("0 8 * * 1");
    expect(habitOf("on the 1st of each month at 7am")).toBe("0 7 1 * *");
    expect(habitOf("every hour")).toBe("0 * * * *");
    expect(habitOf("from Monday to Friday at 6")).toBe("0 6 * * 1-5");
    expect(habitOf("fix every failed goal")).toBeUndefined();
    expect(habitOf("")).toBeUndefined();
  });
});
