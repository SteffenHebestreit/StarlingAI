/**
 * Progress messages: what a running turn tells the person while it works.
 *
 * A long turn showed what it did only as a step list and a status line that kept being replaced: a
 * person waiting minutes for a plan of three specialists never read what the plan was, which part
 * was done or what came next. Now the turn posts short messages into the chat, each its own
 * message before the answer:
 *
 * - bridge: when the orchestrator reaches for tools, a line on what it is looking into ("Let me
 *   check which tools I need for this"). Held back for a moment (orchestration.progressBridgeDelayMs)
 *   so a quick lookup that is answered right away posts nothing, and dropped when a plan comes first
 *   or when the person is asked for an approval or an answer: they are reading or hearing that.
 * - plan: the plan record_plan stored, its steps as a numbered list; again when it is revised.
 * - step: when a plan step finishes or fails: which one, what it produced, what runs now, what is next.
 * - reading: when the files the person attached take a while to read in, before any of this. In
 *   session 71e3a090 a 10.9 MB page took 74 s, and the turn said nothing for its first 97 s.
 *
 * Each message has a fixed wording in German or English, filled with the plan's own step
 * descriptions. With orchestration.progressMessagePhrasing the narration-tier model
 * (agents.defaults.model.tiers.narration) words it instead, from the same facts; what it writes is
 * taken only when it stays short and names no number the facts do not hold. It gets
 * orchestration.progressMessagePhrasingTimeoutMs, and the fixed wording goes out when that runs out.
 * Not the routing tier: that is often the task model itself, and in the lab (2026-11-05) it timed
 * out on 10 of 13 messages while the turn's specialists kept it busy.
 *
 * Messages go out one at a time and in the order they were reported. When the turn ends, anything
 * still waiting goes out in its fixed wording, before the answer.
 */
import { logAudit } from "../audit/logger.js";
import { childLogger } from "../logger.js";
import type { ChatProvider } from "../providers/lmstudio.js";
import { runWithCallAttribution } from "../runtime/request-context.js";
import { agentRunsOf, type AgentRun } from "./session-ids.js";
import { userInputBroker } from "./user-input-broker.js";

const log = childLogger("turn-progress");

export type TurnProgressKind = "bridge" | "plan" | "step" | "milestone" | "working" | "reading";

export interface ProgressStep {
  id: string;
  description: string;
  agent?: string;
}

/** A specialist that came back from a delegation no plan step made (see the milestone kind). */
export interface ProgressFinish {
  agent: string;
  outcome: "done" | "failed";
  /** What it answered, for the model to take the gist from. */
  result?: string;
  files?: string[];
}

export type TurnProgressFacts =
  | {
    kind: "bridge";
    /** What the person asked, as they wrote it. */
    request: string;
    /** The tools and specialists the orchestrator's first calls reach for. */
    reachingFor: string[];
  }
  | { kind: "plan"; revised: boolean; steps: ProgressStep[] }
  | {
    kind: "step";
    step: ProgressStep;
    /** The step's place in the plan (1-based) and the plan's length. */
    position: number;
    total: number;
    outcome: "done" | "failed";
    /** What the step's run answered, for the model to take the gist from. */
    result?: string;
    /** The files it produced. */
    files?: string[];
    /** Why it failed. */
    reason?: string;
    /** Steps still running beside it. */
    running: ProgressStep[];
    /** Those of them whose specialist waits for an approval or an answer: moved here by the reporter. */
    waiting?: ProgressStep[];
    /** The next step that has not started. Absent with nothing running: the plan is through. */
    next?: ProgressStep;
  }
  | {
    /**
     * Specialists that came back from delegations no plan step made: the orchestrator's own, or a
     * coordinator's. A turn without a plan has no steps to tell, and a coordinator records none,
     * so this is what such a turn can say about where it is. Reported one finish at a time; the
     * reporter holds them back until the turn has run a while and gathers those that come back
     * close together into one message, with who is still working (from the specialists' starts
     * and ends, which it is told of).
     */
    kind: "milestone";
    finished: ProgressFinish[];
    /** Filled by the reporter when it sends the message. */
    running?: string[];
    /** Filled by the reporter: who has asked for an approval or an answer and has none yet. */
    waiting?: string[];
  }
  | {
    /**
     * Still on it: posted by the reporter itself when specialists are working and nothing has been
     * said for a while (a single long delegation told the person nothing between its first line and
     * the answer: two minutes in the lab). Who is working, and their latest action. One that waits
     * for a person is not working: in session 2cb4f4db five of these said that a document was being
     * worked on, while its specialist waited for an approval nobody had seen.
     */
    kind: "working";
    working: Array<{ agent: string; doing?: string }>;
    elapsedSeconds: number;
  }
  | {
    /** The files the person attached, still being read in to be searched (retrieval/document-rag.ts). */
    kind: "reading";
    files: string[];
  };

type StepFacts = Extract<TurnProgressFacts, { kind: "step" }>;

export interface TurnProgressReporter {
  report(facts: TurnProgressFacts): void;
  /** The bridge line, after the delay, unless the turn ended or posted something else first. */
  scheduleBridge(facts: Extract<TurnProgressFacts, { kind: "bridge" }>): void;
  /** The person is asked something now: a bridge line not sent yet is dropped. */
  personAsked(): void;
  /** A specialist started, acted or ended, at any depth: who is still working and what they do now. */
  noteSpecialist(event: { agentName: string; kind: string; toolName?: string }): void;
  /** A run (`sessionId`) waits for a person, or goes on: it does not work meanwhile, nor do the runs above it. */
  noteWait(event: { id: string; kind: "start" | "end"; sessionId: string }): void;
  /** Send what is still waiting, in its fixed wording, and stop. Milestones not yet sent are dropped: the answer comes next. */
  close(): Promise<void>;
}

/** Turns facts into a message: null keeps the fixed wording. */
export type ProgressPhraser = (
  facts: TurnProgressFacts,
  fixedText: string,
  language: string,
  signal: AbortSignal,
) => Promise<string | null>;

/**
 * What a specialist's latest tool does, in words, for "still on it". The model was handed the raw
 * tool name in the lab and wrote "der Tool web_fetch", and with two specialists gave one's action
 * to the other; a tool not here is not mentioned at all.
 */
const TOOL_ACTIONS: ReadonlyArray<readonly [RegExp, { de: string; en: string }]> = [
  [/^(?:web_fetch|web_table|fetch_image)$/, { de: "liest eine Webseite", en: "reading a web page" }],
  [/^(?:web_search|wikipedia_lookup|get_news_headlines|search_documents|rag_search|search_knowledge_base)$/, { de: "sucht nach Quellen", en: "searching for sources" }],
  [/^browser_/, { de: "arbeitet im Browser", en: "working in the browser" }],
  [/^(?:read_file|extract_file_content|spreadsheet_read|mail_read)$/, { de: "liest eine Datei", en: "reading a file" }],
  [/^(?:write_file|edit_file)$/, { de: "schreibt eine Datei", en: "writing a file" }],
  [/^(?:generate_docx)$/, { de: "schreibt ein Word-Dokument", en: "writing a Word document" }],
  [/^(?:generate_document|generate_pdf|render_pdf)$/, { de: "schreibt ein Dokument", en: "writing a document" }],
  [/^(?:generate_pptx|generate_presentation)$/, { de: "baut eine Präsentation", en: "building a presentation" }],
  [/^(?:generate_website)$/, { de: "baut eine Website", en: "building a website" }],
  [/^(?:generate_chart_html|generate_mermaid_diagram)$/, { de: "zeichnet ein Diagramm", en: "drawing a chart" }],
  [/^(?:generate_image|transform_image|generate_svg|comfyui_run)$/, { de: "erstellt ein Bild", en: "creating an image" }],
  [/^(?:generate_video)$/, { de: "erstellt ein Video", en: "creating a video" }],
  [/^(?:comfyui_workflow)$/, { de: "baut einen ComfyUI-Workflow", en: "building a ComfyUI workflow" }],
  [/^(?:model3d_process|model3d_check)$/, { de: "bereitet das 3D-Modell auf", en: "preparing the 3D model" }],
  [/^(?:shell_exec|run_script|run_test_suite|ssh_exec|computer_run_command)$/, { de: "führt Befehle aus", en: "running commands" }],
  [/^computer_/, { de: "arbeitet am Rechner", en: "working on the computer" }],
  [/^(?:verify_page|verify_app)$/, { de: "prüft das Ergebnis", en: "checking the result" }],
  [/^(?:delegate_to_agent|parallel_delegate|run_task_graph)$/, { de: "gibt Arbeit an Spezialisten", en: "handing work to specialists" }],
];

/** The words for what a tool does, or undefined for one without them. */
export function toolAction(toolName: string | undefined, language: string): string | undefined {
  if (!toolName) return undefined;
  const name = toolName.split(/__|\./).pop()?.toLowerCase() ?? "";
  const words = TOOL_ACTIONS.find(([pattern]) => pattern.test(name))?.[1];
  return words ? (isGerman(language) ? words.de : words.en) : undefined;
}

/**
 * An agent, workflow or tool as a message names it: words, not an identifier. An agent made on the
 * fly reached the chat as "ephemeral:http_semantics_rfc_finder"; it reads "http semantics rfc finder".
 */
export function agentLabel(name: string): string {
  return name.replace(/^ephemeral:/i, "").replace(/[_-]+/g, " ").trim() || name;
}

/** A plan step as a progress message names it: what it does, and who or what does it. */
export function progressStepOf(step: { id: string; description: string; agent?: string; workflow?: string; tool?: string }): ProgressStep {
  const by = step.agent ?? step.workflow ?? step.tool;
  return { id: step.id, description: step.description, ...(by ? { agent: by } : {}) };
}

/** The files a run's artifacts name, by their own name, each once. */
export function progressFileNames(artifacts: readonly unknown[] | undefined): string[] {
  const names = (artifacts ?? []).flatMap((artifact) => {
    if (!artifact || typeof artifact !== "object") return [];
    const record = artifact as Record<string, unknown>;
    const path = [record["relativePath"], record["path"], record["filename"]].find((value) => typeof value === "string" && value.trim());
    return typeof path === "string" ? [path.split(/[\\/]/).pop() ?? path] : [];
  });
  return [...new Set(names)];
}

/**
 * The milestone a delegation's result makes (see the milestone kind), or null when it makes none:
 * no specialist ran (refused before one was picked) or the result was served from what the turn
 * already had, which is no news.
 */
export function delegationMilestone(result: { success: boolean; output?: string; error?: string; metadata?: Record<string, unknown> }): Extract<TurnProgressFacts, { kind: "milestone" }> | null {
  const agent = result.metadata?.["agentName"];
  if (typeof agent !== "string" || !agent.trim()) return null;
  if (result.metadata?.["reusedFromSessionMemory"] === true || result.metadata?.["reused"] === true) return null;
  const artifacts = result.metadata?.["artifacts"];
  const files = progressFileNames(Array.isArray(artifacts) ? artifacts : undefined);
  const text = result.success ? result.output : result.error;
  return {
    kind: "milestone",
    finished: [{
      agent: agent.trim(),
      outcome: result.success ? "done" : "failed",
      ...(text?.trim() ? { result: text.trim() } : {}),
      ...(files.length ? { files } : {}),
    }],
  };
}

/**
 * What a response's tool calls reach for, for the bridge line: each tool once, a delegation by the
 * specialist it names.
 */
export function progressBridgeTargets(calls: ReadonlyArray<{ name: string; arguments?: Record<string, unknown> }>): string[] {
  const targets = calls.map((call) => {
    const agent = call.arguments?.["agentName"];
    return typeof agent === "string" && agent.trim() ? `${call.name} (${agent.trim()})` : call.name;
  });
  return [...new Set(targets)];
}

// ── Fixed wording ────────────────────────────────────────────────────────────────────────────

/** "German" gets the German form; every other language the English one, as localizedFixedText. */
function isGerman(language: string): boolean {
  return language.trim().toLowerCase() === "german";
}

function sentence(text: string): string {
  return text.trim().replace(/[\s.!?…:;,]+$/u, "");
}

function stepNames(steps: readonly ProgressStep[]): string {
  return steps.map((step) => sentence(step.description)).join("; ");
}

/** The numbered list a plan message shows, whoever wrote the line above it. */
export function planList(steps: readonly ProgressStep[]): string {
  return steps.map((step, index) => `${index + 1}. ${sentence(step.description)}${step.agent ? ` (${agentLabel(step.agent)})` : ""}`).join("\n");
}

export function fixedProgressText(facts: TurnProgressFacts, language: string): string {
  const de = isGerman(language);
  if (facts.kind === "reading") {
    return de
      ? `Ich lese ${facts.files.join(", ")} ein; bei einer größeren Datei dauert das einen Moment.`
      : `I'm reading in ${facts.files.join(", ")}; a larger file takes a moment.`;
  }
  if (facts.kind === "bridge") {
    return de
      ? "Ich schaue kurz, welche Werkzeuge und Spezialisten ich dafür brauche."
      : "Let me see which tools and specialists I need for this.";
  }
  if (facts.kind === "plan") {
    const intro = facts.revised
      ? (de ? "Ich habe den Plan angepasst:" : "I've changed the plan:")
      : (de ? "So gehe ich vor:" : "Here's my plan:");
    return `${intro}\n${planList(facts.steps)}`;
  }
  if (facts.kind === "milestone") {
    const told = facts.finished.map((finish) => finish.outcome === "done"
      ? `${agentLabel(finish.agent)} ${de ? "ist fertig" : "is done"}${finish.files?.length ? ` (${finish.files.join(", ")})` : ""}`
      : `${agentLabel(finish.agent)} ${de ? "kam nicht durch" : "did not get through"}`);
    const running = (facts.running ?? []).map(agentLabel);
    const waiting = (facts.waiting ?? []).map(agentLabel);
    return `${told.join("; ")}.${running.length ? (de ? ` Gerade arbeiten noch: ${running.join(", ")}.` : ` Still working: ${running.join(", ")}.`) : ""}`
      + (waiting.length ? (de ? ` Wartet auf eine Freigabe oder Antwort: ${waiting.join(", ")}.` : ` Waiting for an approval or an answer: ${waiting.join(", ")}.`) : "");
  }
  if (facts.kind === "working") {
    const who = facts.working.map((entry) => {
      const doing = toolAction(entry.doing, language);
      if (de) return `${agentLabel(entry.agent)} ${doing ?? "arbeitet"}`;
      return `${agentLabel(entry.agent)} is ${doing ?? "working"}`;
    });
    return de ? `Ich bin noch dran: ${who.join("; ")}.` : `Still on it: ${who.join("; ")}.`;
  }
  const parts: string[] = [];
  const what = sentence(facts.step.description);
  if (facts.outcome === "done") {
    parts.push(de
      ? `Schritt ${facts.position} von ${facts.total} ist erledigt: ${what}.`
      : `Step ${facts.position} of ${facts.total} is done: ${what}.`);
    if (facts.files?.length) parts.push(de ? `Ergebnis: ${facts.files.join(", ")}.` : `Result: ${facts.files.join(", ")}.`);
  } else {
    const reason = facts.reason ? ` (${sentence(facts.reason)})` : "";
    parts.push(de
      ? `Schritt ${facts.position} von ${facts.total} hat nicht geklappt: ${what}${reason}.`
      : `Step ${facts.position} of ${facts.total} didn't work: ${what}${reason}.`);
  }
  if (facts.running.length > 0) parts.push(de ? `Gerade läuft: ${stepNames(facts.running)}.` : `Now running: ${stepNames(facts.running)}.`);
  const waiting = facts.waiting ?? [];
  if (waiting.length > 0) parts.push(de ? `Wartet auf eine Freigabe oder Antwort: ${stepNames(waiting)}.` : `Waiting for an approval or an answer: ${stepNames(waiting)}.`);
  if (facts.next) parts.push(de ? `Als Nächstes: ${sentence(facts.next.description)}.` : `Next: ${sentence(facts.next.description)}.`);
  if (facts.running.length === 0 && waiting.length === 0 && !facts.next) {
    parts.push(facts.outcome === "done"
      ? (de ? "Alle Schritte sind durch; ich stelle die Antwort zusammen." : "All steps are through; I'm putting the answer together.")
      : (de ? "Ich prüfe, wie ich damit umgehe." : "I'm working out how to deal with that."));
  }
  return parts.join(" ");
}

// ── Model wording ────────────────────────────────────────────────────────────────────────────

const MAX_WORDED_CHARS: Record<TurnProgressKind, number> = { bridge: 160, plan: 200, step: 420, milestone: 420, working: 240, reading: 200 };
const RESULT_CHARS_FOR_MODEL = 600;

function factsText(facts: TurnProgressFacts): string {
  if (facts.kind === "reading") {
    return `The person attached ${facts.files.join(", ")}. You are reading it in so you can search it, and a larger file takes a while before you can start on the request.`;
  }
  if (facts.kind === "bridge") {
    return `The person asked: ${facts.request.slice(0, 400)}\nYou are about to use: ${facts.reachingFor.join(", ") || "your tools"}`;
  }
  if (facts.kind === "plan") {
    return `${facts.revised ? "You just changed your plan. The new plan" : "You just made a plan. It"} has these steps:\n${planList(facts.steps)}`;
  }
  if (facts.kind === "milestone") {
    const share = Math.floor(RESULT_CHARS_FOR_MODEL / Math.max(1, facts.finished.length));
    const lines = facts.finished.map((finish) => [
      `${agentLabel(finish.agent)} ${finish.outcome === "done" ? "finished" : "failed"}.`,
      finish.result ? ` Its report, for its key result only: ${finish.result.slice(0, share)}` : "",
      finish.files?.length ? ` Files it produced: ${finish.files.join(", ")}` : "",
    ].join(""));
    const running = (facts.running ?? []).map(agentLabel);
    lines.push(running.length ? `Still working: ${running.join(", ")}` : "Nobody else is working on it any more: say no one is.");
    return lines.join("\n");
  }
  if (facts.kind === "working") {
    return [
      `The work has been going on for ${facts.elapsedSeconds} seconds and you have not told the person anything for a while.`,
      ...facts.working.map((entry) => {
        const doing = toolAction(entry.doing, "English");
        return `${agentLabel(entry.agent)} is still working${doing ? `; right now it is ${doing}` : ""}.`;
      }),
    ].join("\n");
  }
  const lines = [
    `Step ${facts.position} of ${facts.total} ${facts.outcome === "done" ? "finished" : "failed"}: ${sentence(facts.step.description)}`,
  ];
  if (facts.result) lines.push(`Its report, for a key result of THIS step only: ${facts.result.slice(0, RESULT_CHARS_FOR_MODEL)}`);
  if (facts.files?.length) lines.push(`Files it produced: ${facts.files.join(", ")}`);
  if (facts.reason) lines.push(`Why it failed: ${facts.reason}`);
  if (facts.running.length) lines.push(`Still running: ${stepNames(facts.running)}`);
  if (facts.next) lines.push(`Next: ${sentence(facts.next.description)}`);
  if (!facts.running.length && !facts.next) lines.push("That was the last step: what comes next is putting the answer together for the person.");
  return lines.join("\n");
}

const ASK: Record<TurnProgressKind, string> = {
  // An example sentence stood here, about looking into the calendar. The narration model repeated it for
  // every reminder it was setting (8 of 8, 2026-12-23); asked like this it named the wrong thing in 1 of 52.
  bridge: "Write ONE short sentence (at most 15 words) saying what you are doing for them right now with what you are about to use. "
    + "Do not say what you will find, and do not say that anything is done.",
  plan: "Write ONE short sentence that introduces the plan; the steps are shown right after it as a numbered list, so do not repeat them.",
  // In the lab a coder's report on step 2 described step 1's file, and the message named that file as
  // step 2's; after the last step the model said it would "proceed to the next step".
  step: "Write one or two short sentences: that the step named above finished (call it what it is called there), its key result if "
    + "its report gives one for that step, and what happens now or next — after the last step, that you are putting the answer together.",
  milestone: "Write one or two short sentences: which specialist finished (by the name given) and its key result if its report gives "
    + "one, and who is still working (only those named as still working; if none, say no one else is). Do not say what comes after that.",
  // "e.g. reading a web page" stood here, and was written where no action is named: in 9 of 20, for one that was installing updates (2026-12-31).
  working: "Write ONE short sentence that you are still on it and, where it is said above what is being done right now, that in plain words. "
    + "Where it is not said, do not say what it is. Do not mention the seconds and do not claim any result.",
  reading: "Write ONE short sentence (at most 20 words) that you are reading in the attached file (by its name) and that this takes a "
    + "moment. Say nothing about what it contains.",
};

/** The messages the routing-tier model is asked with. Exported for tests. */
export function phrasingMessages(facts: TurnProgressFacts, language: string): Array<{ role: "system" | "user"; content: string }> {
  return [
    {
      role: "system",
      content: "You write the short status messages an assistant posts to the person it works for while it is busy with their request. "
        + `Write in ${language}. Use only the facts given: add no result, number or claim they do not hold, and never answer the request itself. `
        + "First person, plain and friendly; no greeting, no markdown, no list, no emoji. Reply with the message only.",
    },
    { role: "user", content: `${factsText(facts)}\n\n${ASK[facts.kind]}` },
  ];
}

/**
 * What the model wrote, as the message: null when it cannot be taken. Too long, more than one
 * paragraph, markup or a reasoning block, a number the facts do not hold (a count, a sum, a
 * date it made up), or a tool's identifier in the bridge line keep the fixed wording. A plan's line gets the plan's list below it. Exported
 * for tests.
 */
export function acceptPhrasing(facts: TurnProgressFacts, output: string): string | null {
  // A plan's line is its first: the narration model wrote the list out again in 3 of 6 tries, and
  // below it the list is added from the plan itself.
  const own = facts.kind === "plan" ? output.trim().split(/\r?\n/)[0] ?? "" : output;
  let text = own.trim().replace(/^["'„“”«»]+|["'„“”«»]+$/gu, "").trim();
  if (!text || /<\/?think|^[[{]|```|^#|\n\s*\n/iu.test(text)) return null;
  text = text.replace(/\s+/g, " ");
  if (text.length > MAX_WORDED_CHARS[facts.kind]) return null;
  if (facts.kind === "bridge" && /\p{L}_+\p{L}/u.test(text)) return null;
  const known = factsText(facts);
  const numbers = text.match(/\d+(?:[.,:]\d+)*/g) ?? [];
  if (numbers.some((number) => !known.includes(number))) return null;
  return facts.kind === "plan" ? `${text}\n${planList(facts.steps)}` : text;
}

/**
 * The phraser that asks the narration-tier model (agents.defaults.model.tiers.narration). Off the
 * turn's critical path: a message waits for it, the turn does not.
 */
export function modelPhraser(provider: ChatProvider): ProgressPhraser {
  return async (facts, _fixedText, language, signal) => {
    const response = await runWithCallAttribution(
      { callSite: "background", agentName: "progress_narrator" },
      () => provider.complete(phrasingMessages(facts, language), [], signal, {
        maxTokens: 120,
        controls: { enableThinking: false, reasoningEffort: "none" },
      }),
    );
    return acceptPhrasing(facts, response.content ?? "");
  };
}

// ── The reporter ─────────────────────────────────────────────────────────────────────────────

export interface TurnProgressReporterOptions {
  /** Keep and send one message; returns what was stored, for the audit row. */
  deliver: (message: { kind: TurnProgressKind; text: string }) => SessionProgressStored | void;
  /** The person's language ("German", "English", …). */
  language: string;
  /** Absent: every message keeps its fixed wording. */
  phrase?: ProgressPhraser;
  phrasingTimeoutMs: number;
  bridgeDelayMs: number;
  /** How long a turn runs before a specialist's finish is told: a quick lookup tells none. Default 20 s. */
  milestoneAfterMs?: number;
  /** How long after the last message a milestone waits, gathering the finishes in between. Default 15 s. */
  milestoneGapMs?: number;
  /** How long without a message, while specialists work, before a "still on it". Default 60 s. */
  workingAfterMs?: number;
  /**
   * How many "still on it" messages come at the workingAfterMs spacing. Default 5. After them each
   * one waits twice the quiet of the one before (2, 4, 8 minutes at the defaults).
   */
  maxWorking?: number;
  /** Whether an agent coordinates others: it is not named as still working while one of its specialists is. */
  isCoordinator?: (agentName: string) => boolean;
  /** The turn's signal: a stopped or superseded turn posts nothing more. */
  signal?: AbortSignal;
  sessionId?: string;
}

interface SessionProgressStored { id: string }

const DEFAULT_MILESTONE_AFTER_MS = 20_000;
const DEFAULT_MILESTONE_GAP_MS = 15_000;
const DEFAULT_WORKING_AFTER_MS = 60_000;
const DEFAULT_MAX_WORKING = 5;
/** The longest quiet between two "still on it" is workingAfterMs × 2^this (16 minutes at the defaults). */
const WORKING_DOUBLINGS_MAX = 4;

export function createTurnProgressReporter(options: TurnProgressReporterOptions): TurnProgressReporter {
  let chain: Promise<void> = Promise.resolve();
  let closing = false;
  let closed = false;
  let bridgeTimer: ReturnType<typeof setTimeout> | undefined;
  let postedOtherThanBridge = false;
  let bridgeQueued = false;
  /** How often the person was asked something: a bridge line from before the last time is not sent. */
  let timesAsked = 0;
  const phrasing = new Set<AbortController>();
  const startedAt = Date.now();
  let lastPostedAt = 0;
  /** Specialists working now, by name: a count, as one may run twice at once. */
  const working = new Map<string, number>();
  const pendingFinishes: ProgressFinish[] = [];
  let milestoneTimer: ReturnType<typeof setTimeout> | undefined;
  const milestoneAfterMs = options.milestoneAfterMs ?? DEFAULT_MILESTONE_AFTER_MS;
  const milestoneGapMs = options.milestoneGapMs ?? DEFAULT_MILESTONE_GAP_MS;
  const workingAfterMs = options.workingAfterMs ?? DEFAULT_WORKING_AFTER_MS;
  const maxWorking = options.maxWorking ?? DEFAULT_MAX_WORKING;
  const isCoordinator = options.isCoordinator ?? (() => false);
  /** Each working specialist's latest tool. */
  const latestAction = new Map<string, string>();
  let workingTimer: ReturnType<typeof setTimeout> | undefined;
  let workingSent = 0;
  /** Open waits for a person, by id: the run that asked, then the ones above it, which wait for it. */
  const waits = new Map<string, AgentRun[]>();
  let lastWaitEndedAt = 0;

  /** Whether the specialist has a run, of those it has, that waits for nobody. */
  const atWork = (agent: string): boolean => {
    const parked = new Set([...waits.values()].flat().filter((run) => run.agent === agent).map((run) => run.sessionId));
    return (working.get(agent) ?? 0) > parked.size;
  };

  /** Who is working, coordinators only when nobody else is: they are the ones handing out the work. */
  const workingNow = (): string[] => {
    const all = [...working.keys()].filter(atWork);
    const doers = all.filter((agent) => !isCoordinator(agent));
    return doers.length > 0 ? doers : all;
  };

  const produce = async (facts: TurnProgressFacts, askedBefore: number): Promise<void> => {
    if (options.signal?.aborted) return;
    const fixed = fixedProgressText(facts, options.language);
    let text = fixed;
    let worded: "model" | "fixed" = "fixed";
    let fallback: string | undefined;
    const startedAt = Date.now();
    // Who waits for the person is said in the fixed words: the model is not told of it.
    const phrased = !("waiting" in facts) || !facts.waiting?.length;
    if (options.phrase && !closing && phrased) {
      const controller = new AbortController();
      phrasing.add(controller);
      const timer = setTimeout(() => controller.abort(), options.phrasingTimeoutMs);
      const onTurnAbort = (): void => controller.abort();
      options.signal?.addEventListener("abort", onTurnAbort, { once: true });
      try {
        const out = await options.phrase(facts, fixed, options.language, controller.signal);
        if (out) {
          text = out;
          worded = "model";
        } else {
          fallback = "rejected";
        }
      } catch (err) {
        fallback = controller.signal.aborted ? (closing ? "turn_ended" : "timeout") : "error";
        if (fallback === "error") log.debug({ err }, "Progress phrasing failed; using the fixed wording");
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onTurnAbort);
        phrasing.delete(controller);
      }
    }
    if (options.signal?.aborted) return;
    if (facts.kind === "bridge" && timesAsked !== askedBefore) {
      bridgeQueued = false;
      return;
    }
    // Asked while it was being worded: the person reads the card now, and "still on it" under it is wrong.
    if (facts.kind === "working" && waits.size > 0 && !facts.working.some(({ agent }) => atWork(agent))) return;
    const stored = options.deliver({ kind: facts.kind, text });
    lastPostedAt = Date.now();
    logAudit("turn_progress_message", {
      kind: facts.kind,
      worded,
      ...(fallback ? { fallback } : {}),
      phrasingMs: worded === "model" || fallback ? Date.now() - startedAt : 0,
      chars: text.length,
      ...(stored ? { messageId: stored.id } : {}),
    }, { ...(options.sessionId ? { sessionId: options.sessionId } : {}), severity: "info" });
  };

  const enqueue = (facts: TurnProgressFacts): void => {
    const askedBefore = timesAsked;
    chain = chain.then(() => produce(facts, askedBefore)).catch((err) => {
      log.warn({ err }, "Progress message not sent");
    });
  };

  /** The finishes gathered so far, as one message, with who is still working. */
  const flushMilestone = (): void => {
    milestoneTimer = undefined;
    if (closing || pendingFinishes.length === 0) return;
    // A specialist says it ended before its result comes back, so the finished are gone from
    // `working` already; one still there is a second run of the same specialist.
    const waiting = [...new Set([...waits.values()].flatMap(([asked]) => asked ? [asked.agent] : []))];
    enqueue({
      kind: "milestone",
      finished: pendingFinishes.splice(0),
      running: [...working.keys()].filter((agent) => !isCoordinator(agent) && atWork(agent)),
      ...(waiting.length > 0 ? { waiting } : {}),
    });
  };

  /**
   * The quiet before the next "still on it": workingAfterMs for the first maxWorking, then twice the
   * one before. A hard stop at five left session 16e82a27's researcher, at work for another 8.5
   * minutes, without a word between its fifth message and the answer; doubling keeps a long turn
   * audible without filling the chat with the same line.
   */
  const workingQuietMs = (): number =>
    workingSent < maxWorking ? workingAfterMs : workingAfterMs * 2 ** Math.min(WORKING_DOUBLINGS_MAX, workingSent - maxWorking + 1);

  /** Since when the person has heard nothing. An approval or an answer they gave counts as well. */
  const quietSince = (): number => Math.max(startedAt, lastPostedAt, lastWaitEndedAt);

  /** "Still on it" once nothing has been said for workingQuietMs while someone works; then again. */
  const armWorking = (): void => {
    if (workingTimer || closing) return;
    workingTimer = setTimeout(onWorkingDue, Math.max(0, quietSince() + workingQuietMs() - Date.now()));
  };

  const onWorkingDue = (): void => {
    workingTimer = undefined;
    // Nobody at work: the next start, or the end of a wait, arms it again.
    if (closing || workingNow().length === 0) return;
    if (Date.now() - quietSince() >= workingQuietMs()) {
      workingSent += 1;
      enqueue({
        kind: "working",
        working: workingNow().map((agent) => {
          const doing = latestAction.get(agent);
          return { agent, ...(doing ? { doing } : {}) };
        }),
        elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
      });
      // Counted as said now, not when its wording comes back, so it is not posted twice meanwhile.
      lastPostedAt = Math.max(lastPostedAt, Date.now());
    }
    armWorking();
  };

  const scheduleMilestone = (): void => {
    if (milestoneTimer) return;
    const now = Date.now();
    const at = Math.max(now, startedAt + milestoneAfterMs, lastPostedAt ? lastPostedAt + milestoneGapMs : 0);
    milestoneTimer = setTimeout(flushMilestone, at - now);
  };

  /** A plan's step with those beside it as they stand: one whose specialist waits for the person does not run. */
  const withWaiting = (facts: StepFacts): StepFacts => {
    const parked = ({ agent }: ProgressStep): boolean => agent !== undefined && working.has(agent) && !atWork(agent);
    const waiting = facts.running.filter(parked);
    return waiting.length > 0 ? { ...facts, running: facts.running.filter((step) => !parked(step)), waiting } : facts;
  };

  const report = (facts: TurnProgressFacts): void => {
    if (closed) return;
    if (facts.kind === "milestone") {
      if (closing) return;
      pendingFinishes.push(...facts.finished);
      scheduleMilestone();
      return;
    }
    if (facts.kind !== "bridge") {
      postedOtherThanBridge = true;
      if (bridgeTimer) { clearTimeout(bridgeTimer); bridgeTimer = undefined; }
    }
    enqueue(facts.kind === "step" ? withWaiting(facts) : facts);
  };

  return {
    report,
    noteSpecialist(event) {
      if (event.kind === "started") {
        working.set(event.agentName, (working.get(event.agentName) ?? 0) + 1);
        armWorking();
      } else if (event.kind === "tool_start" && event.toolName) {
        latestAction.set(event.agentName, event.toolName);
      } else if (event.kind === "completed" || event.kind === "ended") {
        const left = (working.get(event.agentName) ?? 0) - 1;
        if (left > 0) working.set(event.agentName, left);
        else {
          working.delete(event.agentName);
          latestAction.delete(event.agentName);
        }
      }
    },
    noteWait({ id, kind, sessionId }) {
      if (kind === "start") {
        waits.set(id, agentRunsOf(sessionId));
      } else if (waits.delete(id)) {
        lastWaitEndedAt = Date.now();
        armWorking();
      }
    },
    scheduleBridge(facts) {
      if (closing || bridgeQueued || postedOtherThanBridge || bridgeTimer) return;
      bridgeTimer = setTimeout(() => {
        bridgeTimer = undefined;
        if (closing || postedOtherThanBridge || bridgeQueued) return;
        bridgeQueued = true;
        report(facts);
      }, options.bridgeDelayMs);
    },
    personAsked() {
      timesAsked += 1;
      if (bridgeTimer) { clearTimeout(bridgeTimer); bridgeTimer = undefined; }
    },
    async close() {
      if (closed) return;
      closing = true;
      if (bridgeTimer) { clearTimeout(bridgeTimer); bridgeTimer = undefined; }
      // A finish not told yet is not told now: the answer that comes next says it.
      if (milestoneTimer) { clearTimeout(milestoneTimer); milestoneTimer = undefined; }
      if (workingTimer) { clearTimeout(workingTimer); workingTimer = undefined; }
      for (const controller of phrasing) controller.abort();
      await chain;
      closed = true;
    },
  };
}

/** The holds of a run's clocks during which a person has to act (agent/user-input-broker.ts): the others
 *  are for work the run does itself, such as a render they configured. */
const PERSON_WAIT_REASONS: ReadonlySet<string> = new Set(["person", "routed_approval"]);

/** Tell the reporter which of the turn's runs wait for a person, until it closes. Another turn of the
 *  chat, a stopped one, may still hold a wait of its own. */
export function followPersonWaits(reporter: TurnProgressReporter, turnId: string | undefined): TurnProgressReporter {
  const unfollow = userInputBroker.onHumanWait((wait) => {
    if (wait.turnId !== turnId || !PERSON_WAIT_REASONS.has(wait.reason)) return;
    reporter.noteWait({ id: wait.waitId, kind: wait.kind, sessionId: wait.requesterSessionId });
  });
  return { ...reporter, close: () => { unfollow(); return reporter.close(); } };
}
