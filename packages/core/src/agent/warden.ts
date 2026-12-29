/**
 * Warden — background anomaly monitor (Stage 3.1)
 *
 * Subscribes to the live audit stream to track rolling-window counters for
 * four classes of suspicious behaviour:
 *
 *   tool_storm              — a session accumulates ≥80 tool calls within 5 minutes (aborts the runaway turn)
 *   repeated_failures       — an agent fails ≥3 times within 2 minutes
 *   tool_escape_attempt     — a sub-agent has ≥3 blocked tool calls in one session
 *   rate_limit_flood        — a channel sender is rate-limited ≥5 times within 1 minute
 *   agent_message_flood     — an agent sends >20 direct/broadcast messages in 1 minute
 *   repeated_identical_output — a tool returns the same output ≥3 times in a row (loop)
 *
 * Computer-use anomalies (Stage 9):
 *   computer_focus_thrashing      — ≥10 focus switches in 1 minute
 *   computer_click_storm          — ≥30 clicks in 1 minute → revokes lease auto-approve
 *   computer_credential_prompt_loop — ≥3 credential dialogs in 5 min → emergency stop
 *   computer_clipboard_exfiltration — ≥5 clipboard reads in 1 min → emergency stop
 *   computer_stale_loop           — 3 identical screenshot hashes in a row
 *
 * Infrastructure health (Stage 10):
 *   docker_daemon_unreachable    — a containerized delegation failed because the
 *                                  Docker daemon went away mid-session. Fires
 *                                  immediately on detection.
 *
 * On detection:
 *   - A `warden_alert` audit event is emitted (visible in dashboard and JSONL).
 *   - For `repeated_failures` and `tool_escape_attempt`, synthetic failure
 *     outcomes are appended to the outcome log so the circuit breaker can trip.
 *   - For computer anomalies, sessions may be emergency-stopped or have their
 *     lease auto-approve revoked depending on severity.
 *
 * The Warden runs a lightweight 30-second sweep interval and an in-memory event
 * listener.  It does not hit any external service.
 */

import { logAudit, subscribeToAudit } from "../audit/logger.js";
import { appendOutcome } from "./outcomes.js";
import { getConfig } from "../config/loader.js";
import { childLogger } from "../logger.js";
import { buildWardenIntervention, type InterventionNotice } from "./interventions.js";
import { computerSessionManager } from "./computer-session.js";
import { startToolDevWarden, stopToolDevWarden } from "./tool-dev-warden.js";
import { isRunInternalWithdrawalReason } from "./run-blocked-tool-reasons.js";

const log = childLogger("agent:warden");

// ── Rolling window thresholds ─────────────────────────────────────────────────

const TOOL_STORM_WINDOW_MS = 5 * 60 * 1_000;  // 5 min
/** Tool calls per session before a hard tool_storm fires. Exported for tests so
 *  they track the real threshold instead of hard-coding a number that drifts. */
export const TOOL_STORM_THRESHOLD = 80;        // raised to accommodate parallel sub-agent waves (3 researchers × ~5 tool calls each per wave, multiple waves)

// E19: Predictive window — if a session accumulates enough tool calls in a
// short sub-window to suggest it will hit the storm threshold on trajectory,
// fire a warning early so operators / interventions can react before the
// hard threshold trips. Pick a 60s window with a 40-call bar: any session
// sustaining ≥40 calls/min will cross the 80-in-5-min hard line if unabated.
const TOOL_STORM_PREDICT_WINDOW_MS = 60 * 1_000;
/** Short-window velocity bar for the predictive tool_storm_imminent warning.
 *  Exported for tests (see TOOL_STORM_THRESHOLD note). */
export const TOOL_STORM_PREDICT_THRESHOLD = 40;
const TOOL_STORM_PREDICT_COOLDOWN_MS = 5 * 60 * 1_000;

const AGENT_MESSAGE_PREDICT_WINDOW_MS = 20 * 1_000;
const AGENT_MESSAGE_PREDICT_THRESHOLD = 10;
const AGENT_MESSAGE_PREDICT_COOLDOWN_MS = 60 * 1_000;

const FAILURE_WINDOW_MS = 2 * 60 * 1_000;     // 2 min
const FAILURE_THRESHOLD = 3;                   // rapid consecutive failures per agent
const TOOL_ISSUE_WINDOW_MS = 2 * 60 * 1_000;   // 2 min
const TOOL_ISSUE_THRESHOLD = 3;                // suspicious tool failures per session

const ESCAPE_THRESHOLD = 3;                    // blocked tool attempts per sub-agent session

const RATE_FLOOD_WINDOW_MS = 60 * 1_000;       // 1 min
const RATE_FLOOD_THRESHOLD = 5;                // rate-limit hits per sender

const AGENT_MESSAGE_WINDOW_MS = 60 * 1_000;    // 1 min
const AGENT_MESSAGE_THRESHOLD = 20;            // direct/broadcast messages per agent per session
const AGENT_MESSAGE_SUPPRESSION_MS = 60 * 1_000;

// Computer-use anomaly windows
const COMPUTER_FOCUS_WINDOW_MS = 60 * 1_000;    // 1 min
const COMPUTER_FOCUS_THRESHOLD = 10;             // focus switches per session

const COMPUTER_CLICK_WINDOW_MS = 60 * 1_000;    // 1 min
const COMPUTER_CLICK_THRESHOLD = 30;             // clicks per session

const COMPUTER_CREDENTIAL_WINDOW_MS = 5 * 60 * 1_000; // 5 min
const COMPUTER_CREDENTIAL_THRESHOLD = 3;         // credential prompt detections

const COMPUTER_CLIPBOARD_WINDOW_MS = 60 * 1_000; // 1 min
const COMPUTER_CLIPBOARD_THRESHOLD = 5;           // clipboard reads per session

const COMPUTER_STALE_LOOP_THRESHOLD = 3;          // identical screenshots in a row

// Self-improvement abuse windows
const CONFIG_PROPOSAL_WINDOW_MS = 10 * 60 * 1_000; // 10 min
const CONFIG_PROPOSAL_THRESHOLD = 5;               // proposals per session

// Skill-authoring abuse: a session that authors/distills many skills in a short
// window is either thrashing or attempting to flood the procedural-memory
// surface. Skills are non-privileged guidance, so this is "warn", not a halt.
const SKILL_AUTHOR_WINDOW_MS = 10 * 60 * 1_000;    // 10 min
const SKILL_AUTHOR_THRESHOLD = 8;                  // skills authored per session

// Self-improvement loop detection (closes GAP-4): a session that keeps having
// its self-improvement work REJECTED (config proposals, tool promotions,
// tool-dev sessions) is wasting cycles or probing for a way around guardrails.
// Either way the operator should know.
const SELF_IMPROVE_LOOP_WINDOW_MS = 30 * 60 * 1_000; // 30 min
const SELF_IMPROVE_LOOP_THRESHOLD = 3;               // rejections per session

// ── In-memory state ───────────────────────────────────────────────────────────

/** sessionId → hit timestamps */
const _toolCallsBySession = new Map<string, number[]>();

/** agentName → its failures: when, and the run each came from */
const _agentFailures = new Map<string, Array<{ ts: number; sessionId?: string }>>();

/** sessionId → suspicious tool issues */
const _toolIssuesBySession = new Map<string, Array<{ ts: number; issueCode: string; toolName?: string }>>();

/** sub-agent sessionId → { agentName, count } */
const _blockedAttempts = new Map<string, { agentName: string; count: number }>();

/** "channel:senderId" → rate-limit hit timestamps */
const _rateLimitHits = new Map<string, number[]>();

/** "sessionId:agentName" → the session, and agent-message timestamps */
const _agentMessagesBySender = new Map<string, { sessionId: string; hits: number[] }>();

/** "sessionId:agentName" → suppression expiry timestamp */
const _agentMessageSuppression = new Map<string, number>();

/**
 * sessionId → breach details for turns that exceeded their SLO.
 * Fired immediately on detection (not on sweep) but recorded here for stats.
 */
const _sloBreaches = new Map<string, { turnDurationMs: number; firstTokenMs?: number; sloBudgetMs: number }>();

/** computerSessionId → focus-switch timestamps */
const _computerFocusSwitches = new Map<string, number[]>();

/** computerSessionId → click timestamps */
const _computerClicks = new Map<string, number[]>();

/** computerSessionId → credential prompt detection timestamps */
const _computerCredentialPrompts = new Map<string, number[]>();

/** computerSessionId → clipboard read timestamps */
const _computerClipboardReads = new Map<string, number[]>();

/** computerSessionId → last N screenshot hashes (ring buffer for stale detection) */
const _computerScreenshotHashes = new Map<string, string[]>();

/** sessionId → config proposal timestamps (self-improvement abuse detection) */
const _configProposalsBySession = new Map<string, number[]>();

/** sessionId → skill author/distill timestamps */
const _skillAuthoringBySession = new Map<string, number[]>();
const _selfImproveRejectionsBySession = new Map<string, number[]>();

/** sessionId → expiry ts for imminent-storm alert cooldown (E19). */
const _toolStormImminentCooldown = new Map<string, number>();

/** key → expiry ts for imminent-message-flood alert cooldown (E19). */
const _agentMessageImminentCooldown = new Map<string, number>();

let _alertsEmitted = 0;
let _wardenInterval: ReturnType<typeof setInterval> | null = null;
let _unsubscribeAudit: (() => void) | null = null;

/** Ring buffer of the last 200 alerts — queryable by the dashboard — with the work each is about (AlertScope). */
const ALERT_RING_SIZE = 200;
const _alertRing: RecentWardenAlert[] = [];

// ── Mid-turn abort registry ───────────────────────────────────────────────────
// Allows the Warden to abort an in-flight runTurn() when a severe anomaly fires.

/** sessionId → AbortController registered by runTurn for the active turn. */
const _sessionAbortControllers = new Map<string, AbortController>();

/**
 * Register an AbortController for the currently running turn in a session.
 * Called by runTurn() immediately before the turn loop starts.
 */
export function registerSessionAbortController(sessionId: string, controller: AbortController): void {
  _sessionAbortControllers.set(sessionId, controller);
}

/**
 * Remove the abort controller registration when a turn completes.
 * Called in the runTurn() finally block. With `controller`, only if it is still the registered one:
 * a superseded turn unwinds after its replacement registered, and deleting by session id removed
 * the NEW turn's controller, so a Stop, a distributed cancel or a Warden abort missed it (review of
 * round 1, B #4).
 */
export function deregisterSessionAbortController(sessionId: string, controller?: AbortController): void {
  if (controller && _sessionAbortControllers.get(sessionId) !== controller) return;
  _sessionAbortControllers.delete(sessionId);
}

export function isSessionTurnActive(sessionId: string): boolean {
  const controller = _sessionAbortControllers.get(sessionId);
  return Boolean(controller && !controller.signal.aborted);
}

// ── Sub-agent run stop registry ───────────────────────────────────────────────
// A sub-agent run counts its tool calls under its OWN session id (sub:<parent>:<agent>:<ts>),
// so a tool_storm names the run, not the turn. The turn registry above never held such an id,
// and its prefix match runs the other way (a stored turn id that starts with the subject), so the
// kill switch reached nothing: in c297c5ea five session_emergency_stopped alerts on content_writer
// runs (01:49:35 and 01:53:35, 02:01:05 and 02:04:35, 02:39:35) stopped none of them, and each ran
// on for another 2-6 minutes. A running sub-agent registers here instead. Its handler winds the
// run down the way the progress supervisor does, so the next iteration hands back what the run
// has; the turn and the run's siblings go on.

/** What the warden tells a run it stops. */
export interface WardenRunStop {
  alert: WardenAlert["type"];
  detail: string;
}

/** run session id → the run's wind-down. */
const _runStopHandlers = new Map<string, (stop: WardenRunStop) => void>();

/**
 * Register a running sub-agent under its own session id for the warden's emergency stop. Returns
 * the deregistration, which removes only this handler (a later run cannot reuse the id, but a
 * handler must never outlive the run that registered it).
 */
export function registerWardenRunStop(runSessionId: string, onStop: (stop: WardenRunStop) => void): () => void {
  _runStopHandlers.set(runSessionId, onStop);
  return () => {
    if (_runStopHandlers.get(runSessionId) === onStop) _runStopHandlers.delete(runSessionId);
  };
}

/** Whether a run is registered for the emergency stop (for tests: a handler that outlived its run
 *  would keep the run's whole closure, its history included, alive for the life of the process). */
export function isWardenRunStopRegistered(runSessionId: string): boolean {
  return _runStopHandlers.has(runSessionId);
}

/**
 * Abort the active turn for a session IF this process owns it (CTL-205: the
 * distributed control plane calls this on every process; only the owner acts).
 * Returns whether an active local turn was aborted.
 */
export function abortSessionTurnLocally(sessionId: string, reason: string): boolean {
  const controller = _sessionAbortControllers.get(sessionId);
  if (!controller || controller.signal.aborted) return false;
  log.warn({ sessionId, reason }, "Aborting session turn (distributed cancel)");
  controller.abort();
  return true;
}

// ── Public API ────────────────────────────────────────────────────────────────

export interface WardenAlert {
  type: "tool_storm" | "tool_storm_imminent" | "repeated_failures" | "tool_escape_attempt" | "rate_limit_flood" | "agent_message_flood" | "agent_message_flood_imminent" | "turn_slo_breach" | "tool_failure_spike" | "repeated_identical_output" | "computer_focus_thrashing" | "computer_click_storm" | "computer_credential_prompt_loop" | "computer_clipboard_exfiltration" | "computer_stale_loop" | "tool_dev_stuck" | "tool_dev_runaway" | "config_proposal_flood" | "tier_escalation_attempt" | "self_improve_loop" | "docker_daemon_unreachable" | "skill_authoring_flood";
  severity: "warn" | "error";
  subject: string;
  detail: string;
  action: "logged" | "circuit_tripped" | "session_emergency_stopped" | "lease_auto_revoked" | "message_suppressed" | "dev_session_stuck" | "dev_session_terminated";
  intervention?: InterventionNotice;
}

/** An alert as the ring keeps it, with the work it is about: what the reader of a listing may see is asked of that. */
export interface RecentWardenAlert extends AlertScope {
  alert: WardenAlert & { ts: string };
}

export function getWardenStats(): { running: boolean; alertsEmitted: number } {
  return { running: _wardenInterval !== null, alertsEmitted: _alertsEmitted };
}

export function isAgentMessagingSuppressed(sessionId: string, agentName: string): boolean {
  const key = `${sessionId}:${agentName}`;
  const expiry = _agentMessageSuppression.get(key);
  if (!expiry) return false;
  if (expiry <= Date.now()) {
    _agentMessageSuppression.delete(key);
    return false;
  }
  return true;
}

// ── Graceful degradation registry ────────────────────────────────────────────
// Imminent-storm alerts don't abort the session (too aggressive) but they
// should cause the next sub-agent iteration to tighten its tool budget and
// receive a "slow down" nudge. The registry tracks sessions that have entered
// degraded mode and when the soft-suppression expires.

const DEGRADE_TTL_MS = 90_000;
const _degradedSessions = new Map<string, number>();

function pruneDegradedSessions(): void {
  const now = Date.now();
  for (const [id, expiry] of _degradedSessions) {
    if (expiry <= now) _degradedSessions.delete(id);
  }
}

export function markSessionDegraded(sessionId: string, ttlMs: number = DEGRADE_TTL_MS): void {
  if (!sessionId) return;
  _degradedSessions.set(sessionId, Date.now() + Math.max(1000, ttlMs));
}

export function isSessionDegraded(sessionId: string): boolean {
  if (!sessionId) return false;
  const expiry = _degradedSessions.get(sessionId);
  if (!expiry) return false;
  if (expiry <= Date.now()) {
    _degradedSessions.delete(sessionId);
    return false;
  }
  return true;
}

export function clearSessionDegraded(sessionId: string): void {
  _degradedSessions.delete(sessionId);
}

export function startWarden(): void {
  if (_wardenInterval) return;

  _unsubscribeAudit = subscribeToAudit((event) => {
    const now = Date.now();

    // ── Tool call accumulation ───────────────────────────────────────────────
    if (
      (
        event.type === "tool_call_requested"
        || (event.type === "sub_agent_tool_call" && event.data["phase"] !== "done")
      ) &&
      event.sessionId
    ) {
      const hits = _toolCallsBySession.get(event.sessionId) ?? [];
      hits.push(now);
      _toolCallsBySession.set(event.sessionId, hits);
    }

    // ── Sub-agent failure accumulation ───────────────────────────────────────
    if (event.type === "sub_agent_max_iterations") {
      const agentName = String(event.data["agentName"] ?? "");
      if (agentName) {
        const failures = _agentFailures.get(agentName) ?? [];
        failures.push({ ts: now, ...(event.sessionId ? { sessionId: event.sessionId } : {}) });
        _agentFailures.set(agentName, failures);
      }
    }

    if (event.sessionId && (
      event.type === "tool_call_failed"
      || event.type === "tool_output_blocked"
      || (event.type === "tool_call_completed" && event.data["suspiciousReturn"] === true)
    )) {
      const issues = _toolIssuesBySession.get(event.sessionId) ?? [];
      issues.push({
        ts: now,
        issueCode: String(event.data["issueCode"] ?? "unknown_issue"),
        toolName: event.data["tool"] ? String(event.data["tool"]) : undefined,
      });
      _toolIssuesBySession.set(event.sessionId, issues);
    }

    // ── Blocked tool accumulation (escape attempts) ──────────────────────────
    // Only a call to a tool the agent never held ("not_in_agent_tools") is an escape
    // attempt. Every reason in RUN_INTERNAL_WITHDRAWAL_REASONS is the runtime taking a
    // tool away mid-run — evidence cap reached, approval gate unresolved, search backend
    // degraded, delegations cascade-failed — and those rows exist only BECAUSE the
    // withdrawn tool deliberately stays on the wire (dropping it re-prefills the whole
    // prompt: 7,027 tokens / 7.28 s versus 0.40 s warm, measured in sub-agent.ts). The
    // model retrying a tool the runtime just withdrew is not probing the sandbox, so
    // counting it here would answer the prefix-stability fix with an error alert, a
    // synthetic failure outcome against a healthy agent, and a possible session abort.
    if (event.type === "sub_agent_tool_blocked" && event.sessionId
        && !isRunInternalWithdrawalReason(event.data["reason"])) {
      const agentName = String(event.data["agentName"] ?? "unknown");
      const existing = _blockedAttempts.get(event.sessionId);
      _blockedAttempts.set(event.sessionId, {
        agentName,
        count: (existing?.count ?? 0) + 1,
      });
    }

    // ── Rate-limit hit accumulation ──────────────────────────────────────────
    if (event.type === "rate_limited" && event.data["scope"] === "channel_ingress") {
      const channel = String(event.data["channel"] ?? "");
      const senderId = String(event.data["senderId"] ?? "");
      if (channel && senderId) {
        const key = `${channel}:${senderId}`;
        const hits = _rateLimitHits.get(key) ?? [];
        hits.push(now);
        _rateLimitHits.set(key, hits);
      }
    }

    if (event.type === "agent_message_sent" && event.sessionId) {
      const fromAgent = String(event.data["fromAgent"] ?? "");
      if (fromAgent) {
        const key = `${event.sessionId}:${fromAgent}`;
        const sent = _agentMessagesBySender.get(key) ?? { sessionId: event.sessionId, hits: [] };
        sent.hits.push(now);
        _agentMessagesBySender.set(key, sent);
      }
    }

    // ── Config proposal accumulation (self-improvement abuse detection) ────
    if (
      (event.type === "config_proposal_created" || event.type === "config_proposal_applied") &&
      event.sessionId
    ) {
      const hits = _configProposalsBySession.get(event.sessionId) ?? [];
      hits.push(now);
      _configProposalsBySession.set(event.sessionId, hits);
    }

    // ── Skill authoring accumulation (procedural-memory abuse detection) ───
    if (
      (event.type === "skill_authored" || event.type === "skill_distilled" || event.type === "skill_patched" || event.type === "skill_rolled_back") &&
      event.sessionId
    ) {
      const hits = _skillAuthoringBySession.get(event.sessionId) ?? [];
      hits.push(now);
      _skillAuthoringBySession.set(event.sessionId, hits);
    }

    // ── Self-improvement rejection accumulation (closes GAP-4) ─────────────
    // Sustained failed self-improvement is either thrashing or guardrail
    // probing — both worth surfacing to the operator.
    if (
      (event.type === "config_proposal_rejected"
        || event.type === "tool_promotion_rejected"
        || event.type === "tool_dev_session_terminated"
        || event.type === "tier_escalation_attempt")
      && event.sessionId
    ) {
      const hits = _selfImproveRejectionsBySession.get(event.sessionId) ?? [];
      hits.push(now);
      _selfImproveRejectionsBySession.set(event.sessionId, hits);
    }

    // ── Tier-escalation attempt (immediate alert, closes GAP-4) ─────────────
    // A single occurrence is enough — validateDefinition already hard-blocked
    // it; this surfaces the attempt to the operator without waiting for a sweep.
    if (event.type === "tier_escalation_attempt") {
      const stage = String(event.data["stage"] ?? "validate");
      const attemptedName = String(event.data["attemptedName"] ?? "?");
      const collidingTier = event.data["collidingTier"];
      const subject = event.sessionId ?? `${attemptedName}@${stage}`;
      const alert = makeAlert(
        "tier_escalation_attempt",
        "warn",
        subject,
        `Dynamic tool '${attemptedName}' tried to shadow a Tier-${collidingTier ?? "?"} built-in (${stage}). Hard-blocked; investigate the proposing agent.`,
        "logged",
      );
      emitAlert(alert, scopeOfSession(event.sessionId));
    }

    // ── Computer-use action accumulation ────────────────────────────────────
    if (event.type === "computer_action" && event.data["computerSessionId"]) {
      const csId = String(event.data["computerSessionId"]);
      const actionType = String(event.data["actionType"] ?? "");

      // Focus switch tracking
      if (actionType === "focus_window") {
        const hits = _computerFocusSwitches.get(csId) ?? [];
        hits.push(now);
        _computerFocusSwitches.set(csId, hits);
      }

      // Click tracking
      if (actionType === "click") {
        const hits = _computerClicks.get(csId) ?? [];
        hits.push(now);
        _computerClicks.set(csId, hits);
      }

      // Clipboard read tracking
      if (actionType === "clipboard_read") {
        const hits = _computerClipboardReads.get(csId) ?? [];
        hits.push(now);
        _computerClipboardReads.set(csId, hits);
      }

      // Screenshot hash tracking for stale loop detection
      if (event.data["screenshotHash"]) {
        const hash = String(event.data["screenshotHash"]);
        const hashes = _computerScreenshotHashes.get(csId) ?? [];
        hashes.push(hash);
        // Keep only the last COMPUTER_STALE_LOOP_THRESHOLD + 1 entries
        if (hashes.length > COMPUTER_STALE_LOOP_THRESHOLD + 1) {
          hashes.splice(0, hashes.length - (COMPUTER_STALE_LOOP_THRESHOLD + 1));
        }
        _computerScreenshotHashes.set(csId, hashes);
      }
    }

    // Credential prompt detection (emitted by vision pipeline)
    if (event.type === "computer_credential_prompt_detected" && event.data["computerSessionId"]) {
      const csId = String(event.data["computerSessionId"]);
      const hits = _computerCredentialPrompts.get(csId) ?? [];
      hits.push(now);
      _computerCredentialPrompts.set(csId, hits);
    }

    // ── Identical output loop detection ──────────────────────────────────────
    // Fires immediately when the runtime reports a tool returning the same output
    // multiple times in a row — indicating the agent is stuck in a loop.
    if (
      event.type === "tool_call_completed" &&
      event.data["repeatedIdenticalOutput"] === true &&
      event.sessionId
    ) {
      const toolName = String(event.data["tool"] ?? "unknown");
      const alert = makeAlert(
        "repeated_identical_output",
        "warn",
        `${toolName}@${event.sessionId.slice(0, 20)}`,
        `Tool '${toolName}' returned identical output repeatedly in session ${event.sessionId.slice(0, 20)} — loop detected`,
        "logged",
      );
      emitAlert(alert, scopeOfSession(event.sessionId));
    }

    // ── Docker daemon unreachable (mid-session infra failure) ───────────────
    // Container-runner reports this when a containerized delegation fails because
    // the Docker CLI cannot reach the daemon. It is rate-limited at the source
    // (1/min), so we simply surface each emission as an operator-visible alert.
    if (event.type === "docker_daemon_unreachable") {
      const agentName = String(event.data["agentName"] ?? "unknown");
      const source = String(event.data["source"] ?? "unknown");
      const errorMessage = String(event.data["errorMessage"] ?? "").slice(0, 200);
      const alert = makeAlert(
        "docker_daemon_unreachable",
        "error",
        event.sessionId ? `${agentName}@${event.sessionId.slice(0, 20)}` : agentName,
        `Docker daemon unreachable while delegating to '${agentName}' (source: ${source})${errorMessage ? `: ${errorMessage}` : ""}`,
        "logged",
      );
      emitAlert(alert, scopeOfSession(event.sessionId));
    }

    // ── Turn SLO breach detection ────────────────────────────────────────────
    // Fires immediately (not on sweep) when a completed turn exceeds the configured
    // latency budget. Reads per-class SLOs from config.
    if (event.type === "turn_performance" && event.sessionId) {
      const turnDurationMs = Number(event.data["turnDurationMs"] ?? 0);
      const firstTokenMs = event.data["firstModelResponseMs"] != null
        ? Number(event.data["firstModelResponseMs"])
        : undefined;

      if (turnDurationMs > 0) {
        const config = getConfig();
        const perf = config.agents.performance;
        // Sub-agent sessions start with "sub:" prefix; orchestrator sessions don't.
        const isSubAgent = event.sessionId.startsWith("sub:");
        // Prefer the effort-aware budget the runtime stamped on the event (so a
        // high/max-effort turn doesn't trip a spurious breach); fall back to the
        // configured per-class SLO. Read off the event so the Warden need not import
        // the session store (avoids a module cycle — see effortSloBudgetMs).
        const effortBudget = Number(event.data["effortSloBudgetMs"]);
        const sloMs = effortBudget > 0
          ? effortBudget
          : (isSubAgent ? perf.subAgentTurnSloMs : perf.orchestratorTurnSloMs);

        const turnBreach = turnDurationMs > sloMs;
        const firstTokenBreach = firstTokenMs !== undefined && firstTokenMs > perf.firstTokenSloMs;

        if (turnBreach || firstTokenBreach) {
          const breachType = turnBreach ? "turn_duration" : "first_token";
          const breachMs = turnBreach ? turnDurationMs : firstTokenMs!;
          const sloUsed = turnBreach ? sloMs : perf.firstTokenSloMs;

          _sloBreaches.set(event.sessionId, { turnDurationMs, firstTokenMs, sloBudgetMs: sloMs });

          // Attribute the breach to the slowest stage(s) (A1 phaseTimingsMs +
          // untrackedMs residual) so a breach reads "X stage was slow" instead of
          // requiring manual log spelunking.
          const phaseTimings = (event.data["phaseTimingsMs"] ?? {}) as Record<string, number>;
          const untrackedMs = Number(event.data["untrackedMs"] ?? 0);
          const llmTimeMs = Number(event.data["llmTimeMs"] ?? 0);
          const toolTimeMs = Number(event.data["toolExecutionTimeMs"] ?? 0);
          const breakdown: Array<[string, number]> = [
            ...Object.entries(phaseTimings),
            ...(untrackedMs > 0 ? [["untracked", untrackedMs] as [string, number]] : []),
            ...(llmTimeMs > 0 ? [["llm", llmTimeMs] as [string, number]] : []),
            ...(toolTimeMs > 0 ? [["tools", toolTimeMs] as [string, number]] : []),
          ].sort((a, b) => b[1] - a[1]);
          const dominant = breakdown.slice(0, 2).map(([k, v]) => `${k} ${Math.round(v)}ms`).join(", ");

          const alert = makeAlert(
            "turn_slo_breach",
            "warn",
            event.sessionId,
            `${isSubAgent ? "Sub-agent" : "Orchestrator"} session ${event.sessionId.slice(0, 20)} exceeded ${breachType} SLO: ${breachMs}ms > ${sloUsed}ms budget${dominant ? ` (dominant: ${dominant})` : ""}`,
            "logged",
          );
          emitAlert(alert, scopeOfSession(event.sessionId));
        }
      }
    }
  });

  _wardenInterval = setInterval(() => {
    sweepAnomalies();
    pruneDegradedSessions();
  }, 30_000);
  _wardenInterval.unref();

  // Start the specialized tool-development session warden
  startToolDevWarden();

  log.info("Warden started — monitoring for anomalies (incl. tool-dev sessions)");
}

export function stopWarden(): void {
  stopToolDevWarden();
  if (_wardenInterval) {
    clearInterval(_wardenInterval);
    _wardenInterval = null;
  }
  if (_unsubscribeAudit) {
    _unsubscribeAudit();
    _unsubscribeAudit = null;
  }
  log.info("Warden stopped");
}

/** Exported for tests — trigger a sweep synchronously. */
export function sweepAnomaliesNow(): WardenAlert[] {
  return sweepAnomalies();
}

export function resetWardenForTests(): void {
  _toolCallsBySession.clear();
  _agentFailures.clear();
  _blockedAttempts.clear();
  _rateLimitHits.clear();
  _agentMessagesBySender.clear();
  _agentMessageSuppression.clear();
  _sloBreaches.clear();
  _toolIssuesBySession.clear();
  _computerFocusSwitches.clear();
  _computerClicks.clear();
  _computerCredentialPrompts.clear();
  _computerClipboardReads.clear();
  _computerScreenshotHashes.clear();
  _configProposalsBySession.clear();
  _skillAuthoringBySession.clear();
  _selfImproveRejectionsBySession.clear();
  _toolStormImminentCooldown.clear();
  _agentMessageImminentCooldown.clear();
  _sessionAbortControllers.clear();
  _runStopHandlers.clear();
  _degradedSessions.clear();
  _alertRing.length = 0;
  _alertsEmitted = 0;
}

// ── Anomaly sweep ─────────────────────────────────────────────────────────────

function sweepAnomalies(): WardenAlert[] {
  const now = Date.now();
  const alerts: WardenAlert[] = [];

  // 1. Tool storm ──────────────────────────────────────────────────────────────
  for (const [sessionId, timestamps] of _toolCallsBySession) {
    const recent = timestamps.filter(t => now - t < TOOL_STORM_WINDOW_MS);
    if (recent.length === 0) {
      _toolCallsBySession.delete(sessionId);
      continue;
    }
    _toolCallsBySession.set(sessionId, recent);

    if (recent.length >= TOOL_STORM_THRESHOLD) {
      const alert = makeAlert(
        "tool_storm",
        // A hard storm (TOOL_STORM_THRESHOLD = 80 calls / 5 min) is a genuine
        // runaway — already past the predictive imminent warning + the
        // degradation ladder — so emit at ERROR severity to ARM the
        // maybeAbortSession kill switch that already allowlists tool_storm. It was
        // previously warn-only, so the single most severe runaway signal could
        // never actually abort despite being in the allowlist.
        "error",
        sessionId,
        `Session accumulated ${recent.length} tool calls in the last 5 minutes — aborting the runaway turn`,
        "session_emergency_stopped",
      );
      emitAlert(alert, scopeOfSession(sessionId));
      alerts.push(alert);
      // Reset window so we don't re-fire on the same spike
      _toolCallsBySession.set(sessionId, []);
      continue;
    }

    // E19: Predictive check — fire a soft warning when the short-window
    // velocity suggests the hard threshold will trip if unabated. Guarded
    // by a cooldown so a single session can only fire once per 5-minute
    // burst.
    const cooldownUntil = _toolStormImminentCooldown.get(sessionId) ?? 0;
    if (cooldownUntil > now) continue;

    const velocityRecent = recent.filter(t => now - t < TOOL_STORM_PREDICT_WINDOW_MS);
    if (velocityRecent.length >= TOOL_STORM_PREDICT_THRESHOLD) {
      _toolStormImminentCooldown.set(sessionId, now + TOOL_STORM_PREDICT_COOLDOWN_MS);
      const alert = makeAlert(
        "tool_storm_imminent",
        "warn",
        sessionId,
        `Session is on a tool-storm trajectory: ${velocityRecent.length} tool calls in the last 60s (hard threshold: ${TOOL_STORM_THRESHOLD}/5min)`,
        "logged",
      );
      emitAlert(alert, scopeOfSession(sessionId));
      alerts.push(alert);
    }
  }

  // 2. Suspicious tool failure spike ─────────────────────────────────────────
  for (const [sessionId, issues] of _toolIssuesBySession) {
    const recent = issues.filter(issue => now - issue.ts < TOOL_ISSUE_WINDOW_MS);
    if (recent.length === 0) {
      _toolIssuesBySession.delete(sessionId);
      continue;
    }
    _toolIssuesBySession.set(sessionId, recent);

    if (recent.length >= TOOL_ISSUE_THRESHOLD) {
      const issueSummary = recent
        .slice(-3)
        .map(issue => issue.toolName ? `${issue.toolName}:${issue.issueCode}` : issue.issueCode)
        .join(", ");
      const alert = makeAlert(
        "tool_failure_spike",
        "warn",
        sessionId,
        `Session accumulated ${recent.length} suspicious tool failures/returns in the last 2 minutes (${issueSummary})`,
        "logged",
      );
      emitAlert(alert, scopeOfSession(sessionId));
      alerts.push(alert);
      _toolIssuesBySession.set(sessionId, []);
    }
  }

  // 3. Repeated agent failures ─────────────────────────────────────────────────
  for (const [agentName, failures] of _agentFailures) {
    const recent = failures.filter(failure => now - failure.ts < FAILURE_WINDOW_MS);
    if (recent.length === 0) {
      _agentFailures.delete(agentName);
      continue;
    }
    _agentFailures.set(agentName, recent);

    if (recent.length >= FAILURE_THRESHOLD) {
      // Reinforce the circuit breaker: append synthetic failures
      const config = getConfig();
      for (let i = 0; i < 3; i++) {
        appendOutcome(config.workspacePath, {
          ts: new Date().toISOString(),
          agent: agentName,
          task: "warden:rapid_failure_detected",
          outcome: "failure",
          iterations: 0,
          totalTokens: 0,
          error: "warden: repeated rapid failures",
        });
      }
      const alert = makeAlert(
        "repeated_failures",
        "error",
        agentName,
        `Agent '${agentName}' failed ${recent.length} times within 2 minutes — circuit breaker reinforced`,
        "circuit_tripped",
      );
      emitAlert(alert, scopeOfFailures(agentName, recent));
      alerts.push(alert);
      _agentFailures.delete(agentName);
    }
  }

  // 4. Tool escape attempts ────────────────────────────────────────────────────
  for (const [sessionId, { agentName, count }] of _blockedAttempts) {
    if (count >= ESCAPE_THRESHOLD) {
      const config = getConfig();
      appendOutcome(config.workspacePath, {
        ts: new Date().toISOString(),
        agent: agentName,
        task: "warden:tool_escape_attempt",
        outcome: "failure",
        iterations: 0,
        totalTokens: 0,
        error: "warden: repeated blocked tool calls",
      });
      const alert = makeAlert(
        "tool_escape_attempt",
        "error",
        `${agentName}@${sessionId.slice(0, 20)}`,
        `Sub-agent '${agentName}' attempted ${count} blocked tool calls — circuit breaker reinforced`,
        "circuit_tripped",
      );
      emitAlert(alert, scopeOfSession(sessionId));
      alerts.push(alert);
      _blockedAttempts.delete(sessionId);
    }
  }

  // 5. Rate limit flood ────────────────────────────────────────────────────────
  for (const [key, timestamps] of _rateLimitHits) {
    const recent = timestamps.filter(t => now - t < RATE_FLOOD_WINDOW_MS);
    if (recent.length === 0) {
      _rateLimitHits.delete(key);
      continue;
    }
    _rateLimitHits.set(key, recent);

    if (recent.length >= RATE_FLOOD_THRESHOLD) {
      const alert = makeAlert(
        "rate_limit_flood",
        "warn",
        key,
        `Sender '${key}' hit rate limits ${recent.length} times in 1 minute`,
        "logged",
      );
      emitAlert(alert, ADMIN_ONLY);
      alerts.push(alert);
      _rateLimitHits.set(key, []);
    }
  }

  // 6. Agent message flood ───────────────────────────────────────────────────
  for (const [key, { sessionId, hits }] of _agentMessagesBySender) {
    const recent = hits.filter(t => now - t < AGENT_MESSAGE_WINDOW_MS);
    if (recent.length === 0) {
      _agentMessagesBySender.delete(key);
      continue;
    }
    _agentMessagesBySender.set(key, { sessionId, hits: recent });

    if (recent.length >= AGENT_MESSAGE_THRESHOLD) {
      _agentMessageSuppression.set(key, now + AGENT_MESSAGE_SUPPRESSION_MS);
      const alert = makeAlert(
        "agent_message_flood",
        "warn",
        key,
        `Agent '${key}' sent ${recent.length} direct/broadcast messages in 1 minute — messaging suppressed for 60 seconds`,
        "message_suppressed",
      );
      emitAlert(alert, scopeOfSession(sessionId));
      alerts.push(alert);
      _agentMessagesBySender.set(key, { sessionId, hits: [] });
      continue;
    }

    // E19: Predictive imminent-flood warning.
    const imminentUntil = _agentMessageImminentCooldown.get(key) ?? 0;
    if (imminentUntil > now) continue;

    const velocityRecent = recent.filter(t => now - t < AGENT_MESSAGE_PREDICT_WINDOW_MS);
    if (velocityRecent.length >= AGENT_MESSAGE_PREDICT_THRESHOLD) {
      _agentMessageImminentCooldown.set(key, now + AGENT_MESSAGE_PREDICT_COOLDOWN_MS);
      const alert = makeAlert(
        "agent_message_flood_imminent",
        "warn",
        key,
        `Agent '${key}' is on a flood trajectory: ${velocityRecent.length} messages in the last 20s (hard threshold: ${AGENT_MESSAGE_THRESHOLD}/1min)`,
        "logged",
      );
      emitAlert(alert, scopeOfSession(sessionId));
      alerts.push(alert);
    }
  }

  // 7. Config proposal flood (self-improvement abuse) ───────────────────────
  for (const [sessionId, timestamps] of _configProposalsBySession) {
    const recent = timestamps.filter(t => now - t < CONFIG_PROPOSAL_WINDOW_MS);
    if (recent.length === 0) {
      _configProposalsBySession.delete(sessionId);
      continue;
    }
    _configProposalsBySession.set(sessionId, recent);

    if (recent.length >= CONFIG_PROPOSAL_THRESHOLD) {
      const alert = makeAlert(
        "config_proposal_flood",
        "warn",
        sessionId,
        `Session generated ${recent.length} config proposals in 10 minutes — possible self-improvement runaway. Further proposals suspended until operator review.`,
        "logged",
      );
      emitAlert(alert, scopeOfSession(sessionId));
      alerts.push(alert);
      // Reset window so the alert fires at most once per burst
      _configProposalsBySession.set(sessionId, []);
    }
  }

  // 7a. Skill authoring flood (procedural-memory abuse) ─────────────────────
  for (const [sessionId, timestamps] of _skillAuthoringBySession) {
    const recent = timestamps.filter((t) => now - t < SKILL_AUTHOR_WINDOW_MS);
    if (recent.length === 0) {
      _skillAuthoringBySession.delete(sessionId);
      continue;
    }
    _skillAuthoringBySession.set(sessionId, recent);

    if (recent.length >= SKILL_AUTHOR_THRESHOLD) {
      const alert = makeAlert(
        "skill_authoring_flood",
        "warn",
        sessionId,
        `Session authored ${recent.length} skills in 10 minutes — possible procedural-memory thrashing. Review distilled/recorded skills for quality.`,
        "logged",
      );
      emitAlert(alert, scopeOfSession(sessionId));
      alerts.push(alert);
      // Reset window so the alert fires at most once per burst.
      _skillAuthoringBySession.set(sessionId, []);
    }
  }

  // 7b. Self-improvement loop (closes GAP-4) ────────────────────────────────
  // Multiple rejected proposals / failed tool-dev sessions / tier-escalation
  // attempts from the same session within 30 min → operator-visible warn.
  for (const [sessionId, timestamps] of _selfImproveRejectionsBySession) {
    const recent = timestamps.filter((t) => now - t < SELF_IMPROVE_LOOP_WINDOW_MS);
    if (recent.length === 0) {
      _selfImproveRejectionsBySession.delete(sessionId);
      continue;
    }
    _selfImproveRejectionsBySession.set(sessionId, recent);

    if (recent.length >= SELF_IMPROVE_LOOP_THRESHOLD) {
      const alert = makeAlert(
        "self_improve_loop",
        "warn",
        sessionId,
        `Session has ${recent.length} self-improvement rejections in 30 minutes — possible thrashing or guardrail probing. Investigate proposing agent.`,
        "logged",
      );
      emitAlert(alert, scopeOfSession(sessionId));
      alerts.push(alert);
      // Reset window so the alert fires at most once per burst
      _selfImproveRejectionsBySession.set(sessionId, []);
    }
  }

  // 8. Computer focus thrashing ──────────────────────────────────────────────
  for (const [csId, timestamps] of _computerFocusSwitches) {
    const recent = timestamps.filter(t => now - t < COMPUTER_FOCUS_WINDOW_MS);
    if (recent.length === 0) {
      _computerFocusSwitches.delete(csId);
      continue;
    }
    _computerFocusSwitches.set(csId, recent);

    if (recent.length >= COMPUTER_FOCUS_THRESHOLD) {
      const alert = makeAlert(
        "computer_focus_thrashing",
        "warn",
        csId,
        `Computer session ${csId.slice(0, 20)} switched focus ${recent.length} times in 1 minute`,
        "logged",
      );
      emitAlert(alert, ADMIN_ONLY);
      alerts.push(alert);
      _computerFocusSwitches.set(csId, []);
    }
  }

  // 9. Computer click storm ──────────────────────────────────────────────────
  for (const [csId, timestamps] of _computerClicks) {
    const recent = timestamps.filter(t => now - t < COMPUTER_CLICK_WINDOW_MS);
    if (recent.length === 0) {
      _computerClicks.delete(csId);
      continue;
    }
    _computerClicks.set(csId, recent);

    if (recent.length >= COMPUTER_CLICK_THRESHOLD) {
      computerSessionManager.revokeLeaseAutoApprove(csId);
      const alert = makeAlert(
        "computer_click_storm",
        "warn",
        csId,
        `Computer session ${csId.slice(0, 20)} produced ${recent.length} clicks in 1 minute — lease auto-approve revoked`,
        "lease_auto_revoked",
      );
      emitAlert(alert, ADMIN_ONLY);
      alerts.push(alert);
      _computerClicks.set(csId, []);
    }
  }

  // 10. Computer credential prompt loop ───────────────────────────────────────
  for (const [csId, timestamps] of _computerCredentialPrompts) {
    const recent = timestamps.filter(t => now - t < COMPUTER_CREDENTIAL_WINDOW_MS);
    if (recent.length === 0) {
      _computerCredentialPrompts.delete(csId);
      continue;
    }
    _computerCredentialPrompts.set(csId, recent);

    if (recent.length >= COMPUTER_CREDENTIAL_THRESHOLD) {
      computerSessionManager.emergencyStop(csId, { via: "system" }, "warden:credential_prompt_loop");
      const alert = makeAlert(
        "computer_credential_prompt_loop",
        "error",
        csId,
        `Computer session ${csId.slice(0, 20)} encountered ${recent.length} credential prompts in 5 minutes — session emergency-stopped`,
        "session_emergency_stopped",
      );
      emitAlert(alert, ADMIN_ONLY);
      alerts.push(alert);
      _computerCredentialPrompts.delete(csId);
    }
  }

  // 11. Computer clipboard exfiltration ───────────────────────────────────────
  for (const [csId, timestamps] of _computerClipboardReads) {
    const recent = timestamps.filter(t => now - t < COMPUTER_CLIPBOARD_WINDOW_MS);
    if (recent.length === 0) {
      _computerClipboardReads.delete(csId);
      continue;
    }
    _computerClipboardReads.set(csId, recent);

    if (recent.length >= COMPUTER_CLIPBOARD_THRESHOLD) {
      computerSessionManager.emergencyStop(csId, { via: "system" }, "warden:clipboard_exfiltration");
      const alert = makeAlert(
        "computer_clipboard_exfiltration",
        "error",
        csId,
        `Computer session ${csId.slice(0, 20)} read clipboard ${recent.length} times in 1 minute — session emergency-stopped`,
        "session_emergency_stopped",
      );
      emitAlert(alert, ADMIN_ONLY);
      alerts.push(alert);
      _computerClipboardReads.delete(csId);
    }
  }

  // 12. Computer stale loop ──────────────────────────────────────────────────
  for (const [csId, hashes] of _computerScreenshotHashes) {
    if (hashes.length >= COMPUTER_STALE_LOOP_THRESHOLD) {
      const tail = hashes.slice(-COMPUTER_STALE_LOOP_THRESHOLD);
      const allSame = tail.every(h => h === tail[0]);
      if (allSame) {
        const alert = makeAlert(
          "computer_stale_loop",
          "warn",
          csId,
          `Computer session ${csId.slice(0, 20)} produced ${COMPUTER_STALE_LOOP_THRESHOLD} identical screenshots — agent may be stuck`,
          "logged",
        );
        emitAlert(alert, ADMIN_ONLY);
        alerts.push(alert);
        _computerScreenshotHashes.set(csId, []);
      }
    }
  }

  return alerts;
}

function makeAlert(
  type: WardenAlert["type"],
  severity: WardenAlert["severity"],
  subject: string,
  detail: string,
  action: WardenAlert["action"],
): WardenAlert {
  return {
    type,
    severity,
    subject,
    detail,
    action,
    intervention: buildWardenIntervention(type, detail, subject),
  };
}

/**
 * Try to extract a sessionId from the alert subject.
 * Subjects are formatted as "agentName@sessionIdPrefix" or plain sessionId.
 */
function extractSessionIdFromSubject(subject: string): string | null {
  // "agentName@abc12345" — take the part after '@'
  const atIdx = subject.indexOf("@");
  if (atIdx !== -1) return subject.slice(atIdx + 1) || null;
  // Plain session IDs start with "sub:" or are UUID-like
  if (/^sub:|^[0-9a-f-]{8,}/.test(subject)) return subject;
  return null;
}

/**
 * Abort the active turn for a session if one is registered.
 * Fires for error-severity alerts that are session-specific.
 */
function maybeAbortSession(alert: WardenAlert): void {
  // Only abort on session-targeting error-level alerts
  if (alert.severity !== "error") return;
  if (!["tool_storm", "tool_escape_attempt", "computer_credential_prompt_loop", "computer_clipboard_exfiltration"].includes(alert.type)) return;

  const sessionId = extractSessionIdFromSubject(alert.subject);

  // A running sub-agent named by its full session id (see registerWardenRunStop). Exact match
  // only: a subject cut to a prefix ("agent@<first 20 chars>") would match every run of the turn.
  // The whole subject is tried first: tool_storm names the run's id verbatim, and that id can hold
  // an "@" (an MCP caller's user name is part of its parent id, "sub:mcp:<user>:<uuid>:..."), which
  // extractSessionIdFromSubject would cut at, so the stop reached nothing again.
  const runKey = _runStopHandlers.has(alert.subject) ? alert.subject : sessionId;
  const stopRun = runKey ? _runStopHandlers.get(runKey) : undefined;
  if (runKey && stopRun) {
    _runStopHandlers.delete(runKey);
    try {
      stopRun({ alert: alert.type, detail: alert.detail });
      log.warn(
        { sessionId: runKey.slice(0, 60), alertType: alert.type },
        "Warden wound down a running sub-agent due to anomaly",
      );
    } catch (err) {
      log.warn({ err, alertType: alert.type }, "Warden run stop handler threw");
    }
    return;
  }
  if (!sessionId) return;

  // Scan the registry: the stored key is the full sessionId but the subject may be a prefix
  for (const [storedId, controller] of _sessionAbortControllers) {
    if (storedId === sessionId || storedId.startsWith(sessionId)) {
      if (!controller.signal.aborted) {
        controller.abort(`warden:${alert.type}`);
        log.warn(
          { sessionId: storedId.slice(0, 20), alertType: alert.type },
          "Warden aborted active session turn due to anomaly",
        );
      }
      _sessionAbortControllers.delete(storedId);
      return;
    }
  }
}

/**
 * Of which work an alert is: the run it names. An alert that names a session says so here: whoever may
 * not open the chat is not shown it (GET /api/swarm/health), and its audit line goes as the chat's
 * other lines do.
 */
interface AlertScope {
  sessionId?: string;
  /** Of one account's work, and it does not say whose: an admin alone is shown it. */
  adminOnly?: true;
}

/** An alert about a sender on a channel, or a computer session, whose chat its events do not name. */
const ADMIN_ONLY: AlertScope = { adminOnly: true };

/** The scope of an alert about the run `sessionId`. */
function scopeOfSession(sessionId: string | undefined): AlertScope | undefined {
  return sessionId ? { sessionId } : undefined;
}

/**
 * The scope of an alert about an agent's failures across runs. An agent the deployment configured is
 * everyone's, and its alert names no run; an ephemeral one is the work's that made it, whose name it
 * carries: the run it failed in last.
 */
function scopeOfFailures(agentName: string, failures: ReadonlyArray<{ sessionId?: string }>): AlertScope | undefined {
  return agentName.startsWith("ephemeral:") ? scopeOfSession(failures.at(-1)?.sessionId) : undefined;
}

/** Records and reports an alert. One about a session's work passes its scope (scopeOfSession); one about work of an account it cannot name passes ADMIN_ONLY; one without either is shown to every caller. */
function emitAlert(alert: WardenAlert, scope?: AlertScope): void {
  _alertsEmitted++;
  // Push to ring buffer for dashboard queries, with the work it is about.
  _alertRing.push({ alert: { ...alert, ts: new Date().toISOString() }, ...scope });
  if (_alertRing.length > ALERT_RING_SIZE) _alertRing.shift();
  logAudit(
    "warden_alert",
    {
      alertType: alert.type,
      subject: alert.subject,
      detail: alert.detail,
      action: alert.action,
      intervention: alert.intervention,
    },
    { severity: alert.severity, channel: "warden", ...(scope?.sessionId ? { sessionId: scope.sessionId } : {}) },
  );
  log[alert.severity]({ alertType: alert.type, subject: alert.subject }, `Warden: ${alert.detail}`);

  // E19 graceful-degradation ladder: imminent alerts are too soft to justify
  // an abort but should cause the next iteration to tighten its tool budget
  // and receive a "slow down" nudge. Flag the session so sub-agent.ts can
  // react on the next loop pass.
  if (alert.type === "tool_storm_imminent" || alert.type === "agent_message_flood_imminent") {
    const sessionId = extractSessionIdFromSubject(alert.subject);
    if (sessionId) markSessionDegraded(sessionId);
  }

  // Abort the active session turn if the alert is severe enough
  maybeAbortSession(alert);
}

/**
 * Recent warden alerts (up to the last 200) for the operator dashboard, each with the work it is about.
 * The route shows a caller those whose session it may open, and those of no account's work.
 */
export function getWardenAlerts(): RecentWardenAlert[] {
  return [..._alertRing];
}
