import type { SpokenApproval } from "../guardrails/spoken-approval.js";
import { registerTool, type ToolResult } from "./registry.js";
import { callMailService, formatMailServiceError, mailIdentityHeaders, ok, fail } from "./mail-service-client.js";
import { currentIdentity } from "../runtime/request-context.js";

type CalendarInfo = { url: string; displayName: string; description: string; color?: string };

// ─── calendar_list_calendars ───────────────────────────────────────────────────

registerTool({
  name: "calendar_list_calendars",
  description: "List all CalDAV calendars for a configured mail account. Returns calendar URLs, names, and descriptions.",
  embeddingDescription: "List available calendars, show configured calendars. Verfügbare Kalender anzeigen, Kalenderliste abrufen, Kalender auflisten.",
  parameters: {
    type: "object",
    properties: {
      accountId: { type: "string", description: "Mail account ID that has CalDAV configured." },
    },
    required: ["accountId"],
  },

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const accountId = String(args["accountId"] ?? "").trim();
    if (!accountId) return fail("accountId is required");

    const response = await callMailService<CalendarInfo[]>(`/api/calendar/${encodeURIComponent(accountId)}/calendars`);
    if (response.status >= 400) return fail(formatMailServiceError(response));

    const calendars = response.body ?? [];
    rememberNames(accountId, calendars);
    if (calendars.length === 0) return ok("No calendars found.", { accountId, calendars });

    const output = calendars.map((cal) =>
      `- ${cal.displayName || "(unnamed)"}\n  URL: ${cal.url}${cal.description ? `\n  Description: ${cal.description}` : ""}${cal.color ? `\n  Color: ${cal.color}` : ""}`
    ).join("\n");
    return ok(output, { accountId, calendars });
  },
});

// ─── calendar_list_events ─────────────────────────────────────────────────────

registerTool({
  name: "calendar_list_events",
  description: "List calendar events within a date range. Returns event details including UID, URL, etag, title, start/end times, attendees, and recurrence rules.",
  embeddingDescription: "List, show, view upcoming meetings, appointments, events, schedule. Termine anzeigen, Besprechungen auflisten, Kalendereinträge abrufen, Zeitplan ansehen. What's on my calendar.",
  parameters: {
    type: "object",
    properties: {
      accountId: { type: "string", description: "Mail account ID." },
      calendarUrl: { type: "string", description: "Calendar URL from calendar_list_calendars." },
      start: { type: "string", description: "Start of range as ISO 8601 datetime or date, e.g. '2024-06-01T00:00:00Z'." },
      end: { type: "string", description: "End of range as ISO 8601 datetime or date, e.g. '2024-06-30T23:59:59Z'." },
    },
    required: ["accountId", "calendarUrl", "start", "end"],
  },

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const accountId = String(args["accountId"] ?? "").trim();
    const calendarUrl = String(args["calendarUrl"] ?? "").trim();
    const start = String(args["start"] ?? "").trim();
    const end = String(args["end"] ?? "").trim();
    if (!accountId) return fail("accountId is required");
    if (!calendarUrl) return fail("calendarUrl is required");
    if (!start || !end) return fail("start and end are required");

    type CalendarEvent = {
      uid: string; url: string; etag: string; title: string;
      start: string; end: string; allDay: boolean;
      description: string; location: string; status: string;
      attendees: string[]; rrule?: string;
    };
    const response = await callMailService<CalendarEvent[]>("/api/calendar/events/list", {
      method: "POST",
      body: JSON.stringify({ accountId, calendarUrl, start, end }),
    });
    if (response.status >= 400) return fail(formatMailServiceError(response));

    const events = response.body ?? [];
    if (events.length === 0) return ok("No events found in the specified range.", { accountId, calendarUrl, start, end, events: [] });

    const output = events.map((ev) => {
      const time = ev.allDay ? ev.start : `${ev.start} → ${ev.end}`;
      const lines = [`- [${ev.status}] ${ev.title} (${time})`, `  UID: ${ev.uid}`, `  URL: ${ev.url}`, `  Etag: ${ev.etag}`];
      if (ev.description) lines.push(`  Description: ${ev.description.slice(0, 120)}`);
      if (ev.location) lines.push(`  Location: ${ev.location}`);
      if (ev.attendees.length > 0) lines.push(`  Attendees: ${ev.attendees.join(", ")}`);
      if (ev.rrule) lines.push(`  RRULE: ${ev.rrule}`);
      return lines.join("\n");
    }).join("\n");
    return ok(output, { accountId, calendarUrl, events });
  },
});

// ─── calendar_create_event ────────────────────────────────────────────────────

/** What an entry may consist of to be approved by voice. */
const EVENT_ARGS_FOR_THE_EAR = new Set(["accountId", "calendarUrl", "title", "start", "end", "allDay", "location", "description"]);
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
/** The mail service reads a time without an offset in its own zone, which is not the one the person would hear. */
const WITH_OFFSET = /T.*(?:Z|[+-]\d{2}:?\d{2})$/i;

/** The person is waiting for the question: a calendar whose name takes longer than this is approved on the screen. */
const NAME_LIMIT_MS = 3_000;
const NAMES_KEPT_MS = 10 * 60_000;
const MAX_NAMES = 200;
/** What the calendars listed lately are called: the model lists them just before it makes an entry, and asking again takes a second or two. */
const names = new Map<string, { name: string; at: number }>();
const sameUrl = (url: string): string => url.trim().replace(/\/+$/, "").toLowerCase();
const nameKey = (accountId: string, url: string): string => JSON.stringify([mailIdentityHeaders(currentIdentity()), accountId, sameUrl(url)]);

function rememberNames(accountId: string, calendars: CalendarInfo[]): void {
  const nameOf = ({ displayName }: CalendarInfo): string => displayName.trim();
  for (const calendar of calendars) {
    const key = nameKey(accountId, calendar.url), name = nameOf(calendar);
    // A name that two of them have tells nobody which one it is.
    const shared = calendars.some((other) => other !== calendar && nameOf(other).toLowerCase() === name.toLowerCase());
    names.delete(key);
    names.set(key, { name: shared ? "" : name, at: Date.now() });
  }
  while (names.size > MAX_NAMES) names.delete(names.keys().next().value!);
}

/** What the person calls the calendar, with its account when they have several; undefined when that cannot be told. */
async function calendarForTheEar(accountId: string, calendarUrl: string): Promise<{ calendar: string; account?: string } | undefined> {
  const nameOf = async (): Promise<string | undefined> => {
    const known = names.get(nameKey(accountId, calendarUrl));
    if (known && Date.now() - known.at < NAMES_KEPT_MS) return known.name;
    const listed = await callMailService<CalendarInfo[]>(`/api/calendar/${encodeURIComponent(accountId)}/calendars`);
    if (listed.status >= 400 || !Array.isArray(listed.body)) return undefined;
    rememberNames(accountId, listed.body);
    return names.get(nameKey(accountId, calendarUrl))?.name;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), NAME_LIMIT_MS); });
  try {
    const told = await Promise.race([Promise.all([nameOf(), callMailService<Array<{ id: string }>>("/api/accounts")]), late]);
    if (!told) return undefined;
    const [calendar, accounts] = told;
    if (!calendar || accounts.status >= 400 || !Array.isArray(accounts.body)) return undefined;
    return { calendar, ...(accounts.body.length > 1 ? { account: accountId } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * An entry a spoken yes may approve (guardrails/spoken-approval.ts): one that invites nobody, does not
 * repeat, goes into a calendar that can be named, since others may read it, and whose times mean the
 * same to the page as to the calendar.
 */
async function eventForTheEar(args: Record<string, unknown>): Promise<SpokenApproval | undefined> {
  const empty = (value: unknown) => value === undefined || value === null || value === "" || value === false || (Array.isArray(value) && value.length === 0);
  // Confirmed is what an entry is when nothing is said of it.
  const usual = (name: string, value: unknown) => empty(value) || (name === "status" && String(value).trim().toUpperCase() === "CONFIRMED");
  if (Object.entries(args).some(([name, value]) => !EVENT_ARGS_FOR_THE_EAR.has(name) && !usual(name, value))) return undefined;
  const text = (name: string): string => (typeof args[name] === "string" ? (args[name] as string).trim() : "");
  // Anything but a text would be written into the calendar without having been heard.
  if (["title", "location", "description"].some((name) => !empty(args[name]) && typeof args[name] !== "string")) return undefined;
  const allDay = args["allDay"] === true;
  const [title, start, end, location, description] = [text("title"), text("start"), text("end"), text("location"), text("description")];
  const readable = (time: string) => (allDay ? DATE_ONLY : WITH_OFFSET).test(time) && Number.isFinite(Date.parse(time));
  if (!title || !readable(start) || !readable(end) || Date.parse(end) <= Date.parse(start)) return undefined;
  const calendar = await calendarForTheEar(text("accountId"), text("calendarUrl"));
  if (!calendar) return undefined;
  return { kind: "event", ...calendar, title, start, end, allDay, ...(location ? { location } : {}), ...(description ? { description } : {}) };
}

registerTool({
  name: "calendar_create_event",
  description: "Create a new event in a CalDAV calendar. Returns the new event UID.",
  embeddingDescription: "Create, schedule, add a meeting, appointment, event. Termin anlegen, Besprechung planen, neuen Kalendereintrag erstellen, Ereignis eintragen.",
  parameters: {
    type: "object",
    properties: {
      accountId: { type: "string", description: "Mail account ID." },
      calendarUrl: { type: "string", description: "Calendar URL from calendar_list_calendars." },
      title: { type: "string", description: "Event title/summary." },
      start: { type: "string", description: "Start datetime as ISO 8601, e.g. '2024-06-15T10:00:00Z'. Use date only 'YYYY-MM-DD' for all-day events." },
      end: { type: "string", description: "End datetime as ISO 8601. For all-day events use the day after." },
      allDay: { type: "boolean", description: "Set true for all-day events." },
      description: { type: "string", description: "Event description/notes." },
      location: { type: "string", description: "Event location." },
      status: { type: "string", description: "Event status: CONFIRMED, TENTATIVE, or CANCELLED. Defaults to CONFIRMED." },
      attendees: { type: "array", items: { type: "string" }, description: "List of attendee email addresses." },
      rrule: { type: "string", description: "Recurrence rule in RFC 5545 RRULE format, e.g. 'FREQ=WEEKLY;BYDAY=MO'." },
    },
    required: ["accountId", "calendarUrl", "title", "start", "end"],
  },
  spokenApproval: eventForTheEar,

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const accountId = String(args["accountId"] ?? "").trim();
    const calendarUrl = String(args["calendarUrl"] ?? "").trim();
    if (!accountId) return fail("accountId is required");
    if (!calendarUrl) return fail("calendarUrl is required");
    if (!args["title"]) return fail("title is required");
    if (!args["start"] || !args["end"]) return fail("start and end are required");

    const response = await callMailService<{ uid: string }>("/api/calendar/events", {
      method: "POST",
      body: JSON.stringify({
        accountId,
        calendarUrl,
        title: String(args["title"]),
        start: String(args["start"]),
        end: String(args["end"]),
        allDay: args["allDay"] === true,
        description: args["description"] ? String(args["description"]) : undefined,
        location: args["location"] ? String(args["location"]) : undefined,
        status: args["status"] ? String(args["status"]) : undefined,
        attendees: Array.isArray(args["attendees"]) ? args["attendees"].map(String) : undefined,
        rrule: args["rrule"] ? String(args["rrule"]) : undefined,
      }),
    });
    if (response.status >= 400) return fail(formatMailServiceError(response));
    return ok(`Event created. UID: ${response.body?.uid}`, { uid: response.body?.uid });
  },
});

// ─── calendar_update_event ────────────────────────────────────────────────────

registerTool({
  name: "calendar_update_event",
  description: "Update an existing calendar event. Provide the URL and etag from calendar_list_events.",
  parameters: {
    type: "object",
    properties: {
      accountId: { type: "string", description: "Mail account ID." },
      eventUrl: { type: "string", description: "Event URL from calendar_list_events." },
      etag: { type: "string", description: "Event etag from calendar_list_events (for conflict detection)." },
      title: { type: "string", description: "Event title/summary." },
      start: { type: "string", description: "Start datetime as ISO 8601." },
      end: { type: "string", description: "End datetime as ISO 8601." },
      allDay: { type: "boolean", description: "Set true for all-day events." },
      description: { type: "string", description: "Event description." },
      location: { type: "string", description: "Event location." },
      status: { type: "string", description: "Event status: CONFIRMED, TENTATIVE, or CANCELLED." },
      attendees: { type: "array", items: { type: "string" }, description: "Attendee email addresses." },
      rrule: { type: "string", description: "Recurrence rule in RFC 5545 format." },
    },
    required: ["accountId", "eventUrl", "etag", "title", "start", "end"],
  },

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const accountId = String(args["accountId"] ?? "").trim();
    const eventUrl = String(args["eventUrl"] ?? "").trim();
    const etag = String(args["etag"] ?? "").trim();
    if (!accountId) return fail("accountId is required");
    if (!eventUrl) return fail("eventUrl is required");
    if (!etag) return fail("etag is required");
    if (!args["title"] || !args["start"] || !args["end"]) return fail("title, start, and end are required");

    const response = await callMailService<{ ok: boolean }>("/api/calendar/events", {
      method: "PUT",
      body: JSON.stringify({
        accountId,
        eventUrl,
        etag,
        title: String(args["title"]),
        start: String(args["start"]),
        end: String(args["end"]),
        allDay: args["allDay"] === true,
        description: args["description"] ? String(args["description"]) : undefined,
        location: args["location"] ? String(args["location"]) : undefined,
        status: args["status"] ? String(args["status"]) : undefined,
        attendees: Array.isArray(args["attendees"]) ? args["attendees"].map(String) : undefined,
        rrule: args["rrule"] ? String(args["rrule"]) : undefined,
      }),
    });
    if (response.status >= 400) return fail(formatMailServiceError(response));
    return ok("Event updated successfully.", { eventUrl });
  },
});

// ─── calendar_delete_event ────────────────────────────────────────────────────

registerTool({
  name: "calendar_delete_event",
  description: "Delete a calendar event. Provide the URL and etag from calendar_list_events.",
  parameters: {
    type: "object",
    properties: {
      accountId: { type: "string", description: "Mail account ID." },
      eventUrl: { type: "string", description: "Event URL from calendar_list_events." },
      etag: { type: "string", description: "Event etag from calendar_list_events." },
    },
    required: ["accountId", "eventUrl", "etag"],
  },

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const accountId = String(args["accountId"] ?? "").trim();
    const eventUrl = String(args["eventUrl"] ?? "").trim();
    const etag = String(args["etag"] ?? "").trim();
    if (!accountId) return fail("accountId is required");
    if (!eventUrl) return fail("eventUrl is required");
    if (!etag) return fail("etag is required");

    const response = await callMailService<{ ok: boolean }>("/api/calendar/events", {
      method: "DELETE",
      body: JSON.stringify({ accountId, eventUrl, etag }),
    });
    if (response.status >= 400) return fail(formatMailServiceError(response));
    return ok("Event deleted successfully.", { eventUrl });
  },
});
