/**
 * Routes of a spoken conversation that carry no sound: what the person said over the assistant, and
 * how long the steps of an exchange took. Speech recognition and synthesis are proxied to the speech
 * service in ./index.ts (/api/multimodal/transcribe and /api/multimodal/tts).
 */
import type { Context, Hono } from "hono";
import { classifyInterjection } from "../agent/spoken-interjection.js";
import { logAudit } from "../audit/logger.js";
import { checkInput } from "../guardrails/input.js";
import { authenticatedUser, extractBearerToken, verifyToken } from "./auth.js";
import { callerMayUseSession } from "./session-route-access.js";

/**
 * The numbers a browser may report: times in milliseconds; `pieces`, `held` and `wentOn`, counts; and
 * `loudestLevel`, how loud the microphone was while the voice played and nobody spoke (100 is a quarter
 * of full scale).
 */
export const VOICE_TIMING_NUMBERS = [
  "endSilenceMs", "transcribeMs", "answerMs", "synthesisMs", "firstSoundMs", "longestGapMs",
  "pieces", "held", "wentOn", "loudestLevel",
] as const;
export const VOICE_TIMING_FLAGS = ["interrupted", "ackSpoken"] as const;
const VOICE_TIMING_MAX = 3_600_000;

/**
 * The audit log writes ids as they come, unmasked and uncut, so only the shape the web mints is
 * taken and any other is left out: no text gets in by them.
 */
const VOICE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const voiceId = (value: unknown): string | undefined => (typeof value === "string" && VOICE_ID_RE.test(value) ? value : undefined);

export type VoiceTiming = Partial<Record<(typeof VOICE_TIMING_NUMBERS)[number], number> & Record<(typeof VOICE_TIMING_FLAGS)[number], boolean>>;

/**
 * The timings a report carries: the fields named above, whole numbers from 0 to an hour, and true or
 * false. Anything else in it is dropped, so no word of the conversation can reach the audit log.
 */
export function readVoiceTiming(body: Record<string, unknown>): VoiceTiming {
  const timing: VoiceTiming = {};
  for (const field of VOICE_TIMING_NUMBERS) {
    const value = body[field];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const whole = Math.round(value);
    if (value >= 0 && whole <= VOICE_TIMING_MAX) timing[field] = whole;
  }
  for (const field of VOICE_TIMING_FLAGS) {
    const value = body[field];
    if (typeof value === "boolean") timing[field] = value;
  }
  return timing;
}

/** The kinds of browser that cancel the echo of the assistant's voice differently, the more specific first. */
const BROWSERS: ReadonlyArray<readonly [name: string, mark: RegExp]> = [
  ["ios", /iPhone|iPad|iPod/], ["edge", /Edg\//], ["firefox", /Firefox\//], ["chrome", /Chrome\/|Chromium\//], ["safari", /Safari\//],
];

/** Which of them sent a request, by its User-Agent; only a name from the list is ever recorded. */
export function browserOf(userAgent: string | undefined): string {
  const name = BROWSERS.find(([, mark]) => mark.test(userAgent ?? ""))?.[0] ?? "other";
  return /Android/.test(userAgent ?? "") ? `${name}-android` : name;
}

/** The request's JSON object, or undefined for anything else. */
async function jsonObject(c: Context): Promise<Record<string, unknown> | undefined> {
  try {
    const body: unknown = await c.req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

export function registerVoiceRoutes(app: Hono): void {
  // POST /api/voice/interjection — words picked up while the assistant speaks or works, or right after its
  // wake word: a listener's sound or words to somebody else, a halt, a message, or the answer to an approval
  // (agent/spoken-interjection.ts). It decides nothing itself: the page goes on speaking, stops, or sends the
  // words or the answer by the usual ways.
  app.post("/api/voice/interjection", async (c) => {
    const authorization = c.req.header("Authorization");
    const token = extractBearerToken(authorization);
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const body = await jsonObject(c);
    if (!body) return c.json({ error: "Invalid JSON body" }, 400);
    const text = typeof body["text"] === "string" ? body["text"].trim() : "";
    if (!text) return c.json({ error: "text is required" }, 400);
    const during = body["during"];
    if (during !== "work" && during !== "reply" && during !== "call") return c.json({ error: "during must be \"work\", \"reply\" or \"call\"" }, 400);
    const sessionId = voiceId(body["sessionId"]);
    const saying = typeof body["saying"] === "string" ? body["saying"].trim() : "";
    const before = typeof body["before"] === "string" ? body["before"].trim() : "";
    const request = typeof body["request"] === "string" ? body["request"].trim() : "";
    // Empty for an approval that is asked for on the screen only.
    const approval = typeof body["approval"] === "string" ? body["approval"].trim() : undefined;

    // The same two checks a steered message gets (/api/sessions/:sessionId/steer): these words may
    // become one, and the model call is recorded under the session they name.
    if (sessionId && !callerMayUseSession(await authenticatedUser(authorization), sessionId)) {
      return c.json({ error: "Session not found" }, 404);
    }
    const inputCheck = checkInput(text);
    if (!inputCheck.allowed) {
      logAudit("guardrail_blocked", { type: "input", surface: "voice_interjection", reason: inputCheck.reason, patterns: inputCheck.detectedPatterns }, {
        ...(sessionId ? { sessionId } : {}),
        severity: "warn",
      });
      return c.json({ error: `I can't process that message: ${inputCheck.reason ?? "Prompt injection detected"}` }, 400);
    }

    const kind = await classifyInterjection({
      text,
      during,
      ...(saying ? { saying } : {}),
      ...(before ? { before } : {}),
      ...(request ? { request } : {}),
      ...(approval !== undefined ? { approval } : {}),
      ...(sessionId ? { sessionId } : {}),
      signal: c.req.raw.signal,
    });
    return c.json({ kind });
  });

  // POST /api/multimodal/voice-timing — how long the steps of one spoken exchange took, as the
  // browser measured them: audit event `voice_turn`.
  app.post("/api/multimodal/voice-timing", async (c) => {
    const authorization = c.req.header("Authorization");
    const token = extractBearerToken(authorization);
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const body = await jsonObject(c);
    if (!body) return c.json({ error: "Invalid JSON body" }, 400);
    const caller = await authenticatedUser(authorization);
    const sessionId = voiceId(body["sessionId"]);
    if (sessionId && !callerMayUseSession(caller, sessionId)) return c.json({ error: "Session not found" }, 404);
    const timing = readVoiceTiming(body);
    if (Object.keys(timing).length === 0) return c.json({ error: "No timing in the report" }, 400);

    const requestId = voiceId(body["requestId"]);
    logAudit("voice_turn", { ...(requestId ? { requestId } : {}), ...timing, browser: browserOf(c.req.header("User-Agent")) }, {
      ...(sessionId ? { sessionId } : {}),
      ...(caller ? { userId: caller.username } : {}),
    });
    return c.json({ recorded: true });
  });
}
