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
  /** Where a surface comes from: a tool's own result, or the assistant's words. */
  from: (l: TurnLanguage, { source, kind }: Pick<StageSurface, "source" | "kind">) => {
    if (source) return pick(l, "Taken from: ", "Übernommen aus: ") + toolLabel(source.tool, l) + (source.agent ? ` · ${agentLabel(source.agent)}` : "");
    return kind === "answer" ? "" : pick(l, "Written by the assistant", "Von der KI geschrieben");
  },
  firstRows: (l: TurnLanguage, shown: number, all: number) => pick(l, `The first ${shown} of ${all} rows`, `Die ersten ${shown} von ${all} Zeilen`),
  lastPart: (l: TurnLanguage) => pick(l, "Only the end of it", "Nur das Ende davon"),
  firstPart: (l: TurnLanguage) => pick(l, "Only the beginning of it", "Nur der Anfang davon"),
  to: (l: TurnLanguage) => pick(l, "To", "An"),
  subject: (l: TurnLanguage) => pick(l, "Subject", "Betreff"),
  copy: (l: TurnLanguage) => pick(l, "Copy", "Kopieren"),
  copied: (l: TurnLanguage) => pick(l, "Copied", "Kopiert"),
  copyFailed: (l: TurnLanguage) => pick(l, "Copy failed", "Kopieren fehlgeschlagen"),
  change: (l: TurnLanguage) => pick(l, "Change…", "Ändern …"),
  sendDraft: (l: TurnLanguage) => pick(l, "Send like this", "So senden"),
  /** What the person says with a click on a draft: an ordinary message, so sending is asked for as ever. */
  changeWords: (l: TurnLanguage, id: string, title: string) => pick(l, `Change the draft "${title}" (${id}): `, `Ändere den Entwurf „${title}“ (${id}): `),
  sendWords: (l: TurnLanguage, id: string, title: string) => pick(l, `Send the draft "${title}" (${id}) as it is.`, `Sende den Entwurf „${title}“ (${id}) so ab.`),
  work: (l: TurnLanguage) => pick(l, "Working on it", "In Arbeit"),
  workStatus: (l: TurnLanguage, status: WorkItem["status"]) => ({
    running: pick(l, "running", "läuft"), done: pick(l, "done", "fertig"), failed: pick(l, "failed", "fehlgeschlagen"),
    stopped: pick(l, "stopped", "angehalten"), skipped: pick(l, "skipped", "übersprungen"), waiting: pick(l, "waiting", "wartet"),
  })[status],
  screen: (l: TurnLanguage) => pick(l, "Screen", "Bildschirm"),
  screenWaiting: (l: TurnLanguage) => pick(l, "Waiting for the first picture…", "Wartet auf das erste Bild …"),
  halt: (l: TurnLanguage) => pick(l, "Halt", "Anhalten"),
  haltFailed: (l: TurnLanguage, why: string) => pick(l, `Could not halt it — ${why}`, `Anhalten hat nicht geklappt — ${why}`),
};
