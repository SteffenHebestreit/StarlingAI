/**
 * A request for approval as it is read out, for the calls a spoken yes may approve (core
 * guardrails/spoken-approval.ts). The person agrees to what they heard, so all of it is read: a call
 * that cannot be said in full is approved on the screen.
 *
 * The question at the end holds no word that agrees to anything: what the microphone picks up of the
 * assistant's own voice must not sound like a yes.
 */

import { toSpeakableText, type LanguageCode } from "./speechText";

/** What the gateway says the call would do. */
export type SpokenApproval =
  | { kind: "once"; task: string; at: string; inMinutes?: number }
  | { kind: "event"; calendar: string; account?: string; title: string; start: string; end: string; allDay: boolean; location?: string; description?: string };

export interface ApprovalQuestion {
  /** What is read. */
  text: string;
  /** The part of it that says what would be done: a yes counts once this has been heard. */
  content: string;
}

/** Longer than this nobody keeps in mind until they answer: some twenty-five seconds. */
const MAX_CONTENT_CHARS = 400;

const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const optionalText = (value: unknown) => value === undefined || text(value);

/** The gateway's word for it, or undefined for anything this page cannot read out. */
export function readSpokenApproval(value: unknown): SpokenApproval | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { kind, task, at, inMinutes, calendar, account, title, start, end, allDay, location, description } = value as Record<string, unknown>;
  if (kind === "once" && text(task) && text(at) && Number.isFinite(Date.parse(at)) && (inMinutes === undefined || (typeof inMinutes === "number" && inMinutes >= 1))) {
    return { kind, task, at, ...(inMinutes !== undefined ? { inMinutes: inMinutes as number } : {}) };
  }
  if (kind === "event" && text(calendar) && optionalText(account) && text(title) && text(start) && text(end) && typeof allDay === "boolean" && optionalText(location) && optionalText(description)
    && [start, end].every((time) => Number.isFinite(Date.parse(time)))) {
    return { kind, calendar, ...(account ? { account: account as string } : {}), title, start, end, allDay, ...(location ? { location: location as string } : {}), ...(description ? { description: description as string } : {}) };
  }
  return undefined;
}

const wordsOf = (written: string): string => (written.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");

/** `written` as a voice says it, or null when that leaves a word out: an address, a table, a piece of code. */
function said(written: string): string | null {
  // "2. Stock", "50. Geburtstag": the number belongs to the words, and is not the mark of a list.
  const number = /^\s*\d{1,3}[.)]\s+/.exec(written)?.[0] ?? "";
  const spoken = (number + toSpeakableText(written.slice(number.length))).replace(/\s+/g, " ").trim();
  return spoken && wordsOf(spoken) === wordsOf(written) ? spoken : null;
}

/** As a name within a sentence: a line read aloud is given a full stop. */
const within = (name: string): string => name.replace(/[.,;:]+$/, "");
const closed = (sentence: string): string => (/[.!?…]["”“»)]*$/.test(sentence) ? sentence : `${sentence.replace(/[,;:]+$/, "")}.`);
const midnight = (date: Date): Date => new Date(date.getFullYear(), date.getMonth(), date.getDate());
/** Whole days from one date to another; a day with a clock change has 23 or 25 hours. */
const daysBetween = (from: Date, to: Date): number => Math.round((midnight(to).getTime() - midnight(from).getTime()) / 86_400_000);

/** The words for a day and a time, on the clock of the person's own device. */
function clockWords(german: boolean, now: Date) {
  const day = (date: Date): string => {
    const ahead = daysBetween(now, date);
    const near = german ? ["heute", "morgen", "übermorgen"][ahead] : ["today", "tomorrow"][ahead];
    if (near) return near;
    const named = new Intl.DateTimeFormat(german ? "de-DE" : "en-US", {
      weekday: "long", day: "numeric", month: "long", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
    }).format(date);
    return `${german ? "am" : "on"} ${named}`;
  };
  const time = (date: Date): string => (german
    ? `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")} Uhr`
    : new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(date).replace(/\s/g, " "));
  // "am Freitag, 2. Januar, um 9:00 Uhr", but "morgen um 9:00 Uhr".
  const at = (date: Date): string => `${day(date)}${day(date).includes(",") ? "," : ""} ${german ? "um" : "at"} ${time(date)}`;
  return { day, time, at };
}

/**
 * How far off something is. A time asked for in minutes from now is counted from the yes (core
 * tools/schedule.ts), so the time on the clock would be wrong by as long as the answer takes.
 */
function distanceWords(german: boolean, minutes: number): string {
  const parts = [
    [Math.floor(minutes / 1_440), "einem Tag", "Tagen", "one day", "days"],
    [Math.floor(minutes / 60) % 24, "einer Stunde", "Stunden", "one hour", "hours"],
    [minutes % 60, "einer Minute", "Minuten", "one minute", "minutes"],
  ] as const;
  const words = parts.filter(([count]) => count > 0).map(([count, oneDe, manyDe, oneEn, manyEn]) => (
    count === 1 ? (german ? oneDe : oneEn) : `${count} ${german ? manyDe : manyEn}`
  ));
  return `in ${words.join(german ? " und " : " and ")}`;
}

/**
 * The question to read, or null when it is one for the screen: also in any language it cannot be worded
 * in, where a voice for that language would read out an English day and time.
 */
export function approvalQuestion(request: SpokenApproval, language: LanguageCode | undefined, now: Date): ApprovalQuestion | null {
  if (language !== "de" && language !== "en") return null;
  const german = language === "de";
  const clock = clockWords(german, now);
  let content: string;
  if (request.kind === "once") {
    const task = said(request.task);
    if (!task) return null;
    const when = request.inMinutes !== undefined ? distanceWords(german, request.inMinutes) : clock.at(new Date(request.at));
    content = german ? `Ich möchte etwas einplanen, ${when}: ${closed(task)}` : `I'd like to schedule something, ${when}: ${closed(task)}`;
  } else {
    const title = said(request.title);
    const calendar = said(request.calendar);
    const account = request.account === undefined ? "" : said(request.account);
    const location = request.location === undefined ? "" : said(request.location);
    const note = request.description === undefined ? "" : said(request.description);
    if (!title || !calendar || account === null || location === null || note === null) return null;
    // Which one it is, since others may read it.
    const where = german
      ? `in den Kalender ${within(calendar)}${account ? `, Konto ${within(account)},` : ""} eintragen`
      : `add this to the calendar ${within(calendar)}${account ? `, account ${within(account)}` : ""}`;
    content = [
      `${german ? "Ich möchte" : "I'd like to"} ${where}: ${within(title)}, ${eventTime(request, german, clock)}.`,
      ...(location ? [`${german ? "Ort" : "Place"}: ${closed(location)}`] : []),
      ...(note ? [`${german ? "Notiz" : "Note"}: ${closed(note)}`] : []),
    ].join(" ");
  }
  if (content.length > MAX_CONTENT_CHARS) return null;
  return { text: `${content} ${german ? "Darf ich?" : "May I?"}`, content };
}

function eventTime(event: Extract<SpokenApproval, { kind: "event" }>, german: boolean, { day, time, at }: ReturnType<typeof clockWords>): string {
  if (event.allDay) {
    const date = (written: string, plus = 0) => new Date(Number(written.slice(0, 4)), Number(written.slice(5, 7)) - 1, Number(written.slice(8, 10)) + plus);
    const [first, last] = [date(event.start), date(event.end, -1)];
    if (daysBetween(first, last) < 1) return `${day(first)}, ${german ? "ganztägig" : "all day"}`;
    return german ? `ganztägig, erster Tag ${day(first)}, letzter Tag ${day(last)}` : `all day, first day ${day(first)}, last day ${day(last)}`;
  }
  const [start, end] = [new Date(event.start), new Date(event.end)];
  if (daysBetween(start, end) === 0) return `${day(start)}${day(start).includes(",") ? "," : ""} ${german ? "von" : "from"} ${time(start)} ${german ? "bis" : "to"} ${time(end)}`;
  return german ? `Beginn ${at(start)}, Ende ${at(end)}` : `starting ${at(start)}, ending ${at(end)}`;
}

const oneLine = (written: string): string => written.replace(/\s+/g, " ").trim();

/** Whether `heard`, what had been said of the question by then, holds all of what would be done. */
export function contentWasHeard(question: ApprovalQuestion, heard: string): boolean {
  return oneLine(heard).startsWith(oneLine(question.content));
}
