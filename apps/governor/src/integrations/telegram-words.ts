import type { TaskNeed } from "@brain/contracts";
import type { ChatLanguage } from "./telegram-link";

/** What Brain says in a chat (docs/model.md, "Talking to Brain from a chat"), in the language the person's Telegram is in: few and plain words. */
type Need = Exclude<TaskNeed["kind"], "checkpoint"> | "replan" | `checkpoint-${Extract<TaskNeed, { kind: "checkpoint" }>["reason"]}`;
export interface Words {
  readonly stranger: string;
  readonly linked: (name: string) => string;
  readonly speaks: (workspace: string) => string;
  readonly choose: string;
  readonly none: string;
  readonly help: string;
  readonly unlinked: string;
  readonly unread: string;
  readonly material: (names: string) => string;
  readonly tooLarge: (name: string, mb: number) => string;
  readonly unfetched: (name: string) => string;
  readonly started: (workspace: string, title: string) => string;
  readonly asked: string;
  readonly answered: (title: string) => string;
  readonly directed: (title: string) => string;
  readonly late: string;
  readonly several: string;
  readonly wordsOnly: string;
  readonly ended: string;
  readonly which: string;
  readonly refused: (why: string) => string;
  readonly broken: string;
  readonly done: (title: string) => string;
  readonly inPart: (title: string) => string;
  readonly inPartWhy: string;
  readonly failed: (title: string) => string;
  readonly waived: string;
  readonly passed: string;
  readonly notPassed: string;
  readonly needs: (title: string, what: string) => string;
  readonly need: Readonly<Record<Need, string>>;
  readonly reply: string;
  readonly here: string;
}

export const WORDS: Readonly<Record<ChatLanguage, Words>> = {
  en: {
    stranger: "This chat is not linked. Open your profile in Brain and use the link there: it works once, for ten minutes.",
    linked: (name) => `This chat is now ${name}'s.`,
    speaks: (workspace) => `What you write here goes to ${workspace}.`,
    choose: "Which workspace should this chat speak to?",
    none: "No workspace where you may start work can be spoken to from a chat. Its admin turns this on in Settings.",
    help: "Write what you want done, and it starts a goal. Add a document or a photo if it needs one.\nAsk about your goals and their results, with a question mark.\nReply to a message about a goal to answer its question or to direct it.\n\n/workspace chooses where your words go\n/stop unlinks this chat",
    unlinked: "This chat is no longer linked.",
    unread: "Only words, documents and photos can be read here.",
    material: (names) => `What should be done with ${names}?`,
    tooLarge: (name, mb) => `${name} is too large: a document is at most ${mb} MB.`,
    unfetched: (name) => `${name} could not be fetched from Telegram. Send it again.`,
    started: (workspace, title) => `Started in ${workspace}: ${title}`,
    asked: "Looking into it. The answer comes here.",
    answered: (title) => `Your answer was given: ${title}`,
    directed: (title) => `Passed on: ${title}`,
    late: "That question no longer waits for an answer, so nothing was sent.",
    several: "This goal has asked several questions. Reply to the message of the one you answer.",
    wordsOnly: "An answer is words only. To give the goal a document, open it in Brain.",
    ended: "This goal has ended, so it takes only a question, with a question mark. For anything else, write a new message.",
    which: "Reply to a message of Brain about a goal, or write a new message to start one.",
    refused: (why) => `Not done: ${why}`,
    broken: "Something went wrong in Brain, and nothing was started. Try again.",
    done: (title) => `Done: ${title}`,
    inPart: (title) => `Done in part: ${title}`,
    inPartWhy: "A call with an effect did not go through, or may not have.",
    failed: (title) => `Failed: ${title}`,
    waived: "A person accepted it although its check had not passed.",
    passed: "The review passed.",
    notPassed: "The review did not pass:",
    needs: (title, what) => `${title}\n${what}`,
    need: {
      "confirm-plan": "Its plan waits for you to confirm it.", replan: "A change of its plan waits for you to confirm it.", approval: "A call waits for your approval:", answer: "It has a question for you:",
      check: "A result waits for your check.", "sign-off": "It waits for your sign-off.", judge: "It has candidates for you to choose from.", "failed-subtask": "A task of it failed.", reconcile: "It needs to know whether a call happened:",
      "checkpoint-scheduled": "It reached its checkpoint: continue it, change it or stop it.", "checkpoint-budget": "It used up one of its limits: raise it, or stop the goal.", "checkpoint-stalled": "It does not seem to move on: continue it, change it or stop it.",
    },
    reply: "Reply to this message to answer.",
    here: "Your answer",
  },
  fr: {
    stranger: "Cette conversation n’est pas liée. Ouvrez votre profil dans Brain et utilisez le lien qui s’y trouve : il marche une fois, pendant dix minutes.",
    linked: (name) => `Cette conversation est désormais celle de ${name}.`,
    speaks: (workspace) => `Ce que vous écrivez ici va à ${workspace}.`,
    choose: "À quel espace de travail cette conversation doit-elle s’adresser ?",
    none: "Aucun espace de travail où vous pouvez lancer du travail n’est ouvert aux conversations. Son admin l’active dans les Réglages.",
    help: "Écrivez ce que vous voulez obtenir : cela lance un objectif. Ajoutez un document ou une photo s’il en faut.\nPosez une question sur vos objectifs et leurs résultats, avec un point d’interrogation.\nRépondez à un message sur un objectif pour répondre à sa question ou l’orienter.\n\n/workspace choisit où vont vos mots\n/stop délie cette conversation",
    unlinked: "Cette conversation n’est plus liée.",
    unread: "Seuls les mots, les documents et les photos sont lus ici.",
    material: (names) => `Que faut-il faire de ${names} ?`,
    tooLarge: (name, mb) => `${name} est trop lourd : un document fait au plus ${mb} Mo.`,
    unfetched: (name) => `${name} n’a pas pu être récupéré depuis Telegram. Envoyez-le de nouveau.`,
    started: (workspace, title) => `Lancé dans ${workspace} : ${title}`,
    asked: "Je regarde. La réponse arrive ici.",
    answered: (title) => `Votre réponse a été donnée : ${title}`,
    directed: (title) => `Transmis : ${title}`,
    late: "Cette question n’attend plus de réponse : rien n’a été envoyé.",
    several: "Cet objectif a posé plusieurs questions. Répondez au message de celle à laquelle vous répondez.",
    wordsOnly: "Une réponse n’est faite que de mots. Pour donner un document à l’objectif, ouvrez-le dans Brain.",
    ended: "Cet objectif est terminé : il n’accepte plus qu’une question, avec un point d’interrogation. Pour le reste, écrivez un nouveau message.",
    which: "Répondez à un message de Brain sur un objectif, ou écrivez un nouveau message pour en lancer un.",
    refused: (why) => `Pas fait : ${why}`,
    broken: "Une erreur est survenue dans Brain, et rien n’a été lancé. Réessayez.",
    done: (title) => `Terminé : ${title}`,
    inPart: (title) => `Terminé en partie : ${title}`,
    inPartWhy: "Un appel avec un effet n’a pas abouti, ou peut-être pas.",
    failed: (title) => `Échec : ${title}`,
    waived: "Une personne l’a accepté bien que son contrôle n’ait pas réussi.",
    passed: "La relecture est positive.",
    notPassed: "La relecture n’est pas positive :",
    needs: (title, what) => `${title}\n${what}`,
    need: {
      "confirm-plan": "Son plan attend votre confirmation.", replan: "Une modification de son plan attend votre confirmation.", approval: "Un appel attend votre approbation :", answer: "Il a une question pour vous :",
      check: "Un résultat attend votre contrôle.", "sign-off": "Il attend votre validation.", judge: "Il a des candidats à départager.", "failed-subtask": "Une de ses tâches a échoué.", reconcile: "Il doit savoir si un appel a eu lieu :",
      "checkpoint-scheduled": "Il a atteint son point d’étape : continuez-le, changez-le ou arrêtez-le.", "checkpoint-budget": "Il a épuisé une de ses limites : relevez-la, ou arrêtez l’objectif.", "checkpoint-stalled": "Il ne semble plus avancer : continuez-le, changez-le ou arrêtez-le.",
    },
    reply: "Répondez à ce message pour lui répondre.",
    here: "Votre réponse",
  },
  ar: {
    stranger: "هذه المحادثة غير مربوطة. افتح ملفك الشخصي في Brain واستخدم الرابط الموجود فيه: يعمل مرة واحدة خلال عشر دقائق.",
    linked: (name) => `أصبحت هذه المحادثة لـ ${name}.`,
    speaks: (workspace) => `ما تكتبه هنا يذهب إلى ${workspace}.`,
    choose: "إلى أي مساحة عمل تتوجه هذه المحادثة؟",
    none: "لا توجد مساحة عمل يمكنك بدء العمل فيها ومفتوحة للمحادثات. يفعّل المشرف ذلك من الإعدادات.",
    help: "اكتب ما تريد إنجازه فيبدأ هدف. أضف مستندًا أو صورة عند الحاجة.\nاسأل عن أهدافك ونتائجها واختم بعلامة استفهام.\nردّ على رسالة عن هدف لتجيب عن سؤاله أو لتوجّهه.\n\n/workspace يحدد وجهة كلماتك\n/stop يفك ربط هذه المحادثة",
    unlinked: "لم تعد هذه المحادثة مربوطة.",
    unread: "لا تُقرأ هنا إلا الكلمات والمستندات والصور.",
    material: (names) => `ما المطلوب عمله بهذا: ${names}؟`,
    tooLarge: (name, mb) => `الملف كبير جدًا: ${name}. الحد الأقصى للمستند ${mb} ميغابايت.`,
    unfetched: (name) => `تعذّر جلب الملف من Telegram: ${name}. أرسله مرة أخرى.`,
    started: (workspace, title) => `بدأ في ${workspace}: ${title}`,
    asked: "أبحث في الأمر. ستصل الإجابة هنا.",
    answered: (title) => `سُلّمت إجابتك: ${title}`,
    directed: (title) => `نُقل توجيهك: ${title}`,
    late: "لم يعد هذا السؤال ينتظر إجابة، فلم يُرسل شيء.",
    several: "طرح هذا الهدف عدة أسئلة. ردّ على رسالة السؤال الذي تجيب عنه.",
    wordsOnly: "الإجابة كلمات فقط. لإعطاء الهدف مستندًا افتحه في Brain.",
    ended: "انتهى هذا الهدف، فلا يقبل إلا سؤالًا بعلامة استفهام. لأي شيء آخر اكتب رسالة جديدة.",
    which: "ردّ على رسالة من Brain عن هدف، أو اكتب رسالة جديدة لبدء هدف.",
    refused: (why) => `لم يُنفّذ: ${why}`,
    broken: "حدث خطأ في Brain ولم يبدأ شيء. حاول مرة أخرى.",
    done: (title) => `اكتمل: ${title}`,
    inPart: (title) => `اكتمل جزئيًا: ${title}`,
    inPartWhy: "لم يتم استدعاء له أثر، أو قد لا يكون تم.",
    failed: (title) => `فشل: ${title}`,
    waived: "قبله شخص مع أن فحصه لم ينجح.",
    passed: "المراجعة ناجحة.",
    notPassed: "المراجعة غير ناجحة:",
    needs: (title, what) => `${title}\n${what}`,
    need: {
      "confirm-plan": "خطته تنتظر تأكيدك.", replan: "تعديل خطته ينتظر تأكيدك.", approval: "استدعاء ينتظر موافقتك:", answer: "لديه سؤال لك:",
      check: "نتيجة تنتظر فحصك.", "sign-off": "ينتظر اعتمادك.", judge: "لديه مرشحون لتختار بينهم.", "failed-subtask": "فشلت إحدى مهامه.", reconcile: "يحتاج أن يعرف إن كان استدعاء قد تم:",
      "checkpoint-scheduled": "بلغ نقطة توقفه: تابعه أو غيّره أو أوقفه.", "checkpoint-budget": "استنفد أحد حدوده: ارفعه أو أوقف الهدف.", "checkpoint-stalled": "لا يبدو أنه يتقدم: تابعه أو غيّره أو أوقفه.",
    },
    reply: "ردّ على هذه الرسالة لتجيب.",
    here: "إجابتك",
  },
};

/** The language Telegram says a person's app is in, when Brain speaks it. */
export const languageOf = (code: string | undefined): ChatLanguage => (["fr", "ar"] as const).find((one) => code?.toLowerCase().split("-")[0] === one) ?? "en";

/** What a task needs of a person, in words. */
export const needWords = (say: Words, need: TaskNeed): string => {
  if (need.kind === "checkpoint") return say.need[`checkpoint-${need.reason}`];
  return say.need[need.kind === "confirm-plan" && need.replan ? "replan" : need.kind];
};

/** Markdown an agent wrote, as a chat shows it: without the marks of headings, bold, code and links. */
export const plainWords = (text: string): string => text
  .replace(/^#{1,6}\s+/gmu, "").replace(/\*\*([^*\n]+)\*\*/gu, "$1").replace(/`([^`\n]+)`/gu, "$1").replace(/^```\w*$/gmu, "")
  .replace(/!?\[([^\]\n]*)\]\((https?:[^)\s]+)\)/gu, (_all, label: string, url: string) => (/\/w\/[^/]+\/tasks\//u.test(url) ? label : `${label} (${url})`)).replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/gu, "$1")
  .replace(/\n{3,}/gu, "\n\n").trim();

/** A text of at most `max` characters, cut at a word. */
export function cutAt(text: string, max: number): string {
  if (text.length <= max) return text;
  const start = text.slice(0, max - 1);
  const word = start.search(/\s\S*$/u);
  return `${(word > max / 2 ? start.slice(0, word) : start.replace(/[\uD800-\uDBFF]$/u, "")).trimEnd()}…`;
}
