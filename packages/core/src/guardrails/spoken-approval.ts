/**
 * Which approvals a spoken yes may give.
 *
 * In a spoken conversation the person cannot always reach the screen, and a reminder that waits for a
 * click is a reminder not set. A voice is a weaker answer than a click, though: the microphone picks up
 * whoever is in the room, the recogniser mishears, and the assistant's own voice comes back from the
 * loudspeaker. So a spoken yes counts only for calls that harm nobody when it was misheard: they touch
 * nothing that exists, reach nobody else and are undone with one sentence. Sending, deleting, running
 * and everything not named here stays a click. A spoken no counts for every approval.
 *
 * Decided here, for each call and before the person is asked, never by the page: the gateway refuses a
 * spoken yes for any other approval (gateway/turn-prompts.ts respondApproval).
 */
import { childLogger } from "../logger.js";
import type { ToolHandler } from "../tools/registry.js";

const log = childLogger("guardrails:spoken-approval");

/**
 * What the call would do, for the page to read aloud before a yes counts. It holds everything in the
 * call that makes a difference to what is done: what is not said here must keep the call off this list.
 * Only a later run's label is left out: it heads the notification and the entry in the list.
 */
export type SpokenApproval =
  /** One later run of `task`: at an instant (ISO, UTC), and when it was asked for in minutes from now, in how many. */
  | { kind: "once"; task: string; at: string; inMinutes?: number }
  /**
   * An entry without anybody invited, in the calendar of that name; `account` when there are several.
   * Times are instants, or dates for a whole day (`end` excluded).
   */
  | { kind: "event"; calendar: string; account?: string; title: string; start: string; end: string; allDay: boolean; location?: string; description?: string };

/**
 * HARD-CODED, like the tiers (tool-tiers.ts): a plugin's tool cannot put itself on this list. A tool on
 * it still says for each call whether this one qualifies (ToolHandler.spokenApproval).
 */
const SPOKEN_APPROVAL_TOOLS: ReadonlySet<string> = new Set(["schedule_task", "calendar_create_event"]);

/** What to read aloud for this call, or undefined when it is approved on the screen only. Never throws. */
export async function spokenApprovalOf(handler: ToolHandler, args: Record<string, unknown>): Promise<SpokenApproval | undefined> {
  if (!SPOKEN_APPROVAL_TOOLS.has(handler.name) || !handler.spokenApproval) return undefined;
  try {
    return await handler.spokenApproval(args);
  } catch (err) {
    log.warn({ err, tool: handler.name }, "spokenApproval failed: the call is approved on the screen");
    return undefined;
  }
}

/**
 * The person refused the call as it stands and has said how they want it: an approval callback rejects
 * with it. Not worded as a denial: a run that reads one takes the tool away for good (agent/sub-agent.ts
 * isApprovalGateFailure), and the call they do want could not be asked for.
 */
export class WantedDifferently extends Error {
  constructor() {
    super("The user does not want it like this but differently");
    this.name = "WantedDifferently";
  }
}

/** What executeTool says of such a call in its result: it came back before it did anything, and by the person's wish. */
export const WANTED_DIFFERENTLY_METADATA = { heldBack: true, wantedDifferently: true } as const;

export function isWantedDifferently(metadata: Record<string, unknown> | undefined): boolean {
  return metadata?.["wantedDifferently"] === true;
}
