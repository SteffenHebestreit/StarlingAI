/** The labels of the page at /stage, in German or English. What the chat has as well is in composables/chatText.ts. */
import { agentLabel, toolLabel, type TurnLanguage } from "../composables/turnText";
import type { StageSurface, WorkItem } from "./stageModel";

const pick = (lang: TurnLanguage, en: string, de: string): string => (lang === "de" ? de : en);

const KIND_NAMES: Record<TurnLanguage, Record<StageSurface["kind"], string>> = {
  en: { statement: "Text", table: "Table", output: "Output", draft: "Draft", answer: "Answer" },
  de: { statement: "Text", table: "Tabelle", output: "Ausgabe", draft: "Entwurf", answer: "Antwort" },
};

export const stageText = {
  title: (l: TurnLanguage) => pick(l, "Stage", "Bühne"),
  /** At the figure's foot: people have to be told that this is an AI (docs/avatar.md). */
  figure: (l: TurnLanguage) => pick(l, "AI assistant", "KI-Assistenz"),
  connected: (l: TurnLanguage) => pick(l, "connected", "verbunden"),
  connecting: (l: TurnLanguage) => pick(l, "connecting…", "verbindet …"),
  notConnected: (l: TurnLanguage) => pick(l, "not connected", "nicht verbunden"),
  signIn: (l: TurnLanguage) => pick(l, "Sign in on the dashboard first, then come back here.", "Melde dich zuerst im Dashboard an und komm dann hierher zurück."),
  toDashboard: (l: TurnLanguage) => pick(l, "To the dashboard", "Zum Dashboard"),
  computers: (l: TurnLanguage) => pick(l, "Computers", "Rechner"),
  toChat: (l: TurnLanguage) => pick(l, "As a chat", "Als Chat"),
  greeting: (l: TurnLanguage) => pick(l, "What can I do for you?", "Was kann ich für dich tun?"),
  empty: (l: TurnLanguage) => pick(l, "What is worth looking at appears here.", "Hier erscheint, was sich anzuschauen lohnt."),
  you: (l: TurnLanguage) => pick(l, "You", "Du"),
  wholeAnswer: (l: TurnLanguage) => pick(l, "Whole answer", "Ganze Antwort"),
  history: (l: TurnLanguage) => pick(l, "Shown so far", "Bisher gezeigt"),
  transcript: (l: TurnLanguage) => pick(l, "Conversation", "Gespräch"),
  close: (l: TurnLanguage) => pick(l, "Close", "Schließen"),
  newConversation: (l: TurnLanguage) => pick(l, "New conversation", "Neues Gespräch"),
  backToNow: (l: TurnLanguage) => pick(l, "Back to now", "Zurück zu jetzt"),
  shownAt: (l: TurnLanguage, time: string) => pick(l, `Shown at ${time}`, `Gezeigt um ${time}`),
  placeholder: (l: TurnLanguage, canTalk: boolean) => (canTalk ? pick(l, "Write or speak…", "Schreib oder sprich …") : pick(l, "Write…", "Schreib …")),
  talk: (l: TurnLanguage) => pick(l, "Talk", "Sprechen"),
  endTalk: (l: TurnLanguage) => pick(l, "End talk", "Gespräch beenden"),
  kind: (l: TurnLanguage, kind: StageSurface["kind"]) => KIND_NAMES[l][kind],
  /** Where a surface comes from: a tool's own result, a specialist's words, or the assistant's. */
  from: (l: TurnLanguage, { source, kind }: Pick<StageSurface, "source" | "kind">) => {
    if (source?.written) return source.agent ? pick(l, "Written by ", "Geschrieben von ") + agentLabel(source.agent) : pick(l, "Written by specialists", "Von Spezialisten geschrieben");
    if (source) return pick(l, "Taken from: ", "Übernommen aus: ") + toolLabel(source.tool, l) + (source.agent ? ` · ${agentLabel(source.agent)}` : "");
    return kind === "answer" ? "" : pick(l, "Written by the assistant", "Von der KI geschrieben");
  },
  firstRows: (l: TurnLanguage, shown: number, all: number) => pick(l, `The first ${shown} of ${all} rows`, `Die ersten ${shown} von ${all} Zeilen`),
  firstColumns: (l: TurnLanguage, shown: number, all: number) => pick(l, `${shown} of ${all} columns`, `${shown} von ${all} Spalten`),
  lastPart: (l: TurnLanguage) => pick(l, "Only the end of it", "Nur das Ende davon"),
  firstPart: (l: TurnLanguage) => pick(l, "Only the beginning of it", "Nur der Anfang davon"),
  to: (l: TurnLanguage) => pick(l, "To", "An"),
  subject: (l: TurnLanguage) => pick(l, "Subject", "Betreff"),
  copy: (l: TurnLanguage) => pick(l, "Copy", "Kopieren"),
  copied: (l: TurnLanguage) => pick(l, "Copied", "Kopiert"),
  copyFailed: (l: TurnLanguage) => pick(l, "Copy failed", "Kopieren fehlgeschlagen"),
  change: (l: TurnLanguage) => pick(l, "Change…", "Ändern …"),
  sendDraft: (l: TurnLanguage) => pick(l, "Send like this", "So senden"),
  /** What the person says with a click on a draft: an ordinary message, so sending is asked for as ever.
   *  Its title is the assistant's, and stays out of words that count as the person's own. */
  changeWords: (l: TurnLanguage, id: string) => pick(l, `Change the draft ${id}: `, `Ändere den Entwurf ${id}: `),
  /** The change of `id` in the place of what the field holds: another draft's change is this one's now. */
  changeInstead: (l: TurnLanguage, id: string, typed: string) => {
    const begun = new RegExp(`^${stageText.changeWords(l, "st\\d+")}`);
    return stageText.changeWords(l, id) + typed.replace(begun, "").trimStart();
  },
  sendWords: (l: TurnLanguage, id: string) => pick(l, `Send the draft ${id} as it is.`, `Sende den Entwurf ${id} so ab.`),
  notTaken: (l: TurnLanguage) => pick(l, "Your answer was not taken. Look at the card once more.", "Deine Antwort wurde nicht angenommen. Sieh dir die Karte noch einmal an."),
  unread: (l: TurnLanguage) => pick(l, "Did not get through: ", "Nicht angekommen: "),
  openNotice: (l: TurnLanguage) => pick(l, "Open", "Öffnen"),
  modelUnreachable: (l: TurnLanguage) => pick(l, "No model can be reached at the moment, so there will be no answer.", "Gerade ist kein Modell erreichbar, deshalb kommt keine Antwort."),
  accessDenied: (l: TurnLanguage) => pick(l, "This account has no access to live conversations.", "Dieses Konto hat keinen Zugang zu laufenden Gesprächen."),
  work: (l: TurnLanguage) => pick(l, "Working on it", "In Arbeit"),
  workStatus: (l: TurnLanguage, status: WorkItem["status"]) => ({
    running: pick(l, "running", "läuft"), done: pick(l, "done", "fertig"), failed: pick(l, "failed", "fehlgeschlagen"),
    stopped: pick(l, "stopped", "angehalten"), skipped: pick(l, "skipped", "übersprungen"), waiting: pick(l, "waiting", "wartet"),
  })[status],
  screen: (l: TurnLanguage) => pick(l, "Screen", "Bildschirm"),
  screenWaiting: (l: TurnLanguage) => pick(l, "Waiting for the first picture…", "Wartet auf das erste Bild …"),
  // ── The figure on the desktop (pages/Companion.vue) ──
  call: (l: TurnLanguage) => pick(l, "AI assistant: write or speak", "KI-Assistenz: schreiben oder sprechen"),
  onStage: (l: TurnLanguage) => pick(l, "Open in the window", "Im Fenster öffnen"),
  putAway: (l: TurnLanguage) => pick(l, "Put away", "Wegschicken"),
  listening: (l: TurnLanguage) => pick(l, "I am listening.", "Ich höre."),
  cannotListen: (l: TurnLanguage) => pick(l, "I cannot listen at the moment. Please write to me.", "Ich kann gerade nicht zuhören. Schreib mir bitte."),
  answerCame: (l: TurnLanguage) => pick(l, "Your answer is here", "Deine Antwort ist da"),
  somethingToSee: (l: TurnLanguage) => pick(l, "There is something to look at.", "Es gibt etwas anzuschauen."),
  moreNews: (l: TurnLanguage, count: number) => pick(l, `Show ${count} more`, `${count} weitere zeigen`),
  comesOnline: (l: TurnLanguage) => pick(l, "One moment, I am connecting…", "Einen Moment, ich verbinde mich …"),
  offline: (l: TurnLanguage) => pick(l, "I cannot reach the server at the moment. I keep trying.", "Ich erreiche den Server gerade nicht. Ich versuche es weiter."),
  halt: (l: TurnLanguage) => pick(l, "Halt", "Anhalten"),
  haltFailed: (l: TurnLanguage, why: string) => pick(l, `Could not halt it — ${why}`, `Anhalten hat nicht geklappt — ${why}`),
};
