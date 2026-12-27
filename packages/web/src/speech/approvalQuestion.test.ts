import { describe, expect, it } from "vitest";
import { approvalQuestion, contentWasHeard, readSpokenApproval, type SpokenApproval } from "./approvalQuestion";

// Local times: the question names them on the clock of the device it is read on.
const NOW = new Date(2026, 10, 12, 18, 30);
const at = (day: number, hour: number, minute = 0, month = 10, year = 2026) => new Date(year, month, day, hour, minute).toISOString();
const read = (request: SpokenApproval, language: "de" | "en" | "fr" = "de") => approvalQuestion(request, language, NOW)?.text ?? null;

describe("the question for an approval", () => {
  it("says what is to be done and when, as a person would", () => {
    const task = "Erinnere an die Probe";
    expect(read({ kind: "once", task, at: at(13, 9) })).toBe("Ich möchte etwas einplanen, morgen um 9:00 Uhr: Erinnere an die Probe. Darf ich?");
    expect(read({ kind: "once", task, at: at(12, 20, 5) })).toBe("Ich möchte etwas einplanen, heute um 20:05 Uhr: Erinnere an die Probe. Darf ich?");
    expect(read({ kind: "once", task, at: at(20, 9) })).toBe("Ich möchte etwas einplanen, am Freitag, 20. November, um 9:00 Uhr: Erinnere an die Probe. Darf ich?");
    expect(read({ kind: "once", task, at: at(2, 9, 0, 0, 2027) })).toContain("am Samstag, 2. Januar 2027, um 9:00 Uhr");
    expect(read({ kind: "once", task: "Remind me to call the workshop.", at: at(13, 9) }, "en")).toBe("I'd like to schedule something, tomorrow at 9:00 AM: Remind me to call the workshop. May I?");
    // Worded in these two languages only: a French voice would read out an English day and time.
    expect(read({ kind: "once", task, at: at(13, 9) }, "fr")).toBeNull();
  });

  it("names a time asked for from now by how far off it is, since it is counted from the yes", () => {
    expect(read({ kind: "once", task: "Tee abgießen", at: at(12, 18, 31), inMinutes: 1 })).toBe("Ich möchte etwas einplanen, in einer Minute: Tee abgießen. Darf ich?");
    const inMinutes = (minutes: number, language: "de" | "en" = "de") => read({ kind: "once", task: "Tee abgießen", at: at(13, 9), inMinutes: minutes }, language);
    expect(inMinutes(45)).toContain("etwas einplanen, in 45 Minuten: ");
    expect(inMinutes(60)).toContain(", in einer Stunde: ");
    expect(inMinutes(125)).toContain(", in 2 Stunden und 5 Minuten: ");
    expect(inMinutes(1_440)).toContain(", in einem Tag: ");
    expect(inMinutes(2 * 1_440 + 61)).toContain(", in 2 Tagen und einer Stunde und einer Minute: ");
    expect(inMinutes(150, "en")).toContain(", in 2 hours and 30 minutes: ");
  });

  it("names the day and both times of an event, and what is noted with it", () => {
    const event = { kind: "event", calendar: "Familie", title: "Chorprobe", allDay: false } as const;
    expect(read({ ...event, start: at(13, 19), end: at(13, 21) })).toBe("Ich möchte in den Kalender Familie eintragen: Chorprobe, morgen von 19:00 Uhr bis 21:00 Uhr. Darf ich?");
    expect(read({ ...event, start: at(20, 19), end: at(20, 21), location: "Gemeindesaal", description: "Noten mitbringen!" }))
      .toBe("Ich möchte in den Kalender Familie eintragen: Chorprobe, am Freitag, 20. November, von 19:00 Uhr bis 21:00 Uhr. Ort: Gemeindesaal. Notiz: Noten mitbringen! Darf ich?");
    expect(read({ ...event, start: at(13, 22), end: at(14, 1) })).toContain("Beginn morgen um 22:00 Uhr, Ende übermorgen um 1:00 Uhr");
    expect(read({ ...event, start: at(13, 19), end: at(13, 21) }, "en")).toBe("I'd like to add this to the calendar Familie: Chorprobe, tomorrow from 7:00 PM to 9:00 PM. May I?");
    // With the account when there are several.
    expect(read({ ...event, account: "verein", start: at(13, 19), end: at(13, 21) })).toContain("Ich möchte in den Kalender Familie, Konto verein, eintragen: Chorprobe");
    expect(read({ ...event, account: "club", start: at(13, 19), end: at(13, 21) }, "en")).toContain("to the calendar Familie, account club: Chorprobe");
  });

  it("names the last day of an event that takes whole days, not the day after it", () => {
    const event = { kind: "event", calendar: "Familie", title: "Ausflug", allDay: true } as const;
    expect(read({ ...event, start: "2026-11-13", end: "2026-11-14" })).toBe("Ich möchte in den Kalender Familie eintragen: Ausflug, morgen, ganztägig. Darf ich?");
    expect(read({ ...event, start: "2026-11-13", end: "2026-11-16" })).toContain("ganztägig, erster Tag morgen, letzter Tag am Sonntag, 15. November");
  });

  it("is one for the screen when a part of it cannot be said, or it is too long to keep in mind", () => {
    expect(read({ kind: "once", task: "Lies https://example.com/liste und fass sie zusammen", at: at(13, 9) })).toBeNull();
    expect(read({ kind: "once", task: "Gieß die Blumen. ".repeat(30), at: at(13, 9) })).toBeNull();
    const event = { kind: "event", calendar: "Familie", title: "Probe", allDay: false, start: at(13, 19), end: at(13, 21) } as const;
    expect(read({ ...event, location: "https://example.com/raum" })).toBeNull();
    expect(read({ ...event, description: "Unterlagen: https://example.com/noten" })).toBeNull();
    expect(read({ ...event, calendar: "https://example.com/kalender" })).toBeNull();
    // A number at the beginning is no mark of a list.
    expect(read({ ...event, title: "2. Weihnachtstag bei Oma", location: "3. Stock" })).toContain("eintragen: 2. Weihnachtstag bei Oma, morgen von 19:00 Uhr bis 21:00 Uhr. Ort: 3. Stock.");
    expect(read({ kind: "once", task: "1. Milch\n2. Brot", at: at(13, 9) })).toBeNull();
    // Marks and signs that are no words are no loss.
    expect(read({ kind: "once", task: "**Erinnere** an die Probe 🎵", at: at(13, 9) })).toContain("Erinnere an die Probe");
  });

  it("was heard when all of what would be done was, whether or not the question at its end", () => {
    const question = approvalQuestion({ kind: "once", task: "Erinnere an die Probe", at: at(13, 9) }, "de", NOW)!;
    expect(contentWasHeard(question, question.text)).toBe(true);
    expect(contentWasHeard(question, `${question.content.replace(": ", ":  ")} `)).toBe(true);
    expect(contentWasHeard(question, question.content.slice(0, -8))).toBe(false);
    expect(contentWasHeard(question, "")).toBe(false);
  });
});

describe("what the gateway says a call would do", () => {
  const once = { kind: "once", task: "Erinnere an die Probe", at: at(13, 9) };
  const event = { kind: "event", calendar: "Familie", title: "Probe", start: at(13, 19), end: at(13, 21), allDay: false };

  it("is taken as it is", () => {
    expect(readSpokenApproval({ ...once, inMinutes: 5 })).toEqual({ ...once, inMinutes: 5 });
    expect(readSpokenApproval({ ...event, account: "verein", location: "Saal" })).toEqual({ ...event, account: "verein", location: "Saal" });
  });

  it.each([
    ["nothing", undefined],
    ["a kind this page does not know", { ...once, kind: "always" }],
    ["no task", { ...once, task: " " }],
    ["no time", { ...once, at: "bald" }],
    ["an odd distance", { ...once, inMinutes: "5" }],
    ["no calendar", { ...event, calendar: undefined }],
    ["an account that is no text", { ...event, account: 2 }],
    ["no title", { ...event, title: "" }],
    ["no end", { ...event, end: undefined }],
    ["no word on whole days", { ...event, allDay: undefined }],
    ["a place that is no text", { ...event, location: 7 }],
  ])("is left to the screen for %s", (_name, value) => {
    expect(readSpokenApproval(value)).toBeUndefined();
  });
});
