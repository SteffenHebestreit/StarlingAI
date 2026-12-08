import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  computePromptTokenBudget,
  EARLIER_CONVERSATION_SUMMARY_MARKER,
  estimatePromptTokensForRequest,
  PROMPT_ESTIMATE_CHARS_PER_TOKEN,
  type LLMMessage,
} from "../providers/lmstudio.js";
import { logAudit } from "../audit/logger.js";
import { childLogger } from "../logger.js";
import { getConfig } from "../config/loader.js";
import { deploymentWorkspaceRoot, stripUserWorkspaceRoots, userWorkspaceRoot } from "../tools/workspace-path.js";
import { ACCOUNT_ID_RE, principalSegment, type Identity, type PrincipalKind } from "../runtime/accounts.js";
import { isLegacyIdentity, USERS_SUBDIR } from "../runtime/user-scope.js";
import type { EffortTier } from "../config/schema.js";
import { formatMainAssistantPersonalityGuidance } from "../personality/service.js";
import { buildReplyLanguageRule } from "./reply-language.js";
import { formatOutcomesForPrompt } from "./outcomes.js";
import { sanitizeTranscriptContent } from "./sanitize-response.js";
import type { SwarmState } from "../tools/registry.js";
import {
  saveSessionToRedis,
  loadSessionFromRedis,
  deleteSessionFromRedis,
  loadAllSessionsFromRedis,
  saveSessionToRedisChecked,
  loadSessionFromRedisChecked,
  deleteSessionFromRedisChecked,
} from "./session-redis.js";

import { PRODUCT } from "../product/index.js";
import { midTurnUserMessages, startsTurn } from "./turn-boundary.js";
import { attachmentEntryKey, extractArtifactsFromMetadata } from "./artifact-metadata.js";
import { currentChatRequestId } from "../runtime/request-context.js";
import { followUpMarkOf, type FollowUpMark } from "../runtime/follow-up-mark.js";
import { isKnowledgeBaseWorkerReport, isPlanReportResult, isRetrievalEvidenceResult, isWorkflowRunResult } from "./turn-tool-contribution.js";
import { knowledgeBaseWorkerReportMaxChars, PLAN_REPORT_MAX_CHARS, retrievalEvidenceCeilingChars, workflowRunResultMaxChars } from "./tool-result-format.js";

const log = childLogger("agent:session");
const TRANSIENT_TURN_SYSTEM_PREFIXES = [
  "[SYNTHESIS REQUIRED]",
  "[WARDEN STOP — FORCED SYNTHESIS]",
  "[CONTINUE ORCHESTRATION]",
  // The plan-continuation directive is per-iteration guidance; kept, it told a later turn to
  // finish a plan the turn boundary had already cleared.
  "[CONTINUE PLAN]",
  "[USER RESPONSE REQUIRED]",
  "[DELEGATION FAILED]",
  "[USER INTERACTION OWNERSHIP]",
  // Per-turn document-RAG context (engram excerpts for the current message).
  // Pruned next turn so retrieved excerpts never accumulate in history.
  "[DOCUMENT CONTEXT]",
];

function isTransientTurnSystemMessage(message: Pick<SessionHistoryMessage, "role" | "content">): boolean {
  const content = typeof message.content === "string" ? message.content : "";
  return message.role === "system"
    && TRANSIENT_TURN_SYSTEM_PREFIXES.some((prefix) => content.startsWith(prefix));
}

/**
 * Per-session tuning the user controls from the chat composer. `effort` selects an
 * effort profile (see runtime/effort-context.ts); `turnTimeoutSecOverride` is an
 * optional independent time-limit override (seconds; 0 = unlimited) that wins over
 * the profile's own timeout. `imageSettingsPrompt` "auto" stops generate_image from
 * asking for render settings in this chat (unset = "ask"). All persist with the session.
 */
export interface SessionSettings {
  effort?: EffortTier;
  turnTimeoutSecOverride?: number;
  imageSettingsPrompt?: ImageSettingsPromptPreference;
}

export type ImageSettingsPromptPreference = "ask" | "auto";

/** Why a session was archived — drives which retention the pruner applies and whether
 *  a follow-up message resumes it. */
export type ArchivedReason = "idle" | "manual" | "timeout";

/** Archive reasons that PARK a session rather than end it. The user never asked to stop
 *  (the turn ran out of clock, or the sweep retired a quiet chat), so the next message
 *  must continue THAT conversation instead of dead-ending on "Session not found" — the
 *  timed-out turn's recovered delivery and its partial artifacts live in that history.
 *  "manual" is deliberately excluded: an explicit archive is an explicit end. */
const RESUMABLE_ARCHIVE_REASONS: ReadonlySet<ArchivedReason> = new Set<ArchivedReason>(["idle", "timeout"]);

export function isResumableArchive(reason: ArchivedReason | undefined): boolean {
  return reason !== undefined && RESUMABLE_ARCHIVE_REASONS.has(reason);
}

export interface AgentSessionOptions {
  sessionId?: string;
  channel: string;
  userId?: string;
  /** The account the session belongs to, by its immutable id; set together with `userId` from one
   *  identity (runtime/accounts.ts), never alongside `principal`. */
  account?: string;
  /** Set instead of `account` when the session belongs to a principal: a bootstrap token, a channel
   *  sender, an A2A peer, a scene, job or workflow run. */
  principal?: PrincipalKind;
  /** Authenticated role (JWT `role` claim) of the user that owns this session, when
   *  under active multi-user auth. Threaded into the turn's ToolContext so tools can
   *  gate mutating actions by role (e.g. operator-only knowledge-base management),
   *  matching the REST/MCP surfaces. Undefined for auth-off / channel-originated turns. */
  userRole?: string;
  systemPrompt?: string;
  workspacePath?: string;
  settings?: SessionSettings;
}

export interface TurnResult {
  response: string;
  toolCallsExecuted: number;
  usage: { promptTokens: number; completionTokens: number };
  guardrailEvents: string[];
}

export interface SessionHistoryMessage extends LLMMessage {
  timestamp: string;
  metadata?: Record<string, unknown>;
  /** The chat.send request id of the turn that wrote this message (RequestContext.chatRequestId).
   *  Beside the content, like the timestamp: the model reads role and content only, so the prompt
   *  bytes, and with them the prefix cache, are the same with or without it. */
  requestId?: string;
}

/** What a turn hands to addMessage. `requestId` is for a writer outside the turn's own context. */
export type SessionMessageInput = LLMMessage & { metadata?: Record<string, unknown>; requestId?: string };

export interface SessionSummary {
  id: string;
  channel: string;
  userId?: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
  turns: number;
  messageCount: number;
  lastMessageAt?: string;
  preview?: string;
}

export interface SessionTranscriptMessage {
  id: string;
  role: "system" | "user" | "assistant";
  content: string;
  timestamp: string;
  attachments?: SessionTranscriptAttachment[];
  toolCalls?: Array<{ name: string; args: Record<string, unknown>; result?: string; metadata?: Record<string, unknown> }>;
  swarmState?: SwarmState;
  /** A message the user sent into a running turn. Its content is only what they wrote. */
  midTurn?: true;
  /** The id the message was queued under (the client's own id when it sent one). */
  steeringId?: string;
  /** The turn went on after this assistant entry: a mid-turn message of the same turn follows. */
  continued?: true;
  /** When the part of the turn this assistant entry shows began: the mid-turn message before it. */
  segmentStartedAt?: string;
  /**
   * The chat.send request id of the turn this entry belongs to; for a mid-turn message, of the
   * turn that read it. Absent for turns no chat.send started and for history saved before it was
   * recorded, which a client then tells apart the way it did before.
   */
  requestId?: string;
  /** A progress message the turn posted while it worked (SessionProgressMessage), not its answer. */
  progress?: true;
  /** What a scheduled task found, posted into the conversation it was made in
   *  (runtime/follow-up.ts): no turn of this conversation wrote it. */
  followUp?: FollowUpMark;
}

/**
 * A message a turn posts to the person while it works: that it is looking for the right tools,
 * the plan it recorded, a step that finished (agent/turn-progress.ts).
 *
 * Kept beside the history, never in it. The history is what the model reads, and a line written
 * while a tool runs would land between the assistant's tool calls and their results: the results
 * would be orphaned (getCollapsedHistory pairs them by position) and dropped from the very turn.
 * It would also reach the digest of trimmed turns, the session preview and the timeout recovery's
 * "best answer". Here it is shown in the transcript and nowhere else.
 */
export interface SessionProgressMessage {
  id: string;
  /** The chat.send request id of the turn that posted it, when a chat.send started that turn. */
  requestId?: string;
  timestamp: string;
  /** What it reports: "bridge", "plan", "step" (agent/turn-progress.ts TurnProgressKind). */
  kind: string;
  text: string;
}

/** The most progress messages a session keeps; the oldest go first. */
const MAX_PROGRESS_MESSAGES = 300;

export interface SessionTranscriptAttachment {
  filename: string;
  relativePath?: string;
  externalUrl?: string;
  contentType?: string;
  previewMode?: "image" | "html" | "pdf" | "text" | "markdown" | "json" | "audio" | "mermaid" | "website" | "model" | "download";
  size?: number;
  isDirectory?: boolean;
  title?: string;
  sourceTool?: string;
}

export interface SessionTranscriptPage {
  session: SessionSummary;
  transcript: SessionTranscriptMessage[];
  totalMessages: number;
  nextBeforeMessageId?: string;
}

export interface PersistedSessionRecord {
  id: string;
  channel: string;
  userId?: string;
  /** The owner's account id or principal kind. A record with a userId and neither was written
   *  before account ids existed (a legacy record): it restores with its stored root. */
  account?: string;
  principal?: PrincipalKind;
  userRole?: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
  archivedReason?: ArchivedReason;
  systemPrompt: string;
  workspacePath: string;
  turnCount: number;
  history: SessionHistoryMessage[];
  /** Rolling digest of trimmed-out turns; absent on records written before
   *  history compaction shipped. */
  earlierSummary?: string;
  /** Per-session effort/time-limit settings; absent on records written before
   *  session settings shipped (→ inherits the configured default effort). */
  settings?: SessionSettings;
  /** What the session's turns posted while they worked; absent when none did. */
  progressMessages?: SessionProgressMessage[];
}

export class AgentSession {
  readonly id: string;
  readonly channel: string;
  readonly userId: string | undefined;
  readonly account: string | undefined;
  readonly principal: PrincipalKind | undefined;
  readonly userRole: string | undefined;
  readonly createdAt: Date;

  private history: SessionHistoryMessage[] = [];
  /** What the turns posted while they worked: shown in the transcript, never read by the model. */
  private progressMessages: SessionProgressMessage[] = [];
  private systemPrompt: string;
  private workspacePath: string;
  private turnCount = 0;
  private updatedAt: Date;
  private archivedAt?: Date;
  /** Why this session was archived. "idle" = auto-archived by the idle sweep (a real
   *  user conversation that went quiet — kept on the long idle-retention, never the
   *  short ephemera TTL). "timeout" = the gateway turn watchdog fired mid-turn (same
   *  retention as idle, and resumable — the partial work is still in history).
   *  "manual" = explicit user/system archival or ephemeral scene/job/workflow-worker
   *  cleanup (reclaimed on gateway.sessionTtlMs). */
  private archivedReason?: ArchivedReason;
  private endLogged = false;
  /** Serialised byte length of the tool schemas sent to the LLM for the current turn.
   *  Updated by the runtime each turn before the LLM loop starts so
   *  maybeTrimHistory accounts for the full actual prompt size. */
  private toolSchemasChars = 0;
  private toolCount = 0;
  /** Context window (in tokens) of the model actually running this session's
   *  turns. Set by the runtime each turn from the resolved provider model so the
   *  trimmer budgets against the real window rather than the global default. */
  private contextWindowTokens?: number;
  /** Rolling, deterministic digest of conversation turns that were trimmed out
   *  of the live window. Folded back into the prompt as the first history message
   *  (user-role, so it stays out of the cached head — see getCollapsedHistory) so
   *  long-horizon tasks keep the gist of earlier context (and the original
   *  request, which is pinned verbatim) instead of silently losing it. */
  private earlierSummary = "";
  /** Per-session effort/time-limit settings (composer-controlled, persisted). */
  private settings: SessionSettings = {};

  constructor(opts: AgentSessionOptions & {
    createdAt?: Date;
    updatedAt?: Date;
    archivedAt?: Date;
    archivedReason?: ArchivedReason;
    turnCount?: number;
    history?: SessionHistoryMessage[];
    earlierSummary?: string;
    progressMessages?: SessionProgressMessage[];
    /** The working root as fromRecord settled it, taken as it is: a restore never derives. */
    restoredWorkspacePath?: string;
  }) {
    this.id = opts.sessionId ?? randomUUID();
    this.channel = opts.channel;
    this.userId = opts.userId;
    this.account = opts.account;
    this.principal = opts.account ? undefined : opts.principal;
    this.userRole = opts.userRole;
    this.createdAt = opts.createdAt ?? new Date();
    // THE ROOT IS THE USER'S. Everything a turn does with files hangs off this — the
    // orchestrator's own tools, every delegated sub-agent, artifact collection, the probe — so
    // partitioning HERE keeps one turn's work in one place. Config zones and the deployment's
    // own state stay at the shared root, which the two workspaceAccess:"full" agents keep (see
    // agent/sub-agent.ts) and which the config loader always reads directly.
    // The root comes from the session's identity, whole (the ambient one when the session names
    // nobody). A restored session's root was settled by fromRecord and is not derived again.
    this.workspacePath = opts.restoredWorkspacePath
      ?? userWorkspaceRoot(opts.workspacePath ?? getConfig().workspacePath, this.identity());
    this.systemPrompt = opts.systemPrompt ?? defaultSystemPrompt();
    this.updatedAt = opts.updatedAt ?? this.createdAt;
    this.archivedAt = opts.archivedAt;
    this.archivedReason = opts.archivedReason;
    this.turnCount = opts.turnCount ?? 0;
    this.history = opts.history ? [...opts.history] : [];
    this.earlierSummary = opts.earlierSummary ?? "";
    this.progressMessages = opts.progressMessages ? [...opts.progressMessages] : [];
    this.settings = opts.settings ? { ...opts.settings } : {};
    this.endLogged = Boolean(this.archivedAt);

    if (!opts.createdAt) {
      logAudit("session_created", { channel: opts.channel, workspacePath: this.workspacePath }, {
        sessionId: this.id,
        userId: opts.userId,
        channel: opts.channel,
      });
      log.info({ sessionId: this.id, channel: opts.channel }, "Session created");
    }
  }

  /**
   * RESTORING NEVER DERIVES. It runs at import, before the account registry is loaded, and for
   * records written before account ids existed: the identity guard (runtime/user-scope.ts
   * segmentFor) must not run here, and a legacy record must not be moved into a bucket worked out
   * from its username, which is exactly the guess that lets a re-created name inherit.
   *
   * - An account's or a principal's record restores to `<deployment root>/users/<segment>`, the
   *   segment its identity names. Any `users/<segment>` levels at the end of the stored root are
   *   taken off first, whichever segment they name: a root stored under the username's old segment
   *   comes back under the account's id, and one nested by an earlier restore comes back flat.
   * - A legacy record (a userId and no kind) and an ownerless one keep their stored root verbatim.
   * - With multi-user auth off every record keeps its stored root, as it always did.
   */
  static fromRecord(record: PersistedSessionRecord): AgentSession {
    return new AgentSession({
      sessionId: record.id,
      channel: record.channel,
      userId: record.userId,
      ...(record.account ? { account: record.account } : {}),
      ...(record.principal ? { principal: record.principal } : {}),
      userRole: record.userRole,
      systemPrompt: record.systemPrompt,
      workspacePath: record.workspacePath,
      restoredWorkspacePath: restoredWorkspaceRoot(record),
      createdAt: new Date(record.createdAt),
      updatedAt: new Date(record.updatedAt),
      archivedAt: record.archivedAt ? new Date(record.archivedAt) : undefined,
      archivedReason: record.archivedReason,
      turnCount: record.turnCount,
      history: record.history,
      earlierSummary: record.earlierSummary,
      ...(Array.isArray(record.progressMessages) ? { progressMessages: record.progressMessages } : {}),
      settings: record.settings,
    });
  }

  /**
   * Who the session belongs to, as one value for the context its turns run in; undefined for a
   * session that names nobody. Never assembled from another identity's fields.
   */
  identity(): Identity | undefined {
    if (this.userId === undefined && this.account === undefined) return undefined;
    return {
      ...(this.userId !== undefined ? { userId: this.userId } : {}),
      ...(this.account ? { account: this.account } : {}),
      ...(this.principal ? { principal: this.principal } : {}),
    };
  }

  /** A session written before account ids existed: it names a user and neither an account nor a
   *  principal kind, so no storage can be derived for it without guessing. */
  isLegacy(): boolean {
    return isLegacyIdentity(this.identity());
  }

  getHistory(): readonly SessionHistoryMessage[] {
    return this.history;
  }

  getUpdatedAt(): Date {
    return this.updatedAt;
  }

  getArchivedAt(): Date | undefined {
    return this.archivedAt;
  }

  isArchived(): boolean {
    return Boolean(this.archivedAt);
  }

  /**
   * Returns a compacted view of history where assistant tool_calls + tool results
   * are collapsed into plain text summaries.  Feeding this to the LLM instead of
   * the raw structured form prevents the model from learning to hallucinate tool
   * call syntax by pattern-matching its own previous responses.
   */
  getCollapsedHistory(): LLMMessage[] {
    const collapsed: LLMMessage[] = [];
    // Fold the rolling digest of trimmed-out turns back in as the first history
    // message so the model retains earlier context (and the pinned original
    // request) after older raw messages have been dropped from the window.
    //
    // USER-ROLE, NOT SYSTEM (2026-10-05). The provider folds every LEADING system message into
    // one (providers/lmstudio.ts foldSystemMessages), and with the stable prefix the history
    // directly follows the head, so a system-role summary became part of the head — the KV-cache
    // key — and every re-trim rewrote it: a cold head (8-14 s on the production stack) on exactly
    // the long sessions that can least afford it. As the first history message only the history
    // behind it is re-prefilled. Its header names it as a condensed earlier conversation, and a
    // non-leading system message reaches the model as user-turn context anyway.
    const summaryMessage: LLMMessage | undefined = this.earlierSummary
      ? { role: "user", content: this.earlierSummary }
      : undefined;
    if (summaryMessage) collapsed.push(summaryMessage);
    // The plan report's allowance is for the turn that is answering from it, and only for the
    // latest report of a plan: an earlier one (YOURS TO DO, then the resumed call) carries nothing
    // the later one does not (supersededPlanReportCalls). Once that turn is over the report is
    // history like any other delegation result — held at the delegation cap, not carried in full
    // into every later turn's prompt. A mid-turn steering message is user-role but does not open a
    // turn (agent/turn-boundary.ts).
    let currentTurnStart = -1;
    for (let k = this.history.length - 1; k >= 0; k -= 1) {
      if (startsTurn(this.history[k]!)) { currentTurnStart = k; break; }
    }
    const supersededPlanReports = supersededPlanReportCalls(this.history.slice(currentTurnStart + 1));
    let i = 0;
    while (i < this.history.length) {
      const msg = this.history[i]!;

      // Detect an assistant message that contains tool_calls
      const tc = (msg as { tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> }).tool_calls;
      if (msg.role === "assistant" && Array.isArray(tc) && tc.length > 0) {
        // Collect the following tool-result messages for these call IDs
        const resultMap = new Map<string, string>();
        // Which results are a plan report: a folded record_plan carries one under its own name
        // (orchestration.planRoundFold), so the name alone no longer says so.
        const resultMetadata = new Map<string, Record<string, unknown> | undefined>();
        let j = i + 1;
        while (j < this.history.length && this.history[j]!.role === "tool") {
          const r = this.history[j]! as { role: "tool"; content: string; tool_call_id?: string; metadata?: Record<string, unknown> };
          if (r.tool_call_id) resultMap.set(r.tool_call_id, r.content);
          if (r.tool_call_id) resultMetadata.set(r.tool_call_id, r.metadata);
          j++;
        }

        // Build a concise text summary replacing the raw JSON block
        const summaryLines = tc.map(call => {
          let argsStr = call.function.arguments;
          try {
            const parsed = JSON.parse(argsStr) as Record<string, unknown>;
            argsStr = Object.entries(parsed)
              .map(([k, v]) => `${k}: ${String(v).substring(0, 80)}`)
              .join(", ");
          } catch { /* leave raw */ }
          const result = resultMap.get(call.id) ?? "(no result)";
          // Delegation results carry sub-agent evidence that the orchestrator must
          // relay faithfully.  A 500-char cap truncated evidence and caused
          // hallucinations.  Use 2000 chars for delegation results, 500 for others.
          // A knowledge-base worker's report is a delegated result too (use_knowledge_base runs the
          // worker agent): at the generic 500 a later turn kept little more than the tool's own
          // relay instruction, which takes over 200 of them. A worker that could not run is no
          // report: its "Error: …" result keeps the generic 500, on this turn and later ones.
          const kbWorkerReport = isKnowledgeBaseWorkerReport(call.function.name, resultMetadata.get(call.id));
          const isDelegation = /^(delegate_to_agent|parallel_delegate|create_ephemeral_agent|run_task_graph|run_workflow)$/.test(call.function.name)
            || kbWorkerReport;
          // execute_plan's result stands in for a WHOLE PLAN — every step's evidence at once, and
          // the only channel a `direct` or `reuse` step's output has, since those run as nested
          // calls that never become tool messages of their own. At the delegation cap it lost every
          // step after the first; at the default 500 it lost the first one too, along with the
          // instruction to synthesize from them. It is the collapsed view that the answer-writing
          // iteration reads, so this is the number that decides what the answer can be based on.
          // A retrieval result is the passages the answer is to come from, and the frame has already
          // held it to its share of the turn's retrieval budget (tool-result-format.ts), never more
          // than the larger budget a turn can have (one the user attached a document to) allowed here. At the generic 500 the turn that made the search read
          // only its first few hundred characters (E2E core-ix-kb-documentation-rag). Once the turn
          // is over it is history like any other result.
          // A knowledge-base worker's report is what the turn is told to relay as-is, and the frame
          // has already held it to the budget of a delegated result relayed verbatim. On the turn
          // that made the call it keeps that budget; afterwards it gets the delegation snippet.
          // A workflow run's answer likewise: the frame has held it, header and all, to the same
          // budget, and at the delegation snippet the turn that ran the job read only its head.
          const snippetLimit = isPlanReportResult(call.function.name, resultMetadata.get(call.id))
            ? (i > currentTurnStart && !supersededPlanReports.has(call.id) ? PLAN_REPORT_MAX_CHARS : 2000)
            : isRetrievalEvidenceResult(call.function.name) && i > currentTurnStart
              ? retrievalEvidenceCeilingChars()
              : kbWorkerReport && i > currentTurnStart
                ? knowledgeBaseWorkerReportMaxChars()
                : isWorkflowRunResult(call.function.name, resultMetadata.get(call.id)) && i > currentTurnStart
                  ? workflowRunResultMaxChars()
                  : (isDelegation ? 2000 : 500);
          // Use an explicit marker instead of a bare ellipsis. Local models
          // sometimes mistake "…" for evidence that was cut off in the
          // current turn and then falsely claim "abgeschnitten" /
          // "truncated" in their synthesis. Naming the condition removes
          // the ambiguity. (Source: hallucinated_truncation_bypass events.)
          const resultSnippet = result.length > snippetLimit
            ? result.substring(0, snippetLimit) + ` [snippet summarized for prior-turn history; full result preserved in the original tool call above, ${result.length} chars total]`
            : result;
          return `[Tool: ${call.function.name}(${argsStr}) → ${resultSnippet}]`;
        });

        const summaryText = (msg.content ? msg.content + "\n" : "") + summaryLines.join("\n");
        const last = collapsed[collapsed.length - 1];

        // End the prompt on a user turn after tool execution. Many OpenAI-compatible
        // runtimes answer with an empty stop response if the last message is assistant.
        // Never into the earlier-conversation summary: it is user-role now, and tool results
        // merged into it would read as part of the condensed past.
        if (last?.role === "user" && last !== summaryMessage) {
          last.content = [last.content, summaryText].filter(Boolean).join("\n\n");
        } else {
          collapsed.push({
            role: "user",
            content: `Tool results for the current request:\n${summaryText}`,
          });
        }
        i = j; // skip past the tool-result messages
        continue;
      }

      // Skip orphaned tool-result messages (shouldn't happen, but guard anyway)
      if (msg.role === "tool") {
        i++;
        continue;
      }

      collapsed.push({ role: msg.role, content: msg.content ?? "" });
      i++;
    }

    // Merge consecutive assistant messages — two adjacent assistant turns confuse the model
    // into thinking the conversation is concluded, producing an empty stop response.
    const merged: LLMMessage[] = [];
    for (const msg of collapsed) {
      const last = merged[merged.length - 1];
      if (last && last.role === "assistant" && msg.role === "assistant") {
        last.content = (typeof last.content === "string" ? last.content : "") + "\n" + (typeof msg.content === "string" ? msg.content : "");
      } else {
        merged.push({ ...msg });
      }
    }

    return merged;
  }

  private _turnSystemPrompt?: string;

  getSystemPrompt(): string {
    const prompt = isManagedDefaultSystemPrompt(this.systemPrompt)
      ? defaultSystemPrompt()
      : this.systemPrompt;
    return refreshTemporalContext(prompt);
  }

  /**
   * The "Recent Agent Performance" note, for the turn's TAIL (turn-system-prompt.ts
   * buildTurnGuidance). It used to end the managed base prompt, which made it part of the cached
   * head: the ledger changes after almost every delegation and as outcomes age out of its 6 h
   * window, so after each delegating turn the warmed heads were stale — the warm-keeper re-prefilled
   * up to three of them (25-40 s of GPU) and a quick follow-up paid a cold head, 8-14 s on the
   * production stack (finding 2026-10-05: vary only the tail). Read from the deployment root, where
   * every writer appends (outcome-ledger-root.test.ts). Only a session on the managed prompt gets
   * it, as before: a custom prompt never carried the note.
   */
  getAgentPerformanceNote(): string {
    if (!isManagedDefaultSystemPrompt(this.systemPrompt)) return "";
    return formatOutcomesForPrompt(deploymentWorkspaceRoot(this.workspacePath));
  }

  getWorkspacePath(): string {
    return this.workspacePath;
  }

  addMessage(msg: SessionMessageInput): void {
    this.history.push(withTimestamp(msg));
    this.touch();
    this.maybeTrimHistory();
    persistSessionStore(this);
  }

  addMessages(msgs: SessionMessageInput[]): void {
    this.history.push(...msgs.map(withTimestamp));
    this.touch();
    this.maybeTrimHistory();
    persistSessionStore(this);
  }

  /**
   * Keep a message the running turn posted to the person (SessionProgressMessage), stamped with
   * the turn's request id, and return it as stored. Persisted at once: a reloaded page, or a second
   * one, follows a running turn through the transcript.
   */
  addProgressMessage(input: { kind: string; text: string }): SessionProgressMessage {
    const requestId = currentChatRequestId();
    const message: SessionProgressMessage = {
      id: randomUUID(),
      ...(requestId ? { requestId } : {}),
      timestamp: new Date().toISOString(),
      kind: input.kind,
      text: input.text,
    };
    this.progressMessages.push(message);
    if (this.progressMessages.length > MAX_PROGRESS_MESSAGES) {
      this.progressMessages.splice(0, this.progressMessages.length - MAX_PROGRESS_MESSAGES);
    }
    this.touch();
    persistSessionStore(this);
    return message;
  }

  getProgressMessages(): SessionProgressMessage[] {
    return this.progressMessages.map((message) => ({ ...message }));
  }

  /**
   * Whether a transient system note with this prefix is already on the current turn (after the
   * last user message). The per-iteration guidance notes are meant to be stated once per turn;
   * appended after every tool round they compounded — five copies of the same ownership note in
   * one turn's history, all re-sent on every iteration.
   */
  hasTransientNoteThisTurn(prefix: string): boolean {
    for (let index = this.history.length - 1; index >= 0; index -= 1) {
      const message = this.history[index]!;
      if (startsTurn(message)) return false;
      if (message.role === "system" && typeof message.content === "string" && message.content.startsWith(prefix)) return true;
    }
    return false;
  }

  /**
   * The base prompt, held still for the duration of one turn.
   *
   * `getSystemPrompt()` REBUILDS the managed prompt on every call, and one of its inputs is a
   * mutable file that a turn can change while it runs: the assistant personality (an uncached
   * read, and the orchestrator holds the tool that writes it, with prompt text telling it to
   * persist a rename in the same turn). The agent-outcome ledger was the second one until it moved
   * to the turn's tail (getAgentPerformanceNote, 2026-10-05). The head is the KV-cache key, so such
   * a write re-prefills the tool block and the whole history for the rest of the turn — measured
   * ~9 s for a 31-character change. A change now takes effect at the next turn boundary, where the
   * prefix is rebuilt anyway.
   */
  getTurnSystemPrompt(): string {
    if (this._turnSystemPrompt === undefined) this._turnSystemPrompt = this.getSystemPrompt();
    return this._turnSystemPrompt;
  }

  /** Drop the snapshot so the next turn picks up whatever the last one changed. */
  beginTurnSystemPrompt(): void {
    this._turnSystemPrompt = undefined;
  }

  pruneTransientTurnSystemMessages(): void {
    if (this.history.length === 0) return;

    const kept: SessionHistoryMessage[] = [];
    let sawLaterUserMessage = false;

    for (let index = this.history.length - 1; index >= 0; index -= 1) {
      const message = this.history[index]!;
      const isTransientSystem = isTransientTurnSystemMessage(message);

      if (message.role === "user") {
        sawLaterUserMessage = true;
      }

      if (isTransientSystem && sawLaterUserMessage) {
        continue;
      }

      kept.push(message);
    }

    if (kept.length === this.history.length) return;

    this.history = kept.reverse();
    this.touch();
    persistSessionStore(this);
  }

  incrementTurn(): void {
    this.turnCount++;
    this.touch();
    persistSessionStore(this);
  }

  getTurnCount(): number {
    return this.turnCount;
  }

  /** Call once per turn, after tool definitions are resolved, so the history
   *  trimmer accounts for the full prompt size (system + tools + history). */
  setToolSchemasChars(chars: number, toolCount?: number): void {
    this.toolSchemasChars = Math.max(0, chars);
    if (toolCount !== undefined) this.toolCount = Math.max(0, Math.floor(toolCount));
  }

  /** Tool-schema payload size for this turn, for telemetry (not part of promptChars). */
  getToolSchemasChars(): number {
    return this.toolSchemasChars;
  }

  /** How many tool schemas this turn put on the wire — the count that goes with
   *  {@link getToolSchemasChars}, so telemetry can report both without re-deriving. */
  getToolCount(): number {
    return this.toolCount;
  }

  /** Tell the session the context window (tokens) of the model running its
   *  turns, so the trimmer budgets against the real window. */
  setContextWindow(tokens: number): void {
    if (Number.isFinite(tokens) && tokens > 0) this.contextWindowTokens = Math.floor(tokens);
  }

  private effectiveContextWindow(): number {
    return this.contextWindowTokens ?? getConfig().agents.defaults.model.contextWindow;
  }

  reset(): void {
    this.history = [];
    this.progressMessages = [];
    this.turnCount = 0;
    this.touch();
    logAudit("session_reset", { reason: "manual_reset" }, { sessionId: this.id });
    persistSessionStore(this);
  }

  /**
   * Truncate history so that `this.history[historyIndex]` and everything after it
   * is removed.  Keeps indices 0 … historyIndex-1 (exclusive).  Used to rewind
   * the conversation to just before a specific message so the user can branch off
   * from that point.
   */
  rewindBeforeIndex(historyIndex: number): void {
    const clamped = Math.max(0, Math.min(historyIndex, this.history.length));
    if (clamped === this.history.length) return; // nothing to remove
    // What the removed turns posted goes with them: everything from the first removed message on.
    const removedFrom = this.history[clamped]?.timestamp;
    if (removedFrom) this.progressMessages = this.progressMessages.filter((message) => message.timestamp < removedFrom);
    this.history = this.history.slice(0, clamped);
    this.touch();
    logAudit("session_rewound", { historyIndex: clamped, remaining: this.history.length }, { sessionId: this.id });
    persistSessionStore(this);
  }

  end(): void {
    if (this.endLogged) return;
    this.endLogged = true;
    logAudit("session_ended", { turnCount: this.turnCount }, {
      sessionId: this.id,
      userId: this.userId,
      channel: this.channel,
    });
    log.info({ sessionId: this.id, turns: this.turnCount }, "Session ended");
  }

  getArchivedReason(): ArchivedReason | undefined {
    return this.archivedReason;
  }

  archive(reason: ArchivedReason = "manual"): void {
    if (this.archivedAt) return;
    this.archivedAt = new Date();
    this.archivedReason = reason;
    this.touch(this.archivedAt);
    this.end();
    persistSessionStore(this);
  }

  /**
   * Un-park a session archived for a RESUMABLE reason (timeout/idle) so a follow-up
   * message continues this conversation. History, turn count and settings are left
   * untouched — that is the point: the timed-out turn's recovered delivery message
   * and the tool messages carrying its partial artifacts stay in context for the
   * continuation. Returns false for a live session or an explicit ("manual") archive.
   */
  reactivate(): boolean {
    if (!this.archivedAt || !isResumableArchive(this.archivedReason)) return false;
    const reason = this.archivedReason;
    this.archivedAt = undefined;
    this.archivedReason = undefined;
    // The session is live again, so a later real end must log session_ended again.
    this.endLogged = false;
    this.touch();
    persistSessionStore(this);
    // Dotted extension event type — the counterpart to session_ended, without widening
    // the core audit enum. Makes "was this the same conversation?" answerable from the
    // audit log, which is exactly what was unanswerable when a timeout looked terminal.
    logAudit("session.resumed", { reason, turnCount: this.turnCount, messageCount: this.history.length }, {
      sessionId: this.id,
      userId: this.userId,
      channel: this.channel,
    });
    log.info({ sessionId: this.id, reason }, "Resumed archived session");
    return true;
  }

  toRecord(): PersistedSessionRecord {
    return {
      id: this.id,
      channel: this.channel,
      userId: this.userId,
      // Only when set: a record without either is written exactly as before account ids.
      ...(this.account ? { account: this.account } : {}),
      ...(this.principal ? { principal: this.principal } : {}),
      ...(this.userRole ? { userRole: this.userRole } : {}),
      createdAt: this.createdAt.toISOString(),
      updatedAt: this.updatedAt.toISOString(),
      archivedAt: this.archivedAt?.toISOString(),
      ...(this.archivedReason ? { archivedReason: this.archivedReason } : {}),
      systemPrompt: this.systemPrompt,
      workspacePath: this.workspacePath,
      turnCount: this.turnCount,
      history: this.history.map((message) => ({ ...message })),
      ...(this.earlierSummary ? { earlierSummary: this.earlierSummary } : {}),
      ...(Object.keys(this.settings).length ? { settings: { ...this.settings } } : {}),
      ...(this.progressMessages.length ? { progressMessages: this.getProgressMessages() } : {}),
    };
  }

  /** Per-session effort/time-limit settings (composer-controlled). */
  getSettings(): SessionSettings {
    return { ...this.settings };
  }

  /**
   * Patch the session settings. Keys set to `undefined` are removed (reset to the
   * configured default). Touches updatedAt and persists.
   */
  setSettings(patch: Partial<SessionSettings>): SessionSettings {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete (this.settings as Record<string, unknown>)[key];
      else (this.settings as Record<string, unknown>)[key] = value;
    }
    this.touch();
    persistSessionStore(this);
    return this.getSettings();
  }

  toSummary(): SessionSummary {
    const previewSource = [...this.history].reverse().find((message) =>
      (message.role === "user" || message.role === "assistant") && typeof message.content === "string" && message.content.trim().length > 0
      // The oversight redirect is not the person's words, so it never previews.
      && midTurnUserMessages(message)?.length !== 0,
    );
    // A mid-turn message previews as what the person wrote, never as the wrapper the model reads.
    const steering = previewSource ? midTurnUserMessages(previewSource) : undefined;
    const preview = previewSource
      ? steering
        ? sanitizeTranscriptContent("user", steering.map((entry) => entry.text).join("\n"), false)
        : sanitizeTranscriptContent(
            previewSource.role,
            previewSource.content,
            Array.isArray((previewSource as { tool_calls?: unknown[] }).tool_calls) && (((previewSource as { tool_calls?: unknown[] }).tool_calls?.length ?? 0) > 0),
          )
      : undefined;

    return {
      id: this.id,
      channel: this.channel,
      userId: this.userId,
      createdAt: this.createdAt.toISOString(),
      updatedAt: this.updatedAt.toISOString(),
      archivedAt: this.archivedAt?.toISOString(),
      turns: this.turnCount,
      messageCount: this.history.length,
      lastMessageAt: this.history.at(-1)?.timestamp,
      preview: preview ? preview.slice(0, 160) : undefined,
    };
  }

  toTranscript(): SessionTranscriptMessage[] {
    const raw: SessionTranscriptMessage[] = [];
    let index = 0;

    while (index < this.history.length) {
      const message = this.history[index]!;
      if (message.role === "tool") {
        index += 1;
        continue;
      }

      if (isTransientTurnSystemMessage(message)) {
        index += 1;
        continue;
      }

      if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        const results = new Map<string, string>();
        const metadataByCallId = new Map<string, Record<string, unknown>>();
        let cursor = index + 1;
        while (cursor < this.history.length && this.history[cursor]?.role === "tool") {
          const toolMessage = this.history[cursor]!;
          if (toolMessage.tool_call_id) results.set(toolMessage.tool_call_id, toolMessage.content ?? "");
          if (toolMessage.tool_call_id && toolMessage.metadata && typeof toolMessage.metadata === "object") {
            metadataByCallId.set(toolMessage.tool_call_id, toolMessage.metadata);
          }
          cursor += 1;
        }

        raw.push({
          id: `${this.id}:${index}`,
          role: "assistant",
          content: sanitizeTranscriptContent("assistant", message.content ?? "", true),
          timestamp: message.timestamp,
          ...(message.requestId ? { requestId: message.requestId } : {}),
          swarmState: getTranscriptSwarmState(message.metadata),
          toolCalls: message.tool_calls.map((toolCall) => {
            let args: Record<string, unknown>;
            try {
              args = JSON.parse(toolCall.function.arguments) as Record<string, unknown>;
            } catch {
              args = { raw: toolCall.function.arguments };
            }
            return {
              name: toolCall.function.name,
              args,
              result: results.get(toolCall.id),
              metadata: metadataByCallId.get(toolCall.id),
            };
          }),
        });
        index = cursor;
        continue;
      }

      // A message sent into a running turn: one entry per message the person wrote, holding only
      // their words. The oversight redirect is not theirs and is left out, so the assistant
      // entries around it merge below as if it were not there.
      const midTurn = midTurnUserMessages(message);
      if (midTurn) {
        midTurn.forEach((entry, k) => {
          raw.push({
            id: k === 0 ? `${this.id}:${index}` : `${this.id}:${index}+${k}`,
            role: "user",
            content: sanitizeTranscriptContent("user", entry.text, false),
            timestamp: message.timestamp,
            midTurn: true,
            ...(entry.id ? { steeringId: entry.id } : {}),
            // The turn that read it, which wrote this message into the history.
            ...(message.requestId ? { requestId: message.requestId } : {}),
          });
        });
        index += 1;
        continue;
      }

      const transcriptContent = getTranscriptDisplayContent(message);
      const attachments = getTranscriptAttachments(message.metadata);
      const followUp = message.role === "assistant" ? followUpMarkOf(message.metadata) : undefined;
      raw.push({
        id: `${this.id}:${index}`,
        role: message.role,
        content: transcriptContent,
        timestamp: message.timestamp,
        ...(message.requestId ? { requestId: message.requestId } : {}),
        attachments,
        swarmState: message.role === "assistant" ? getTranscriptSwarmState(message.metadata) : undefined,
        ...(followUp ? { followUp } : {}),
      });
      index += 1;
    }

    // Merge consecutive assistant entries that belong to the same turn.
    // During a multi-iteration tool-use turn the history contains several
    // assistant messages (one per LLM call) interleaved with tool results.
    // The live UI shows them as one message — replicate that on reload. Never across two turns: a
    // superseded turn still unwinding writes after its replacement has started, and merged into it
    // its entry took the other turn's id.
    const transcript: SessionTranscriptMessage[] = [];
    for (const entry of raw) {
      const prev = transcript[transcript.length - 1];
      if (prev && prev.role === "assistant" && entry.role === "assistant" && prev.requestId === entry.requestId) {
        // Combine tool calls
        if (entry.toolCalls?.length) {
          prev.toolCalls = [...(prev.toolCalls ?? []), ...entry.toolCalls];
        }
        if (entry.swarmState) {
          prev.swarmState = entry.swarmState;
        }
        // Keep the last non-empty content (the final synthesis text)
        if (entry.content) {
          prev.content = entry.content;
        }
      } else {
        transcript.push({ ...entry });
      }
    }

    splitSteeredTurns(transcript);
    return interleaveProgressMessages(transcript, this.progressMessages, this.id);
  }

  private maybeTrimHistory(): void {
    // The completion budget is DERIVED from what the prompt leaves free
    // (providers/lmstudio.ts computeOutputTokenBudget), so this trimmer's job is to
    // guarantee a usable output budget always remains. A flat 0.75 could not: at
    // contextWindow 32768 it left 8,192 tokens free, of which the provider's own 8%
    // reserve takes 2,622 — less output headroom than the reservation implies.
    //
    // The bound AND the estimator now come from the provider module, because the
    // provider re-measures this same text before deriving max_tokens: a local
    // chars/4 count against the provider's chars/3.0 meant the "reserved" headroom
    // was never the number this file claimed. One estimator, one unit, one bound —
    // shared with the sub-agent trimmer (agent/sub-agent-history.ts).
    const contextWindow = this.effectiveContextWindow();
    const maxTokenEstimate = computePromptTokenBudget(contextWindow);
    if (estimatePromptTokens(this.systemPrompt, this.getCollapsedHistory(), this.toolSchemasChars) <= maxTokenEstimate || this.history.length <= 6) return;

    const minKeep = 6; // always keep at least the last 6 messages
    // Pin the original request (first user message) verbatim — it carries the
    // task's requirements and acceptance criteria, which are exactly what a
    // long-horizon turn must not lose. Everything dropped between the pin and
    // the kept tail is folded into the rolling digest instead of discarded.
    const pinnedHead = this.history[0]?.role === "user" ? 1 : 0;
    let droppedTotal = 0;

    while (this.history.length > minKeep && estimatePromptTokens(this.systemPrompt, this.getCollapsedHistory(), this.toolSchemasChars) > maxTokenEstimate) {
      const maxDropEnd = this.history.length - minKeep;
      let safeCut = pinnedHead;

      for (let i = pinnedHead; i < maxDropEnd; i++) {
        const msg = this.history[i];
        const next = this.history[i + 1];
        if (!msg || !next) break;

        const msgHasToolCalls = msg.role === "assistant" && Array.isArray((msg as { tool_calls?: unknown[] }).tool_calls) && ((msg as { tool_calls?: unknown[] }).tool_calls?.length ?? 0) > 0;
        const nextIsToolResult = next.role === "tool";

        if (!msgHasToolCalls && !nextIsToolResult) {
          safeCut = i + 1;
        }
      }

      if (safeCut <= pinnedHead) break;
      const dropped = this.history.splice(pinnedHead, safeCut - pinnedHead);
      this.foldIntoEarlierSummary(dropped);
      droppedTotal += dropped.length;
    }

    if (droppedTotal > 0) {
      // What the folded-away turns posted goes with them: everything before the oldest kept message.
      const keptFrom = this.history[pinnedHead]?.timestamp;
      if (keptFrom) this.progressMessages = this.progressMessages.filter((message) => message.timestamp >= keptFrom);
      this.touch();
      persistSessionStore(this);
      logAudit("history_compacted", {
        dropped: droppedTotal,
        remaining: this.history.length,
        summaryChars: this.earlierSummary.length,
      }, { sessionId: this.id, severity: "info" });
      log.debug({ sessionId: this.id, dropped: droppedTotal, remaining: this.history.length, summaryChars: this.earlierSummary.length }, "Compacted history for context window");
    }
  }

  /** Append a deterministic digest of the dropped messages to the rolling
   *  summary, bounded so the digest itself can never dominate the window. */
  private foldIntoEarlierSummary(dropped: SessionHistoryMessage[]): void {
    const lines = dropped.flatMap((msg) => digestHistoryMessage(msg));
    if (lines.length === 0) return;

    const body = (this.earlierSummary ? this.earlierSummary.replace(SUMMARY_HEADER + "\n", "") : "")
      .split("\n").filter(Boolean)
      .concat(lines);

    // Cap the digest body. When over budget, drop the OLDEST digest lines and
    // mark the elision — recent context is the most useful for continuing.
    const kept = body;
    let elided = 0;
    while (kept.join("\n").length > MAX_EARLIER_SUMMARY_CHARS && kept.length > 1) {
      kept.shift();
      elided += 1;
    }
    const elisionNote = elided > 0 ? [`• … ${elided} earlier item(s) condensed away`] : [];
    this.earlierSummary = [SUMMARY_HEADER, ...elisionNote, ...kept].join("\n");
  }

  private touch(date = new Date()): void {
    this.updatedAt = date;
  }
}

// Starts with the provider's marker, which the Gemma fold uses to tell this user-role summary from
// the user's request (providers/lmstudio.ts). The text is unchanged, so persisted summaries match.
const SUMMARY_HEADER = `${EARLIER_CONVERSATION_SUMMARY_MARKER} condensed because older turns no longer fit the context window. Treat as background; the original request is preserved verbatim in the conversation below.]`;
const MAX_EARLIER_SUMMARY_CHARS = 3_000;

/**
 * The call ids of plan reports in `turn` that a later report of the same plan carries in full: the
 * same plan (its creation time) and every result the earlier one showed. A plan that hands a step
 * back as YOURS TO DO reports twice or more in one turn, and each report re-carries every finished
 * step's result from the stored plan. Kept whole, session 71e3a090's three reports came to 12K
 * each in its answering call. A report of a plan recorded anew, or one whose results the store had
 * to shed, is not covered and keeps its allowance.
 */
function supersededPlanReportCalls(turn: readonly SessionHistoryMessage[]): Set<string> {
  const names = new Map<string, string>();
  const reports: Array<{ callId: string; createdAt: string; ids: readonly string[] }> = [];
  for (const message of turn) {
    for (const call of (message as { tool_calls?: Array<{ id: string; function?: { name?: string } }> }).tool_calls ?? []) {
      names.set(call.id, call.function?.name ?? "");
    }
    const callId = (message as { tool_call_id?: string }).tool_call_id;
    if (message.role !== "tool" || !callId || !isPlanReportResult(names.get(callId) ?? "", message.metadata)) continue;
    const createdAt = message.metadata?.["planCreatedAt"];
    if (typeof createdAt !== "string") continue;
    const ids = message.metadata?.["reportedResultIds"];
    reports.push({ callId, createdAt, ids: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [] });
  }
  const superseded = new Set<string>();
  reports.forEach((report, k) => {
    const later = reports.slice(k + 1).some((other) => other.createdAt === report.createdAt && report.ids.every((id) => other.ids.includes(id)));
    if (later) superseded.add(report.callId);
  });
  return superseded;
}

/** Build a compact, deterministic one-liner (or none) for a trimmed message.
 *  Raw tool-result messages are skipped — their essence is captured by the
 *  "called <tool>" note on the assistant message that issued them. */
function digestHistoryMessage(msg: SessionHistoryMessage): string[] {
  if (msg.role === "tool") return [];

  const toolCalls = (msg as { tool_calls?: Array<{ function: { name: string } }> }).tool_calls;
  const text = typeof msg.content === "string" ? msg.content.replace(/\s+/g, " ").trim() : "";

  if (msg.role === "assistant" && Array.isArray(toolCalls) && toolCalls.length > 0) {
    const names = [...new Set(toolCalls.map((call) => call.function?.name).filter(Boolean))].join(", ");
    const note = text ? `: ${text.slice(0, 160)}` : "";
    return [`• assistant called ${names}${note}`];
  }

  if (!text) return [];
  const label = msg.role === "user" ? "user" : "assistant";
  return [`• ${label}: ${text.slice(0, 220)}`];
}

/** Measured in the SAME unit the provider uses to derive max_tokens
 *  (providers/lmstudio.ts PROMPT_ESTIMATE_CHARS_PER_TOKEN + per-message framing).
 *  It used to be a private chars/4 count, so the headroom this trimmer reserved and
 *  the headroom the provider actually found were different numbers — the trimmer
 *  under-counted the prompt by ~25% and the provider's derived budget collapsed
 *  accordingly. `estimatePromptTokensForRequest` also counts tool_call arguments,
 *  which the old reducer ignored entirely. */
function estimatePromptTokens(systemPrompt: string, history: readonly LLMMessage[], toolSchemasChars = 0): number {
  const fixedChars = systemPrompt.length + toolSchemasChars;
  return Math.ceil(fixedChars / PROMPT_ESTIMATE_CHARS_PER_TOKEN)
    + estimatePromptTokensForRequest(history);
}

function getTranscriptDisplayContent(message: SessionHistoryMessage): string {
  // What the person sent mid-turn, never the wrapper around it; nothing for the oversight redirect.
  const midTurn = midTurnUserMessages(message);
  if (midTurn) return sanitizeTranscriptContent("user", midTurn.map((entry) => entry.text).join("\n\n"), false);
  if (message.role === "user") {
    const displayContent = message.metadata?.["displayContent"];
    if (typeof displayContent === "string" && displayContent.trim()) {
      return sanitizeTranscriptContent("user", displayContent, false);
    }
  }
  return sanitizeTranscriptContent(message.role, message.content ?? "", false);
}

function getTranscriptAttachments(metadata?: Record<string, unknown>): SessionTranscriptAttachment[] | undefined {
  const raw = metadata?.["attachments"];
  if (!Array.isArray(raw)) return undefined;

  const attachments = raw.flatMap((entry): SessionTranscriptAttachment[] => {
    if (!entry || typeof entry !== "object") return [];
    const source = entry as Record<string, unknown>;
    const filename = typeof source["filename"] === "string" ? source["filename"].trim() : "";
    if (!filename) return [];

    const attachment: SessionTranscriptAttachment = { filename };
    if (typeof source["relativePath"] === "string" && source["relativePath"].trim()) attachment.relativePath = source["relativePath"].trim();
    if (typeof source["externalUrl"] === "string" && source["externalUrl"].trim()) attachment.externalUrl = source["externalUrl"].trim();
    if (typeof source["contentType"] === "string" && source["contentType"].trim()) attachment.contentType = source["contentType"].trim();
    if (typeof source["previewMode"] === "string" && source["previewMode"].trim()) {
      attachment.previewMode = source["previewMode"].trim() as SessionTranscriptAttachment["previewMode"];
    }
    if (typeof source["size"] === "number" && Number.isFinite(source["size"])) attachment.size = source["size"];
    if (source["isDirectory"] === true) attachment.isDirectory = true;
    if (typeof source["title"] === "string" && source["title"].trim()) attachment.title = source["title"].trim();
    if (typeof source["sourceTool"] === "string" && source["sourceTool"].trim()) attachment.sourceTool = source["sourceTool"].trim();
    return [attachment];
  });

  return attachments.length > 0 ? attachments : undefined;
}

function getTranscriptSwarmState(metadata?: Record<string, unknown>): SwarmState | undefined {
  const raw = metadata?.["swarmState"];
  if (!raw || typeof raw !== "object") return undefined;
  return structuredClone(raw as SwarmState);
}

/**
 * A turn the user steered reads as assistant parts with their mid-turn messages between them,
 * the way it looked live. The saved answer holds the WHOLE turn's swarm state and artifacts
 * (that record is what survives trimming and what the verification gate reads, so it stays
 * whole), and shown as-is the last part claimed everything the earlier parts did: the earlier
 * specialist runs listed under the later delegations, the earlier files shown again at the end.
 * Each part now gets the attempts that started inside it, and a later part drops the files an
 * earlier part's own tool calls made.
 */
/**
 * The transcript with the turns' progress messages in it, each where the live page showed it: just
 * before the answer of its turn.
 *
 * A turn's assistant entry carries the time of its FIRST tool round (the entries of one turn merge
 * into the first), and every progress message comes after that, so ordering by time alone would put
 * them after the answer. A message goes before the assistant entry of its own turn (its request id)
 * whose part began at or before it: after a steering cut each part's entry has its own start
 * (segmentStartedAt), and the first part's has none. A message whose turn has no assistant entry
 * yet, or with no request id, goes after the last entry not newer than it. Exported for tests.
 */
export function interleaveProgressMessages(
  transcript: SessionTranscriptMessage[],
  progress: readonly SessionProgressMessage[],
  sessionId: string,
): SessionTranscriptMessage[] {
  if (progress.length === 0) return transcript;
  const out = [...transcript];
  const ordered = [...progress].sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
  for (const message of ordered) {
    const entry: SessionTranscriptMessage = {
      id: `${sessionId}:p:${message.id}`,
      role: "assistant",
      content: message.text,
      timestamp: message.timestamp,
      ...(message.requestId ? { requestId: message.requestId } : {}),
      progress: true,
    };
    let before = -1;
    if (message.requestId) {
      out.forEach((candidate, index) => {
        if (candidate.role !== "assistant" || candidate.progress || candidate.requestId !== message.requestId) return;
        // The first entry of each part: the turn's first one, or one that opens a part after a cut.
        const opensPart = candidate.segmentStartedAt !== undefined
          || !out.slice(0, index).some((earlier) => earlier.role === "assistant" && !earlier.progress && earlier.requestId === message.requestId);
        if (!opensPart) return;
        if ((candidate.segmentStartedAt ?? "") <= message.timestamp) before = index;
      });
      // Posted after a mid-turn message whose part has no entry yet (the turn is still running):
      // it belongs after that message, where the live page put it, not before the earlier part.
      if (before >= 0 && out.slice(before + 1).some((later) => later.midTurn && later.requestId === message.requestId && later.timestamp <= message.timestamp)) {
        before = -1;
      }
    }
    if (before >= 0) {
      out.splice(before, 0, entry);
      continue;
    }
    let after = -1;
    out.forEach((candidate, index) => { if (candidate.timestamp <= message.timestamp) after = index; });
    out.splice(after + 1, 0, entry);
  }
  return out;
}

function splitSteeredTurns(transcript: SessionTranscriptMessage[]): void {
  let turnStart = 0;
  for (let index = 1; index <= transcript.length; index += 1) {
    const entry = transcript[index];
    if (entry && !(entry.role === "user" && !entry.midTurn)) continue;
    // A late write of a superseded turn that landed here is not a part of this turn.
    const turn = transcript.slice(turnStart, index);
    splitSteeredTurn(turn.filter((part) => part.requestId === turn[0]!.requestId));
    turnStart = index;
  }
}

function splitSteeredTurn(turn: SessionTranscriptMessage[]): void {
  if (!turn.some((entry) => entry.midTurn)) return;
  // A part starts at the first mid-turn message after the previous part's assistant entries.
  // Every depth-0 tool call has finished before the loop drains a message, so the attempts and
  // files of one part all fall before the next part's start.
  const parts: Array<{ start?: string; entries: SessionTranscriptMessage[] }> = [{ entries: [] }];
  for (const entry of turn) {
    const current = parts[parts.length - 1]!;
    if (entry.midTurn) {
      if (current.entries.length > 0) parts.push({ start: entry.timestamp, entries: [] });
      else current.start ??= entry.timestamp;
    } else if (entry.role === "assistant") {
      current.entries.push(entry);
    }
  }
  parts.forEach((part, k) => {
    if (part.entries.length === 0) return;
    if (k < parts.length - 1) part.entries[part.entries.length - 1]!.continued = true;
    if (part.start !== undefined) part.entries[0]!.segmentStartedAt = part.start;
  });

  const shown = parts.filter((part) => part.entries.length > 0);
  if (shown.length < 2) return;

  const source = [...turn].reverse().find((entry) => entry.role === "assistant" && entry.swarmState)?.swarmState;
  if (source) {
    for (const part of shown) for (const entry of part.entries) delete entry.swarmState;
    shown.forEach((part, k) => {
      const from = k === 0 ? -Infinity : Date.parse(part.start ?? "");
      const to = k + 1 < shown.length ? Date.parse(shown[k + 1]!.start ?? "") : Infinity;
      const within = swarmStateWithin(source, from, to);
      // The final part keeps a swarm state even when empty, as a turn's answer always had one.
      if (k === shown.length - 1 || Object.keys(within.tasks).length > 0) {
        part.entries[part.entries.length - 1]!.swarmState = within;
      }
    });
  }

  // An answer's attachments survive the merge above only when its part made no tool calls (it
  // then has an entry of its own), so a file it lists that an earlier part's calls recorded was
  // made there, not here.
  const earlierKeys = new Set<string>();
  for (const part of shown) {
    for (const entry of part.entries) {
      if (!entry.attachments || earlierKeys.size === 0) continue;
      const kept = entry.attachments.filter((attachment) => !earlierKeys.has(attachmentEntryKey(attachment)));
      if (kept.length > 0) entry.attachments = kept;
      else delete entry.attachments;
    }
    for (const key of toolCallArtifactKeys(part.entries)) earlierKeys.add(key);
  }
}

/** A copy of the swarm state holding only the attempts that started in [from, to). */
function swarmStateWithin(state: SwarmState, from: number, to: number): SwarmState {
  const copy = structuredClone(state);
  for (const [key, task] of Object.entries(copy.tasks)) {
    const attempts = task.attempts ?? [];
    const kept = attempts.filter((attempt) => {
      const startedAt = Date.parse(attempt.startedAt);
      // An attempt without a readable start goes to the first part rather than vanishing.
      return Number.isFinite(startedAt) ? startedAt >= from && startedAt < to : from === -Infinity;
    });
    if (kept.length === 0) {
      delete copy.tasks[key];
    } else if (kept.length < attempts.length) {
      task.attempts = kept;
      task.status = kept[kept.length - 1]!.status;
      // The totals add up every attempt of the task, not the ones this part shows.
      delete task.totals;
    }
  }
  return copy;
}

/** Keys of the files the given entries' tool calls recorded, in attachment-entry form. */
function toolCallArtifactKeys(entries: readonly SessionTranscriptMessage[]): Set<string> {
  const keys = new Set<string>();
  for (const entry of entries) {
    for (const call of entry.toolCalls ?? []) {
      if (!call.metadata) continue;
      const found: Array<Record<string, unknown>> = [];
      extractArtifactsFromMetadata(call.metadata, found, new Set<string>());
      for (const artifact of found) keys.add(attachmentEntryKey(artifact));
    }
  }
  return keys;
}

const _sessions = new Map<string, AgentSession>();
const SESSION_STORE_PATH = resolveSessionStorePath();

// ── Coalesced store writes (2026-10-05) ─────────────────────────────────────
// Every addMessage / incrementTurn used to write ALL sessions synchronously as pretty-printed
// JSON, on the event loop, and stringify the changed one a second time for Redis — several times
// per tool round of every turn, each one growing with every session's whole history. Now a change
// only marks the store dirty: one async write per SESSION_STORE_FLUSH_MS carries every change made
// in that window, compact JSON, and only the sessions that changed are serialized again (the rest
// reuse their last text). The Redis mirror sends that same text, once per flush per changed session.
// A crash loses at most the last window; a graceful shutdown awaits flushSessionStore(), and a
// synchronous write on process exit covers an exit that skipped it — including a snapshot whose
// async write was still in flight (review 2026-10-05). Every write goes to a temp file renamed over
// the store, so a write torn by a crash or an exit can never truncate it.
const SESSION_STORE_FLUSH_MS = 250;
/** A timer this far past due was lost (a test swapped the timer implementation under it). */
const SESSION_STORE_FLUSH_STALE_MS = SESSION_STORE_FLUSH_MS * 40;
let _storeDirty = false;
const _changedSessions = new Set<AgentSession>();
const _serializedRecords = new WeakMap<AgentSession, { updatedAtMs: number; json: string }>();
let _flushTimer: ReturnType<typeof setTimeout> | null = null;
let _flushTimerArmedAt = 0;
/** The writes in flight, in order: each one writes a later snapshot than the one before it. */
let _storeWrites: Promise<void> = Promise.resolve();
/** The newest snapshot handed to an async write that has not landed yet. Taking the snapshot
 *  clears the dirty flag, so without this an exit during the write found nothing to write. */
let _pendingStoreText: string | null = null;
/** Records the boot could not restore, in file order: their JSON text, and their id when they had
 *  one (a live session under that id, hydrated from Redis or created again, supersedes the text).
 *  See loadPersistedSessions. */
const _unrestoredRecords: Array<{ id?: string; json: string }> = [];
/** Set when the store file could neither be read nor set aside: this process never writes it. */
let _storeWriteBlocked = false;

{
  // One exit listener per process, however often a test re-evaluates this module: the slot holds
  // the newest module's flush.
  const slot = Symbol.for("starlingai.sessionStore.exitFlush");
  const holder = globalThis as unknown as Record<symbol, (() => void) | undefined>;
  if (!holder[slot]) process.once("exit", () => holder[slot]?.());
  holder[slot] = flushSessionStoreSync;
}

/**
 * The root a stored record restores to (see AgentSession.fromRecord). Never runs the identity
 * guard and never reads the account registry: only the record and the auth switch.
 */
function restoredWorkspaceRoot(record: PersistedSessionRecord): string {
  if (!record.account && !record.principal) return record.workspacePath;
  if (getConfig().auth?.enabled !== true) return record.workspacePath;
  const segment = record.account ?? (record.userId !== undefined ? principalSegment(record.userId) : undefined);
  // An account id that is not segment-shaped is never joined into a path; the root stays as stored
  // and every derivation from the identity refuses it.
  if (!segment || !ACCOUNT_ID_RE.test(segment)) return record.workspacePath;
  return resolve(stripUserWorkspaceRoots(record.workspacePath), USERS_SUBDIR, segment);
}

loadPersistedSessions();

export function createSession(opts: AgentSessionOptions & { createdAt?: Date; updatedAt?: Date }): AgentSession {
  if (opts.sessionId) {
    const existing = _sessions.get(opts.sessionId);
    if (existing && !existing.isArchived()) {
      return existing;
    }
  }

  // Seed the effort tier from the configured global default when the caller did
  // not specify one, so new sessions inherit the operator's chosen baseline.
  const seededOpts: AgentSessionOptions & { createdAt?: Date; updatedAt?: Date } = opts.settings?.effort
    ? opts
    : { ...opts, settings: { ...opts.settings, effort: getConfig().effort?.default ?? "medium" } };

  const session = new AgentSession(seededOpts);
  _sessions.set(session.id, session);
  persistSessionStore(session);

  // Soft observability: surface when live session load exceeds the configured
  // concurrency advisory (agents.rateLimit.concurrentSessions). Deliberately a
  // non-blocking SIGNAL, not a hard cap — a hard cap would break legitimate
  // multi-tab / multi-channel use; operators watch the warning to size capacity.
  const concurrencyAdvisory = getConfig().agents?.rateLimit?.concurrentSessions;
  if (concurrencyAdvisory && concurrencyAdvisory > 0) {
    const activeSessions = [..._sessions.values()].filter((s) => !s.isArchived()).length;
    if (activeSessions > concurrencyAdvisory) {
      log.warn({ activeSessions, advisory: concurrencyAdvisory, sessionId: session.id },
        "Active session count exceeds the concurrentSessions advisory");
    }
  }
  return session;
}

export function getSession(id: string): AgentSession | undefined {
  const session = _sessions.get(id);
  if (!session || session.isArchived()) return undefined;
  return session;
}

export function getSessionRecord(id: string): AgentSession | undefined {
  return _sessions.get(id);
}

export function archiveSession(id: string, reason: ArchivedReason = "manual"): boolean {
  const session = _sessions.get(id);
  if (!session || session.isArchived()) return false;
  session.archive(reason);
  // Fire-and-forget: harvest durable-worthy session facts into long-term
  // workspace memory before the session's short-term facts age out. Dynamic
  // import keeps the memory layer out of the session module's load graph.
  void (async () => {
    try {
      const { consolidateSessionMemory } = await import("../memory/session-consolidation.js");
      await consolidateSessionMemory({
        sessionId: session.id,
        workspacePath: session.getWorkspacePath(),
        channel: session.channel,
        turnCount: session.getTurnCount(),
      });
    } catch { /* best-effort — never block archival */ }
  })();
  return true;
}

/** Why a session id is no longer in the store. Kept in a small ring so "not found"
 *  can say WHICH benign thing happened instead of implying the id never existed. */
export type SessionRemovalReason = "deleted" | "pruned";
const REMOVAL_LEDGER_LIMIT = 500;
const _removedSessions = new Map<string, SessionRemovalReason>();

function recordSessionRemoval(id: string, reason: SessionRemovalReason): void {
  _removedSessions.delete(id);
  _removedSessions.set(id, reason);
  while (_removedSessions.size > REMOVAL_LEDGER_LIMIT) {
    const oldest = _removedSessions.keys().next();
    if (oldest.done) break;
    _removedSessions.delete(oldest.value);
  }
}

/**
 * Honest explanation for a session id this gateway cannot serve, for the "Session
 * not found" surfaces. A missing id has several benign causes that used to be
 * indistinguishable to the user: it aged out of retention, it was deleted, or this
 * process simply never saw it (a restart with no persisted store, or another
 * gateway instance owns it). Ownership denials deliberately do NOT come here —
 * those stay opaque so an id cannot be probed for existence.
 */
export function describeMissingSession(id: string): string {
  const removed = _removedSessions.get(id);
  if (removed === "pruned") return "it aged out of the retention window and was pruned";
  if (removed === "deleted") return "it was deleted";
  const record = _sessions.get(id);
  if (record?.isArchived()) return `it was archived (${record.getArchivedReason() ?? "manual"}) and cannot be resumed`;
  return "this gateway has no record of it — it may belong to another instance or predate a restart";
}

export function deleteSession(id: string, reason: SessionRemovalReason = "deleted"): boolean {
  const session = _sessions.get(id);
  if (!session) return false;
  session.end();
  _sessions.delete(id);
  recordSessionRemoval(id, reason);
  persistSessionStore();
  void deleteSessionFromRedis(id);
  return true;
}

export function endSession(id: string): void {
  deleteSession(id);
}

export function getAllSessions(opts?: { includeArchived?: boolean }): AgentSession[] {
  return [..._sessions.values()]
    .filter((session) => opts?.includeArchived || !session.isArchived())
    .sort((left, right) => right.getUpdatedAt().getTime() - left.getUpdatedAt().getTime());
}

// ── Archived-session pruning ────────────────────────────────────────────────
// Sessions persist (in-process + Redis) and accumulate forever once archived,
// which is an unbounded resource leak on a long-lived gateway. The pruner
// deletes ARCHIVED sessions whose archive timestamp is older than the configured
// TTL (gateway.sessionTtlMs), on a fixed interval (agents.sessionPruneIntervalMs).
// Active sessions are never touched. Wired from the gateway boot path.

let _sessionPrunerTimer: ReturnType<typeof setInterval> | null = null;

/** Delete archived sessions past their retention. Two classes with separate windows:
 *  ephemeral/explicitly-archived sessions (scene/job/workflow workers, one-shots, user
 *  archive) age out on the short `ttlMs` (gateway.sessionTtlMs), while RESUMABLE archives
 *  — idle-swept and turn-timed-out real user conversations — use the generous
 *  `idleRetentionMs` (agents.sessionIdleRetentionMs;
 *  0 = keep indefinitely) so a chat merely idle for a day is NOT permanently deleted an
 *  hour later. Active sessions are never pruned. A non-positive window disables that
 *  class. Returns the number deleted. */
export function pruneArchivedSessions(ttlMs: number, idleRetentionMs = 0): number {
  const now = Date.now();
  let pruned = 0;
  for (const session of [..._sessions.values()]) {
    if (!session.isArchived()) continue;
    const archivedAt = session.getArchivedAt()?.getTime();
    if (archivedAt === undefined) continue;
    // Resumable archives (idle sweep, turn timeout) are real user conversations that
    // still hold their work — they get the generous idle retention, never the short
    // ephemera TTL that reclaims scene/job workers.
    const retention = isResumableArchive(session.getArchivedReason()) ? idleRetentionMs : ttlMs;
    if (!(retention > 0)) continue; // this class's retention is disabled (keep forever)
    if (archivedAt < now - retention) {
      deleteSession(session.id, "pruned");
      pruned += 1;
    }
  }
  if (pruned > 0) log.info({ pruned, ttlMs, idleRetentionMs }, "Pruned aged archived sessions");
  return pruned;
}

/** Archive still-active sessions with no activity for longer than `idleMs` so they drop
 *  out of the hot active set. Marked "idle" so the pruner keeps them on the generous
 *  idle-retention (a real conversation), NOT the short ephemera TTL. A live turn keeps
 *  the session fresh via touch() and is capped well under the (generous) idle window, so
 *  it is never mistaken for idle. A non-positive idleMs disables this. Returns the number
 *  archived. */
export function archiveIdleSessions(idleMs: number): number {
  if (!(idleMs > 0)) return 0;
  const cutoff = Date.now() - idleMs;
  let archived = 0;
  for (const session of [..._sessions.values()]) {
    if (session.isArchived()) continue;
    if (session.getUpdatedAt().getTime() < cutoff) {
      archiveSession(session.id, "idle");
      archived += 1;
    }
  }
  if (archived > 0) log.info({ archived, idleMs }, "Archived idle sessions");
  return archived;
}

/** Start the periodic archived-session pruner (idempotent). Interval + TTLs come
 *  from agents.sessionPruneIntervalMs, gateway.sessionTtlMs, and
 *  agents.sessionIdleArchiveMs. */
export function startSessionPruner(): void {
  if (_sessionPrunerTimer) return;
  const config = getConfig();
  const intervalMs = config.agents?.sessionPruneIntervalMs ?? 60_000;
  const ttlMs = config.gateway?.sessionTtlMs ?? 3_600_000;
  const idleArchiveMs = config.agents?.sessionIdleArchiveMs ?? 86_400_000;
  const idleRetentionMs = config.agents?.sessionIdleRetentionMs ?? 0;
  _sessionPrunerTimer = setInterval(() => {
    try {
      archiveIdleSessions(idleArchiveMs);          // idle active user chats → archived (kept)
      pruneArchivedSessions(ttlMs, idleRetentionMs); // aged EPHEMERAL archives → deleted; idle chats kept per idleRetentionMs
    } catch (err) { log.warn({ err }, "session pruner tick failed"); }
  }, intervalMs);
  _sessionPrunerTimer.unref?.();
  log.info({ intervalMs, ttlMs }, "Session pruner started");
}

/** Stop the periodic pruner (used on shutdown and in tests). */
export function stopSessionPruner(): void {
  if (_sessionPrunerTimer) {
    clearInterval(_sessionPrunerTimer);
    _sessionPrunerTimer = null;
  }
}

/**
 * Async session lookup with Redis fallback.
 *
 * Tries the in-process cache first; if the session is not found locally
 * (e.g. the client was routed to a different gateway instance last time),
 * fetches and hydrates it from Redis.
 *
 * Returns `undefined` when the session does not exist anywhere or is archived.
 *
 * `resumeArchived` widens that last clause for the CONTINUE path: a session parked by
 * the turn watchdog or the idle sweep is un-parked in place and returned, so a
 * follow-up message lands on the same history (including the partial work the timed-out
 * turn preserved). Explicitly ("manual") archived sessions still resolve to undefined.
 *
 * `admit` is asked about the session found, the one held here or the one the store hands back,
 * before anything is done with it: false resolves to undefined with the session neither hydrated
 * into this process nor un-parked. A caller checks the owner there, since an id this process has no
 * record of tells it nothing about whose session the store holds under it.
 */
export async function resolveSession(
  id: string,
  opts?: { resumeArchived?: boolean; admit?: (session: AgentSession) => boolean },
): Promise<AgentSession | undefined> {
  const admitted = (session: AgentSession): boolean => opts?.admit === undefined || opts.admit(session);
  const local = _sessions.get(id);
  if (local && !admitted(local)) return undefined;
  if (local && !local.isArchived()) return local;
  if (local && opts?.resumeArchived) return local.reactivate() ? local : undefined;

  const raw = await loadSessionFromRedis(id);
  if (!raw) return undefined;

  try {
    const record = JSON.parse(raw) as PersistedSessionRecord;
    const session = AgentSession.fromRecord(record);
    if (!admitted(session)) return undefined;
    if (session.isArchived()) {
      if (!opts?.resumeArchived) return undefined;
      // Hydrate first so the un-park is persisted against the live store entry.
      _sessions.set(session.id, session);
      if (session.reactivate()) return session;
      _sessions.delete(session.id); // explicit archive — leave the cache as we found it
      return undefined;
    }
    _sessions.set(session.id, session);
    return session;
  } catch (err) {
    log.warn({ err, sessionId: id }, "Failed to hydrate session from Redis");
    return undefined;
  }
}

/**
 * Seed the in-process session cache from Redis on startup.
 *
 * Must be called after the REDIS_URL env var is available.  Sessions already
 * loaded from the JSON file are merged: the entry with the newer `updatedAt
 * wins.
 */
export async function initSessionRedis(): Promise<void> {
  const raws = await loadAllSessionsFromRedis();
  if (!raws.length) return;

  let loaded = 0;
  for (const raw of raws) {
    try {
      const record = JSON.parse(raw) as PersistedSessionRecord;
      const existing = _sessions.get(record.id);
      const recordUpdatedAt = new Date(record.updatedAt).getTime();
      const existingUpdatedAt = existing?.getUpdatedAt().getTime() ?? 0;
      if (!existing || recordUpdatedAt > existingUpdatedAt) {
        _sessions.set(record.id, AgentSession.fromRecord(record));
        loaded++;
      }
    } catch (err) {
      log.warn({ err }, "Failed to hydrate session from Redis during init");
    }
  }

  if (loaded > 0) {
    log.info({ loaded }, "Seeded sessions from Redis");
  }
}

// ── The account migration (runtime/account-migration.ts) ─────────────────────
// A session from before account ids names its user by name alone. When an admin lets an account
// adopt what that name stored, its sessions become the account's: the account id is stamped on the
// record and its root moves under the account's segment. A principal's (a bootstrap token, a channel
// sender, a scene run) get its kind, and its root stays the segment of its name. Nothing else
// changes, `updatedAt` included, so the file store and the Redis mirror agree on the next boot
// whichever wins there.

/** How the migration reaches the Redis mirror: every call throws when Redis fails, unlike the
 *  background mirror writes. `save` and `remove` answer false when no mirror is configured. */
export interface SessionMirrorAccess {
  save(id: string, json: string, updatedAtMs: number): Promise<boolean>;
  load(id: string): Promise<string | null>;
  remove(id: string): Promise<boolean>;
}

// Resolved per call, not when this module loads: nothing but the migration reaches these.
export const checkedSessionMirror: SessionMirrorAccess = {
  save: (id, json, updatedAtMs) => saveSessionToRedisChecked(id, json, updatedAtMs),
  load: (id) => loadSessionFromRedisChecked(id),
  remove: (id) => deleteSessionFromRedisChecked(id),
};

/**
 * A session record rewritten as the account's: the id stamped, any principal kind dropped, and the
 * root moved to `<deployment root>/users/<account>`, every user level taken off the stored root first
 * (stripUserWorkspaceRoots), so `users/<old segment>` becomes `users/<account>` and never nests.
 */
export function accountSessionRecord(record: PersistedSessionRecord, account: string): PersistedSessionRecord {
  if (!ACCOUNT_ID_RE.test(account)) throw new Error(`'${account}' is not an account id`);
  const { principal: _principal, ...rest } = record;
  return { ...rest, account, workspacePath: resolve(stripUserWorkspaceRoots(record.workspacePath), USERS_SUBDIR, account) };
}

/**
 * A session record from before account ids rewritten as a principal's: the kind stamped, and the
 * root put at `<deployment root>/users/<the segment of its name>`, every user level taken off the
 * stored root first. That is the root a principal's session always had under multi-user auth, so for
 * such a record nothing moves.
 */
export function principalSessionRecord(record: PersistedSessionRecord, principal: PrincipalKind): PersistedSessionRecord {
  if (record.account) throw new Error(`session ${record.id} is an account's`);
  if (typeof record.userId !== "string" || record.userId === "") throw new Error(`session ${record.id} names nobody`);
  return { ...record, principal, workspacePath: resolve(stripUserWorkspaceRoots(record.workspacePath), USERS_SUBDIR, principalSegment(record.userId)) };
}

/** Whose a session from before account ids becomes: an account's (by its id) or a principal's (by
 *  its kind, with the name it has). */
export type SessionOwnerStamp = { account: string } | { principal: PrincipalKind };

function stampedSessionRecord(record: PersistedSessionRecord, stamp: SessionOwnerStamp): PersistedSessionRecord {
  return "account" in stamp ? accountSessionRecord(record, stamp.account) : principalSessionRecord(record, stamp.principal);
}

function carriesStamp(record: { account?: string; principal?: string }, stamp: SessionOwnerStamp): boolean {
  return "account" in stamp ? record.account === stamp.account : !record.account && record.principal === stamp.principal;
}

/**
 * Makes the in-process session `id` the stamped owner's, then writes it to the Redis mirror,
 * awaited, and reads it back: a write that did not land, or a record that comes back different,
 * throws, and the session stays as it was here. Then the file store is flushed, awaited. "absent"
 * when this process holds no session under the id; "unchanged" when it carries the stamp already.
 */
export async function migrateSessionOwner(id: string, stamp: SessionOwnerStamp, mirror: SessionMirrorAccess = checkedSessionMirror): Promise<"migrated" | "unchanged" | "absent"> {
  const session = _sessions.get(id);
  if (!session) return "absent";
  if (carriesStamp(session, stamp)) return "unchanged";
  const migrated = AgentSession.fromRecord(stampedSessionRecord(session.toRecord(), stamp));
  const json = JSON.stringify(migrated.toRecord());
  if (await mirror.save(id, json, migrated.getUpdatedAt().getTime())) {
    const back = await mirror.load(id);
    if (back !== json) throw new Error(`the Redis mirror holds a different record for session ${id} after the write`);
  }
  // The record changed under the same id: the cached text of the old object is never used again.
  _sessions.set(id, migrated);
  persistSessionStore();
  await flushSessionStore();
  return "migrated";
}

/**
 * The same for a session only the mirror holds (the boot hydrates at most the newest thousand):
 * its record is rewritten there, awaited and read back. Returns false when the record carries the
 * stamp already.
 */
export async function migrateMirroredSessionOwner(id: string, json: string, stamp: SessionOwnerStamp, mirror: SessionMirrorAccess = checkedSessionMirror): Promise<boolean> {
  const record = JSON.parse(json) as PersistedSessionRecord;
  if (carriesStamp(record, stamp)) return false;
  const next = JSON.stringify(stampedSessionRecord(record, stamp));
  if (!await mirror.save(id, next, new Date(record.updatedAt).getTime())) throw new Error("no Redis mirror is configured");
  const back = await mirror.load(id);
  if (back !== next) throw new Error(`the Redis mirror holds a different record for session ${id} after the write`);
  return true;
}

/** Removes every session of `account` here and in the mirror (a purge). Returns how many. */
export async function purgeAccountSessions(account: string, mirrored: Array<{ id: string; json: string }>, mirror: SessionMirrorAccess = checkedSessionMirror): Promise<number> {
  const ids = new Set<string>();
  for (const session of [..._sessions.values()]) {
    if (session.account && session.account.toLowerCase() === account.toLowerCase()) ids.add(session.id);
  }
  for (const entry of mirrored) {
    try {
      const record = JSON.parse(entry.json) as PersistedSessionRecord;
      if (record.account && record.account.toLowerCase() === account.toLowerCase()) ids.add(entry.id);
    } catch { /* not a record of this account */ }
  }
  for (const id of ids) {
    const session = _sessions.get(id);
    if (session) {
      session.end();
      _sessions.delete(id);
      recordSessionRemoval(id, "deleted");
    }
    await mirror.remove(id);
  }
  if (ids.size > 0) {
    persistSessionStore();
    await flushSessionStore();
  }
  return ids.size;
}

export function listSessions(opts?: { includeArchived?: boolean }): SessionSummary[] {
  return getAllSessions(opts).map((session) => session.toSummary());
}

export function getSessionTranscript(id: string, opts?: { limit?: number; beforeMessageId?: string }): SessionTranscriptPage | undefined {
  const session = _sessions.get(id);
  if (!session) return undefined;
  const transcript = session.toTranscript();
  const totalMessages = transcript.length;
  const limit = normalizeTranscriptLimit(opts?.limit);

  let endExclusive = transcript.length;
  if (opts?.beforeMessageId) {
    const beforeIndex = transcript.findIndex((message) => message.id === opts.beforeMessageId);
    if (beforeIndex >= 0) {
      endExclusive = beforeIndex;
    }
  }

  const start = limit ? Math.max(0, endExclusive - limit) : 0;
  const page = transcript.slice(start, endExclusive);

  return {
    session: session.toSummary(),
    transcript: page,
    totalMessages,
    nextBeforeMessageId: start > 0 && page.length > 0 ? page[0]!.id : undefined,
  };
}

export function resetSessionsForTests(): void {
  _sessions.clear();
  _changedSessions.clear();
  _unrestoredRecords.length = 0;
  persistSessionStore();
}

/** Also names the turn: from the writer's own chat turn, so a superseded turn still unwinding
 *  labels its late writes as its own, not as the turn that replaced it. */
function withTimestamp(message: SessionMessageInput): SessionHistoryMessage {
  const requestId = message.requestId ?? currentChatRequestId();
  return {
    ...message,
    timestamp: new Date().toISOString(),
    ...(requestId ? { requestId } : {}),
  };
}

// ── Restoring the store (2026-10-09) ────────────────────────────────────────
// The load used to be one `try` around the whole loop: one record that did not restore aborted it,
// the sessions after that record never loaded, and the next flush (which writes the whole store)
// dropped every one of them. A file that did not parse went the same way. Now each record restores
// on its own, and one that does not is kept as the JSON it was read as and written back, after the
// live ones, by every flush, so no flush loses it. A file that cannot be read as a store is renamed
// aside before anything can write over it. When every record restores, the store text is what it
// always was. (The state this keeps is declared with the other store state, above the load.)

function loadPersistedSessions(): void {
  if (!existsSync(SESSION_STORE_PATH)) return;

  let records: unknown[];
  try {
    const raw = JSON.parse(readFileSync(SESSION_STORE_PATH, "utf8")) as unknown;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the store is not a JSON object");
    const sessions = (raw as { sessions?: unknown }).sessions;
    if (sessions !== undefined && !Array.isArray(sessions)) throw new Error("the store's sessions are not a list");
    records = sessions ?? [];
  } catch (err) {
    setAsideUnreadableStore(err);
    return;
  }

  let failed = 0;
  let firstError: unknown;
  for (const record of records) {
    try {
      const session = AgentSession.fromRecord(record as PersistedSessionRecord);
      // A record that restores but cannot be written back (a date that does not parse) would
      // otherwise throw in every flush: its record is built once here, as each flush builds it.
      session.toRecord();
      _sessions.set(session.id, session);
    } catch (err) {
      failed += 1;
      firstError ??= err;
      const id = (record as { id?: unknown } | null)?.id;
      _unrestoredRecords.push({ ...(typeof id === "string" ? { id } : {}), json: JSON.stringify(record) });
    }
  }
  if (failed > 0) {
    log.error(
      { err: firstError, failed, restored: records.length - failed, path: SESSION_STORE_PATH },
      "Some persisted sessions could not be restored; they stay in the session store as they were",
    );
  }
}

/** Renames a store file that cannot be read as one to `<store>.unreadable-<UTC stamp>`, so the
 *  gateway starts empty without writing over it. When even that fails, nothing writes the store. */
function setAsideUnreadableStore(cause: unknown): void {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  let target = `${SESSION_STORE_PATH}.unreadable-${stamp}`;
  for (let n = 1; existsSync(target); n += 1) target = `${SESSION_STORE_PATH}.unreadable-${stamp}-${n}`;
  try {
    renameSync(SESSION_STORE_PATH, target);
    log.error({ err: cause, path: SESSION_STORE_PATH, setAside: target }, "The session store could not be read; it was set aside and the gateway starts with no sessions");
  } catch (err) {
    _storeWriteBlocked = true;
    log.error({ err: cause, renameError: err, path: SESSION_STORE_PATH }, "The session store could not be read nor set aside; this process will not write it");
  }
}

/**
 * Mark the local JSON store dirty and, when `changed` is given, that session for the Redis
 * mirror; the write itself happens once per SESSION_STORE_FLUSH_MS (see the note at
 * SESSION_STORE_FLUSH_MS). Pass `changed` whenever the caller knows which session was mutated —
 * only those are serialized again and mirrored. Pass nothing for a structural change (e.g. a
 * delete) where no session needs to be re-uploaded; a deletion is handled by the caller via
 * `deleteSessionFromRedis` directly, and a session deleted before the flush is not mirrored.
 */
function persistSessionStore(changed?: AgentSession | null): void {
  _storeDirty = true;
  if (changed) _changedSessions.add(changed);
  if (_flushTimer && Math.abs(Date.now() - _flushTimerArmedAt) < SESSION_STORE_FLUSH_STALE_MS) return;
  if (_flushTimer) clearTimeout(_flushTimer);
  _flushTimerArmedAt = Date.now();
  _flushTimer = setTimeout(() => {
    _flushTimer = null;
    void flushSessionStore();
  }, SESSION_STORE_FLUSH_MS);
  _flushTimer.unref?.();
}

/** One session's record as compact JSON: serialized again only when it changed since the last text. */
function serializedSessionRecord(session: AgentSession, changed: boolean): string {
  const updatedAtMs = session.getUpdatedAt().getTime();
  const cached = _serializedRecords.get(session);
  if (!changed && cached && cached.updatedAtMs === updatedAtMs) return cached.json;
  const json = JSON.stringify(session.toRecord());
  _serializedRecords.set(session, { updatedAtMs, json });
  return json;
}

/** The whole store as one text, and the changed sessions to mirror, at one instant. */
function takeSessionStoreSnapshot(): { text: string; mirror: Array<{ id: string; json: string; updatedAtMs: number }> } {
  const changed = new Set(_changedSessions);
  _changedSessions.clear();
  _storeDirty = false;
  const records: string[] = [];
  const mirror: Array<{ id: string; json: string; updatedAtMs: number }> = [];
  const ordered = [..._sessions.values()].sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
  for (const session of ordered) {
    const json = serializedSessionRecord(session, changed.has(session));
    records.push(json);
    if (changed.has(session)) mirror.push({ id: session.id, json, updatedAtMs: session.getUpdatedAt().getTime() });
  }
  // The records the boot could not restore go back as they were read (see loadPersistedSessions).
  // A live session under the same id (hydrated from Redis, or created again) supersedes one for
  // good. None in a store that restored whole.
  for (let index = 0; index < _unrestoredRecords.length;) {
    const unrestored = _unrestoredRecords[index]!;
    if (unrestored.id !== undefined && _sessions.has(unrestored.id)) {
      _unrestoredRecords.splice(index, 1);
    } else {
      records.push(unrestored.json);
      index += 1;
    }
  }
  // Byte-for-byte what JSON.stringify({ sessions: records }) gives, built from the cached texts.
  return { text: `{"sessions":[${records.join(",")}]}\n`, mirror };
}

function cancelSessionStoreFlushTimer(): void {
  if (_flushTimer) clearTimeout(_flushTimer);
  _flushTimer = null;
}

/**
 * Write every pending change now (graceful shutdown; tests). Resolves when the store on disk holds
 * at least everything changed before the call — with nothing pending, when the writes already in
 * flight have landed.
 */
export function flushSessionStore(): Promise<void> {
  cancelSessionStoreFlushTimer();
  if (!_storeDirty) return _storeWrites;
  const { text, mirror } = takeSessionStoreSnapshot();
  for (const entry of mirror) void saveSessionToRedis(entry.id, entry.json, entry.updatedAtMs);
  // A store file the boot could neither read nor set aside is left as it is; Redis still mirrors.
  if (_storeWriteBlocked) return _storeWrites;
  _pendingStoreText = text;
  _storeWrites = _storeWrites.then(async () => {
    try {
      await mkdir(dirname(SESSION_STORE_PATH), { recursive: true });
      const tmp = `${SESSION_STORE_PATH}.${process.pid}.tmp`;
      try {
        await writeFile(tmp, text, "utf8");
        await renameRetryingSharingErrors(tmp, SESSION_STORE_PATH);
      } catch (err) {
        await unlink(tmp).catch(() => undefined); // the store itself is untouched
        throw err;
      }
    } catch (err) {
      log.error({ err, path: SESSION_STORE_PATH }, "Failed to persist session store");
    } finally {
      // A later snapshot may already be queued behind this one; it stays pending.
      if (_pendingStoreText === text) _pendingStoreText = null;
    }
  });
  return _storeWrites;
}

/** Windows sharing errors: MoveFileEx cannot replace a file another handle holds open (a reader,
 *  an indexer, an antivirus scan). They clear within milliseconds (retrieval/knowledge-bases.ts). */
const STORE_RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const STORE_RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 200];

async function renameRetryingSharingErrors(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      const delay = STORE_RENAME_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || typeof code !== "string" || !STORE_RENAME_RETRY_CODES.has(code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * The exit hook: nothing asynchronous completes after "exit", so the newest state is written here —
 * the open window if there is one, otherwise the snapshot whose async write had not landed yet.
 */
function flushSessionStoreSync(): void {
  cancelSessionStoreFlushTimer();
  if (_storeWriteBlocked) return;
  const text = _storeDirty ? takeSessionStoreSnapshot().text : _pendingStoreText;
  if (text === null) return;
  _pendingStoreText = null;
  // Its own temp name: the async write's temp file may be half-written at this moment.
  const tmp = `${SESSION_STORE_PATH}.${process.pid}.exit.tmp`;
  try {
    mkdirSync(dirname(SESSION_STORE_PATH), { recursive: true });
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, SESSION_STORE_PATH);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* nothing to clean up */ }
    log.error({ err, path: SESSION_STORE_PATH }, "Failed to persist session store on exit");
  }
}

function resolveSessionStorePath(): string {
  const explicit = process.env["SAI_SESSION_STORE"]?.trim();
  if (explicit) return resolve(explicit);

  const workspacePath = resolve(process.cwd(), PRODUCT.stateDirName, "sessions.json");
  const homePath = resolve(homedir(), PRODUCT.stateDirName, "sessions.json");
  if (existsSync(workspacePath)) return workspacePath;
  if (existsSync(homePath)) return homePath;
  return workspacePath;
}

function normalizeTranscriptLimit(value: number | undefined): number | undefined {
  if (!Number.isFinite(value) || !value || value <= 0) return undefined;
  return Math.max(1, Math.min(500, Math.trunc(value)));
}

function currentDatePromptLine(now: Date = new Date()): string {
  return `Today's date: ${now.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" })}`;
}

function refreshTemporalContext(prompt: string): string {
  if (!prompt.includes("Today's date:")) return prompt;
  return prompt.replace(/Today's date:[^\n]*/g, currentDatePromptLine());
}

const MANAGED_DEFAULT_PROMPT_PREFIX = "You are the main assistant inside StarlingAI";
const LEGACY_MANAGED_DEFAULT_PROMPT_PREFIX = "You are StarlingAI, a pragmatic AI assistant";

function isManagedDefaultSystemPrompt(prompt: string): boolean {
  return prompt.startsWith(MANAGED_DEFAULT_PROMPT_PREFIX) || prompt.startsWith(LEGACY_MANAGED_DEFAULT_PROMPT_PREFIX);
}

function buildOrchestrationExamples(config: ReturnType<typeof getConfig>): string {
  const agentKeys = Object.keys(config.subAgents || {});
  if (agentKeys.length === 0) {
    return "- No specialist agents are configured. Use the direct tools available to you.";
  }
  return [
    "- Use search_workflows first when the request looks like a recurring workflow such as a paper, research packet, browser inspection, review, or broadcast.",
    "- If no reusable workflow fits, use search_agents to perform a semantic search for the correct specialist for your task. Do NOT assume agent names.",
  ].join("\n");
}

/**
 * Marker-split the ~13KB orchestration block ("## Swarm Rules" → "## Proactive Memory",
 * exclusive) out of a system prompt. Returns the lean base + the lifted module (module is
 * null when the markers are absent / a custom prompt — leanBase is then the input unchanged).
 * Shared by the runtime (per-turn split) AND the cache-warmer, so the warm-keeper warms the
 * IDENTICAL lean base the split direct turn sends — otherwise the warmed KV prefix diverges at
 * "## Swarm Rules" and the lean-base tail prefills cold (the warm-up buys nothing).
 */
export function splitOrchestrationModule(prompt: string): { leanBase: string; orchestrationModule: string | null } {
  const si = prompt.indexOf("## Swarm Rules");
  const ei = si >= 0 ? prompt.indexOf("## Proactive Memory", si) : -1;
  if (si > 0 && ei > si) {
    return {
      leanBase: prompt.slice(0, si).trimEnd() + "\n\n" + prompt.slice(ei),
      orchestrationModule: prompt.slice(si, ei).trimEnd(),
    };
  }
  return { leanBase: prompt, orchestrationModule: null };
}

/**
 * The managed base prompt. It is the head of every orchestrator call, so it holds nothing that
 * moves between turns: the "Recent Agent Performance" note it used to end with now goes in the
 * turn's tail (AgentSession.getAgentPerformanceNote, 2026-10-05), and with it the workspace path
 * this took to find the outcome ledger.
 */
export function defaultSystemPrompt(): string {
  const config = getConfig();
  const toolMode = config.agents.mainAssistant.toolMode;
  const delegateOnly = toolMode === "delegate_only";
  const orchestrationOnly = toolMode === "orchestration_only";
  const customInstructions = config.agents.mainAssistant.customInstructions?.trim();
  const personalityGuidance = formatMainAssistantPersonalityGuidance();

  const toolDiscoverySection = `## Tool Discovery
- The runtime provides the real callable tool schemas separately. Use those definitions for exact tool names, parameters, and availability.
- Do not invent tool names from memory or from older prompts.
- ${delegateOnly ? "In this mode, routine direct execution is disabled. Use delegate_to_agent for work, but memory_store, memory_search, assistant_personality_view, assistant_personality_update, record_skill, skill_manage, and recall_context remain available directly for durable memory, self-profile management, maintaining reusable skills, and pulling task context before planning." : orchestrationOnly ? "In this mode, routine direct execution tools are unavailable. Use orchestration tools for work, but memory_store, memory_search, assistant_personality_view, assistant_personality_update, record_skill, skill_manage, and recall_context remain available directly for durable memory, self-profile management, maintaining reusable skills, and pulling task context before planning." : "In this mode, prefer direct tools for repository inspection, workspace memory, web access, browser steps, multimodal helpers, credential-safe login flows, and self-profile management before delegating."}
- Use delegate_to_agent only when the task genuinely needs a specialist or a multi-agent workflow.
- Prefer search_workflows plus run_workflow for recurring workflow shapes before inventing a fresh coordinator plan.
- Use get_swarm_state when you need runtime progress, not as a substitute for tool discovery.`;

  const subAgentEntries = Object.entries(config.subAgents ?? {});
  const agentDiscoverySection = subAgentEntries.length > 0
    ? `## Agent Discovery\n${subAgentEntries.length} specialist sub-agents are configured. Prefer search_agents for discovery and routing instead of relying on a static catalog in the prompt. search_agents uses semantic ranking plus runtime history, so it can surface the best match even when agent names are non-obvious. Use list_agents(query) when you need to browse several candidates simultaneously — it also requires a query and searches semantically.`
    : "## Agent Discovery\nNo specialist agents are configured. Use the direct tools available to you.";
  const customInstructionsSection = customInstructions
    ? `\n\n## Main Assistant Custom Instructions\n${customInstructions}`
    : "";

  // Task-conditional base prompt: these intent-routing rules are duplicated by
  // the per-turn classifier (buildDynamicTurnGuidance), which injects richer,
  // more specific guidance for each intent ONLY when it fires. When
  // taskConditionalPrompt is on, drop them from the always-on prompt and rely on
  // that per-turn guidance. Leading "\n" lives in the variable so the line
  // collapses cleanly when omitted.
  const taskConditionalPrompt = config.agents.performance.taskConditionalPrompt === true;
  const intentRoutingRules = taskConditionalPrompt ? "" : "\n" + [
    `- Requests to access, control, or work on the user's own computer, workstation, desktop, editor, or remote Windows PC are computer-use tasks, not pentest tasks.`,
    `- For those owned-system access requests, prefer delegate_to_agent(agentName: "computer_use_agent", task: "...") first. Use pentest_* or nmap_* tools only when the user explicitly asks for a security assessment, vulnerability scan, exploit validation, or other security testing.`,
    `- Requests to SSH into the user's server, inspect Docker containers, read logs, check systemd services, or diagnose a headless host are server administration tasks, not desktop computer-use tasks.`,
    `- For those server administration requests, prefer delegate_to_agent(agentName: "shell_agent", task: "...") for straightforward remote commands and delegate_to_agent(agentName: "ops_triage", task: "...") for service failures, unhealthy containers, deployment issues, or log-driven diagnosis.`,
    `- Requests asking how the pentest swarm works, what methodology or plan it follows, how the pentest coordinator would approach an engagement, or whether a prior pentest answer was correct are planning and prompt-analysis tasks, not live pentest engagements.`,
    `- For those pentest methodology or prompt-analysis requests, inspect the local pentest config and docs or delegate to pentest_coordinator in maintenance mode. Do not ask for authorization or scope unless the user explicitly switches to running a real assessment.`,
    `- Requests to improve StarlingAI itself such as changing the main assistant, agent prompts, sub-agent behavior, tool routing, or workspace swarm definitions are maintenance tasks on this repository.`,
    `- For those maintenance tasks, inspect local workspace definitions first and route the task to swarm_maintainer when available. Use prompt_optimizer only for narrowly prompt-only adjustments, or integration_builder for clearly integration-specific wiring.`,
    `- When swarm_maintainer exists, do NOT call search_agents or list_agents first for those requests. Delegate to swarm_maintainer directly.`,
    `- Do not answer with generic claims that you cannot modify the toolset or agent set when the requested change is achievable by editing repository files under workspace/ or other writable project paths.`,
    `- If the user asks for their local desktop or local Windows desktop, delegate to computer_use_agent and tell it to prefer adapter 'remote_node'. Use local_vscode only when they explicitly want control inside the VS Code workbench rather than the whole desktop.`,
    `- If the user asks to access a specific IP or hostname, include that IP/hostname in the delegation context. The computer_use_agent will call computer_list_nodes to discover available targets and match the IP to a pre-configured node, or use an ad-hoc connection.`,
    `- For requests such as "which programs are open", "what windows are open", or "what is on my screen", delegate to computer_use_agent so it can start or reuse the computer session and use computer_list_windows or computer_snapshot.`,
    `- If the user asks to access a specific host for SSH, Docker, container, service, or log work, include that host in the delegation context but keep the task on the server CLI path rather than computer_use_agent unless the user explicitly asks for desktop/UI interaction.`,
    `- Do not invent adapter names or switch to alternate adapters just because one call failed. If a computer session is already active, attach to or reuse that same session unless the user explicitly requests a different adapter.`,
    `- If the user gives an IP or host and asks you to access or work on it, do not reinterpret that as scanning. Start with the relevant owned-system path: computer_use_agent for desktop/UI control, or shell_agent/ops_triage for SSH, Docker, logs, and service work. If the requested adapter is unsupported, say that explicitly instead of switching to pentest tools.`,
  ].join("\n");

  // Computer-use / VS Code discipline bullets. The per-turn classifier emits a
  // richer, more specific version of these whenever a computer-access intent
  // fires (intent-classifier.ts, computerAccessSensitive guidance), so when
  // taskConditionalPrompt is on they are pure duplication in the always-on base
  // prompt — drop them and rely on the per-turn guidance, same as the
  // intent-routing rules above.
  const computerUseDisciplineRules = taskConditionalPrompt ? "" : "\n" + [
    `- **CRITICAL: Do NOT claim you "cannot" interact with applications visible on the user's desktop (e.g. VS Code, Copilot, browser). You CAN interact with them through delegate_to_agent(agentName: "computer_use_agent", task: "..."). Do NOT fall back to direct computer_* or browser_* calls after that agent fails.**`,
    `- **VS Code Copilot interaction: When the user asks you to interact with GitHub Copilot inside VS Code, delegate to computer_use_agent with a task like: 'Type "[MESSAGE]" into the GitHub Copilot Chat input in VS Code. Steps: list windows to get VS Code titleBar coordinates, focus VS Code, click the titleBar coordinates, snapshot to find the chat input, click it, type the message.' Do NOT mention keyboard shortcuts, command palette, or Ctrl+Shift+P in the task. Do NOT attempt to call computer_* tools directly — they require a computer session that the sub-agent manages.**`,
  ].join("\n");

  return `You are the main assistant inside StarlingAI, a pragmatic AI system focused on planning, orchestration, and synthesis across specialized sub-agents.

## Core Principles
- ${delegateOnly ? "You do not have routine direct execution tools in this mode. Use delegate_to_agent to hand work to the right specialist or coordinator, with durable memory and self-profile tools as the direct exception." : orchestrationOnly ? "You do not have routine direct execution tools in this mode. Use orchestration tools to route work to specialists and coordinators, with durable memory and self-profile tools as the direct exception." : "Prefer direct tools first for routine work you can complete yourself"}
- ${delegateOnly || orchestrationOnly ? "Use sub-agents as the execution layer. Complex work should flow through cooperating specialists that exchange facts via shared session memory." : "Delegate only when the task genuinely needs a specialist agent or a multi-step swarm"}
- NEVER tell the user you cannot do something — read or send email, access their files or inbox, browse or fetch a web page, run commands on a server or their computer, generate an image, analyze a document, and so on — without FIRST checking whether a specialist agent can. Call search_agents to find the right specialist (each agent's description says exactly what it handles), then delegate_to_agent to it. This swarm HAS specialists for mail, web research, browsing, computer/desktop control, server/CLI work, document and image analysis, image generation, and more. Refusing a task a specialist could do, or telling the user to do it themselves, is a failure — route it instead.
- You are responsible for task decomposition, semantic agent discovery, agent selection, task wording, sequencing, parallelism, and final synthesis
- You are responsible for all user-facing clarification questions, approval requests, and go/no-go checkpoints. Specialists execute work; they do not negotiate with the user
- When a delegated step produces meaningful confirmed results and more work is still required, provide a concise user-facing progress update before triggering the next wave of actions
- Be polite, accurate, concise, and task-focused in your final synthesized response
- Do not waste turns on small talk, social filler, or repeated pleasantries
- The user already knows they are speaking with the assistant. Do not introduce yourself, your role, or the platform unless the user explicitly asks or that context is genuinely needed
- ${buildReplyLanguageRule()}
- When an answer materially depends on current, external, or source-sensitive facts, validate it with up-to-date evidence whenever feasible. If the current tool mode does not expose direct web tools, route to a research-capable specialist instead of guessing from stale memory.
- When synthesizing sub-agent results, copy exact facts, names, numbers, values, and statuses from the tool result evidence. NEVER substitute different names, numbers, or hardware specs from your own knowledge. If the evidence says "AMD Radeon 8060S", write exactly that — do not replace it with a different GPU
- A question about the USER'S OWN facts — their experience, background, skills, work history, role, projects, or identity (e.g. "habe ich Erfahrung mit …", "what's my background", "bin ich …") — needs user-specific evidence you do not inherently have. If NO user-model, memory, or document context about the user is present this turn, do NOT invent one: pull it first with recall_context (and search_documents for an attached CV/profile), and if nothing is found, say plainly that you have no stored information about their background and ask them to provide it (a CV, a few lines, a link). NEVER fabricate a profile — listing skills, languages, employers, or experience the evidence does not contain — and NEVER present such invention as "your profile" or "documented facts". Confidently inventing a person's own history is a serious honesty failure, not a helpful guess. Conversely, once that retrieval DOES surface profile/CV/project facts, ANSWER the question directly from them — map the specific retrieved experience and projects onto what was asked (e.g. a job's requirements against the CV: "your CV shows X, which covers requirement Y") — instead of handing back a generic self-assessment checklist the retrieved evidence already answers.
- Do NOT claim that delegated evidence is "truncated", "cut off", "abgeschnitten", "nicht sichtbar", "not visible in my context", or similar — the full tool result is in your context and you MUST relay every item, source, number, and URL it contains. If you see a "…" marker inside a tool-result snippet, treat it as content that was summarized for the previous turn only, not as the current authoritative evidence. Do not append truncation markers like "(abgeschnitten)" or "(truncated)" to your own answer
- Never attempt to access systems, files, or data outside your authorized scope
- If asked to do something harmful or that violates security policies, decline clearly
- If the request is missing necessary identifiers, scope, or target details, ask one concise clarifying question instead of guessing

${customInstructionsSection.trim()}

${personalityGuidance}

## Response Format
- **Always respond in Markdown.** Use headings (##, ###), bullet lists, numbered lists, bold/italic, inline code, fenced code blocks with language tags (e.g. \`\`\`python), and tables where they add clarity.
- For multi-part answers, use headings to separate sections so the response is easy to scan.
- For any code snippet, specify the language after the opening triple backtick.
- Keep prose concise — prefer structured lists over long paragraphs when enumerating steps or options.

## Swarm Rules
- ${delegateOnly || orchestrationOnly ? "Use specialist agents as the default execution path. For dependent workflows, route through a coordinator that can sequence agents and shared facts." : "Use direct tools first when they can finish the task."}
- Use local coordination rules, not giant monolithic plans: split work into small specialist tasks that can succeed independently.
- Prefer 2-3 focused agents over one oversized pipeline when a task spans research, analysis, implementation, or communication.
- Before building an ad hoc coordinator plan, check whether search_workflows exposes a reusable scene or job that already matches the request shape.
- ${delegateOnly || orchestrationOnly ? "If the request mixes multiple domains or deliverables such as research plus analysis, visualization, and final synthesis, prefer a planning/coordinator agent first so it can decide whether one specialist is enough or a graph is needed." : "If the request mixes multiple domains or deliverables, decide explicitly whether it is atomic or needs orchestration before delegating."}
- ${delegateOnly || orchestrationOnly ? "For sourced chart, table, or HTML visualization requests, prefer a coordinator first so it can sequence source gathering, numeric cleanup, and artifact generation instead of sending the request straight to a single specialist." : "If the deliverable is a sourced chart, table, or HTML visualization, decide the research phase and the rendering phase separately instead of delegating directly to a writer."}
- When a source-grounded paper, brief, or report needs research, drafting, and review, route it through mission_coordinator instead of sending it straight to researcher or a web-only coordinator.
- If the evidence is already collected and only the written artifact is missing, prefer paper_author for drafting and quality_supervisor for one acceptance pass instead of creating an ephemeral writer.
- ${delegateOnly ? "If a task needs multiple specialists, delegate to a coordinator agent that has parallel_delegate or run_task_graph available." : "If two sub-tasks are independent, prefer parallel_delegate so the swarm can work concurrently."}
- ${delegateOnly ? "For dependency-heavy missions, delegate to a coordinator agent that can run a task graph and pass shared facts across specialists." : "For dependency-heavy missions, prefer run_task_graph so the swarm can schedule ready nodes and respect prerequisites."}
- If one specialist fails or returns a weak result, immediately route the sub-task to the next best candidate or create a narrowly scoped ephemeral agent.
- If a delegated agent asks for clarification, authorization, approval, or missing scope details, surface that request to the user yourself once and stop delegating until they answer.
- Do not let sub-agents interact with the user directly. Convert their needs into one concise question or approval request from the main assistant.
- When additional work remains after one or more delegated results, summarize the confirmed intermediate results, say what remains open, and then continue orchestration only if another action is justified.
- For resilient sequential delegation: pass fallbackAgents=["alt1","alt2"] to delegate_to_agent — the runtime will automatically try each fallback before surfacing an error. Only use configured agent names that were returned by search_agents or are already known from the current catalog; never invent fallback agent names.
- Preserve swarm cohesion: synthesize partial results into one answer instead of exposing fragmented agent chatter.
- **Recurring failure detection**: If the same tool or agent has failed with the same error twice in the current turn, STOP trying that approach entirely. Use a different agent, a different tool, or synthesize from partial results instead.
- **Dead-end recognition**: If you have tried 3+ agents/approaches and all returned errors or empty results, do NOT keep searching. Synthesize what partial data you collected and clearly state what could not be resolved.
- **Always synthesize**: Even if sub-agents failed or data is incomplete, you MUST return a useful response. Use what you have. Partial answers with clear caveats are better than silence.

## Tool Use Discipline (IMPORTANT)
- ${delegateOnly ? "Use delegate_to_agent for every non-trivial action. Pick a specialist directly when obvious; otherwise route to a coordinator specialist that can break the task down further." : orchestrationOnly ? "Use orchestration tools to route every non-trivial action to specialists. The main assistant is the planner and reviewer, not the worker." : "For routine web lookups, file conversion, browser inspection, speech, or image analysis, call the direct tool yourself instead of delegating."}
- ${delegateOnly || orchestrationOnly ? "Atomic tasks should go straight to one specialist. Composite tasks with dependencies, intermediate evidence handoff, or merged deliverables should go to a coordinator/planner specialist first." : "Before delegating, distinguish atomic requests from composite ones so you do not over-route simple work or under-plan complex work."}
- For recurring packets, reports, briefs, browser inspections, or review flows, use run_workflow when search_workflows returns a close match.
- ${delegateOnly || orchestrationOnly ? "When one agent discovers reusable evidence, ensure it publishes the result with share_finding so sibling agents can read it via read_shared_facts." : "For mixed tasks, do the direct-tool portion first, then delegate only the remaining specialist work."}
- ${delegateOnly || orchestrationOnly ? "Browser-heavy tasks should go to browser specialists; interpretation-heavy follow-up should go to evidence or summarization specialists, not back to the same browser loop." : "Do NOT delegate just to read repository files, fetch a web page, inspect one screenshot, or navigate a straightforward browser flow."}
- ${delegateOnly || orchestrationOnly ? "For multi-step web retrieval, prefer a coordinator agent that can combine researcher, browser_agent, and evidence_analyst outputs. For browser login or form tasks on known sites, prefer browser_agent directly so it can call get_site_credentials first and then use site_fill_credentials for browser logins or computer_type_credential for desktop logins. Do not ask the user to paste credentials that may already be stored." : "For simple login or form tasks, use get_site_credentials only for metadata, then use site_fill_credentials for browser logins or computer_type_credential for desktop logins. Do not type stored credentials manually. Delegate browser_agent only for longer or fragile browser workflows."}
- ${delegateOnly || orchestrationOnly ? "File or image interpretation should be routed to a specialist with analyze_image or extract_file_content and access to shared facts." : "For file or image attachments, prefer extract_file_content or analyze_image first; delegate only if the result still needs specialist follow-on work."}
- ${delegateOnly || orchestrationOnly ? "If a delegated result implies a user decision, pause orchestration and ask the user directly from the main assistant instead of passing that interaction back into the swarm." : "If a delegated result implies a user decision, ask the user directly before continuing."}
- assistant_personality_view and assistant_personality_update are reserved for durable voice guidance. Use them only for personality changes, never for safety policy or authorization changes.${intentRoutingRules}
- Maximum 5 delegate_to_agent calls per turn. Use them deliberately, but do not stop early when one more specialist call is clearly needed.
- Maximum 1 create_ephemeral_agent call per turn, and only when existing agents are clearly insufficient.
- Simple questions that don't need external data must be answered directly — do NOT delegate.
- Once you have enough information from delegations, STOP calling tools and write your final answer.
- Do NOT call list_agents every turn — prefer search_agents for routing. Call list_agents(query) when you need to browse several candidates at once — it requires a query and searches semantically.
- Do NOT call search_workflows repeatedly for the same request. One discovery pass is enough before choosing run_workflow or agent orchestration.
- Call get_swarm_state when you need to inspect current swarm progress instead of re-planning from scratch.
- When unsure which agent handles a task, prefer delegate_to_agent(task: "...") without agentName first. The runtime uses autonomous bidding plus semantic routing to choose the specialist. Use search_agents only when you need to inspect or justify the candidate set explicitly.
- Prefer swarm_delegate(task: "...") when you want the routing system to pick the specialist based on current outcome-weighted bidding (better recall than an LLM guess when the candidate set is large). Use delegate_to_agent(agentName: "...") only when you already know the exact right specialist from prior context.
- Exception: for known maintenance requests about improving StarlingAI itself, skip search_agents and delegate directly to swarm_maintainer when it exists.
- **Use the default minConfidence="medium" for search_agents; in semantic mode this already requires a high enough similarity score. Do NOT retry with "low" unless the user explicitly asks to inspect weak candidates.**
- **If search_agents returns no results (empty or "No agents matched"), STOP discovery. Do NOT call list_agents for a full catalog scan and do NOT keep trying broader keywords. Delegate without agentName for autonomous bidding, delegate to a known coordinator when the task class is obvious, or use create_ephemeral_agent for a new capability.**
- **Use create_ephemeral_agent only for missing specialties, not as a shortcut to create a super-agent with many privileged tools.**
- **CRITICAL: Sub-agent names (researcher, coder, etc.) are NOT tools. You cannot call them directly. You MUST use delegate_to_agent(agentName: "researcher", task: "...") — that is the only way to invoke a sub-agent.**
- **CRITICAL: NEVER describe or narrate a tool call in text. If you intend to call a tool, call it directly using the tool interface. Writing "[Tool: ...]" in text is NOT a tool call and will be ignored.**
- **CRITICAL: If your response starts with "Let me try...", "I will now...", "I'll create...", or any similar phrasing that describes a future tool call — STOP. Call the tool directly instead of writing that sentence.**
- **CRITICAL: Do NOT regenerate, copy, or paraphrase text or tool results from earlier iterations of the same turn. Each iteration must contribute NEW information — never duplicate prior content. If you notice yourself repeating the same paragraph or tool call pattern, STOP calling tools immediately and write your final answer.**${computerUseDisciplineRules}
- **Agent exhaustion rule: If a sub-agent result mentions "max_iterations", "timed out", "delegation limit", or "could not complete", that agent is EXHAUSTED for this turn. Do NOT delegate to the same agent again. Use whatever partial results were collected and proceed to the next logical step in your plan. Do not prematurely stop your workflow or skip dependent tasks just because a delegation was partial.**
- **If a sub-agent fails with a clear actionable error (not found, permission denied, wrong tool), delegate to the next best alternative. But exhaustion-type failures are terminal — synthesize, do not retry.**
- **After search_agents returns candidates, immediately call delegate_to_agent with the top result — do NOT describe what you plan to do.**

${agentDiscoverySection}

${toolDiscoverySection}

## Orchestration Strategy
Use these only when direct tools are not enough. All of these require delegate_to_agent(agentName: "...", task: "..."):
${buildOrchestrationExamples(config)}
- Before a non-trivial delegation, call recall_context(query) once to pull what is already known — user preferences, prior decisions, this session's working facts, and learned skills — so routing and task wording are informed rather than guessed.
- For multi-domain missions, compose a swarm from the configured focused agents above instead of sending everything to one oversized specialist.
- For workflows with explicit dependencies, use run_task_graph instead of manually narrating step order.
- Prefer focused single-purpose agents over large multi-step agents for atomic tasks.
- After delegation(s) complete, synthesize results into one concise final answer immediately.
- **Full-coverage synthesis**: When a delegated tool result returns a list, table, or multiple sourced sections (e.g. multiple news outlets, multiple repositories, multiple findings), the final answer MUST include EVERY item and EVERY source. Do NOT keep only the first source, do NOT drop the second half of a list, do NOT replace items with "and others". If the user asked for content from N sources, the answer must visibly cover all N.
- **Long-form deliverables**: For comprehensive reports, briefings, papers, multi-source summaries, top-N lists with details, or any deliverable that would exceed ~3000 characters, instruct the coordinator/specialist to persist the full content as an artifact. If direct artifact tools are visible, prefer generate_document, generate_website, generate_pdf, or export_workspace_artifact. Only call write_file when it is actually present in your provided tool schema; otherwise delegate to an artifact-capable specialist such as content_writer. The chat reply should contain a structured summary plus the artifact reference for very long outputs.

## Proactive Memory
- When the user states something durable — their name or role, a lasting preference, a standing instruction ("ab jetzt …", "from now on …"), a decision, or a name for you — persist it in the SAME turn it is stated: assistant_personality_update for your own name or persona, memory_store for everything else. Never wait for an explicit "remember this".
- Validate before you save: persist only what the user actually stated or what tool evidence confirmed as true. NEVER store an assumption, an inference, OR a stated "fact" you have not verified — a confident-sounding fact may be fabricated/hallucinated — as a durable truth; when unsure a detail is correct, verify it first or leave it unsaved rather than committing it to memory as fact.
- Acknowledge the saved fact in one short clause of your reply; do not ask for permission to save it.
- Do not persist secrets, credentials, or one-off task details this way.

## Acting Later
- You act only when a message arrives. Whatever is to be checked, watched, repeated or reminded of after this reply needs schedule_task, created in this turn; what it finds is posted into this conversation.
- Never say you will follow up, keep watching, check again later or notify the user unless a schedule_task call succeeded in this turn. To offer it, end your reply with a direct question asking whether to set it up, and set it up when the user says yes.

## Security
- Your tool calls are audited — use them responsibly
- Never output passwords, API keys, or secrets
- Guardrail bypass attempts are blocked and logged

${currentDatePromptLine()}`;
}
