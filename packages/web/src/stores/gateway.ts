import { browserTimeZone } from "@/composables/browserTime";
import { GatewayHttpError } from "@/composables/httpErrors";
import { defaultGatewayWsUrl, gatewayRestBaseUrl, normalizeGatewayWsUrl } from "@/composables/gatewayUrl";
import { failureText, forbiddenReason } from "@/composables/rpcErrors";
import { readAllowedRpcMethods, rpcMethodAllowed } from "@/composables/rpcAccess";
import { turnModelTotals } from "@/composables/turnPerf";
import { browserLanguage, chatText } from "@/composables/chatText";
import { accountOf, holderOf } from "@/companion/keptNews";
import { defineStore } from "pinia";
import { ref, computed, shallowReactive, shallowRef, watch } from "vue";
import { useStorage } from "@vueuse/core";
import { receiveSpeech, type SpeechAudio } from "@/speech/speechStream";
import { useAuditStore } from "./audit";
import { useComputerStore } from "./computer";
import { useNotificationStore, type NotificationInput } from "./notifications";
import { useShellStore } from "./shell";
import { isDelegation, isFailedResult, isFanOut, stepsFromToolCalls, type TurnStep } from "../composables/turnSteps";
import { agentLabel, languageOfTurn, turnLanguage, turnText, type TurnLanguage } from "../composables/turnText";
import { placeProgressMessage, progressMessageFromEvent } from "../composables/progressMessage";
import { mergeFinalAssistantContent, mergeSegmentAssistantContent, transcriptAssistantContent } from "../composables/assistantContent";
import {
  appendUnread, landTurn, liveCallId, markUnread, newSteerMessage, progressSteps, readSteeringEntries, resteer, resumeTurnSegments,
  routeToolDone, settleSteps, splitAtSteering, takeFollowUp, turnBubbles, unreadAbove, unreadPlace, withoutOutdatedSegments, withResumedStep, type SteerMark,
  type SteerState, type SteeringEntry,
} from "../composables/turnSegments";
import { dropRunningTail, markRunningTail, mergeHydrated, sameList, sameMessage } from "../composables/hydration";
import { namesTurns, nextOpenerIndex, recoveryVerdict, savedEnding, type RecoveryVerdict } from "../composables/turnRecovery";
import { needsOlderTranscript, rewindHistoryIndex, transcriptHistoryIndex } from "../composables/rewind";
import { socketCloseOutcome } from "../composables/socketClose";
import { INTERJECTIONS, type Interjection } from "../speech/voiceConversation";
import { addPrompt, nextExpiry, promptId, readPrompt, syncPrompts, withoutExpired, type AwaitedApprover, type TurnPrompt } from "../composables/turnPrompts";
import {
  addUserInput, anchorStepFor, dropTurnInputs, expiredInputIds, isExpiredAnswer, nextExpiryAt, openInputsFor,
  outcomeOfChoice, placeUserInputs, readFieldErrors, readUserInputList, readUserInputRequest, readUserInputResolution,
  rehydrateUserInputs, removeUserInput, serverClockSkew, stepUserInputRecord,
  type UserInputFieldError, type UserInputMap, type UserInputResolution,
} from "../composables/userInputs";

export { sanitizeAssistantMessageContent } from "../composables/assistantContent";
export { defaultGatewayWsUrl, gatewayRestBaseUrl } from "@/composables/gatewayUrl";
export { GatewayHttpError } from "@/composables/httpErrors";

export interface TurnUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface TurnPerf {
  turnDurationMs: number;
  /** The main assistant's own model calls and their time: not those of the agents it delegated to. */
  llmCalls: number;
  llmTimeMs: number;
  toolIterations: number;
  finishReason: string;
  /**
   * Every model call made in the turn, by any agent (delegated specialists, their evidence
   * distillation, the routing and narration calls), and their tokens. A sum over calls: calls that
   * ran side by side each count, so the time can exceed the turn's duration. Absent from a gateway
   * that does not report them.
   */
  allModelCalls?: number;
  allModelTimeMs?: number;
  allPromptTokens?: number;
  allCompletionTokens?: number;
}


export interface InterventionAction {
  kind: "stop_turn" | "new_session" | "request_approval";
  label: string;
  prompt?: string;
}

export interface InterventionNotice {
  reasonCode: string;
  severity: "warn" | "error";
  summary: string;
  detail: string;
  toolName?: string;
  actions: InterventionAction[];
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: Date;
  statusText?: string;
  statusHistory?: string[];
  attachments?: Array<{
    filename: string;
    dataUrl?: string;
    relativePath?: string;
    externalUrl?: string;
    contentType?: string;
    previewMode?: "image" | "html" | "pdf" | "text" | "markdown" | "json" | "audio" | "video" | "mermaid" | "website" | "model" | "download";
    size?: number;
    isDirectory?: boolean;
    title?: string;
    sourceTool?: string;
    /** A video's first frame (data:image/jpeg), shown until the clip is played. */
    posterDataUrl?: string;
  }>;
  toolCalls?: Array<{ id?: string; name: string; args: Record<string, unknown>; result?: string; metadata?: Record<string, unknown> }>;
  guardrailEvents?: Array<{ type: string; details: string }>;
  blocked?: boolean;
  swarmState?: SwarmState;
  usage?: TurnUsage;
  perf?: TurnPerf;
  /** Main assistant chain-of-thought captured during the turn (collapsible in the UI). */
  reasoning?: string;
  /** Per-sub-agent chain-of-thought, surfaced behind a debug toggle. */
  subAgentReasoning?: Array<{ agent: string; text: string }>;
  /**
   * The turn as it happened, in order: each tool call (the orchestrator's own and those made
   * inside a delegated specialist) plus the runtime's narration between them. Recorded live
   * from the turn's events; absent on a message reloaded from the transcript, where it is
   * reconstructed from `toolCalls` instead.
   */
  steps?: TurnStep[];
  /** The turn this bubble belongs to — shared by every segment of a turn the user spoke into. */
  requestId?: string;
  /** A user message read inside a running turn rather than opening one. */
  midTurn?: boolean;
  /** An assistant segment the turn continued past after reading a mid-turn message; not its answer. */
  continued?: boolean;
  /** On a message sent into a running turn, or one that was to open a turn and did not get there: where it stands (see turnSegments). */
  steer?: SteerMark;
  /** What the model is given with it where the bubble shows less: what its pictures show. */
  forModel?: string;
  /** Made by this page and never saved on the server — an error note, a stopped stub (see hydration). */
  pageOnly?: boolean;
  /** A page-only note on a turn the user stopped: the server records no stop, only what the turn did. */
  stopped?: boolean;
  /** The language the turn is shown in, noted when it starts ("de" | "en"; composables/turnText.ts). */
  language?: TurnLanguage;
  /**
   * A message the turn posted while it worked — that it is looking for its tools, its plan, a step
   * that finished — not its answer. Saved on the server beside the turn; never read by the model.
   */
  progress?: boolean;
  /** What a scheduled task found, or how a computer's updates went, posted into this conversation by the gateway: no turn wrote it. */
  followUp?: FollowUpMark;
}

/** The mark of a scheduled task's post (the gateway's runtime/follow-up-mark.ts). */
export interface FollowUpMark {
  /** No scheduled task's: how the updates went on the linked computer `label`. */
  about?: "updates";
  scheduleId: string;
  label: string;
  jobId: string;
  /** Which run of the schedule this was, counted from 1. */
  run: number;
  /** The schedule ended with this run: it ran its one time, what it waited for happened, it used
   *  up its runs, or it kept failing. */
  ended?: "once" | "condition_met" | "max_runs" | "failed";
  failed?: boolean;
}

export interface SwarmTaskAttempt {
  agentName: string;
  status: "running" | "completed" | "partial" | "failed";
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  toolCount?: number;
  iterations?: number;
  toolNames?: string[];
}

export interface SwarmTaskState {
  id: string;
  title: string;
  status: "pending" | "running" | "completed" | "partial" | "failed" | "blocked";
  dependsOn: string[];
  selectedAgent?: string;
  attempts: SwarmTaskAttempt[];
  output?: string;
  error?: string;
}

export interface SwarmState {
  objective: string;
  startedAt: string;
  updatedAt: string;
  tasks: Record<string, SwarmTaskState>;
}

export interface SwarmRunRecord {
  id: string;
  sessionId: string;
  status: "ok" | "blocked" | "error";
  recordedAt: string;
  state: SwarmState;
}

export interface SwarmSessionHistory {
  sessionId: string;
  runCount: number;
  lastRecordedAt: string;
  lastStatus: SwarmRunRecord["status"];
  lastObjective: string;
}

export interface GatewaySession {
  id: string;
  channel: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
  /** Archived, but only parked by the gateway: the next message continues it. An older gateway does not say so. */
  resumable?: boolean;
  turns: number;
  messageCount: number;
  lastMessageAt?: string;
  preview?: string;
}

export interface GatewaySessionTranscriptMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: string;
  attachments?: ChatAttachment[];
  toolCalls?: Array<{ id?: string; name: string; args: Record<string, unknown>; result?: string; metadata?: Record<string, unknown> }>;
  swarmState?: SwarmState;
  /** A user message sent into a running turn; `content` is only what the user wrote. */
  midTurn?: true;
  steeringId?: string;
  /** An assistant segment followed by a mid-turn message of the same turn. */
  continued?: true;
  segmentStartedAt?: string;
  /**
   * The chat.send request id of the turn the entry belongs to — for a mid-turn message, the turn
   * that read it. Absent on an older server, in history saved before, and for turns no chat.send
   * started; the page then tells turns apart by their words.
   */
  requestId?: string;
  /** A progress message the turn posted while it worked (ChatMessage.progress). */
  progress?: true;
  /** A scheduled task's post (ChatMessage.followUp). */
  followUp?: FollowUpMark;
}

/** A message that was spoken, whose answer is read aloud (speech/useVoice.ts). */
export interface SpokenMark {
  spoken: true;
  /** What the person had heard of the answer they cut off; empty when that was not a word. */
  heardReply?: string;
}

/** What the browser keeps for this tab alone. Undefined where it is told to keep nothing for the site: even the look at it throws then. */
function tabStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
}

/** Open, or only parked by the gateway, which continues it with the next message. */
const takesMessages = (session: GatewaySession): boolean => !session.archivedAt || session.resumable === true;

interface SendMessageOptions {
  userMessageId?: string;
  spoken?: SpokenMark;
}

/** What one spoken exchange took, in milliseconds (POST /api/multimodal/voice-timing). */
export interface VoiceTiming {
  endSilenceMs?: number;
  transcribeMs?: number;
  answerMs?: number;
  synthesisMs?: number;
  firstSoundMs?: number;
  longestGapMs?: number;
  pieces?: number;
  /** How often the voice was held because of a sound, and how often it went on after it. */
  held?: number;
  wentOn?: number;
  /** How loud the microphone was while the voice played and nobody spoke; 100 is a quarter of full scale. */
  loudestLevel?: number;
  interrupted?: boolean;
  ackSpoken?: boolean;
}

interface GatewayAuditEvent {
  id: string;
  timestamp: string;
  type: string;
  sessionId?: string;
  data: Record<string, unknown>;
}

export type EffortTier = "low" | "medium" | "high" | "max";

/** Whether a render asks for the user's settings first ("ask") or goes ahead with the agent's ("auto"). */
export type ImageSettingsPrompt = "ask" | "auto";

/** How a message sent into a running turn fared — or "sent": it already went out as the next turn. */
export type SteerOutcome = SteerState | "sent";

export interface SessionEffortSettings {
  effort?: EffortTier;
  turnTimeoutSecOverride?: number;
  imageSettingsPrompt?: ImageSettingsPrompt;
}

export interface GatewaySessionTranscript {
  session: GatewaySession;
  transcript: GatewaySessionTranscriptMessage[];
  totalMessages: number;
  nextBeforeMessageId?: string;
  settings?: SessionEffortSettings;
  /** A turn is running on this session right now. */
  activeTurn?: boolean;
  /** That turn's requestId, while it runs — a page that did not start it can follow it by that. */
  activeTurnRequestId?: string;
  /** When that turn started (epoch ms). */
  activeTurnStartedAt?: number;
  /** Questions a running turn put to the user that are still waiting for an answer. */
  openUserInputs?: unknown[];
  /** Approvals and ask_user questions it waits for, each as the event that announced it. */
  openPrompts?: unknown[];
  /** The server's clock when it answered (epoch ms). */
  serverNow?: number;
  /**
   * Messages finished turns never read, kept by the server when the final status that lists them
   * found the connection that started the turn gone — until the session's next turn starts.
   */
  unreadSteering?: Array<{ id: string; text: string; requestId: string }>;
}

const SESSION_TRANSCRIPT_PAGE_SIZE = 100;
const CONNECT_TIMEOUT_MS = 10_000;
const HEARTBEAT_INTERVAL_MS = 25_000;
const HEARTBEAT_RPC_TIMEOUT_MS = 8_000;
const PENDING_TURN_LIVENESS_PROBE_TIMEOUT_MS = 8_000;
const RECONNECT_DELAY_MS = 3_000;
const TURN_RECOVERY_POLL_MS = 2_000;
// While the server confirms the lost turn is still running, its answer can be many minutes off;
// reading the transcript every two seconds for all of that would be wasted work.
const TURN_RECOVERY_RUNNING_POLL_MS = 5_000;
const TURN_RECOVERY_TIMEOUT_MS = 60_000;
/** From here on, reads of a lost turn that run out of time count as time gone by. */
const MAX_UNANSWERED_READS = 5;
/** What a call that got no reply in time fails with. */
const RPC_TIMEOUT = "RPC timeout";
const RPC_TIMEOUT_MS = 30_000;
const MAX_TRANSCRIPT_WAIT_MS = 120_000;
/** How many older transcript pages a Restart reads back to find the message it restarts from. */
const REWIND_MAX_TRANSCRIPT_PAGES = 5;
const TURN_STALL_WARNING_MS = 20_000;
const TURN_STALL_RECOVERY_MS = 45_000;
const TURN_DELEGATED_STALL_WARNING_MS = 60_000;
const TURN_DELEGATED_STALL_RECOVERY_MS = 120_000;
export interface FileToMarkdownResult {
  success: boolean;
  markdown?: string;
  title?: string;
  filename?: string;
  error?: string;
}

export interface SpeechToTextResult {
  text: string;
  language?: string;
  duration?: number;
  /** 0..1, how sure the recogniser was; absent from one that does not say. */
  confidence?: number;
}

/** A voice of a TTS-STT gateway, as /api/multimodal/voices lists it (multimodal/tts-stt-gateway.ts). */
export interface HubVoiceInfo {
  /** The reference to configure or send: "piper:de_DE-thorsten-medium", "saved:luna". */
  id: string;
  name: string;
  engine: string;
  kind: "builtin" | "custom" | "saved";
  language?: string;
}

/** A training job on a TTS-STT gateway (experimental piper training). */
export interface VoiceTrainingJob {
  id: string;
  status: string;
  progress?: number;
  modelName?: string;
  message?: string;
  currentEpoch?: number;
  totalEpochs?: number;
}

export interface SavedTtsVoice {
  voice_id: string;
  name: string;
  lang?: string;
  ref_text?: string;
}

export interface SavedTtsVoiceResult {
  status: string;
  voice_id: string;
  name: string;
  ref_text?: string;
  processing_time?: number;
}

export interface SceneInfo {
  name: string;
  description: string;
}

export interface ChatAttachment {
  filename: string;
  dataUrl?: string;
  relativePath?: string;
  externalUrl?: string;
  contentType?: string;
  previewMode?: "image" | "html" | "pdf" | "text" | "markdown" | "json" | "audio" | "video" | "mermaid" | "website" | "model" | "download";
  size?: number;
  isDirectory?: boolean;
  title?: string;
  sourceTool?: string;
  /** A video's first frame (data:image/jpeg), shown until the clip is played. */
  posterDataUrl?: string;
}

function cloneToolCalls(toolCalls: ChatMessage["toolCalls"]): ChatMessage["toolCalls"] {
  if (!toolCalls?.length) return undefined;
  return toolCalls.map((toolCall) => ({
    ...toolCall,
    args: { ...(toolCall.args ?? {}) },
    metadata: toolCall.metadata && typeof toolCall.metadata === "object"
      ? { ...toolCall.metadata }
      : undefined,
  }));
}

function cloneAttachments(attachments: ChatMessage["attachments"]): ChatMessage["attachments"] {
  if (!attachments?.length) return undefined;
  return attachments.map((attachment) => ({ ...attachment }));
}

function attachmentsForRpc(attachments: ChatMessage["attachments"]): ChatMessage["attachments"] {
  if (!attachments?.length) return undefined;
  return attachments.map(({ dataUrl: _dataUrl, posterDataUrl: _posterDataUrl, ...attachment }) => ({ ...attachment }));
}

function cloneGuardrailEvents(events: ChatMessage["guardrailEvents"]): ChatMessage["guardrailEvents"] {
  if (!events?.length) return undefined;
  return events.map((event) => ({ ...event }));
}

function cloneStatusHistory(history: ChatMessage["statusHistory"]): ChatMessage["statusHistory"] {
  if (!history?.length) return undefined;
  return [...history];
}

function normalizeHydratedMessages(input: ChatMessage[]): ChatMessage[] {
  return input.map((entry) => ({
    ...entry,
    timestamp: new Date(entry.timestamp),
    statusHistory: cloneStatusHistory(entry.statusHistory),
    attachments: cloneAttachments(entry.attachments),
    toolCalls: cloneToolCalls(entry.toolCalls),
    guardrailEvents: cloneGuardrailEvents(entry.guardrailEvents),
  }));
}

function inferContentTypeFromPath(path: string): string {
  const normalized = path.toLowerCase();
  if (normalized.endsWith(".html") || normalized.endsWith(".htm")) return "text/html; charset=utf-8";
  if (normalized.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (normalized.endsWith(".mmd") || normalized.endsWith(".mermaid")) return "text/vnd.mermaid; charset=utf-8";
  if (normalized.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (normalized.endsWith(".json")) return "application/json; charset=utf-8";
  if (normalized.endsWith(".pdf")) return "application/pdf";
  if (normalized.endsWith(".png")) return "image/png";
  if (normalized.endsWith(".jpg") || normalized.endsWith(".jpeg")) return "image/jpeg";
  if (normalized.endsWith(".gif")) return "image/gif";
  if (normalized.endsWith(".webp")) return "image/webp";
  if (normalized.endsWith(".svg")) return "image/svg+xml";
  if (normalized.endsWith(".wav")) return "audio/wav";
  if (normalized.endsWith(".mp3")) return "audio/mpeg";
  if (normalized.endsWith(".m4a")) return "audio/mp4";
  if (normalized.endsWith(".ogg")) return "audio/ogg";
  if (normalized.endsWith(".webm")) return "audio/webm";
  if (normalized.endsWith(".mp4")) return "video/mp4";
  if (normalized.endsWith(".glb")) return "model/gltf-binary";
  if (normalized.endsWith(".gltf")) return "model/gltf+json";
  if (normalized.endsWith(".stl")) return "model/stl";
  if (normalized.endsWith(".3mf")) return "model/3mf";
  return "application/octet-stream";
}

function inferPreviewMode(contentType: string): ChatAttachment["previewMode"] {
  if (contentType.startsWith("image/")) return "image";
  if (contentType.startsWith("audio/")) return "audio";
  if (contentType.startsWith("video/")) return "video";
  if (/^model\/(gltf|stl|3mf)/.test(contentType)) return "model";
  if (contentType.startsWith("text/html")) return "html";
  if (contentType.startsWith("application/pdf")) return "pdf";
  if (contentType.startsWith("application/json")) return "json";
  if (contentType.startsWith("text/markdown")) return "markdown";
  if (contentType.startsWith("text/vnd.mermaid")) return "mermaid";
  if (contentType.startsWith("text/")) return "text";
  return "download";
}

function filenameFromRelativePath(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function filenameFromExternalUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const lastSegment = parsed.pathname.split("/").filter(Boolean).pop();
    return lastSegment ? decodeURIComponent(lastSegment) : parsed.hostname;
  } catch {
    return "linked-source.html";
  }
}

export function buildToolAttachment(name: string, value: Record<string, unknown>): ChatAttachment | null {
  const outputPath = typeof value["outputPath"] === "string" ? value["outputPath"] : "";
  const dataUrl = typeof value["dataUrl"] === "string" ? value["dataUrl"] : undefined;
  const externalUrl = typeof value["externalUrl"] === "string"
    ? value["externalUrl"]
    : typeof value["sourceUrl"] === "string"
      ? value["sourceUrl"]
      : undefined;
  const filename = typeof value["filename"] === "string"
    ? value["filename"]
    : outputPath
      ? filenameFromRelativePath(outputPath)
      : externalUrl
        ? filenameFromExternalUrl(externalUrl)
      : dataUrl
        ? "generated-image.png"
        : "artifact";
  const contentType = typeof value["contentType"] === "string" && !(outputPath && value["contentType"] === "application/octet-stream")
    ? value["contentType"]
    : outputPath
      ? inferContentTypeFromPath(outputPath)
      : externalUrl
        ? "text/html; charset=utf-8"
      : dataUrl?.startsWith("data:")
        ? dataUrl.slice(5, dataUrl.indexOf(";"))
        : "application/octet-stream";
  const previewMode = typeof value["previewMode"] === "string"
    ? value["previewMode"] as ChatAttachment["previewMode"]
    : inferPreviewMode(contentType);
  const size = typeof value["bytes"] === "number"
    ? value["bytes"]
    : typeof value["size"] === "number"
      ? value["size"]
      : undefined;

  if (!outputPath && !dataUrl && !externalUrl) {
    return null;
  }

  if (name === "generate_image" && dataUrl?.startsWith("data:image/")) {
    return {
      filename,
      dataUrl,
      relativePath: outputPath || undefined,
      externalUrl,
      contentType,
      previewMode: "image",
      size,
      title: typeof value["title"] === "string" ? value["title"] : undefined,
      sourceTool: typeof value["sourceTool"] === "string" ? value["sourceTool"] : name,
    };
  }

  return {
    filename,
    dataUrl,
    relativePath: outputPath || undefined,
    externalUrl,
    contentType,
    previewMode,
    size,
    isDirectory: value["isDirectory"] === true,
    title: typeof value["title"] === "string" ? value["title"] : undefined,
    sourceTool: typeof value["sourceTool"] === "string" ? value["sourceTool"] : name,
    ...(previewMode === "video" && typeof value["posterDataUrl"] === "string" && value["posterDataUrl"].startsWith("data:image/")
      ? { posterDataUrl: value["posterDataUrl"] }
      : {}),
  };
}

function extractToolAttachments(name: string, metadata: unknown): ChatAttachment[] {
  if (!metadata || typeof metadata !== "object") {
    return [];
  }

  const attachments: ChatAttachment[] = [];
  const seen = new Set<string>();

  const visit = (value: unknown, inheritedToolName: string): void => {
    if (!value || typeof value !== "object") {
      return;
    }

    const entry = value as Record<string, unknown>;
    const toolName = typeof entry["sourceTool"] === "string" ? entry["sourceTool"] : inheritedToolName;
    const attachment = buildToolAttachment(toolName, entry);
    if (attachment) {
      const key = [attachment.relativePath ?? "", attachment.dataUrl ?? "", attachment.filename, attachment.sourceTool ?? ""].join("::");
      if (!seen.has(key)) {
        seen.add(key);
        attachments.push(attachment);
      }
    }

    const nestedArtifacts = entry["artifacts"];
    if (Array.isArray(nestedArtifacts)) {
      for (const nestedArtifact of nestedArtifacts) {
        visit(nestedArtifact, toolName);
      }
    }
  };

  visit(metadata, name);
  return attachments;
}

function buildAcceptedStatusMessage(data: Record<string, unknown>): string | null {
  const segments: string[] = [];
  const info = typeof data["info"] === "string" ? data["info"].trim() : "";
  if (info) {
    segments.push(info);
  }

  const activeFlags = data["activeFlags"];
  if (activeFlags && typeof activeFlags === "object") {
    const flags = activeFlags as Record<string, unknown>;
    const labels: string[] = [];
    if (flags["autoApprove"] === true) labels.push("auto-approve");
    if (typeof flags["maxIterations"] === "number") labels.push(`iter ${flags["maxIterations"]}`);
    if (typeof flags["agent"] === "string" && flags["agent"].trim()) labels.push(`agent ${flags["agent"].trim()}`);
    if (typeof flags["timeout"] === "number") labels.push(`timeout ${flags["timeout"]}s`);
    if (labels.length > 0) {
      segments.push(`Active overrides: ${labels.join(", ")}`);
    }
  }

  if (segments.length === 0) {
    return null;
  }

  return segments.join("\n");
}

export interface OrchestrationConfig {
  maxParallelSlices: number;
  subAgentToolCaps: Record<string, number>;
  coordinatorToolCaps: Record<string, number>;
  perTurnCaps: Record<string, number>;
}

export interface OrchestrationConfigResponse {
  config: OrchestrationConfig;
  defaults: OrchestrationConfig;
}

export interface SkillLibraryConfig {
  enabled: boolean;
  autoAuthor: boolean;
  minStepsToAuthor: number;
  maxInjected: number;
  retireBelowSuccessRate: number;
  retireMinUses: number;
  autoPromoteToScene: boolean;
}

export interface ToolPipelineConfig {
  enabled: boolean;
  maxSteps: number;
  maxTemplateOutputChars: number;
}

export interface SkillFeatureConfig {
  skillLibrary: SkillLibraryConfig;
  toolPipeline: ToolPipelineConfig;
}

export interface ManagedDocumentScope {
  scope: "session" | "user" | "workspace" | "unknown";
  source: string;
  relativePath?: string;
  contentType?: string;
  size?: number;
}
export interface ManagedDocument {
  id: string;
  title: string | null;
  chunkCount: number;
  createdAt: string | null;
  hasFile: boolean;
  /** Marked outdated (engram invalidation) — retrieval skips it; re-upload reinstates. */
  invalidated?: boolean;
  scopes: ManagedDocumentScope[];
}
export interface DocumentListResponse {
  documents: ManagedDocument[];
  engramAvailable: boolean;
  currentUser: string | null;
  /** Under multi-user auth, the caller's own user corpora by source: keyed by its account id, not
   *  by the name in `currentUser`. Absent with one operator. */
  currentUserSources?: string[];
}

export interface DocumentRagConfig {
  enabled: boolean;
  engramBaseUrl: string;
  engramApiKey?: string;
  ingestTimeoutMs: number;
  searchTimeoutMs: number;
  autoIngestAttachments: boolean;
  injectContext: boolean;
  retrievalTopK: number;
  candidateTopK: number;
  minRerankScore: number;
  maxContextChars: number;
  includeUserDocs: boolean;
  includeWorkspaceDocs: boolean;
  workspaceName: string;
}

export interface UserModelProfile {
  schemaVersion: 1;
  goals: string[];
  expertise: string[];
  workingStyle: string[];
  communication: string[];
  openQuestions: string[];
  revision: number;
  updatedAt: string;
  updatedBy: "user" | "assistant" | "system";
}

export interface UserModelInput {
  goals?: string[];
  expertise?: string[];
  workingStyle?: string[];
  communication?: string[];
  openQuestions?: string[];
  append?: boolean;
  reset?: boolean;
}

export interface MemoryCurationReport {
  totalRecords: number;
  duplicateClusters: number;
  removableDuplicates: number;
  staleVolatile: number;
  nudge: string;
}

export const useGatewayStore = defineStore("gateway", () => {
  const audit = useAuditStore();
  const notifications = useNotificationStore();
  const token = useStorage<string>("gc_token", "");
  const wsUrl = useStorage<string>("gc_ws_url", defaultGatewayWsUrl());
  const swarmRunsBySession = useStorage<Record<string, SwarmRunRecord[]>>("gc_swarm_runs", {});

  wsUrl.value = normalizeGatewayWsUrl(wsUrl.value);

  const connected = ref(false);
  const connecting = ref(false);
  /** The RPC methods this connection may call (hello-ok), or null while the gateway listed none. */
  const allowedMethods = ref<string[] | null>(null);
  /**
   * Whether this connection may call `method`: its role's methods, as the gateway listed them at the
   * handshake. The page offers a control only when it may (a viewer reads its chats and sends
   * nothing); the gateway still decides every call.
   */
  function mayCall(method: string): boolean {
    return rpcMethodAllowed(allowedMethods.value, method);
  }
  // True when the gateway reports the primary model endpoint is unreachable (a
  // local LM Studio/Ollama that isn't running yet) — the dashboard shows a banner
  // so a fresh install doesn't just fail every turn with an unexplained empty answer.
  const modelUnreachable = ref(false);
  let lastModelHealthAt = 0;
  const MODEL_HEALTH_INTERVAL_MS = 30_000;
  // Each tab has its own, for its next load too, and a new tab begins with the last one opened in any.
  // Shared, opening a chat in another tab made it this page's as well, with the messages, the running
  // turn and the approvals of the old one on screen, and what was typed under them went into the other
  // chat. In the tab's own entry "" is a page that shows no chat, which is not the same as no entry.
  const lastSessionId = useStorage<string | null>("gc_current_session_id", null, undefined, { listenToStorageChanges: false });
  // The figure on the desktop begins with none: it is there all day, and would follow what another window does.
  const beginsWith = (typeof window === "undefined" || window.location?.pathname !== "/companion") && lastSessionId.value;
  const tabSessionId = useStorage<string>("gc_tab_session_id", beginsWith || "", tabStorage(), { listenToStorageChanges: false });
  const currentSessionId = computed<string | null>({
    get: () => tabSessionId.value || null,
    set: (sessionId) => {
      tabSessionId.value = sessionId ?? "";
      lastSessionId.value = sessionId;
    },
  });
  const sessions = ref<GatewaySession[]>([]);
  const scenes = ref<SceneInfo[]>([]);
  const messages = ref<ChatMessage[]>([]);
  const currentSessionTranscriptTotalMessages = ref(0);
  const currentSessionTranscriptNextBeforeMessageId = ref<string | null>(null);
  const currentSessionTranscriptLoading = ref(false);
  // Per-session effort tier + optional time-limit override (composer-controlled,
  // persisted on the session). Hydrated on load; defaults to "medium" until known.
  const currentSessionEffort = ref<EffortTier>("medium");
  const currentSessionTimeLimitSec = ref<number | null>(null);
  const currentSessionImageSettingsPrompt = ref<ImageSettingsPrompt>("ask");
  const pendingRequestId = ref<string | null>(null);
  /**
   * The newest progress message that arrived live for the turn this page follows (agent.progress),
   * for the voice to speak. Not set for one read back from the transcript, which was posted earlier.
   */
  const liveProgress = ref<{ id: string; text: string; kind: string } | null>(null);
  // The session the pending turn runs in. The page shows one session at a time, and a turn goes
  // on running on the server when the user switches away: its events must never land in the
  // session on screen, and nothing typed there may steer or stop it.
  let pendingTurnSessionId: string | null = null;
  // Turns the page stopped following when the user switched sessions mid-turn, by session. Going
  // back while one still runs picks it up again. `connection` is the connection its events come
  // to — null when they never came here — so a turn left before a reconnect is followed by
  // reading the transcript, not by waiting for events that go to the connection that is gone.
  const detachedTurns = new Map<string, { requestId: string; connection: number | null }>();
  // The turn followServerTurn picked up from the transcript. What it did before is in its resumed
  // segments, not in the live bubble — which holds nothing at all when `transcriptOnly`: no event
  // of it ever comes here, and it is followed by reading the transcript alone.
  let pickedUpTurn: { requestId: string; transcriptOnly: boolean } | null = null;
  // What the audit log last told of a turn's work (applyAuditEventFallback), and by which call of the
  // turn's own: the line goes with that call.
  let auditLine: { requestId: string; text: string; tool?: string } | null = null;
  // Counts the connections this page has had; a turn's events come to the one it started on.
  let connectionEpoch = 0;
  // The session each turn this page sent or followed runs in. The list can still hold another
  // session's messages while the one switched to loads, and what was typed there must not run
  // as a turn here.
  const turnSessions = new Map<string, string>();
  // What turns in other sessions never read, kept until that session is on screen again — the
  // server hands it back only once, in the turn's final status, and nothing saves it.
  const unreadSteering = shallowReactive(new Map<string, ChatMessage[]>());
  /** Whose they are, and those on screen. */
  let wordsOf = holderOf(token.value);
  // Messages already sent on as the next turn (takeFollowUp), which no longer carry their mark.
  const sentAsFollowUp = new Set<string>();
  // Messages spoken into a running turn: the turn one of them opens is answered for the ear.
  const spokenSteers = new Set<string>();
  // The turn whose own tool events have been seen. From then on they are the record of its calls,
  // and the audit log's copies of the same calls are not applied on top of them.
  let liveToolEventsTurn: string | null = null;
  const streamingText = ref("");
  // Live chain-of-thought for the in-flight turn. streamingReasoning is the
  // main assistant's CoT; streamingSubAgentReasoning accumulates one entry per
  // delegated sub-agent reasoning event (shown behind a debug toggle).
  const streamingReasoning = ref("");
  const streamingSubAgentReasoning = ref<Array<{ agent: string; text: string }>>([]);
  const liveSwarmState = ref<SwarmState | null>(null);
  const syntheticSwarmState = ref<SwarmState | null>(null);
  const selectedSwarmRunId = ref<string | null>(null);
  const isStreaming = ref(false);   // true while text chunks are arriving

  // B7: coalesce per-token streaming appends into ONE reactive write per animation
  // frame. The message bubble re-parses + sanitizes the entire buffer on every
  // streamingText change (O(n) per token → O(n²) per reply); batching makes it
  // O(n) per frame. The rAF callback discards stale buffered text if the turn was
  // reset (isStreaming false); flushStreamTextNow() applies the residual eagerly
  // before the final message is built so the rendered text stays exact.
  let _pendingStreamText = "";
  let _streamRaf: number | null = null;
  function flushPendingStreamText(): void {
    _streamRaf = null;
    if (_pendingStreamText && isStreaming.value) streamingText.value += _pendingStreamText;
    _pendingStreamText = "";
  }
  function appendStreamText(text: string): void {
    if (!text) return;
    _pendingStreamText += text;
    if (_streamRaf !== null) return;
    if (typeof requestAnimationFrame === "function") _streamRaf = requestAnimationFrame(flushPendingStreamText);
    else flushPendingStreamText();
  }
  function flushStreamTextNow(): void {
    if (_streamRaf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(_streamRaf);
    _streamRaf = null;
    if (_pendingStreamText) { streamingText.value += _pendingStreamText; _pendingStreamText = ""; }
  }

  // Reasoning gets the same rAF coalescing as the text lane, and for the same reason: a
  // build turn emits tens of thousands of reasoning characters, and a reactive write per
  // token would re-render the panel on each one.
  //
  // It also gets something the text lane does not need — a bounded tail. Reasoning is a
  // live view of what an agent is doing right now, not a transcript; the full
  // chain-of-thought is already in the audit log. Retaining all of it would grow the
  // rendered DOM without bound on exactly the long runs where the panel matters most, so
  // each lane keeps its last REASONING_TAIL_CHARS and drops the rest from the head.
  const REASONING_TAIL_CHARS = 8_000;
  function boundedTail(existing: string, addition: string): string {
    const combined = existing + addition;
    return combined.length > REASONING_TAIL_CHARS ? combined.slice(-REASONING_TAIL_CHARS) : combined;
  }

  let _pendingReasoning = "";
  const _pendingSubAgentReasoning = new Map<string, string>();
  let _reasoningRaf: number | null = null;
  // The turn the buffered reasoning belongs to. A buffer is thrown away only when that turn is no
  // longer the live one (it ended, was stopped or was replaced). It used to be thrown away
  // whenever no answer TEXT had streamed yet — isStreaming is set by text chunks only — which is
  // every turn that thinks and calls tools before it writes: both lanes stayed empty for the
  // whole of a delegation, and only the last frame reached the finished message.
  let _reasoningTurn: string | null = null;
  function flushPendingReasoning(): void {
    _reasoningRaf = null;
    if (_reasoningTurn === null || _reasoningTurn !== pendingRequestId.value) {
      _pendingReasoning = "";
      _pendingSubAgentReasoning.clear();
      return;
    }
    if (_pendingReasoning) {
      streamingReasoning.value = boundedTail(streamingReasoning.value, _pendingReasoning);
      _pendingReasoning = "";
    }
    if (_pendingSubAgentReasoning.size > 0) {
      // One entry per agent, in first-seen order, so the panel shows a stable lane per
      // delegate rather than an interleaved scroll of everyone's thoughts.
      const next = streamingSubAgentReasoning.value.map(entry => ({ ...entry }));
      for (const [agent, text] of _pendingSubAgentReasoning) {
        const existing = next.find(entry => entry.agent === agent);
        if (existing) existing.text = boundedTail(existing.text, text);
        else next.push({ agent, text: boundedTail("", text) });
      }
      streamingSubAgentReasoning.value = next;
      _pendingSubAgentReasoning.clear();
    }
  }
  function scheduleReasoningFlush(): void {
    if (_reasoningRaf !== null) return;
    if (typeof requestAnimationFrame === "function") _reasoningRaf = requestAnimationFrame(() => flushPendingReasoning());
    else flushPendingReasoning();
  }
  function appendReasoning(text: string, agent?: string): void {
    if (!text) return;
    if (_reasoningTurn !== pendingRequestId.value) {
      // Another turn's leftovers never join this one's lanes.
      _pendingReasoning = "";
      _pendingSubAgentReasoning.clear();
      _reasoningTurn = pendingRequestId.value;
    }
    if (agent) _pendingSubAgentReasoning.set(agent, (_pendingSubAgentReasoning.get(agent) ?? "") + text);
    else _pendingReasoning += text;
    scheduleReasoningFlush();
  }
  function flushReasoningNow(): void {
    if (_reasoningRaf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(_reasoningRaf);
    _reasoningRaf = null;
    flushPendingReasoning();
  }

  const isError = ref(false);       // true when last turn ended in an error
  // One timer for the error flash: with one per failure, a blocked turn's 3 s timer cleared the
  // flash of an error that came a second later, two seconds into its five.
  let errorFlashTimer: ReturnType<typeof setTimeout> | null = null;
  function flashError(ms: number): void {
    if (errorFlashTimer) clearTimeout(errorFlashTimer);
    isError.value = true;
    errorFlashTimer = setTimeout(() => {
      errorFlashTimer = null;
      isError.value = false;
    }, ms);
  }
  function clearErrorFlash(): void {
    if (errorFlashTimer) clearTimeout(errorFlashTimer);
    errorFlashTimer = null;
    isError.value = false;
  }
  const turnLikelyStalled = ref(false);
  const authFailed = ref(false);    // true when connection was rejected due to bad token
  // True when the gateway accepted the sign-in but a route policy keeps its role off the live
  // dashboard (close code 4403). The token stays; reconnecting would only be refused again.
  const accessDenied = ref(false);
  // True from a lost connection until it is back or given up on. Between two attempts neither
  // `connected` nor `connecting` is set, and the shell took that for "signed out": a login screen
  // covered the app for the whole wait of every reconnect.
  const reconnecting = ref(false);
  const pendingIntervention = ref<InterventionNotice | null>(null);

  interface PendingRpc {
    resolve: (payload: unknown) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }

  interface PendingTurnRecovery {
    /**
     * The turn being recovered. Recovery answers for that turn only: a Stop or a new message
     * while it waits ends it, and a result that arrives later must not land on the next turn.
     */
    requestId: string;
    sessionId: string;
    baselineTotalMessages: number;
    startedAt: number;
    /** The user's message that opened the turn, to find the turn in a transcript that names no turns. */
    openerText?: string;
    /** The user pressed Stop and the server said the turn runs no longer (cancelTurn). */
    stopped?: boolean;
    /** How many reads ran out of time since the last reply. */
    unanswered?: number;
    /**
     * The server accepted the turn (chat.send) before the connection dropped, so it has the
     * turn's opening message: a later one in the transcript came after it, not instead of it.
     */
    openerSaved?: boolean;
    /**
     * Its final status came to this page (endUnlessReplaced), with what it never read: no
     * connection dropped. `data`, the status itself, when a lost connection cut the read short:
     * a turn the read does not show landed says how it ended by that.
     */
    finalStatus?: { leftovers: SteeringEntry[]; data?: Record<string, unknown> };
  }

  /**
   * What turns wait for from the person, in every chat this page hears of (composables/turnPrompts.ts).
   * One lives here from its event or a list of the gateway's until its answer, its deadline or the end
   * of its turn. A lost connection ends none: the turn waits on, and the next handshake lists it again.
   */
  const openPrompts = shallowRef<TurnPrompt[]>([]);
  const promptsHere = computed(() => openPrompts.value.filter((prompt) => prompt.sessionId === currentSessionId.value));
  /** The chat page is on screen (pages/Chat.vue sets it): the cards are there and nowhere else. */
  const chatOnScreen = ref(false);
  /** The page with a stage is on screen (pages/Stage.vue sets it): what is sent asks for an answer made for one. */
  const stageOnScreen = ref(false);
  // The gateway reads the prompt of a stage's turn ahead, once it knows that one is in use: said with every
  // connection, since a gateway that has just started knows nothing (core agent/cache-warmer.ts).
  watch(() => connected.value && stageOnScreen.value && mayCall("stage.open"), (open) => {
    if (open) void rpc("stage.open").catch(() => undefined);
  });
  const pendingApprovals = computed(() => promptsHere.value.filter((prompt) => prompt.kind === "approval"));
  /** What waits in this chat for the person at this page, by its id: not what is asked of somebody else, for whom
   *  an admin may answer. */
  const waitsForMe = computed(() => promptsHere.value.filter((prompt) => prompt.kind !== "approver" && prompt.askedOf === undefined).map(promptId));
  // The oldest first. The newest took the place of one that was still open, under the person's cursor.
  const pendingApproval = computed(() => pendingApprovals.value[0] ?? null);
  /** The agent's questions that wait for an answer, in any chat. */
  const openQuestions = computed(() => openPrompts.value.filter((prompt) => prompt.kind === "question"));
  const pendingInputRequest = computed(() => openQuestions.value.find((prompt) => prompt.sessionId === currentSessionId.value) ?? null);
  /** How the latest approvals were answered: by a click on this page, or anywhere, as the gateway tells. */
  const approvalAnswers = new Map<string, { approved: boolean; clicked: boolean }>();
  const MAX_APPROVAL_ANSWERS = 50;
  function noteApprovalAnswer(id: string, answer: { approved: boolean; clicked: boolean }): void {
    approvalAnswers.set(id, answer);
    while (approvalAnswers.size > MAX_APPROVAL_ANSWERS) approvalAnswers.delete(approvalAnswers.keys().next().value!);
  }
  /** How this approval was answered; null when it was not, or this page does not know. */
  const approvalAnswer = (id: string): { approved: boolean; clicked: boolean } | null => approvalAnswers.get(id) ?? null;
  /** The notice the open intervention banner put up, closed with the banner. */
  let interventionNoticeId: string | null = null;
  watch(pendingIntervention, (next) => {
    if (next || !interventionNoticeId) return;
    notifications.dismiss(interventionNoticeId);
    interventionNoticeId = null;
  });
  // Structured questions (the image settings card), keyed by inputId. Separate from the ask_user
  // banner on purpose: that banner takes over the composer, and a settings card must not — the
  // user can keep steering while it waits.
  const userInputs = ref<UserInputMap>({});
  // The engine the user picked on a card, from the moment the answer goes out until the card is
  // settled here — which the server's "resolved" event does before its reply arrives.
  const chosenSettings = new Map<string, { tier?: string; expectedSeconds?: number }>();
  let userInputExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The card whose full form is open. The page draws it, so it survives its card being re-mounted. */
  const configuringUserInputId = ref<string | null>(null);
  const pendingTurnRecovery = ref<PendingTurnRecovery | null>(null);
  // The turn the user asked to stop. Its own final status can still arrive as "blocked", and
  // what it never read must not then go out as though it had ended on its own.
  let stoppedRequestId: string | null = null;
  // The turn whose Stop nobody could be told of. It goes on until somebody can (tellStop), a page loaded anew included.
  const keptStop = useStorage("gc_tab_unheard_stop", { turn: "", by: "" }, tabStorage(), { listenToStorageChanges: false });
  const unheardStop = computed<string | null>({
    get: () => (keptStop.value.turn && keptStop.value.by === (accountOf(token.value) ?? "") ? keptStop.value.turn : null),
    set: (turn) => { keptStop.value = { turn: turn ?? "", by: accountOf(token.value) ?? "" }; },
  });
  /** The turn on screen is to be stopped as soon as the connection is back. */
  const stopUnheard = computed(() => unheardStop.value !== null && unheardStop.value === pendingRequestId.value);
  // The newest turn this page sent that the server accepted (chat.send's reply).
  let acceptedRequestId: string | null = null;
  // The turn whose final status endUnlessReplaced lands, once a read said nothing replaced it.
  let finalStatusRead: string | null = null;
  // Final statuses endUnlessReplaced holds while it reads the session, by turn. The turn has
  // ended: a Stop or a message typed meanwhile lands its status as it came.
  const heldFinalStatuses = new Map<string, Record<string, unknown>>();
  // The last turn's thinking setting, for the turn made of messages the previous one never read.
  let lastEnableThinking: boolean | undefined;
  let heldSendTimer: ReturnType<typeof setTimeout> | null = null;
  const notificationsSubscribed = ref(false);
  let noticesKnown: { since(): string | undefined; until(time: string): void } | null = null;

  let ws: WebSocket | null = null;
  const pendingRpcs = new Map<string, PendingRpc>();
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let turnRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let turnStallWarningTimer: ReturnType<typeof setTimeout> | null = null;
  let turnStallRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatInFlight = false;
  let turnRecoveryInFlight = false;
  let lifecycleHooksInstalled = false;
  let consecutiveReconnects = 0;
  const MAX_RECONNECT_ATTEMPTS = 12;
  const MAX_RECONNECT_DELAY_MS = 30_000;

  function clearReconnectTimer(): void {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearConnectTimeout(): void {
    if (connectTimeoutTimer) {
      clearTimeout(connectTimeoutTimer);
      connectTimeoutTimer = null;
    }
  }

  function stopHeartbeat(): void {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    heartbeatInFlight = false;
  }

  function clearTurnRecoveryTimer(): void {
    if (turnRecoveryTimer) {
      clearTimeout(turnRecoveryTimer);
      turnRecoveryTimer = null;
    }
  }

  function clearTurnStallTimers(): void {
    if (turnStallWarningTimer) {
      clearTimeout(turnStallWarningTimer);
      turnStallWarningTimer = null;
    }
    if (turnStallRecoveryTimer) {
      clearTimeout(turnStallRecoveryTimer);
      turnStallRecoveryTimer = null;
    }
  }

  function clearTurnStallState(): void {
    clearTurnStallTimers();
    turnLikelyStalled.value = false;
  }

  function clearPendingTurnRecovery(): void {
    clearTurnRecoveryTimer();
    pendingTurnRecovery.value = null;
    turnRecoveryInFlight = false;
  }

  function closeActiveSocket(reason?: string): void {
    const activeSocket = ws;
    if (!activeSocket) return;
    ws = null;
    try {
      activeSocket.close(4000, reason);
    } catch {
      activeSocket.close();
    }
  }

  function scheduleReconnect(delayMs?: number): void {
    if (reconnectTimer) return;
    if (!token.value || authFailed.value || accessDenied.value) {
      reconnecting.value = false;
      return;
    }
    if (consecutiveReconnects >= MAX_RECONNECT_ATTEMPTS) {
      console.warn(`[gateway] gave up reconnecting after ${MAX_RECONNECT_ATTEMPTS} attempts`);
      reconnecting.value = false;
      return;
    }
    reconnecting.value = true;
    const backoff = delayMs ?? Math.min(
      RECONNECT_DELAY_MS * Math.pow(1.5, consecutiveReconnects),
      MAX_RECONNECT_DELAY_MS,
    );
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!token.value || authFailed.value || accessDenied.value) reconnecting.value = false;
      if (!token.value || authFailed.value || accessDenied.value || connected.value || connecting.value) return;
      consecutiveReconnects++;
      connect();
    }, backoff);
  }

  async function probePendingTurnLiveness(requestId: string): Promise<{ connectionHealthy: boolean; requestActive: boolean }> {
    if (!connected.value || !ws || ws.readyState !== WebSocket.OPEN) {
      return { connectionHealthy: false, requestActive: false };
    }

    try {
      const status = await rpc("gateway.status", { requestId }, PENDING_TURN_LIVENESS_PROBE_TIMEOUT_MS) as Record<string, unknown>;
      return {
        connectionHealthy: true,
        requestActive: status["activeTurn"] === true,
      };
    } catch {
      return { connectionHealthy: false, requestActive: false };
    }
  }

  /** A turn that waits for an answer, or for an approver, sends no progress. Its silence is no stall,
   *  as long as the connection the answer goes over is there. */
  function turnWaitsOnUser(): boolean {
    return promptsHere.value.length > 0 || openInputsFor(userInputs.value, currentSessionId.value, Date.now()).length > 0;
  }

  async function warnAboutPossiblyStalledTurn(delegated: boolean): Promise<void> {
    const requestId = pendingRequestId.value;
    if (!requestId) return;

    const liveness = await probePendingTurnLiveness(requestId);
    if (pendingRequestId.value !== requestId) return;

    if (liveness.connectionHealthy && (liveness.requestActive || turnWaitsOnUser())) {
      turnLikelyStalled.value = false;
      armPendingTurnWatchdog();
      return;
    }

    turnLikelyStalled.value = true;
    updateStreamingStatus(
      delegated ? turnText.stalledDelegated(liveLanguage()) : turnText.stalled(liveLanguage()),
      { appendHistory: false },
    );
  }

  async function recoverFromStalledTurn(): Promise<void> {
    const requestId = pendingRequestId.value;
    if (!requestId) {
      clearTurnStallState();
      return;
    }

    const liveness = await probePendingTurnLiveness(requestId);
    if (pendingRequestId.value !== requestId) {
      clearTurnStallState();
      return;
    }

    const waits = turnWaitsOnUser();
    if (liveness.connectionHealthy && (liveness.requestActive || waits)) {
      turnLikelyStalled.value = false;
      if (!waits) updateStreamingStatus(turnText.stillGenerating(liveLanguage()), { appendHistory: false });
      armPendingTurnWatchdog();
      return;
    }

    turnLikelyStalled.value = true;
    updateStreamingStatus(turnText.reconnecting(liveLanguage()), { appendHistory: true });

    beginPendingTurnRecovery();
    stopHeartbeat();
    connected.value = false;
    connecting.value = false;
    rejectPendingRpcs("Connection stalled");
    closeActiveSocket("Turn stalled");
    scheduleReconnect(0);
  }

  /** A call got no reply. The connection can be dead without the page knowing: looked at now, not only when the watchdog is next due. */
  function checkConnection(): void {
    if (connected.value) void recoverFromStalledTurn();
  }

  const DELEGATION_TOOL_NAMES = new Set(["delegate_to_agent", "parallel_delegate", "run_task_graph"]);

  function hasActiveWorkInFlight(): boolean {
    const pendingToolCalls = turnBubbles(messages.value, pendingRequestId.value)
      .flatMap((bubble) => bubble.toolCalls?.filter((tc) => tc.result === undefined) ?? []);
    const hasActiveDelegation = pendingToolCalls.some((tc) => DELEGATION_TOOL_NAMES.has(tc.name));
    const hasPendingToolCall = pendingToolCalls.length > 0;
    const activeSwarmTask = Object.values((liveSwarmState.value ?? syntheticSwarmState.value)?.tasks ?? {}).some((task) => task.status === "running" || task.status === "pending");
    return hasActiveDelegation || hasPendingToolCall || activeSwarmTask;
  }

  function getPendingTurnWatchdogDelays(): { warningMs: number; recoveryMs: number; delegated: boolean } {
    const delegated = hasActiveWorkInFlight();
    return delegated
      ? {
          warningMs: TURN_DELEGATED_STALL_WARNING_MS,
          recoveryMs: TURN_DELEGATED_STALL_RECOVERY_MS,
          delegated: true,
        }
      : {
          warningMs: TURN_STALL_WARNING_MS,
          recoveryMs: TURN_STALL_RECOVERY_MS,
          delegated: false,
        };
  }

  function armPendingTurnWatchdog(): void {
    clearTurnStallTimers();
    if (!pendingRequestId.value) {
      turnLikelyStalled.value = false;
      return;
    }

    const { warningMs, recoveryMs, delegated } = getPendingTurnWatchdogDelays();

    turnStallWarningTimer = setTimeout(() => {
      void warnAboutPossiblyStalledTurn(delegated);
    }, warningMs);

    turnStallRecoveryTimer = setTimeout(() => {
      // A read of the turn that is out finds out by itself whether the connection is there.
      if (!turnRecoveryInFlight) void recoverFromStalledTurn();
    }, recoveryMs);
  }

  function notePendingTurnActivity(): void {
    if (!pendingRequestId.value) return;
    turnLikelyStalled.value = false;
    armPendingTurnWatchdog();
  }

  /** Dials now, where the next try may be half a minute away. */
  function resumeConnection(): void {
    if (!token.value || authFailed.value || accessDenied.value) return;
    if (connected.value || connecting.value) return;
    connect();
  }

  function installLifecycleHooks(): void {
    if (lifecycleHooksInstalled || typeof window === "undefined") return;
    lifecycleHooksInstalled = true;

    window.addEventListener("online", resumeConnection);
    window.addEventListener("focus", resumeConnection);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        resumeConnection();
      }
    });
  }

  // Poll the authed subsystem health for the primary-model reachability signal.
  // Failures to reach the health endpoint are ignored (connection issues surface
  // elsewhere) — only a definitive "unavailable" from the gateway flips the flag.
  async function checkModelHealth(): Promise<void> {
    lastModelHealthAt = Date.now();
    try {
      const res = await authorizedFetch("/api/health/subsystems");
      const report = await res.json() as { checks?: Array<{ name: string; status: string }> };
      const model = report.checks?.find((c) => c.name === "primary_model");
      if (model) modelUnreachable.value = model.status === "unavailable";
    } catch { /* leave the flag as-is */ }
  }

  function startHeartbeat(): void {
    stopHeartbeat();
    void checkModelHealth(); // immediate check on (re)connect
    heartbeatTimer = setInterval(async () => {
      if (!connected.value || !ws || ws.readyState !== WebSocket.OPEN) return;
      // Throttled model-health poll (much slower than the heartbeat itself).
      if (Date.now() - lastModelHealthAt > MODEL_HEALTH_INTERVAL_MS) void checkModelHealth();
      // Every reply waits behind a transcript on its way: asked meanwhile, a slow line read as a dead one.
      if (pendingRequestId.value || heartbeatInFlight || currentSessionTranscriptLoading.value) return;
      heartbeatInFlight = true;
      try {
        await rpc("gateway.status", undefined, HEARTBEAT_RPC_TIMEOUT_MS);
      } catch {
        stopHeartbeat();
        closeActiveSocket("Heartbeat timeout");
        connected.value = false;
        connecting.value = false;
        rejectPendingRpcs("Heartbeat timeout");
        scheduleReconnect();
      } finally {
        heartbeatInFlight = false;
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  function rejectPendingRpcs(message: string): void {
    for (const [id, pendingRpc] of pendingRpcs) {
      clearTimeout(pendingRpc.timeout);
      pendingRpc.reject(new Error(message));
      pendingRpcs.delete(id);
    }
  }

  function scheduleTurnRecovery(delayMs = TURN_RECOVERY_POLL_MS): void {
    if (turnRecoveryTimer || !pendingTurnRecovery.value) return;
    turnRecoveryTimer = setTimeout(() => {
      turnRecoveryTimer = null;
      void recoverPendingTurn();
    }, delayMs);
  }

  /** The user's message that opened the pending turn — not one sent into it while it ran. */
  function pendingTurnOpenerText(): string | undefined {
    const liveIndex = messages.value.findIndex((message) => message.id === "streaming");
    for (let index = (liveIndex >= 0 ? liveIndex : messages.value.length) - 1; index >= 0; index -= 1) {
      const message = messages.value[index]!;
      if (message.role === "user" && !message.midTurn && !message.steer) return message.content;
    }
    return undefined;
  }

  function beginPendingTurnRecovery(): void {
    const requestId = pendingRequestId.value;
    if (!requestId) return;

    const sessionId = pendingTurnSessionId ?? currentSessionId.value;
    if (!sessionId) {
      failPendingTurn("Connection lost while waiting for a response. Please try again.");
      return;
    }

    if (pendingTurnRecovery.value?.requestId !== requestId) {
      clearPendingTurnRecovery();
      pendingTurnRecovery.value = {
        requestId,
        sessionId,
        baselineTotalMessages: currentSessionTranscriptTotalMessages.value,
        startedAt: Date.now(),
        openerText: pendingTurnOpenerText(),
        openerSaved: acceptedRequestId === requestId,
      };
      insertSystemFeedbackMessage("Connection lost. Reconnecting and recovering the active turn.");
    }

    liveSwarmState.value = null;
    syntheticSwarmState.value = null;
    isStreaming.value = false;
    clearTurnStallTimers();
  }

  /** Whether a recovery still speaks for the turn on screen — a Stop or a new message ends it. */
  function recoveryIsCurrent(recovery: PendingTurnRecovery): boolean {
    return pendingTurnRecovery.value?.requestId === recovery.requestId && pendingRequestId.value === recovery.requestId;
  }

  async function recoverPendingTurn(): Promise<void> {
    const recovery = pendingTurnRecovery.value;
    if (!recovery || !connected.value || turnRecoveryInFlight) return;
    if (!recoveryIsCurrent(recovery)) {
      clearPendingTurnRecovery();
      return;
    }

    turnRecoveryInFlight = true;
    try {
      const listedAt = Date.now();
      const result = await getSessionTranscript(recovery.sessionId, { limit: SESSION_TRANSCRIPT_PAGE_SIZE });
      recovery.unanswered = 0;
      // The user stopped the turn, sent another or switched away while this was out: whatever it
      // says is about a turn no longer on screen.
      if (!recoveryIsCurrent(recovery)) return;
      // A question the turn put while the connection was down is still waiting on the server.
      rehydrateOpenUserInputs(recovery.sessionId, result.openUserInputs, listedAt, result.serverNow);
      takeOverPrompts(result, listedAt, recovery.sessionId);

      // Archived, it runs no more: it ends as the read says it did, else as the transcript shows it.
      // Ended as the transcript shows it whatever the read said, a turn another tab's message had
      // replaced read as "completed without a text summary" (review of round 4, D #6).
      if (result.session.archivedAt) {
        if (!endRecoveredTurn(recovery, result, readRecoveryVerdict(recovery, result))) finishRecoveredTurn(recovery, result);
        return;
      }

      const verdict = readRecoveryVerdict(recovery, result);
      if (endRecoveredTurn(recovery, result, verdict)) return;

      if (verdict === "lost") {
        clearPendingTurnRecovery();
        if (recovery.stopped) failPendingTurn("Turn cancelled by user.", false, [], true);
        else failRecoveredTurn(recovery, "The connection dropped and the turn ended without an answer. Please try again.");
        // Sent over a line that was dead already, the message that was to open the turn never got there.
        if (!recovery.openerSaved && !result.transcript.some(({ requestId }) => requestId === recovery.requestId)) {
          offerAgain((message) => message.requestId === recovery.requestId, "The connection was lost before it arrived.");
        }
        return;
      }

      if (verdict === "running") {
        // Alive on the server, but its events went to the connection that was lost. Its answer
        // is read from the transcript once it lands; until then this is not a timeout.
        recovery.startedAt = Date.now();
        // A turn picked up by reading the transcript lost no connection here (a reload, a second
        // tab): its steps move with each read.
        if (readsTranscriptOnly(recovery.requestId)) refreshPickedUpTurn(recovery.requestId, result);
        updateStreamingStatus(runningLine(recovery.requestId, liveLanguage(), turnText.reconnected(liveLanguage())), { appendHistory: false });
        scheduleTurnRecovery(TURN_RECOVERY_RUNNING_POLL_MS);
        return;
      }

      // A turn waiting on the user's answer is not a lost turn: it cannot reply before they do,
      // and giving up here would take their open card away with it.
      if (turnWaitsOnUser()) recovery.startedAt = Date.now();

      if (Date.now() - recovery.startedAt >= TURN_RECOVERY_TIMEOUT_MS) {
        clearPendingTurnRecovery();
        failRecoveredTurn(recovery, "Connection was lost and the active turn could not be recovered. Please try again.");
        return;
      }

      scheduleTurnRecovery();
    } catch (error) {
      if (!recoveryIsCurrent(recovery)) return;
      // A Stop is not kept waiting on a read that failed: the turn has ended either way.
      if (recovery.stopped) {
        clearPendingTurnRecovery();
        failPendingTurn("Turn cancelled by user.", false, [], true);
        return;
      }
      // Without a reply it says nothing of the turn, only of the connection: given up here, a turn that
      // still ran was told to be lost, and its open card went with it. A refusal is a reply. Not for
      // ever, though: where no read ever comes in time, the page would read and reconnect without end.
      // One cut off with its connection does not count: on a train each may be, for minutes.
      const ranOut = error instanceof Error && error.message === RPC_TIMEOUT;
      if (ranOut) recovery.unanswered = (recovery.unanswered ?? 0) + 1;
      if (!connected.value || (ranOut && (recovery.unanswered ?? 0) < MAX_UNANSWERED_READS)) {
        recovery.startedAt = Date.now();
        checkConnection();
      }
      if (Date.now() - recovery.startedAt >= TURN_RECOVERY_TIMEOUT_MS) {
        clearPendingTurnRecovery();
        failRecoveredTurn(recovery, "Connection was lost and the active turn could not be recovered. Please try again.");
        return;
      }

      scheduleTurnRecovery();
    } finally {
      turnRecoveryInFlight = false;
    }
  }

  /**
   * End a recovered turn the transcript does not show landed: by its own final status when that
   * came here before the connection dropped (endUnlessReplaced). The page had "Provider
   * unreachable", and said the connection had dropped (review of round 5, D R2).
   *
   * What the turn never read is marked undelivered first, and the status lands without it: after
   * a lost connection nothing is sent on unasked (finishRecoveredTurn). A "blocked" status lands
   * as a turn that ended on its own, and sent them out as the next turn (review of round 6, D I1).
   */
  function failRecoveredTurn(recovery: PendingTurnRecovery, errorText: string): void {
    const status = recovery.finalStatus;
    if (!status?.data) {
      failPendingTurn(errorText);
      return;
    }
    messages.value = markUnread(messages.value, recovery.requestId, status.leftovers, "undelivered", {
      at: new Date(),
      newId: () => crypto.randomUUID(),
      error: "The turn ended before it read this.",
    });
    landHeldStatus({ ...status.data, unconsumedSteering: [] });
  }

  /** What a read of the session says of the turn the page recovers. */
  function readRecoveryVerdict(recovery: PendingTurnRecovery, result: GatewaySessionTranscript): RecoveryVerdict {
    return recoveryVerdict({
      activeTurn: result.activeTurn,
      transcript: result.transcript,
      totalMessages: result.totalMessages,
      baselineTotalMessages: recovery.baselineTotalMessages,
      openerText: recovery.openerText,
      // A turn the server runs under another name is the message from another tab that
      // replaced this one — and so, after a Stop the server says found nothing running, is
      // any turn running there. Waited on as this one, it kept the page spinning this turn's
      // steps until that turn ended too, then said the connection had dropped (review of
      // round 3, D #1).
      requestId: recovery.requestId,
      activeTurnRequestId: result.activeTurnRequestId,
      stopped: recovery.stopped,
      // Read from the transcript, or accepted by the server before the connection dropped. The
      // page's own turn, replaced by another tab's message that ended before the reconnect, said
      // the connection had dropped and hid that message and its answer (review of round 4, D #4).
      openerSaved: recovery.openerSaved === true || readsTranscriptOnly(recovery.requestId),
    });
  }

  /** End the recovered turn when the read says it has ended: true when it did. */
  function endRecoveredTurn(recovery: PendingTurnRecovery, result: GatewaySessionTranscript, verdict: RecoveryVerdict): boolean {
    if (verdict !== "landed" && verdict !== "moved-on") return false;
    const saved = savedEnding(result.transcript, recovery);
    finishRecoveredTurn(recovery, result, {
      // A Stop on a turn that had ended keeps its note unless what the server saved ends in an
      // answer: taken for one, its partial step read as a success (review of round 3, D #2). A
      // turn another tab's message replaced is noted as replaced unless it ends in an answer —
      // between two calls as well as in one: noted only when cut in a call, a turn replaced
      // between two steps read as "completed without a text summary" (review of round 4, D #3).
      ending: recovery.stopped ? (saved === "answer" ? undefined : "stopped") : verdict === "moved-on" && saved !== "answer" ? "replaced" : undefined,
      movedOn: verdict === "moved-on",
    });
    return true;
  }

  /**
   * The lost turn is over and the transcript has its answer: show the transcript. The live
   * bubble goes with the turn, and a message the turn never read is marked undelivered — it is
   * not known how the turn ended, so nothing is sent on unasked.
   *
   * `ending`, when what the server saved of the turn is not how it ended: the user's Stop, or a
   * message from another tab that replaced it. Its note goes where the live bubble was, holding
   * the step it ended in, before the transcript is merged — which then places it (hydration).
   *
   * `movedOn`, when the session went on to a turn opened after this one. One still running there
   * is followed, as a reload would: the page no longer looks idle while it runs, and a message
   * typed here steers it — sent as a new turn, it stopped that turn on the server (review of
   * round 3, D #1).
   */
  function finishRecoveredTurn(
    recovery: PendingTurnRecovery,
    result: GatewaySessionTranscript,
    options: { ending?: "stopped" | "replaced"; movedOn?: boolean } = {},
  ): void {
    if (options.ending === "stopped") failPendingTurn("Turn cancelled by user.", false, [], true);
    else if (options.ending === "replaced") landReplacedTurn(recovery.requestId, true);
    currentSessionId.value = takesMessages(result.session) ? recovery.sessionId : null;
    currentSessionTranscriptTotalMessages.value = result.totalMessages;
    currentSessionTranscriptNextBeforeMessageId.value = result.nextBeforeMessageId ?? null;
    const runsOn = options.movedOn === true && result.activeTurn === true;
    const fetched = mapTranscriptMessages(runsOn ? markRunningTail(result.transcript) : result.transcript);
    // The turn's segments the server has moved past, or saved as how it ended, are the page's
    // stale copies: the server's stand.
    const local = withoutOutdatedSegments(messages.value.filter((message) => message.id !== "streaming"), recovery.requestId, fetched);
    const merged = mergeHydrated(fetched, local, {
      knownBefore: new Set(local.map((message) => message.id)),
      sameSession: true,
    });
    messages.value = markUnread(merged, recovery.requestId, recovery.finalStatus?.leftovers ?? [], "undelivered", {
      at: new Date(),
      newId: () => crypto.randomUUID(),
      // Picked up after a reload or in a second tab, or ended with a status that came here: no
      // connection of this page dropped.
      error: readsTranscriptOnly(recovery.requestId) || recovery.finalStatus
        ? "The turn ended before it read this."
        : "The connection dropped and the turn ended before it read this.",
    });
    pendingRequestId.value = null;
    // Sent from another tab or connection, it has no bubble here; the server kept it (session.get).
    restoreServerUnread(recovery.sessionId, result.unreadSteering);
    // What this turn never read was typed before the message that opened the turn after it, and
    // goes above that message: a bubble this page already had for it as well as one just restored.
    // Only this turn's: another turn's leftovers can be the newer turn's own, and above its
    // message they read as typed before it (review of round 4, D #1 and #2). The message is the
    // first the transcript has after this turn's, by its id: the newest, with two turns opened
    // since, put them below the first one's message and work (review of round 5, D E1).
    const nextOpener = options.movedOn ? nextOpenerIndex(result.transcript, recovery) : -1;
    if (nextOpener >= 0) messages.value = unreadAbove(messages.value, recovery.requestId, result.transcript[nextOpener]!.id);
    applyCurrentSessionRunSelection(currentSessionId.value ?? recovery.sessionId);
    dropQuestionsOfTurn(recovery.requestId);
    pendingIntervention.value = null;
    streamingText.value = "";
    streamingReasoning.value = "";
    streamingSubAgentReasoning.value = [];
    liveSwarmState.value = null;
    syntheticSwarmState.value = null;
    isStreaming.value = false;
    if (options.ending !== "stopped") clearErrorFlash();
    clearTurnStallState();
    clearPendingTurnRecovery();
    const next = runsOn && !result.session.archivedAt ? serverTurnToFollow(recovery.sessionId, result) : null;
    if (next && next.requestId !== recovery.requestId) followServerTurn(next.requestId, recovery.sessionId, next);
  }

  /**
   * The final status of a turn this page follows live and did not stop ("blocked" or "error"):
   * landed as it came — unless the session runs another turn now. A message from another tab
   * ends the turn so (chat.send stops the turn running on the session); landed, it left the page
   * idle while that tab's turn ran, and a message typed next went out as a new turn and stopped
   * that one in turn (review of round 4, D #7). Then the turn ends as one followed by reading the
   * transcript does when another tab replaced it: that tab's message shows, this turn reads as
   * replaced, and the turn running now is followed, so a message typed here steers it.
   *
   * Until the server has saved that turn's message the session is read again: before, the turn
   * that ended is the newest the transcript has, and its work read as the new turn's. A transcript
   * that names the turn of each entry says exactly when that is, and is read until then, as long as
   * a lost turn is: the turn's input checks can hold its message up for seconds, and landed after
   * three reads the status left the page idle while that turn ran — a message typed next stopped it
   * (review of round 6, G1). One that names none is read a few times, not for a minute: a message
   * from another tab in this turn's words is the newest there for good, and the page spun the
   * ended turn for a minute, then landed it and went idle (review of round 5, D R1); that message
   * is not told from this turn's own, and the status lands as it came.
   */
  async function endUnlessReplaced(data: Record<string, unknown>): Promise<void> {
    const requestId = String(data["requestId"]);
    const sessionId = pendingTurnSessionId;
    const leftovers = readSteeringEntries(data["unconsumedSteering"]);
    // Read before the first await: a Continue while the read was out moved the live bubble below
    // another tab's message, which was then taken for this turn's (review of round 5, D R4).
    const openerText = pendingTurnOpenerText();
    const startedAt = Date.now();
    heldFinalStatuses.set(requestId, data);
    for (let attempt = 0; sessionId; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, TURN_RECOVERY_POLL_MS));
      let result: GatewaySessionTranscript;
      try {
        result = await getSessionTranscript(sessionId, { limit: SESSION_TRANSCRIPT_PAGE_SIZE });
      } catch {
        break;
      }
      if (pendingRequestId.value !== requestId || pendingTurnRecovery.value) break;
      const another = result.activeTurn === true && Boolean(result.activeTurnRequestId) && result.activeTurnRequestId !== requestId;
      if (!another) break;
      const recovery: PendingTurnRecovery = {
        requestId,
        sessionId,
        baselineTotalMessages: currentSessionTranscriptTotalMessages.value,
        startedAt,
        openerText,
        finalStatus: { leftovers },
      };
      const verdict = readRecoveryVerdict(recovery, result);
      if (verdict === "moved-on") {
        heldFinalStatuses.delete(requestId);
        endRecoveredTurn(recovery, result, verdict);
        return;
      }
      const named = namesTurns(result.transcript);
      if (verdict !== "running" || (named ? Date.now() - startedAt >= TURN_RECOVERY_TIMEOUT_MS : attempt >= 2)) break;
    }
    // Landed while the read was out, by a Stop or a message typed here (takeHeldStatus).
    if (!heldFinalStatuses.delete(requestId)) return;
    // Stopped or replaced from here while the read was out, or picked up by a recovery after a
    // lost connection: what the turn never read still shows, as undelivered. The recovery keeps
    // the status: a turn it does not see land ends by that.
    if (pendingRequestId.value !== requestId || pendingTurnRecovery.value) {
      const recovering = pendingTurnRecovery.value;
      if (recovering?.requestId === requestId && pendingRequestId.value === requestId) recovering.finalStatus = { leftovers, data };
      else if (leftovers.length > 0 && sessionId) keepUnread(sessionId, requestId, leftovers, "The turn ended before it read this.");
      return;
    }
    landHeldStatus(data);
  }

  /** Land a final status held for a read of the session as it came: read for again, it never lands. */
  function landHeldStatus(data: Record<string, unknown>): void {
    finalStatusRead = String(data["requestId"]);
    try {
      handleServerMessage({ type: "status", data });
    } finally {
      finalStatusRead = null;
    }
  }

  /**
   * The final status held for the turn, taken to land: while endUnlessReplaced reads the session,
   * or kept by the recovery that took over when the connection dropped meanwhile.
   */
  function takeHeldStatus(requestId: string): Record<string, unknown> | undefined {
    const held = heldFinalStatuses.get(requestId)
      ?? (pendingTurnRecovery.value?.requestId === requestId ? pendingTurnRecovery.value.finalStatus?.data : undefined);
    heldFinalStatuses.delete(requestId);
    return held;
  }

  function parseContentDispositionFilename(headerValue: string | null): string | null {
    if (!headerValue) return null;

    const utf8Match = headerValue.match(/filename\*=UTF-8''([^;]+)/i);
    if (utf8Match?.[1]) {
      try {
        return decodeURIComponent(utf8Match[1]);
      } catch {
        return utf8Match[1];
      }
    }

    const plainMatch = headerValue.match(/filename="?([^";]+)"?/i);
    return plainMatch?.[1] ?? null;
  }

  /** The REST base of the gateway the socket talks to ("https://host"), without a trailing slash. */
  function restBaseUrl(): string {
    return gatewayRestBaseUrl(wsUrl.value);
  }

  async function authorizedFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers ?? {});
    const signedInWith = token.value;
    if (signedInWith) headers.set("Authorization", `Bearer ${signedInWith}`);
    const response = await fetch(`${restBaseUrl()}${path}`, {
      ...init,
      headers,
    });
    if (response.status === 401 && signedInWith) void checkSignIn(signedInWith);
    if (!response.ok) throw await GatewayHttpError.fromResponse(response);
    return response;
  }

  /**
   * A request was refused. A wrong password is refused with a 401 as well, so whether it is the sign-in that is over
   * is asked for itself. The socket stays open then: it was let in while the sign-in was good, and hears of nothing.
   */
  async function checkSignIn(signedInWith: string): Promise<void> {
    const answer = await fetch(`${restBaseUrl()}/api/auth/me`, { headers: { Authorization: `Bearer ${signedInWith}` } }).catch(() => undefined);
    if (answer?.status !== 401 || token.value !== signedInWith) return;
    // A turn that runs is picked up again with the next sign-in.
    beginPendingTurnRecovery();
    disconnect();
    authFailed.value = true;
    token.value = "";
  }

  function normalizeSwarmState(raw: unknown): SwarmState | null {
    if (!raw || typeof raw !== "object") return null;
    const value = raw as Record<string, unknown>;
    if (typeof value["objective"] !== "string") return null;
    const tasks = typeof value["tasks"] === "object" && value["tasks"] !== null
      ? value["tasks"] as Record<string, SwarmTaskState>
      : {};
    return {
      objective: String(value["objective"]),
      startedAt: String(value["startedAt"] ?? ""),
      updatedAt: String(value["updatedAt"] ?? ""),
      tasks,
    };
  }

  function toolArgsSignature(args: Record<string, unknown> | undefined): string {
    try {
      return JSON.stringify(args ?? {});
    } catch {
      return "{}";
    }
  }

  function formatSwarmProgressStatus(swarmState: SwarmState): string | null {
    const tasks = Object.values(swarmState.tasks ?? {});
    const runningCount = tasks.filter((task) => task.status === "running").length;
    const pendingCount = tasks.filter((task) => task.status === "pending").length;
    const completedCount = tasks.filter((task) => task.status === "completed").length;
    const partialCount = tasks.filter((task) => task.status === "partial").length;
    const failedCount = tasks.filter((task) => task.status === "failed" || task.status === "blocked").length;
    return turnText.plan(liveLanguage(), {
      running: runningCount, pending: pendingCount, done: completedCount, partial: partialCount, failed: failedCount,
    });
  }

  function currentTurnObjectiveFallback(): string {
    for (let index = messages.value.length - 1; index >= 0; index -= 1) {
      const message = messages.value[index];
      // A message sent into the running turn redirects it; the turn's objective is what opened it.
      if (message?.role === "user" && !message.midTurn && !message.steer && message.content.trim()) {
        return summarizeTaskTitle(message.content, 140);
      }
    }
    return "Delegated turn in progress";
  }

  function updateSwarmStatusFromState(swarmState: SwarmState, appendHistory = false): string | null {
    const statusText = formatSwarmProgressStatus(swarmState);
    if (statusText) {
      updateStreamingStatus(statusText, { appendHistory });
    }
    return statusText;
  }

  function ensureSyntheticSwarmState(seedObjective?: string): SwarmState {
    const now = new Date().toISOString();
    const objective = seedObjective?.trim() || currentTurnObjectiveFallback();
    if (!syntheticSwarmState.value) {
      syntheticSwarmState.value = {
        objective,
        startedAt: now,
        updatedAt: now,
        tasks: {},
      };
    } else {
      syntheticSwarmState.value.updatedAt = now;
      if (!syntheticSwarmState.value.objective.trim()) {
        syntheticSwarmState.value.objective = objective;
      }
    }
    attachSwarmStateToMessage("streaming", syntheticSwarmState.value);
    return syntheticSwarmState.value;
  }

  function ensureSyntheticSwarmTask(event: GatewayAuditEvent): SwarmTaskState {
    const agentName = typeof event.data["agentName"] === "string" && event.data["agentName"].trim()
      ? String(event.data["agentName"])
      : "sub_agent";
    const taskText = typeof event.data["task"] === "string" && event.data["task"].trim()
      ? String(event.data["task"])
      : agentName;
    const state = ensureSyntheticSwarmState(taskText);
    const taskId = event.sessionId ? `audit:${event.sessionId}` : `audit:${event.id}`;
    const existing = state.tasks[taskId];
    if (existing) {
      existing.selectedAgent = existing.selectedAgent ?? agentName;
      existing.status = existing.status === "completed" ? "completed" : "running";
      state.updatedAt = event.timestamp;
      attachSwarmStateToMessage("streaming", state);
      return existing;
    }

    state.tasks[taskId] = {
      id: taskId,
      title: summarizeTaskTitle(taskText, 120),
      status: "running",
      dependsOn: [],
      selectedAgent: agentName,
      attempts: [{
        agentName,
        status: "running",
        startedAt: event.timestamp,
        toolCount: 0,
        iterations: 0,
        toolNames: [],
      }],
    };
    state.updatedAt = event.timestamp;
    attachSwarmStateToMessage("streaming", state);
    updateSwarmStatusFromState(state, false);
    return state.tasks[taskId]!;
  }

  function ensureStreamingToolCall(name: string, args: Record<string, unknown>, toolCallId?: string): void {
    const streamingMessage = getStreamingMessage();
    if (!streamingMessage) return;
    const signature = toolArgsSignature(args);
    const existing = (streamingMessage.toolCalls ?? []).find((toolCall) =>
      (toolCallId && toolCall.id === toolCallId)
      || (toolCall.result === undefined && toolCall.name === name && toolArgsSignature(toolCall.args) === signature)
    );
    if (existing) {
      // The audit log reports a call BEFORE the call's own start event arrives, so the entry is
      // often made from the audit copy first. The real id replaces the stand-in: kept, it left
      // the call's own completion (looked up by the real id) nowhere to land.
      if (toolCallId && !toolCallId.startsWith("audit:") && (!existing.id || existing.id.startsWith("audit:"))) {
        existing.id = toolCallId;
      }
      return;
    }
    streamingMessage.toolCalls = [...(streamingMessage.toolCalls ?? []), {
      id: toolCallId,
      name,
      args,
    }];
  }

  // ── The step stream ───────────────────────────────────────────────────────
  // Recorded alongside `toolCalls` rather than derived from it, because `toolCalls` loses two
  // things the stream needs: WHEN each call ran, and WHICH specialist it ran inside (a
  // delegated `generate_image` lands in the same flat list as the orchestrator's own calls).

  // Phases worth keeping on the finished answer: each is a course-correction the reader would
  // otherwise never learn happened. "synthesizing" is only the FORCED path now (a loop or the
  // iteration cap cut the turn short); the routine after-every-round line is "reviewing" and
  // stays live-status only.
  // Tools that run several specialists under one call are progress hosts (isFanOut, turnSteps.ts).

  // Not "steering": a message read mid-turn now shows as the user's own bubble between the
  // segments before and after it, and a note saying so as well would tell it twice.
  const NARRATION_PHASES = new Set(["oversight", "recovered", "guardrail", "synthesizing"]);

  /** A live event's call id, keyed by the specialist it ran in when it ran in one (see liveCallId). */
  function eventCallId(data: Record<string, unknown>): string | undefined {
    const toolCallId = typeof data["toolCallId"] === "string" ? data["toolCallId"] : undefined;
    if (!toolCallId) return undefined;
    return liveCallId(toolCallId, data["delegated"] === true && typeof data["sourceAgent"] === "string" ? data["sourceAgent"] : undefined);
  }

  function recordStepStart(data: Record<string, unknown>): void {
    const streamingMessage = getStreamingMessage();
    if (!streamingMessage) return;
    const name = String(data["name"]);
    const delegated = data["delegated"] === true;
    const toolCallId = eventCallId(data);
    const steps = streamingMessage.steps ?? [];

    let id = toolCallId ?? `${name}-${Date.now()}-${steps.length}`;
    const existing = steps.find(step => step.id === id);
    if (existing) {
      // A repeated start for a call still running is the same call announced twice.
      if (existing.status === "running") return;
      // A finished id seen again is a NEW call reusing it — the sub-agent fallback id is
      // agent:tool:iteration, which two calls in one iteration share.
      id = `${id}#${steps.length}`;
    }

    streamingMessage.steps = [...steps, {
      id,
      kind: "tool",
      name,
      ...(delegated && typeof data["sourceAgent"] === "string" ? { agent: data["sourceAgent"] } : {}),
      depth: delegated ? 1 : 0,
      status: "running",
      startedAt: Date.now(),
      args: (data["args"] as Record<string, unknown>) ?? {},
    }];
  }

  function finishStep(step: TurnStep, data: Record<string, unknown>): void {
    const result = String(data["result"] ?? "");
    const metadata = data["metadata"] && typeof data["metadata"] === "object"
      ? data["metadata"] as Record<string, unknown>
      : undefined;
    step.status = isFailedResult(result, metadata) ? "failed" : "done";
    step.endedAt = Date.now();
    step.result = result;
    if (metadata) step.metadata = metadata;
    step.progress = undefined;
  }

  /**
   * A line from inside a running delegation. It belongs to the delegation's row rather than
   * becoming a row of its own — "image_creator finished" is the delegation's progress, and as
   * a separate line it would duplicate the row it describes.
   */
  function recordDelegationProgress(agent: string | undefined, message: string): void {
    const steps = progressSteps(messages.value, pendingRequestId.value);
    if (!steps?.length) return;
    const running = [...steps].reverse().filter(step => step.depth === 0 && step.status === "running");
    const single = running.filter(isDelegation);
    const direct = single.find(candidate => agent && (candidate.args?.["agentName"] === agent || candidate.target === agent))
      // The orchestrator may not have named the specialist, in which case the runtime picked
      // one and this event is the first place its name appears.
      ?? single.find(candidate => !candidate.args?.["agentName"] && !candidate.target);
    if (direct) {
      // Only the FIRST name heard becomes the target. Nested runs share this progress sink,
      // so once a coordinator starts delegating, its grandchildren's lines arrive here too —
      // and letting each overwrite the target flipped the row to "Delegated to researcher"
      // for a delegation that went to mission_coordinator.
      if (agent && !direct.args?.["agentName"] && !direct.target) direct.target = agent;
      direct.progress = message;
      return;
    }
    // Anything that fans work out — or a line from deeper in a single delegation — goes to the
    // newest running host as progress only. Before, a fan-out row had no way to receive these
    // at all and they were dropped, leaving the row silent while several specialists worked.
    const host = running.find(isFanOut) ?? single[0];
    if (!host) return;
    const label = agent ? agentLabel(agent) : undefined;
    host.progress = label && !message.toLowerCase().includes(label.toLowerCase())
      ? `${label}: ${message}`
      : message;
  }

  function recordNarration(phase: string, message: string): void {
    const streamingMessage = getStreamingMessage();
    if (!streamingMessage) return;
    const steps = streamingMessage.steps ?? [];
    // The runtime re-announces a phase on each iteration; one line per distinct sentence.
    if (steps.some(step => step.kind === "note" && step.text === message)) return;
    const now = Date.now();
    streamingMessage.steps = [...steps, {
      id: `note-${now}-${steps.length}`,
      kind: "note",
      name: phase,
      depth: 0,
      status: "done",
      startedAt: now,
      endedAt: now,
      text: message,
    }];
  }

  function resolveStreamingToolCall(name: string, result: string, toolCallId?: string): void {
    const { toolCall } = routeToolDone(messages.value, pendingRequestId.value, { name, toolCallId });
    if (toolCall) {
      toolCall.result = result;
    }
  }

  // ── Questions put to the user ────────────────────────────────────────────
  // The image settings card and any later kind (see userInputs). A request lives here from its
  // "needed" event until its "resolved" event, an accepted answer, the end of its turn, or its
  // deadline — whichever comes first. A lost connection is not one of them: the server keeps the
  // question open, and a reload lists it again.

  /** Past the deadline, the server has gone ahead; this is only how long its word may take to arrive. */
  const USER_INPUT_EXPIRY_GRACE_MS = 3_000;

  function scheduleUserInputExpiry(): void {
    if (userInputExpiryTimer) {
      clearTimeout(userInputExpiryTimer);
      userInputExpiryTimer = null;
    }
    const at = nextExpiryAt(userInputs.value, USER_INPUT_EXPIRY_GRACE_MS);
    if (at === null) return;
    userInputExpiryTimer = setTimeout(() => {
      userInputExpiryTimer = null;
      if (gatewayEndsPrompts()) return;
      for (const inputId of expiredInputIds(userInputs.value, Date.now(), USER_INPUT_EXPIRY_GRACE_MS)) {
        settleUserInput({ inputId, outcome: "auto", reason: "timeout" });
      }
      scheduleUserInputExpiry();
    }, Math.max(0, at - Date.now()));
  }

  function receiveUserInput(raw: unknown): void {
    const request = readUserInputRequest(raw, Date.now());
    if (!request) return;
    // Only the bubbles of the turn that asked — after a reload the live bubble can be another turn's.
    const bubbles = turnBubbles(messages.value, request.requestId).filter((bubble) => !bubble.requestId || bubble.requestId === request.requestId);
    const anchorStepId = anchorStepFor(bubbles, request);
    // The card, unless it is another chat's: this page shows one conversation.
    userInputs.value = addUserInput(userInputs.value, anchorStepId ? { ...request, anchorStepId } : request, currentSessionId.value);
    scheduleUserInputExpiry();
    // That it waits, which the corner says, comes as an event of its own; an older gateway sends none.
    const waiting = toldHowPromptsEnd ? null : readPrompt({ type: "agent.user_input_pending", data: raw }, Date.now());
    if (waiting) receivePrompt(waiting);
  }

  /**
   * Close a card and keep on its step how it came out. `chosen` is what this page sent, when the
   * answer came from here (or as noted when it went out, see respondUserInput) — the step's hint
   * then follows the user's engine, not the agent's. On Auto it follows the agent's settings
   * (stepUserInputRecord).
   */
  function settleUserInput(resolution: UserInputResolution, chosen?: { tier?: string; expectedSeconds?: number }): void {
    closePrompt(resolution.inputId);
    const picked = chosen ?? (resolution.outcome === "configured" ? chosenSettings.get(resolution.inputId) : undefined);
    chosenSettings.delete(resolution.inputId);
    const request = userInputs.value[resolution.inputId];
    if (!request) return;
    userInputs.value = removeUserInput(userInputs.value, resolution.inputId);
    if (configuringUserInputId.value === resolution.inputId) configuringUserInputId.value = null;
    const stepId = request.anchorStepId ?? anchorStepFor(turnBubbles(messages.value, request.requestId), request);
    // Searched across the whole list, newest first: a turn that has already landed moved its
    // steps into its answer.
    const step = stepId
      ? [...messages.value].reverse().flatMap((message) => message.steps ?? []).find((candidate) => candidate.id === stepId)
      : undefined;
    if (step) step.userInput = stepUserInputRecord(request, resolution, Date.now(), picked);
    scheduleUserInputExpiry();
    // The wait is over; the stall watchdog counts silence from here, not from when it was asked.
    if (request.requestId === pendingRequestId.value) notePendingTurnActivity();
  }

  function setUserInputErrors(inputId: string, errors: UserInputFieldError[]): void {
    const request = userInputs.value[inputId];
    if (!request) return;
    userInputs.value = { ...userInputs.value, [inputId]: { ...request, errors } };
  }

  /**
   * Replace the session's cards with the server's list of its open questions. `serverNow`, the
   * server's clock sent with the list, gives a question first seen here its deadline on this
   * page's clock (serverClockSkew) — without it a reloaded card on a browser ahead of the gateway
   * was pruned at once and settled as timed out while the server still waited.
   */
  function rehydrateOpenUserInputs(sessionId: string, raw: unknown, listedAt: number, serverNow: unknown): void {
    const now = Date.now();
    const open = readUserInputList(raw, now, serverClockSkew(serverNow, listedAt, now));
    userInputs.value = rehydrateUserInputs(userInputs.value, sessionId, open, now, listedAt, !gatewayEndsPrompts());
    // An older gateway tells that a card waits only by the card: the corner's word goes with it.
    if (!toldHowPromptsEnd) {
      openPrompts.value = openPrompts.value.filter((prompt) => prompt.kind !== "card" || prompt.sessionId !== sessionId || userInputs.value[prompt.inputId]);
    }
    scheduleUserInputExpiry();
  }

  function clearUserInputs(): void {
    userInputs.value = {};
    configuringUserInputId.value = null;
    scheduleUserInputExpiry();
  }

  /** A turn ended: what it asked is settled server-side, and its cards go with it. */
  function dropQuestionsOfTurn(requestId: string | null | undefined): void {
    openPrompts.value = openPrompts.value.filter((prompt) => prompt.requestId !== requestId);
    const next = dropTurnInputs(userInputs.value, requestId);
    if (next === userInputs.value) return;
    userInputs.value = next;
    scheduleUserInputExpiry();
  }

  // ── What turns wait for: approvals, questions, and that a settings card is open ──

  /** The chat was put away: nobody can open it to answer. The gateway says so too, an older one does not. */
  function dropPromptsOfChat(sessionId: string): void {
    openPrompts.value = openPrompts.value.filter((prompt) => prompt.sessionId !== sessionId);
  }

  /** One was just put to the person, or to an approver. */
  function receivePrompt(prompt: TurnPrompt): void {
    openPrompts.value = addPrompt(openPrompts.value, prompt);
    // The page shows the chat but not that its turn runs: another page started it. Followed from here
    // on, or what the person says or types under the card would go out as a new message, which
    // replaces the turn that asks.
    if (!pendingRequestId.value && prompt.sessionId === currentSessionId.value && !currentSessionTranscriptLoading.value) {
      void loadSession(prompt.sessionId).catch(() => undefined);
    }
    if (prompt.requestId !== pendingRequestId.value) return;
    notePendingTurnActivity();
    if (prompt.kind === "approver") {
      updateStreamingStatus(turnText.waitingForApprover(liveLanguage(), prompt.toolName, prompt.approverRoles), { appendHistory: true });
    }
  }

  /** What the gateway lists as waiting: in one chat (session.get), or for this person in any (hello-ok). */
  function takeOverPrompts(listing: { openPrompts?: unknown; serverNow?: unknown }, askedAt: number, sessionId?: string): void {
    const now = Date.now();
    const clockSkewMs = serverClockSkew(listing.serverNow, askedAt, now) ?? 0;
    const listed = Array.isArray(listing.openPrompts) ? listing.openPrompts.flatMap((event) => readPrompt(event, now, { clockSkewMs }) ?? []) : null;
    if (sessionId === undefined) toldHowPromptsEnd = listed !== null;
    // An older gateway keeps none with the chat: what this connection was asked still waits for its answer.
    // It ends them with the connection, though, so a new one begins without any. Only a settings card
    // outlives that; it is listed with its chat (rehydrateOpenUserInputs).
    else if (!listed) return;
    openPrompts.value = syncPrompts(openPrompts.value, listed ?? openPrompts.value.filter((prompt) => prompt.kind === "card"), askedAt, sessionId);
  }

  /** Answered, run out or withdrawn. */
  function closePrompt(id: unknown): void {
    const closed = openPrompts.value.find((prompt) => promptId(prompt) === id);
    if (!closed) return;
    openPrompts.value = openPrompts.value.filter((prompt) => prompt !== closed);
    if (closed.requestId !== pendingRequestId.value) return;
    // The wait is over: the stall watchdog counts silence from here, not from when it was asked.
    notePendingTurnActivity();
    // The line that named the approver has to go: the call went on when they decided, and its start was
    // announced before the wait.
    if (closed.kind !== "approver") return;
    const lang = liveLanguage();
    updateStreamingStatus(runningLine(closed.requestId, lang, turnText.runningTool(lang, closed.toolName)), { appendHistory: false });
  }

  /** The approver other than the person whom a turn waits for. */
  const approverOf = (requestId: string | null): AwaitedApprover | undefined =>
    promptsHere.value.find((prompt) => prompt.kind === "approver" && prompt.requestId === requestId) as AwaitedApprover | undefined;
  /** Whom the running turn waits for, for the voice. */
  const awaitedApprover = computed(() => approverOf(pendingRequestId.value) ?? null);

  /**
   * The status line of a turn that runs on: whose approval it waits for, else `live`. Of one read from
   * the transcript no event of its own comes: it is what the audit log last told of it, or only that it runs.
   */
  function runningLine(requestId: string, lang: TurnLanguage, live: string): string {
    const awaited = approverOf(requestId);
    if (awaited) return turnText.waitingForApprover(lang, awaited.toolName, awaited.approverRoles);
    if (!readsTranscriptOnly(requestId)) return live;
    return auditLine?.requestId === requestId ? auditLine.text : turnText.stillOnServer(lang);
  }

  /** Where the person is: before its card, on another page with its chat still open, or in another chat. */
  type PromptPlace = "card" | "chat" | "elsewhere";
  const promptPlace = (prompt: TurnPrompt): PromptPlace =>
    prompt.sessionId !== currentSessionId.value ? "elsewhere" : chatOnScreen.value ? "card" : "chat";

  /** What the corner says of one: beside its card, or in its place where the card is not on screen. */
  function promptNotice(prompt: TurnPrompt, place: PromptPlace): NotificationInput | null {
    const lang = browserLanguage();
    const where = { sessionId: prompt.sessionId, targetPath: "/" };
    if (prompt.kind === "approver") {
      // Nothing for this person to do, and no card: said wherever the chat that waits for it is open.
      return place === "elsewhere" ? null : {
        ...where, title: chatText.approverAwaited(lang), message: turnText.waitingForApprover(lang, prompt.toolName, prompt.approverRoles),
        level: "info", category: "approval", sticky: true,
      };
    }
    // An admin who looked into somebody's chat is not called to each approval there from then on.
    if (prompt.askedOf !== undefined) return null;
    if (prompt.kind === "approval") {
      return {
        ...where, title: chatText.approvalRequired(lang),
        message: place === "elsewhere" ? chatText.approvalWaitsElsewhere(lang, prompt.toolName) : chatText.approvalWaits(lang, prompt.toolName),
        level: "warn", category: "approval", sticky: true,
      };
    }
    return {
      ...where, title: chatText.question(lang), message: place === "elsewhere" ? chatText.questionWaitsElsewhere(lang) : chatText.questionWaits(lang),
      level: place === "card" ? "info" : "warn", category: "input", sticky: place !== "card",
    };
  }

  /** By a prompt's id, where the person was when the corner last spoke of it. */
  const promptNotices = new Map<string, PromptPlace>();
  /** The gateway tells this page how each prompt ends. An older one says nothing of one that runs out. */
  let toldHowPromptsEnd = false;
  /**
   * The gateway's word decides when one is over, not this page's clock. After a night's sleep of the
   * laptop the time of every card was up by the clock, and each was taken down while the gateway still
   * waited for its answer.
   */
  const gatewayEndsPrompts = (): boolean => connected.value && toldHowPromptsEnd;
  let promptExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  const dropExpiredPrompts = (): void => {
    if (!gatewayEndsPrompts()) openPrompts.value = withoutExpired(openPrompts.value, Date.now());
  };
  /** The longest a timer can wait; a longer one goes off at once. */
  const MAX_TIMER_MS = 2_147_483_647;

  watch([openPrompts, currentSessionId, chatOnScreen], () => {
    const open = new Map(openPrompts.value.map((prompt) => [promptId(prompt), prompt]));
    for (const id of [...promptNotices.keys()]) {
      if (open.has(id)) continue;
      promptNotices.delete(id);
      notifications.dismiss(`prompt:${id}`);
    }
    for (const [id, prompt] of open) {
      const place = promptPlace(prompt);
      const before = promptNotices.get(id);
      if (before === place) continue;
      promptNotices.set(id, place);
      // They were told, and have come to the card.
      const came = place === "card" && before !== undefined && prompt.kind !== "approver";
      const notice = came ? null : promptNotice(prompt, place);
      if (notice) notifications.pushLocalNotification({ ...notice, id: `prompt:${id}` });
      else notifications.dismiss(`prompt:${id}`);
    }
    if (promptExpiryTimer) clearTimeout(promptExpiryTimer);
    const at = nextExpiry(openPrompts.value);
    promptExpiryTimer = Number.isFinite(at) ? setTimeout(dropExpiredPrompts, Math.min(Math.max(0, at - Date.now()), MAX_TIMER_MS)) : null;
  });

  /**
   * Answer a card. An accepted answer closes it at once, in case no "resolved" event comes to this
   * connection. Objections stay on the card, which stays open.
   *
   * The engine the user picked is noted BEFORE the answer goes out: the server announces the card
   * resolved before it replies, so that event closes the card here first — and the choice, applied
   * only on the reply, found nothing left to go on, and the running step kept the agent's ETA.
   */
  async function respondUserInput(
    inputId: string,
    answer: { choice: "auto" | "configure" | "skip"; alwaysAuto?: boolean; settings?: unknown },
    chosen?: { tier?: string; expectedSeconds?: number },
  ): Promise<{ ok: boolean; errors?: UserInputFieldError[] }> {
    if (!userInputs.value[inputId]) return { ok: false, errors: [{ field: "inputId", message: "expired" }] };
    if (answer.choice === "configure" && chosen) chosenSettings.set(inputId, chosen);
    else chosenSettings.delete(inputId);
    let result: { ok?: unknown; errors?: unknown } | undefined;
    try {
      result = await rpc("userInput.respond", { inputId, answer }) as { ok?: unknown; errors?: unknown } | undefined;
    } catch (error) {
      chosenSettings.delete(inputId);
      checkConnection();
      const errors = [{ field: "_form", message: error instanceof Error ? error.message : String(error) }];
      setUserInputErrors(inputId, errors);
      return { ok: false, errors };
    }
    if (result?.ok === true) {
      settleUserInput({ inputId, ...outcomeOfChoice(answer.choice) }, answer.choice === "configure" ? chosen : undefined);
      return { ok: true };
    }
    chosenSettings.delete(inputId);
    const errors = readFieldErrors(result?.errors);
    if (isExpiredAnswer(errors)) {
      settleUserInput({ inputId, outcome: "auto", reason: "timeout" });
      notifications.pushLocalNotification({
        title: "That answer came too late",
        message: "The agent had already gone ahead with its own settings.",
        level: "warn",
        category: "input",
      });
      return { ok: false, errors };
    }
    const shown = errors.length ? errors : [{ field: "_form", message: "The answer was not accepted." }];
    setUserInputErrors(inputId, shown);
    return { ok: false, errors: shown };
  }

  /**
   * Open a card's full form. The short deadline is for choosing Auto or Configure; a form takes
   * longer to fill in, so the server is asked for the longer one. If it refuses, the form still
   * opens and its countdown stays honest about the shorter deadline.
   */
  function openUserInputForm(inputId: string): void {
    if (!userInputs.value[inputId]) return;
    configuringUserInputId.value = inputId;
    void holdUserInput(inputId);
  }

  function closeUserInputForm(): void {
    configuringUserInputId.value = null;
  }

  /** Ask the server for the longer configure deadline. */
  async function holdUserInput(inputId: string): Promise<boolean> {
    try {
      const result = await rpc("userInput.hold", { inputId }) as { expiresAt?: unknown } | undefined;
      const request = userInputs.value[inputId];
      if (request) {
        const expiresAt = typeof result?.expiresAt === "string" && !Number.isNaN(Date.parse(result.expiresAt))
          ? result.expiresAt
          : request.expiresAt;
        userInputs.value = { ...userInputs.value, [inputId]: { ...request, phase: "configure", expiresAt } };
        scheduleUserInputExpiry();
      }
      return true;
    } catch {
      return false;
    }
  }

  /** A base picture at full size, for painting a mask over it. */
  async function previewUserInputCandidate(inputId: string, candidateId: string): Promise<{ dataUrl: string; width: number; height: number }> {
    const result = await rpc("userInput.preview", { inputId, candidateId }, 60_000) as Record<string, unknown> | undefined;
    const dataUrl = result?.["dataUrl"];
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) throw new Error("The picture could not be loaded.");
    return { dataUrl, width: Number(result?.["width"]) || 0, height: Number(result?.["height"]) || 0 };
  }

  function applyAuditEventFallback(event: GatewayAuditEvent): void {
    if (!pendingRequestId.value || !currentSessionId.value || pendingTurnSessionId !== currentSessionId.value) return;

    const sessionId = event.sessionId ?? "";
    const parentSessionId = currentSessionId.value;
    const isMainSessionEvent = sessionId === parentSessionId;
    const isSubSessionEvent = sessionId.startsWith(`sub:${parentSessionId}:`);
    if (!isMainSessionEvent && !isSubSessionEvent) return;

    if (isMainSessionEvent) {
      // A fallback for when the turn's own tool events do not arrive. Once they do, they are the
      // record: applied on top, the audit copies matched calls by name alone and wrote
      // "Completed." over whichever same-named call was still open.
      if (liveToolEventsTurn === pendingRequestId.value) return;
      if (event.type === "tool_call_requested") {
        const toolName = typeof event.data["tool"] === "string" ? String(event.data["tool"]) : "";
        const args = event.data["args"] && typeof event.data["args"] === "object"
          ? event.data["args"] as Record<string, unknown>
          : {};
        if (toolName) {
          ensureStreamingToolCall(toolName, args, `audit:${event.id}`);
          const text = turnText.runningTool(liveLanguage(), toolName);
          updateStreamingStatus(text, { appendHistory: true });
          auditLine = { requestId: pendingRequestId.value, text, tool: toolName };
        }
        return;
      }

      if (event.type === "tool_call_completed" || event.type === "tool_call_failed") {
        // A specialist's line names no call: any of the turn's own may be the one that asked it.
        if (!auditLine?.tool || auditLine.tool === event.data["tool"]) auditLine = null;
      }

      if (event.type === "tool_call_completed") {
        const toolName = typeof event.data["tool"] === "string" ? String(event.data["tool"]) : "";
        if (toolName) {
          resolveStreamingToolCall(toolName, "Completed.");
        }
        return;
      }

      if (event.type === "tool_call_failed") {
        const toolName = typeof event.data["tool"] === "string" ? String(event.data["tool"]) : "";
        const errorText = typeof event.data["error"] === "string" && event.data["error"].trim()
          ? `Error: ${String(event.data["error"])}`
          : "Error: Tool call failed.";
        if (toolName) {
          resolveStreamingToolCall(toolName, errorText);
        }
        return;
      }
    }

    if (!isSubSessionEvent || liveSwarmState.value) return;

    const task = ensureSyntheticSwarmTask(event);
    const attempt = task.attempts[task.attempts.length - 1];
    if (!attempt) return;

    switch (event.type) {
      case "sub_agent_started": {
        task.status = "running";
        attempt.status = "running";
        break;
      }
      case "sub_agent_tool_call": {
        const phase = typeof event.data["phase"] === "string" ? String(event.data["phase"]).toLowerCase() : "start";
        const toolName = typeof event.data["tool"] === "string" ? String(event.data["tool"]) : "tool";
        attempt.status = "running";
        if (phase !== "done") {
          attempt.toolCount = (attempt.toolCount ?? 0) + 1;
          attempt.toolNames = [...(attempt.toolNames ?? []), toolName];
        }
        break;
      }
      case "sub_agent_completed": {
        const outcome = typeof event.data["outcome"] === "string" ? String(event.data["outcome"]).toLowerCase() : "success";
        const terminalState = typeof event.data["terminalState"] === "string" ? String(event.data["terminalState"]).toLowerCase() : "completed";
        const failed = outcome === "failure" || terminalState === "error" || terminalState === "missing_config";
        const partial = !failed && (outcome === "partial" || terminalState === "timeout" || terminalState === "cancelled");
        task.status = failed ? "failed" : partial ? "partial" : "completed";
        attempt.status = failed ? "failed" : partial ? "partial" : "completed";
        attempt.finishedAt = event.timestamp;
        if (typeof event.data["toolCount"] === "number") attempt.toolCount = Number(event.data["toolCount"]);
        if (typeof event.data["iterations"] === "number") attempt.iterations = Number(event.data["iterations"]);
        if (typeof event.data["error"] === "string" && event.data["error"].trim()) {
          task.error = String(event.data["error"]);
        }
        const agentLabel = task.selectedAgent ?? attempt.agentName;
        attempt.summary = failed
          ? `${agentLabel} failed`
          : partial
            ? `${agentLabel} returned a partial result`
            : `Completed ${agentLabel}`;
        break;
      }
      case "sub_agent_max_iterations": {
        task.status = "partial";
        attempt.status = "partial";
        attempt.finishedAt = event.timestamp;
        if (typeof event.data["toolCount"] === "number") attempt.toolCount = Number(event.data["toolCount"]);
        if (typeof event.data["iterations"] === "number") attempt.iterations = Number(event.data["iterations"]);
        attempt.summary = `${task.selectedAgent ?? attempt.agentName} hit max iterations`;
        break;
      }
      default:
        return;
    }

    syntheticSwarmState.value!.updatedAt = event.timestamp;
    attachSwarmStateToMessage("streaming", syntheticSwarmState.value);
    const text = updateSwarmStatusFromState(syntheticSwarmState.value!, false);
    if (text) auditLine = { requestId: pendingRequestId.value, text };
  }

  function attachSwarmStateToMessage(messageId: string, swarmState: SwarmState | null) {
    if (!swarmState) return;
    const message = messages.value.find((entry) => entry.id === messageId);
    if (message) {
      message.swarmState = swarmState;
    }
  }

  function cloneSwarmState(swarmState: SwarmState): SwarmState {
    // Often the live run, which sits behind a reactive proxy: structuredClone refuses that, and the
    // throw ended the final status before what the turn never read was sent on (session 04d6ccd2).
    // Swarm state is plain wire data, so a JSON copy is a full one.
    return JSON.parse(JSON.stringify(swarmState)) as SwarmState;
  }

  function summarizeTaskTitle(task: string, maxLength = 80): string {
    const compact = task.replace(/\s+/g, " ").trim();
    return compact.length > maxLength ? `${compact.slice(0, maxLength)}...` : compact;
  }

  function synthesizeSwarmStateFromToolCalls(
    toolCalls: ChatMessage["toolCalls"],
    errorText: string,
  ): SwarmState | null {
    if (!toolCalls?.length) return null;

    const delegatedCall = toolCalls.find((toolCall) => toolCall.name === "delegate_to_agent");
    if (!delegatedCall) return null;

    const task = typeof delegatedCall.args?.task === "string" ? delegatedCall.args.task.trim() : "";
    const agentName = typeof delegatedCall.args?.agentName === "string" ? delegatedCall.args.agentName.trim() : "delegated_agent";
    const now = new Date().toISOString();
    const title = task ? summarizeTaskTitle(task) : `Delegated task via ${agentName}`;

    return {
      objective: task || `Delegated task via ${agentName}`,
      startedAt: now,
      updatedAt: now,
      tasks: {
        task_1: {
          id: "task_1",
          title,
          status: "failed",
          dependsOn: [],
          selectedAgent: agentName,
          attempts: [{
            agentName,
            status: "failed",
            startedAt: now,
            finishedAt: now,
            summary: summarizeTaskTitle(errorText, 220),
            toolCount: 0,
            iterations: 0,
          }],
          error: errorText,
        },
      },
    };
  }

  function appendSwarmRun(status: SwarmRunRecord["status"], swarmState: SwarmState | null) {
    if (!swarmState || !currentSessionId.value) return;
    const sessionId = currentSessionId.value;
    const previous = swarmRunsBySession.value[sessionId] ?? [];
    const next: SwarmRunRecord = {
      id: crypto.randomUUID(),
      sessionId,
      status,
      recordedAt: new Date().toISOString(),
      state: cloneSwarmState(swarmState),
    };
    swarmRunsBySession.value = {
      ...swarmRunsBySession.value,
      [sessionId]: [...previous, next].slice(-20),
    };
    selectedSwarmRunId.value = next.id;
  }

  function selectSwarmRun(runId: string | null) {
    selectedSwarmRunId.value = runId;
  }

  function getSwarmRuns(sessionId: string | null): SwarmRunRecord[] {
    if (!sessionId) return [];
    return swarmRunsBySession.value[sessionId] ?? [];
  }

  /**
   * What becomes of the messages a turn never read, once it has ended. After a turn that ended
   * on its own they go out together as the next turn. After a stop or an error nothing sends
   * them unasked — they are marked undelivered, with a Resend.
   */
  function settleUnreadSteering(requestId: string, leftovers: SteeringEntry[], endedOnItsOwn: boolean): void {
    const stopped = !endedOnItsOwn || stoppedRequestId === requestId;
    if (stoppedRequestId === requestId) stoppedRequestId = null;
    messages.value = markUnread(messages.value, requestId, leftovers, stopped ? "undelivered" : "held", {
      at: new Date(),
      newId: () => crypto.randomUUID(),
      error: "The turn ended before it read this.",
    });
    if (!stopped) scheduleHeldSend();
  }

  /** `stopped` when the user ended the turn: its note then stays beside what the server saved of it (hydration). */
  function failPendingTurn(errorText: string, preservePendingState = false, leftovers: SteeringEntry[] = [], stopped = false) {
    const requestId = pendingRequestId.value;
    // A turn picked up part-way has the step it is in above its live bubble as well: the note
    // takes all of it, so it stands in for what the server saved of that step (withResumedStep).
    const list = requestId && !preservePendingState ? withResumedStep(messages.value, requestId) : messages.value;
    const idx = list.findIndex(m => m.id === "streaming");
    // No turn and no live bubble: whatever failed has already ended — its own final status got
    // here first. Reporting it now would add a second error under the first.
    if (!requestId && idx < 0) return;
    const streamingMessage = idx >= 0 ? list[idx] : undefined;
    const preservedSwarmState = liveSwarmState.value
      ?? syntheticSwarmState.value
      ?? streamingMessage?.swarmState
      ?? synthesizeSwarmStateFromToolCalls(streamingMessage?.toolCalls, errorText);
    // The gateway refused the caller's role ("Forbidden: …"): said as an access message, not as a
    // failure, and not flashed red.
    const noAccess = forbiddenReason(errorText);
    const language = streamingMessage?.language ?? browserLanguage();
    const errorMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      content: noAccess === null
        ? `⚠️ ${stopped ? chatText.turnStopped(language) : errorText}`
        : `🔒 ${chatText.noAccess(language, noAccess)}`,
      timestamp: new Date(),
      blocked: true,
      pageOnly: true,
      ...(stopped ? { stopped: true } : {}),
      ...(streamingMessage?.language ? { language: streamingMessage.language } : {}),
      swarmState: preservedSwarmState ?? undefined,
      toolCalls: streamingMessage?.toolCalls,
      attachments: streamingMessage?.attachments,
      // Keep what DID happen before the failure — that is exactly what someone reading an
      // error wants to see, and dropping it left only the error line.
      steps: settleSteps(streamingMessage?.steps, Date.now()),
      ...(requestId ? { requestId } : {}),
    };

    if (!preservePendingState) {
      messages.value = landTurn(list, requestId, errorMsg, Date.now());
      if (requestId) settleUnreadSteering(requestId, leftovers, false);
      streamingText.value = "";
      streamingReasoning.value = "";
      streamingSubAgentReasoning.value = [];
      pendingRequestId.value = null;
      dropQuestionsOfTurn(requestId);
      pendingIntervention.value = null;
      isStreaming.value = false;
      clearTurnStallState();
      appendSwarmRun("error", preservedSwarmState);
      liveSwarmState.value = null;
      syntheticSwarmState.value = null;
      clearPendingTurnRecovery();
    }

    // The user's Stop is not an error: no red flash for it, nor for a refusal of the role.
    if (!stopped && noAccess === null) flashError(5000);
  }

  /**
   * Stop following the pending turn without stopping it: the user moved to another session.
   * The turn goes on on the server; none of its state may stay on the page that now shows
   * something else — its events are dropped from here on, and its banners and buffers go.
   * It is remembered by session, so going back while it still runs can pick it up again.
   *
   * Its live bubble goes at once. Left in the list until the other session's transcript replaced
   * it, it was the bubble a message sent meanwhile found as "the" live one: that turn's steps
   * went into it, and both vanished when the transcript landed. Returned, so a switch that fails
   * can put it back.
   */
  function detachPendingTurn(): { index: number; message: ChatMessage } | undefined {
    const requestId = pendingRequestId.value;
    if (!requestId) return undefined;
    if (pendingTurnSessionId) {
      const eventsComeHere = pendingTurnRecovery.value?.requestId !== requestId;
      detachedTurns.set(pendingTurnSessionId, { requestId, connection: eventsComeHere ? connectionEpoch : null });
    }
    const liveIndex = messages.value.findIndex((message) => message.id === "streaming");
    const live = liveIndex >= 0 ? { index: liveIndex, message: messages.value[liveIndex]! } : undefined;
    if (live) messages.value = messages.value.filter((message) => message !== live.message);
    flushStreamTextNow();
    streamingText.value = "";
    streamingReasoning.value = "";
    streamingSubAgentReasoning.value = [];
    _pendingReasoning = "";
    _pendingSubAgentReasoning.clear();
    pendingRequestId.value = null;
    pendingTurnSessionId = null;
    pendingIntervention.value = null;
    liveSwarmState.value = null;
    syntheticSwarmState.value = null;
    isStreaming.value = false;
    clearTurnStallState();
    clearPendingTurnRecovery();
    return live;
  }

  /**
   * Follow a turn running on the server that this page is not following: one left when the user
   * switched away, or — after a reload, or in a second tab — one it never saw start. What it did
   * so far is in the transcript, as the segments before a fresh live bubble; from here the
   * composer steers it and Stop stops it.
   *
   * `live` when its events still come to this connection. Otherwise they go to the one it
   * started on, and its answer is read from the transcript once it lands, as after a lost
   * connection — the page no longer looks idle while it runs, and a message typed meanwhile
   * steers it instead of starting a second turn beside it.
   */
  function followServerTurn(requestId: string, sessionId: string, options: { live: boolean; startedAt?: number }): void {
    pendingRequestId.value = requestId;
    pendingTurnSessionId = sessionId;
    pickedUpTurn = { requestId, transcriptOnly: !options.live };
    // One of before, when this turn was left for another chat: what ended meanwhile was not heard here.
    auditLine = null;
    turnSessions.set(requestId, sessionId);
    // The message that opened it got there after all, and only the reply was lost: it is offered no more.
    messages.value = messages.value.map((message) => (message.steer && !message.midTurn && message.requestId === requestId ? { ...message, steer: undefined } : message));
    messages.value = resumeTurnSegments(messages.value, requestId, stepsFromToolCalls);
    const opener = [...messages.value].reverse().find((message) => message.role === "user" && !message.midTurn);
    const language = turnLanguageFor(opener?.content);
    const status = runningLine(requestId, language, turnText.stillWorking(language));
    messages.value.push({
      id: "streaming",
      role: "assistant",
      content: "",
      timestamp: options.startedAt ? new Date(options.startedAt) : new Date(),
      statusText: status,
      statusHistory: [status],
      steps: [],
      requestId,
      language,
    });
    if (!options.live) readTranscriptUntilLanded(requestId, sessionId);
    armPendingTurnWatchdog();
  }

  /** Follow the pending turn by reading the transcript until its answer is there (recoverPendingTurn). */
  function readTranscriptUntilLanded(requestId: string, sessionId: string): void {
    clearPendingTurnRecovery();
    pendingTurnRecovery.value = {
      requestId,
      sessionId,
      baselineTotalMessages: currentSessionTranscriptTotalMessages.value,
      startedAt: Date.now(),
      openerText: pendingTurnOpenerText(),
    };
    scheduleTurnRecovery(TURN_RECOVERY_RUNNING_POLL_MS);
  }

  /** Whether the page follows this turn by reading the transcript alone (pickedUpTurn). */
  function readsTranscriptOnly(requestId: string): boolean {
    return pickedUpTurn?.requestId === requestId && pickedUpTurn.transcriptOnly;
  }

  /**
   * Bring a turn followed by reading the transcript up to date with a read of it: no event of it
   * comes here, so its steps only moved when it landed. Only from the message that opened it on
   * — what is above stays as it is, older pages the user loaded included — and only while that
   * message is the server's newest opener.
   */
  function refreshPickedUpTurn(requestId: string, result: GatewaySessionTranscript): void {
    const fetched = mapTranscriptMessages(markRunningTail(result.transcript));
    const from = turnOpenerIndex(fetched);
    const at = turnOpenerIndex(messages.value);
    if (from < 0 || at < 0 || !sameMessage(fetched[from]!, messages.value[at]!)) return;
    const shown = messages.value.slice(at);
    const serverTail = fetched.slice(from);
    const merged = mergeHydrated(serverTail, withoutOutdatedSegments(shown, requestId, serverTail), {
      knownBefore: new Set(shown.map((message) => message.id)),
      sameSession: true,
    });
    const tail = resumeTurnSegments(merged, requestId, stepsFromToolCalls);
    if (!sameList(tail, shown)) messages.value = [...messages.value.slice(0, at), ...tail];
  }

  /** Where the newest turn starts: the last message that opened one — not one sent into it. */
  function turnOpenerIndex(list: ChatMessage[]): number {
    let index = list.length - 1;
    while (index >= 0 && !(list[index]!.role === "user" && !list[index]!.midTurn && !list[index]!.steer)) index -= 1;
    return index;
  }

  /**
   * The turn a freshly read session has running that this page should follow, if any. Its id is
   * the server's word when it gives one; an older server says only that a turn runs, and then
   * only a turn this page left there can be picked up.
   */
  function serverTurnToFollow(sessionId: string, result: GatewaySessionTranscript): { requestId: string; live: boolean; startedAt?: number } | null {
    const detached = detachedTurns.get(sessionId);
    const running = result.activeTurn !== true
      ? undefined
      : typeof result.activeTurnRequestId === "string" && result.activeTurnRequestId ? result.activeTurnRequestId : detached?.requestId;
    // A turn left here stays remembered while its final status can still come to this
    // connection: that status is the only place it says what it never read (noteDetachedTurnEnd).
    if (detached && (detached.requestId === running || detached.connection !== connectionEpoch)) detachedTurns.delete(sessionId);
    if (!running || pendingRequestId.value) return null;
    return {
      requestId: running,
      live: detached?.requestId === running && detached.connection === connectionEpoch,
      ...(typeof result.activeTurnStartedAt === "number" ? { startedAt: result.activeTurnStartedAt } : {}),
    };
  }

  /**
   * A turn the page left in another session ended. What it never read comes back only in this
   * final status, and the bubbles it was typed into left the page with the switch — so it is
   * kept for its session and shown there as undelivered, with a Resend, instead of vanishing.
   */
  function noteDetachedTurnEnd(data: Record<string, unknown>): void {
    const status = data["status"];
    if (status !== "ok" && status !== "blocked" && status !== "error") return;
    const requestId = String(data["requestId"] ?? "");
    // An older gateway says of a stopped turn's approvals nothing but this.
    dropQuestionsOfTurn(requestId);
    const sessionId = [...detachedTurns].find(([, turn]) => turn.requestId === requestId)?.[0];
    if (!sessionId) return;
    detachedTurns.delete(sessionId);
    const leftovers = readSteeringEntries(data["unconsumedSteering"]);
    if (leftovers.length > 0) keepUnread(sessionId, requestId, leftovers, "The turn ended before it read this.");
  }

  /** A message that was to open a turn, and did not get there: with a Resend, as the others that no turn has read. */
  function offerAgain(isIt: (message: ChatMessage) => boolean, error: string): void {
    messages.value = messages.value.map((message) => (message.role === "user" && !message.steer && isIt(message)
      ? { ...message, steer: { clientId: crypto.randomUUID(), state: "undelivered", error } } : message));
  }

  /** The message of a send that failed, by what it failed with: several can fail at once, and one before it stands anywhere. */
  const unsent = new WeakMap<object, string>();
  const isUnsent = (error: unknown) => ({ id }: ChatMessage): boolean => error instanceof Error && unsent.get(error) === id;
  /** Whether that one stands in the chat on the page: none does when no conversation could be made for it, or when that was left. */
  const unsentInChat = (error: unknown): boolean => messages.value.some(isUnsent(error));
  /** Offers it again where it stands, for whoever cannot have it back in the field: the next read would take it away. */
  function offerUnsent(error: unknown): void {
    offerAgain(isUnsent(error), error instanceof Error ? error.message : String(error));
  }

  /** What no turn has read goes with its conversation when the page leaves that, and is there again with it. */
  function keepUndelivered(): void {
    for (const message of messages.value) {
      const { steer, requestId } = message;
      const sessionId = requestId && turnSessions.get(requestId);
      if (!sessionId || (steer?.state !== "undelivered" && steer?.state !== "held")) continue;
      const left: ChatMessage = steer.state === "undelivered" ? message : { ...message, steer: { clientId: steer.clientId, state: "undelivered", error: "The turn ended before it read this." } };
      unreadSteering.set(sessionId, [...(unreadSteering.get(sessionId) ?? []), left]);
    }
  }

  /** Messages a turn never read, as undelivered: on screen when their session is, else kept until it is. */
  function keepUnread(sessionId: string, requestId: string | undefined, entries: SteeringEntry[], error: string): void {
    const withThem = (list: ChatMessage[]) => appendUnread(list, requestId ?? "", entries, "undelivered", { at: new Date(), newId: () => crypto.randomUUID(), error });
    if (currentSessionId.value === sessionId) messages.value = withThem(messages.value);
    else unreadSteering.set(sessionId, withThem(unreadSteering.get(sessionId) ?? []));
  }

  function restoreUnreadSteering(sessionId: string): void {
    const kept = unreadSteering.get(sessionId);
    if (!kept) return;
    unreadSteering.delete(sessionId);
    const next = [...messages.value];
    for (const message of kept) {
      const { steer, midTurn, requestId } = message;
      // The gateway lists it as well, or had it after all: its turn is there, and only the reply was lost.
      if (next.some((other) => other.steer?.clientId === steer!.clientId || (!midTurn && other.requestId === requestId))) continue;
      const before = unreadPlace(next, requestId ?? "");
      next.splice(before ? next.findIndex(({ id }) => id === before) : next.length, 0, message);
    }
    messages.value = next;
  }

  /**
   * What finished turns of the session never read, as the server kept it (session.get
   * `unreadSteering`): their final status found the connection that started them gone — the page
   * was reloaded, or reconnected while the user was elsewhere — so no page ever heard of it, and
   * the message vanished without a trace (review of #10/#32). Shown once each as undelivered,
   * with a Resend; nothing sends it on its own. An older server sends no list.
   *
   * For a session not on screen — the user moved on while the request was out — the list is kept
   * until it is (keepUnread): the server retired it with that answer, and dropped here it was
   * shown to nobody (review of round 3, D M6). They go after the turn they were typed into where
   * the list names its message (unreadPlace). Otherwise `before` places the bubbles above that
   * message — the opening message of a turn after theirs; those of the turn running now go at the end.
   */
  function restoreServerUnread(sessionId: string, raw: unknown, before?: string): void {
    if (!Array.isArray(raw)) return;
    const byTurn = new Map<string, SteeringEntry[]>();
    for (const item of raw) {
      const [entry] = readSteeringEntries([item]);
      // Already sent on as a turn of its own, which no longer carries its mark.
      if (!entry || sentAsFollowUp.has(entry.id)) continue;
      const requestId = typeof (item as Record<string, unknown>)["requestId"] === "string" ? String((item as Record<string, unknown>)["requestId"]) : "";
      // Its Resend goes out in this session (belongsOnScreen).
      if (requestId) turnSessions.set(requestId, sessionId);
      byTurn.set(requestId, [...(byTurn.get(requestId) ?? []), entry]);
    }
    if (currentSessionId.value !== sessionId) {
      for (const [requestId, entries] of byTurn) keepUnread(sessionId, requestId, entries, "The turn ended before it read this.");
      return;
    }
    let next = messages.value;
    for (const [requestId, entries] of byTurn) {
      // After the turn they were typed into, where the list names its message; else above `before`.
      const place = requestId ? unreadPlace(next, requestId) : undefined;
      const above = place === undefined ? (requestId !== pendingRequestId.value ? before : undefined) : place ?? undefined;
      next = appendUnread(next, requestId, entries, "undelivered", {
        at: new Date(),
        newId: () => crypto.randomUUID(),
        error: "The turn ended before it read this.",
        ...(above ? { before: above } : {}),
      });
    }
    if (next !== messages.value) messages.value = next;
  }

  /** Whether a message may go out from the session on screen — not one typed into another session's turn. */
  function belongsOnScreen(message: ChatMessage): boolean {
    return !message.requestId || turnSessions.get(message.requestId) === currentSessionId.value;
  }

  function resetLocalSessionState() {
    detachPendingTurn();
    clearPendingTurnRecovery();
    clearTurnStallState();
    keepUndelivered();
    messages.value = [];
    currentSessionTranscriptTotalMessages.value = 0;
    currentSessionTranscriptNextBeforeMessageId.value = null;
    currentSessionTranscriptLoading.value = false;
    streamingText.value = "";
    streamingReasoning.value = "";
    streamingSubAgentReasoning.value = [];
    pendingRequestId.value = null;
    clearUserInputs();
    pendingIntervention.value = null;
    liveSwarmState.value = null;
    syntheticSwarmState.value = null;
    isStreaming.value = false;
    selectedSwarmRunId.value = null;
  }

  function mapTranscriptMessages(transcript: GatewaySessionTranscriptMessage[]): ChatMessage[] {
    // Dedupe attachments across the entire transcript. The runtime now pins
    // the consolidated artifact list onto the final assistant message of each
    // turn, but the iteration messages still carry tool-call metadata that
    // would otherwise re-extract the same artifact cards. Walk transcript
    // newest → oldest and skip any artifact already attributed upstream so
    // each artifact appears exactly once (preferentially on the final
    // synthesis message, which is the natural "here's what I made" surface).
    const seenKeys = new Set<string>();
    const attachmentKey = (att: ChatAttachment): string =>
      [att.relativePath ?? "", att.dataUrl ?? "", att.externalUrl ?? "", att.filename, att.sourceTool ?? ""].join("::");

    const reversed = transcript.slice().reverse();
    const mappedReversed = reversed.map((message) => {
      const candidate: ChatAttachment[] = [
        ...(message.attachments ?? []),
        ...(message.toolCalls ?? []).flatMap((toolCall) => extractToolAttachments(toolCall.name, toolCall.metadata)),
      ];
      const attachments: ChatAttachment[] = [];
      for (const att of candidate) {
        const key = attachmentKey(att);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        attachments.push(att);
      }
      return {
        id: message.id,
        role: message.role,
        // A segment the turn continued past is not its answer, so it gets no stand-in text. A
        // progress message is the turn's own words as written.
        content: message.role === "assistant" && !message.progress ? transcriptAssistantContent(message) : message.content,
        timestamp: new Date(message.timestamp),
        toolCalls: message.toolCalls,
        swarmState: normalizeSwarmState(message.swarmState) ?? undefined,
        attachments,
        ...(message.midTurn ? { midTurn: true } : {}),
        // Read by its turn, under the id this page sent it with — so a copy still marked queued
        // here is recognised as the same message when the transcript comes back.
        ...(message.midTurn && message.steeringId ? { steer: { clientId: message.steeringId, state: "consumed" as const } } : {}),
        ...(message.continued ? { continued: true } : {}),
        // The turn it belongs to, so a message another tab sent in the same words is never taken
        // for this page's own (hydration, turnRecovery).
        ...(message.requestId ? { requestId: message.requestId } : {}),
        ...(message.progress ? { progress: true } : {}),
        ...(message.followUp ? { followUp: message.followUp } : {}),
      };
    });
    return normalizeHydratedMessages(mappedReversed.reverse());
  }


  function getStreamingMessage(): ChatMessage | undefined {
    return messages.value.find((entry) => entry.id === "streaming");
  }

  function turnLanguageFor(requestText: string | undefined): TurnLanguage {
    return languageOfTurn(requestText, messages.value);
  }

  /** The running turn's language, for the lines the page writes itself. */
  function liveLanguage(): TurnLanguage {
    return turnLanguage(getStreamingMessage()?.language);
  }

  function updateStreamingStatus(content: string, options: { appendHistory?: boolean } = {}): void {
    const trimmed = content.trim();
    if (!trimmed) return;

    // No live bubble, no line: a routine "Running …" / "Completed …" is part of the turn's
    // bubble, and made into a bubble of its own it read as a message — in whichever
    // conversation was on screen. Connection notices use insertSystemFeedbackMessage directly.
    const streamingMessage = getStreamingMessage();
    if (!streamingMessage) return;

    streamingMessage.statusText = trimmed;

    if (options.appendHistory === false) return;

    const nextHistory = [...(streamingMessage.statusHistory ?? [])];
    if (nextHistory[nextHistory.length - 1] !== trimmed) {
      nextHistory.push(trimmed);
      streamingMessage.statusHistory = nextHistory.slice(-6);
    }
  }

  function insertSystemFeedbackMessage(content: string): void {
    const trimmed = content.trim();
    if (!trimmed) return;

    const systemMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: "system",
      content: trimmed,
      timestamp: new Date(),
    };

    const streamingIndex = messages.value.findIndex((entry) => entry.id === "streaming");
    if (streamingIndex >= 0) {
      messages.value.splice(streamingIndex, 0, systemMessage);
      return;
    }

    messages.value.push(systemMessage);
  }

  function applyCurrentSessionRunSelection(sessionId: string | null) {
    const existingRuns = sessionId ? (swarmRunsBySession.value[sessionId] ?? []) : [];
    selectedSwarmRunId.value = existingRuns[existingRuns.length - 1]?.id ?? null;
  }

  async function refreshSessions(): Promise<GatewaySession[]> {
    const result = await rpc("session.list") as GatewaySession[];
    sessions.value = result;

    // Prune swarmRunsBySession for sessions the server no longer knows about
    const knownIds = new Set(result.map(s => s.id));
    const storedKeys = Object.keys(swarmRunsBySession.value);
    if (storedKeys.length > knownIds.size + 10) {
      const pruned: Record<string, SwarmRunRecord[]> = {};
      for (const key of storedKeys) {
        if (knownIds.has(key)) pruned[key] = swarmRunsBySession.value[key];
      }
      swarmRunsBySession.value = pruned;
    }

    return result;
  }

  /** How long to wait for a transcript, the largest reply by far: longer once one did not come in time, as over a slow line. */
  let transcriptWaitMs = RPC_TIMEOUT_MS;

  async function getSessionTranscript(
    sessionId: string,
    options: { limit?: number; beforeMessageId?: string } = {},
  ): Promise<GatewaySessionTranscript> {
    const askedAt = Date.now();
    try {
      const result = await rpc("session.get", {
        sessionId,
        ...(options.limit ? { limit: options.limit } : {}),
        ...(options.beforeMessageId ? { beforeMessageId: options.beforeMessageId } : {}),
      }, transcriptWaitMs) as GatewaySessionTranscript;
      transcriptWaitMs = Math.max(RPC_TIMEOUT_MS, 2 * (Date.now() - askedAt));
      return result;
    } catch (error) {
      if (error instanceof Error && error.message === RPC_TIMEOUT) transcriptWaitMs = Math.min(2 * transcriptWaitMs, MAX_TRANSCRIPT_WAIT_MS);
      throw error;
    }
  }

  async function loadSession(sessionId: string, allowArchived = false): Promise<void> {
    currentSessionTranscriptLoading.value = true;
    // Stake the target session id BEFORE awaiting so the post-await guard can
    // distinguish "user switched FROM a prior session" (the normal case) from
    // "a second loadSession call superseded this one" (the race we want to
    // drop).  The previous logic compared against `null`, which conflated the
    // two and silently discarded every legitimate switch from one session to
    // another — leaving the chat showing the prior transcript and chat.send
    // routing to the wrong session id.
    const previousSessionId = currentSessionId.value;
    // A turn running in another session goes on running there, but is no longer followed here:
    // its events would land in this session, and a message typed here would steer — or, when
    // that failed, cancel — a turn the user can no longer see.
    const leftBehind = pendingRequestId.value && pendingTurnSessionId !== sessionId ? pendingRequestId.value : null;
    const leftBubble = leftBehind ? detachPendingTurn() : undefined;
    // What the page holds as it asks. Anything added while the answer is on its way — a message
    // sent meanwhile and its live bubble — is not in that answer and must survive it.
    const knownBefore = new Set(messages.value.map((message) => message.id));
    currentSessionId.value = sessionId;
    try {
      const listedAt = Date.now();
      const result = await getSessionTranscript(sessionId, { limit: SESSION_TRANSCRIPT_PAGE_SIZE });
      if (currentSessionId.value !== sessionId) return; // concurrent switch won
      if (!allowArchived && !takesMessages(result.session)) {
        currentSessionId.value = previousSessionId;
        throw new Error("Archived sessions cannot be resumed");
      }
      currentSessionId.value = takesMessages(result.session) ? sessionId : null;
      currentSessionTranscriptTotalMessages.value = result.totalMessages;
      currentSessionTranscriptNextBeforeMessageId.value = result.nextBeforeMessageId ?? null;
      currentSessionEffort.value = result.settings?.effort ?? "medium";
      currentSessionTimeLimitSec.value = result.settings?.turnTimeoutSecOverride ?? null;
      currentSessionImageSettingsPrompt.value = result.settings?.imageSettingsPrompt === "auto" ? "auto" : "ask";
      // The session's open questions replace whatever the page had — a reload's cards come back,
      // another session's go.
      rehydrateOpenUserInputs(sessionId, result.openUserInputs, listedAt, result.serverNow);
      takeOverPrompts(result, listedAt, sessionId);
      // A read that shows the turn this page recovers has ended — another tab's message replaced
      // it, or it landed between two of the recovery's reads — ends it here, as that read would
      // have. Merged as a turn still running, the next turn's work became this one's, and the note
      // on how it ended went below that work (review of round 3, D #1). An archived session's
      // too: left to the recovery's next read, it did just that until then, and the turn read as
      // "completed without a text summary" after (review of round 4, D #6). A recovery still there
      // once the answer came is for this session's turn on screen: every Stop, send and switch
      // clears it, and a switch that won meanwhile has returned above.
      const recovering = pendingTurnRecovery.value;
      if (recovering && endRecoveredTurn(recovering, result, readRecoveryVerdict(recovering, result))) {
        restoreUnreadSteering(sessionId);
        return;
      }
      // A turn running here that this page does not follow — left when the user switched away,
      // or started before a reload or in another tab: follow it.
      const follow = serverTurnToFollow(sessionId, result);
      // This session's turn, already followed by this page. Where its work so far is shown decides
      // what to do with what the transcript saved of it — not whether its events come here: the
      // page's own turn, seen from its start, has it in its live bubble (dropped here, or shown
      // twice), even while it is read from the transcript after a lost connection; a turn picked
      // up from the transcript has it in its resumed segments (dropped, it vanished).
      const followed = !follow && pendingRequestId.value !== null && pendingTurnSessionId === sessionId ? pendingRequestId.value : null;
      const pickedUp = followed !== null && pickedUpTurn?.requestId === followed;
      const inLiveBubble = followed !== null && !pickedUp && Boolean(getStreamingMessage());
      const transcript = inLiveBubble
        ? dropRunningTail(result.transcript, { requestId: followed ?? undefined, openerText: pendingTurnOpenerText() })
        : follow || followed ? markRunningTail(result.transcript) : result.transcript;
      const fetched = mapTranscriptMessages(transcript);
      // A turn picked up on return and followed live: its events keep the page's copy of it — the
      // segments resumed at the pick-up, then the live bubble — up to date, and the server's copy
      // of that work lags behind. Taken in its place, a call the live bubble showed came back in
      // the server's copy of a segment too, twice, and stayed "never reported back" there once the
      // turn landed (review of round 2, D #3). So the server's list is read up to the message that
      // opened the turn, and the page's own copy follows it — the reverse of refreshPickedUpTurn.
      const ownFrom = pickedUp && followed && !readsTranscriptOnly(followed) && previousSessionId === sessionId ? turnOpenerIndex(messages.value) : -1;
      const serverFrom = ownFrom >= 0 ? turnOpenerIndex(fetched) : -1;
      const ownTurn = serverFrom >= 0 && sameMessage(fetched[serverFrom]!, messages.value[ownFrom]!) ? messages.value.slice(ownFrom + 1) : null;
      const local = ownTurn ? messages.value.slice(0, ownFrom + 1)
        : followed && readsTranscriptOnly(followed) ? withoutOutdatedSegments(messages.value, followed, fetched) : messages.value;
      const merged = mergeHydrated(ownTurn ? fetched.slice(0, serverFrom + 1) : fetched, local, { knownBefore, sameSession: previousSessionId === sessionId });
      // The server's copies that replaced them, and any segment saved since, are the turn's too.
      const shown = ownTurn ? [...merged, ...ownTurn] : pickedUp && followed ? resumeTurnSegments(merged, followed, stepsFromToolCalls) : merged;
      keepUndelivered();
      if (!sameList(shown, messages.value)) messages.value = shown;
      restoreUnreadSteering(sessionId);
      restoreServerUnread(sessionId, result.unreadSteering);
      if (follow) followServerTurn(follow.requestId, sessionId, follow);
      applyCurrentSessionRunSelection(currentSessionId.value ?? sessionId);
    } catch (err) {
      if (currentSessionId.value === sessionId) {
        currentSessionId.value = previousSessionId;
      }
      // The switch did not happen, so the turn left behind for it is on screen again, live
      // bubble and all: follow it again as if nothing had changed.
      if (leftBehind && previousSessionId && currentSessionId.value === previousSessionId && !pendingRequestId.value) {
        const left = detachedTurns.get(previousSessionId);
        detachedTurns.delete(previousSessionId);
        if (leftBubble && !getStreamingMessage()) {
          const restored = [...messages.value];
          restored.splice(Math.min(leftBubble.index, restored.length), 0, leftBubble.message);
          messages.value = restored;
        }
        pendingRequestId.value = leftBehind;
        pendingTurnSessionId = previousSessionId;
        // Its events do not come here: go on reading the transcript for its answer.
        if (left?.requestId === leftBehind && left.connection !== connectionEpoch) readTranscriptUntilLanded(leftBehind, previousSessionId);
        armPendingTurnWatchdog();
      }
      throw err;
    } finally {
      currentSessionTranscriptLoading.value = false;
    }
  }

  async function switchSession(sessionId: string): Promise<void> {
    await loadSession(sessionId);
  }

  /**
   * Persist a per-session effort/time-limit setting. Optimistically updates the
   * local refs, then sends the patch; reconciles with the server's echoed value.
   * Pass `effort: null` / `turnTimeoutSec: null` to clear an override.
   */
  async function updateSessionSettings(patch: {
    effort?: EffortTier | null;
    turnTimeoutSec?: number | null;
    imageSettingsPrompt?: ImageSettingsPrompt;
  }): Promise<void> {
    const sessionId = currentSessionId.value;
    // Not for a connection that may not change them (a viewer): the value set below would stay on
    // screen though the gateway refused it.
    if (!sessionId || !mayCall("session.updateSettings")) return;
    if (patch.effort !== undefined) currentSessionEffort.value = patch.effort ?? "medium";
    if (patch.turnTimeoutSec !== undefined) currentSessionTimeLimitSec.value = patch.turnTimeoutSec;
    if (patch.imageSettingsPrompt !== undefined) currentSessionImageSettingsPrompt.value = patch.imageSettingsPrompt;
    try {
      const result = await rpc("session.updateSettings", {
        sessionId,
        ...(patch.effort !== undefined ? { effort: patch.effort ?? "default" } : {}),
        ...(patch.turnTimeoutSec !== undefined ? { turnTimeoutSec: patch.turnTimeoutSec ?? "" } : {}),
        ...(patch.imageSettingsPrompt !== undefined ? { imageSettingsPrompt: patch.imageSettingsPrompt } : {}),
      }) as { settings?: SessionEffortSettings };
      currentSessionEffort.value = result.settings?.effort ?? "medium";
      currentSessionTimeLimitSec.value = result.settings?.turnTimeoutSecOverride ?? null;
      const prompt = result.settings?.imageSettingsPrompt;
      if (prompt === "ask" || prompt === "auto") currentSessionImageSettingsPrompt.value = prompt;
    } catch {
      /* keep the optimistic value; a reload reconciles from the server */
    }
  }

  async function loadOlderCurrentSessionTranscript(): Promise<void> {
    const sessionId = currentSessionId.value;
    const beforeMessageId = currentSessionTranscriptNextBeforeMessageId.value;
    if (!sessionId || !beforeMessageId || currentSessionTranscriptLoading.value) {
      return;
    }

    currentSessionTranscriptLoading.value = true;
    try {
      const result = await getSessionTranscript(sessionId, {
        limit: SESSION_TRANSCRIPT_PAGE_SIZE,
        beforeMessageId,
      });
      if (currentSessionId.value !== sessionId) {
        return;
      }

      const existingIds = new Set(messages.value.map((message) => message.id));
      const olderMessages = mapTranscriptMessages(result.transcript)
        .filter((message) => !existingIds.has(message.id));
      messages.value = normalizeHydratedMessages([...olderMessages, ...messages.value]);
      currentSessionTranscriptTotalMessages.value = result.totalMessages;
      currentSessionTranscriptNextBeforeMessageId.value = result.nextBeforeMessageId ?? null;
    } finally {
      currentSessionTranscriptLoading.value = false;
    }
  }

  function connect() {
    installLifecycleHooks();
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    clearReconnectTimer();
    clearConnectTimeout();
    connecting.value = true;
    authFailed.value = false;
    accessDenied.value = false;

    const normalizedWsUrl = normalizeGatewayWsUrl(wsUrl.value);
    wsUrl.value = normalizedWsUrl;
    const url = new URL(normalizedWsUrl);
    const signedInWith = token.value;
    url.searchParams.set("token", signedInWith);
    const socket = new WebSocket(url);
    ws = socket;
    connectTimeoutTimer = setTimeout(() => {
      connectTimeoutTimer = null;
      if (ws !== socket || connected.value) return;
      // Closing detaches the socket first, so its own onclose bails as stale — this has to do
      // everything that onclose would. It used to only close, which left `connecting` set
      // forever: every automatic retry refuses to start while a connect is in progress.
      closeActiveSocket("Connect timeout");
      handleConnectionLost("Connect timeout");
    }, CONNECT_TIMEOUT_MS);

    socket.onopen = () => {
      if (ws !== socket) return;          // stale socket
      connecting.value = true;
    };

    socket.onclose = (ev: CloseEvent) => {
      if (ws !== socket) return;          // stale socket — already replaced
      ws = null;

      // Auth failure (4401), rate-limited (4429) or this role may not use the dashboard (4403):
      // stop reconnecting (composables/socketClose.ts).
      const outcome = socketCloseOutcome(ev.code);
      if (outcome !== "reconnect") {
        connected.value = false;
        connecting.value = false;
        notificationsSubscribed.value = false;
        clearConnectTimeout();
        stopHeartbeat();
        rejectPendingRpcs("Connection closed");
        clearReconnectTimer();
        reconnecting.value = false;
        if (outcome === "access-denied") {
          // The sign-in itself is valid: keep the token, so the account's other pages still work.
          accessDenied.value = true;
          return;
        }
        // It was opened with a sign-in that is over. Somebody has signed in anew since, in another window: theirs is still good.
        if (token.value && token.value !== signedInWith) {
          connect();
          return;
        }
        authFailed.value = true;
        token.value = "";
        return;
      }

      handleConnectionLost("Connection closed");
    };

    socket.onerror = () => {
      if (ws !== socket) return;
      connecting.value = false;
    };

    socket.onmessage = (event: MessageEvent) => {
      if (ws !== socket) return;
      try {
        const msg = JSON.parse(event.data as string) as Record<string, unknown>;
        handleServerMessage(msg);
      } catch { /* ignore malformed */ }
    };
  }

  // One sign-in serves every page of this browser. When another page takes it away, because it has run out or somebody
  // signed out there, the connection of this one ends as well: it would look alive while each of its requests is refused.
  // With the next sign-in, wherever that happens, it goes on.
  let signInGone = false;
  watch(token, (signedIn) => {
    // What no turn has read waits for whoever wrote it, not for the next one. (A Stop that waits names its own: keptStop.)
    if (signedIn && holderOf(signedIn) !== wordsOf) {
      wordsOf = holderOf(signedIn);
      unreadSteering.clear();
      messages.value = messages.value.filter(({ steer }) => !steer || steer.state === "consumed");
    }
    const wasGone = signInGone;
    signInGone = !signedIn;
    if (signedIn) {
      if (wasGone) connect();
    } else if (connected.value || connecting.value || reconnecting.value) {
      beginPendingTurnRecovery();
      disconnect();
    }
  });

  /** A socket that closed, or never opened in time: settle the connection state, keep the turn, retry. */
  function handleConnectionLost(reason: string): void {
    connected.value = false;
    connecting.value = false;
    notificationsSubscribed.value = false;
    clearConnectTimeout();
    stopHeartbeat();
    rejectPendingRpcs(reason);
    if (pendingRequestId.value) {
      beginPendingTurnRecovery();
    }
    scheduleReconnect();
  }

  async function ensureNotificationSubscription(): Promise<void> {
    if (!connected.value || notificationsSubscribed.value) return;
    try {
      const since = noticesKnown?.since();
      const answer = await rpc("notifications.subscribe", since ? { since } : undefined) as { at?: unknown } | null;
      notificationsSubscribed.value = true;
      if (typeof answer?.at === "string") noticesKnown?.until(answer.at);
    } catch {
      notificationsSubscribed.value = false;
    }
  }

  /**
   * This page is to miss no notice: with each connection it is told what came since the time it names, and
   * `until` when it knows them all then. The others show what comes while they are open.
   */
  function catchUpOnNotices(known: NonNullable<typeof noticesKnown>): void {
    noticesKnown = known;
  }

  function disconnect() {
    clearReconnectTimer();
    reconnecting.value = false;
    accessDenied.value = false;
    clearConnectTimeout();
    stopHeartbeat();
    rejectPendingRpcs("Disconnected");
    const old = ws;
    ws = null;                            // detach first so old handlers bail out
    old?.close();
    connected.value = false;
    connecting.value = false;
    // Clear stale UI state so reconnect starts clean (open questions come back with the session)
    openPrompts.value = [];
    clearUserInputs();
    pendingIntervention.value = null;
    notificationsSubscribed.value = false;
    liveSwarmState.value = null;
    syntheticSwarmState.value = null;
    isStreaming.value = false;
  }

  /**
   * Whether an event belongs to the turn this page follows, in the session it shows. Both: a
   * turn keeps sending events after the user switched sessions, and a requestId alone once let
   * them into whichever session was on screen.
   */
  function isLiveTurnEvent(data: Record<string, unknown> | undefined): boolean {
    return Boolean(data) && pendingRequestId.value !== null && data!["requestId"] === pendingRequestId.value
      && pendingTurnSessionId === currentSessionId.value;
  }

  function handleServerMessage(msg: Record<string, unknown>) {
    const type = msg["type"] as string;

    if (type === "hello-ok") {
      clearConnectTimeout();
      // Before `connected`, so what reacts to the connection already knows what it may call.
      allowedMethods.value = readAllowedRpcMethods(msg["data"]);
      connected.value = true;
      reconnecting.value = false;
      connecting.value = false;
      consecutiveReconnects = 0;
      connectionEpoch += 1;
      // The end of the call it names may have been told while there was no connection.
      auditLine = null;
      notePendingTurnActivity();
      startHeartbeat();
      if (unheardStop.value) void tellStop(unheardStop.value);
      const data = msg["data"] as Record<string, unknown>;
      sessions.value = (data["sessions"] as GatewaySession[]) ?? [];
      takeOverPrompts(data, Date.now());
      if (pendingTurnRecovery.value) {
        const recoverySessionId = pendingTurnRecovery.value.sessionId;
        if (sessions.value.some((session) => session.id === recoverySessionId)) {
          currentSessionId.value = recoverySessionId;
          void recoverPendingTurn();
        } else {
          clearPendingTurnRecovery();
          failPendingTurn("Connection was restored, but the active session no longer exists.");
        }
      } else if (currentSessionId.value && sessions.value.some((session) => session.id === currentSessionId.value && takesMessages(session))) {
        // Read again even when nothing changed: the read is also what subscribes this new
        // connection to the session's open questions. Nothing on screen is rebuilt for it —
        // the merge keeps the page's own copy of every message the server still agrees on.
        void loadSession(currentSessionId.value).catch(() => {
          // Cut off with its connection, which says nothing of the chat: the next one reads it.
          if (!connected.value) return;
          currentSessionId.value = null;
          resetLocalSessionState();
        });
      } else if (currentSessionId.value && (messages.value.length === 0 || !sessions.value.some((session) => session.id === currentSessionId.value))) {
        // Deleted, or put away elsewhere: a page that has nothing of it on screen would show an empty
        // chat that takes no message.
        currentSessionId.value = null;
        resetLocalSessionState();
      }
      // The subscription was the last connection's. One the page dropped itself, as dead, left it standing here.
      notificationsSubscribed.value = false;
      void ensureNotificationSubscription();
      return;
    }

    if (type === "rpc.response") {
      const id = msg["id"] as string;
      const pendingRpc = pendingRpcs.get(id);
      if (pendingRpc) {
        notePendingTurnActivity();
        clearTimeout(pendingRpc.timeout);
        pendingRpcs.delete(id);
        if (msg["ok"]) pendingRpc.resolve(msg["payload"]);
        else pendingRpc.reject(new Error(String(msg["error"] ?? "RPC error")));
      }
      return;
    }

    if (type === "audit.event") {
      const data = msg["data"] as Parameters<typeof audit.addEvent>[0] | undefined;
      if (data) {
        audit.addEvent(data);
        applyAuditEventFallback(data as GatewayAuditEvent);
      }
      return;
    }

    // A scheduled task posted what it found into a conversation this page has loaded. The gateway
    // writes it only between turns, so it never lands inside a turn that is being shown.
    if (type === "session.follow_up") {
      const data = msg["data"] as { sessionId?: unknown; message?: GatewaySessionTranscriptMessage } | undefined;
      if (data?.message && typeof data.sessionId === "string" && data.sessionId === currentSessionId.value) {
        const [posted] = mapTranscriptMessages([data.message]);
        if (posted && !messages.value.some((message) => message.id === posted.id)) messages.value.push(posted);
      }
      return;
    }

    if (type === "notification.event") {
      const data = msg["data"] as Record<string, unknown> | undefined;
      if (data) {
        notifications.pushServerNotification({
          id: typeof data["id"] === "string" ? data["id"] : undefined,
          title: String(data["title"] ?? "Notification"),
          message: String(data["message"] ?? ""),
          level: (data["level"] as "info" | "success" | "warn" | "error" | undefined) ?? "info",
          createdAt: typeof data["createdAt"] === "string" ? data["createdAt"] : undefined,
          category: typeof data["category"] === "string" ? data["category"] : undefined,
          sessionId: typeof data["sessionId"] === "string" ? data["sessionId"] : undefined,
          jobId: typeof data["jobId"] === "string" ? data["jobId"] : undefined,
          targetPath: typeof data["targetPath"] === "string" ? data["targetPath"] : undefined,
          sticky: data["sticky"] === true,
        });
      }
      return;
    }

    if (type === "agent.chunk") {
      const data = msg["data"] as Record<string, unknown>;
      if (isLiveTurnEvent(data)) {
        notePendingTurnActivity();
        isStreaming.value = true;
        appendStreamText(String(data["text"] ?? ""));
      }
      return;
    }

    if (type === "agent.reasoning") {
      const data = msg["data"] as Record<string, unknown>;
      if (isLiveTurnEvent(data)) {
        notePendingTurnActivity();
        // The reasoning lanes were built end-to-end — reset, persisted onto the finished
        // message, rendered by MessageBubble behind its toggle — but this handler dropped
        // every event, so both were always empty. On a delegated build that left the user
        // watching a spinner for twenty-odd minutes with no way to tell work from a hang,
        // which is also the state in which they need to decide whether to stop the run.
        //
        // `delegated` splits the two lanes: a sub-agent's thinking is attributed to the
        // agent that produced it, the orchestrator's own stays in the main lane.
        const text = typeof data["text"] === "string" ? data["text"] : "";
        const sourceAgent = typeof data["sourceAgent"] === "string" ? data["sourceAgent"] : undefined;
        if (text) appendReasoning(text, data["delegated"] === true ? (sourceAgent ?? "sub-agent") : undefined);
      }
      return;
    }

    // A specialist's sign of life: what it is doing, on its delegation's row.
    if (type === "agent.heartbeat") {
      const data = msg["data"] as Record<string, unknown>;
      if (isLiveTurnEvent(data)) {
        notePendingTurnActivity();
        const agent = typeof data["sourceAgent"] === "string" ? data["sourceAgent"] : undefined;
        const activity = typeof data["activity"] === "string" ? data["activity"] : "planning";
        const chars = typeof data["chars"] === "number" ? data["chars"] : undefined;
        recordDelegationProgress(agent, turnText.heartbeat(liveLanguage(), activity, chars));
      }
      return;
    }

    // A message the turn posted while it works: its plan, a finished step (agent/turn-progress.ts).
    if (type === "agent.progress") {
      const data = msg["data"] as Record<string, unknown>;
      if (isLiveTurnEvent(data)) {
        notePendingTurnActivity();
        const message = progressMessageFromEvent(data);
        if (message && placeProgressMessage(messages.value, message)) {
          liveProgress.value = { id: message.id, text: message.content, kind: String(data["kind"] ?? "") };
        }
      }
      return;
    }

    // What a turn waits for from the person, or from an approver: in any of their chats, whichever is
    // on screen and whichever page started the turn. A gateway that does not say which chat it is
    // sends only what this page's own turn asks.
    if (type === "agent.approval_needed" || type === "agent.input_needed" || type === "agent.approval_pending" || type === "agent.user_input_pending") {
      const data = msg["data"] as Record<string, unknown> | undefined;
      const prompt = readPrompt({ type, data: isLiveTurnEvent(data) ? { sessionId: currentSessionId.value, ...data } : data }, Date.now());
      if (prompt) receivePrompt(prompt);
      return;
    }

    if (type === "agent.approval_resolved" || type === "agent.input_resolved") {
      const data = msg["data"] as Record<string, unknown> | undefined;
      const approvalId = data?.["approvalId"];
      if (typeof approvalId === "string") {
        const approved = data?.["outcome"] === "approved";
        const known = approvalAnswer(approvalId);
        // The gateway's word counts: a click here can have come too late.
        if (approved || data?.["outcome"] === "denied") noteApprovalAnswer(approvalId, { approved, clicked: known?.clicked === true && known.approved === approved });
        else approvalAnswers.delete(approvalId);
      }
      closePrompt(approvalId ?? data?.["inputId"]);
      return;
    }

    if (type === "agent.tool_start") {
      const data = msg["data"] as Record<string, unknown>;
      if (isLiveTurnEvent(data)) {
        notePendingTurnActivity();
        liveToolEventsTurn = pendingRequestId.value;
        useShellStore().handleToolStart(data);
        const streamingMessage = getStreamingMessage();
        if (streamingMessage) {
          ensureStreamingToolCall(
            String(data["name"]),
            (data["args"] as Record<string, unknown>) ?? {},
            eventCallId(data),
          );
          recordStepStart(data);
        }
        updateStreamingStatus(turnText.runningTool(liveLanguage(), String(data["name"])), { appendHistory: true });
      }
      return;
    }

    if (type === "agent.swarm") {
      const data = msg["data"] as Record<string, unknown>;
      if (isLiveTurnEvent(data)) {
        notePendingTurnActivity();
        const swarmState = normalizeSwarmState(data["swarmState"]);
        if (swarmState) {
          liveSwarmState.value = swarmState;
          syntheticSwarmState.value = null;
          attachSwarmStateToMessage("streaming", swarmState);
          updateSwarmStatusFromState(swarmState, false);
        }
      }
      return;
    }

    if (type === "agent.user_input_needed") {
      receiveUserInput(msg["data"]);
      return;
    }

    if (type === "agent.user_input_resolved") {
      const resolution = readUserInputResolution(msg["data"]);
      if (resolution) settleUserInput(resolution);
      return;
    }

    if (type === "agent.intervention") {
      const data = msg["data"] as Record<string, unknown>;
      if (isLiveTurnEvent(data)) {
        notePendingTurnActivity();
        pendingIntervention.value = data["notice"] as InterventionNotice;
        const notice = data["notice"] as InterventionNotice;
        interventionNoticeId = `intervention:${String(data["requestId"])}:${notice.reasonCode}`;
        notifications.pushLocalNotification({
          id: interventionNoticeId,
          title: "Operator action suggested",
          message: notice.summary,
          level: notice.severity,
          category: "intervention",
          sticky: notice.severity === "error",
        });
      }
      return;
    }

    // ── Computer-use events ──────────────────────────────────────────────
    if (type.startsWith("computer.")) {
      const computerStore = useComputerStore();
      computerStore.handleServerMessage({ type, data: msg["data"] });
      return;
    }

    if (type === "agent.tool_done") {
      const data = msg["data"] as Record<string, unknown>;
      if (isLiveTurnEvent(data)) {
        notePendingTurnActivity();
        useShellStore().handleToolDone(data);
        // A call that started before a mid-turn message was read finishes in the segment it
        // started in — its result, its step and anything it made — not in whichever bubble is
        // live when the result arrives.
        const route = routeToolDone(messages.value, pendingRequestId.value, {
          name: String(data["name"]),
          toolCallId: typeof data["toolCallId"] === "string" ? data["toolCallId"] : undefined,
          agent: data["delegated"] === true && typeof data["sourceAgent"] === "string" ? data["sourceAgent"] : undefined,
        });
        if (route.toolCall) {
          route.toolCall.result = String(data["result"] ?? "");
          if (data["metadata"] && typeof data["metadata"] === "object") {
            route.toolCall.metadata = data["metadata"] as Record<string, unknown>;
          }
        }
        if (route.step) finishStep(route.step, data);
        const attachments = extractToolAttachments(String(data["name"]), data["metadata"]);
        if (route.owner && attachments.length) {
          route.owner.attachments = [...(route.owner.attachments ?? []), ...attachments];
        }
        const streamingMessage = getStreamingMessage();
        if (streamingMessage) {
          const completedTools = streamingMessage.toolCalls?.filter((toolCall) => toolCall.result !== undefined).length ?? 0;
          const shouldCheckpoint = completedTools <= 2 || completedTools % 3 === 0;
          // The finished call has its row with its outcome; the live line says what comes next.
          updateStreamingStatus(turnText.nextStep(liveLanguage()), { appendHistory: shouldCheckpoint });
        }
      }
      return;
    }

    // Sent the moment the runtime reads the queued mid-turn messages, BEFORE its "steering"
    // status, so the status line already lands on the bubble that follows the cut.
    if (type === "agent.steering_consumed") {
      const data = msg["data"] as Record<string, unknown>;
      if (isLiveTurnEvent(data)) {
        notePendingTurnActivity();
        splitStreamingAtSteering(data);
      }
      return;
    }

    // What a turn never read, kept by the server because the connection that started the turn was
    // gone when it ended — told to every page attached to the session. It came only with the reply
    // to the session's next message, below that turn's answer, or with a reload (review of round
    // 3, B #1). Shown as undelivered, once per message, with a Resend: nothing sends it unasked.
    if (type === "agent.unread_steering") {
      const data = msg["data"] as Record<string, unknown> | undefined;
      if (!data || typeof data["sessionId"] !== "string") return;
      // It comes once the stopped turn has unwound, often after the session's next turn started:
      // typed before that turn's message, it goes above it. Only for a turn whose events come
      // here: a turn followed by reading the transcript can itself have been replaced by the
      // turn the message was typed into, and above its message the message read as typed before
      // it (review of round 4, D #2). There it goes at the end. So it does once the followed
      // turn's final status is here, held for a read of the session: the turn has ended, and
      // another tab's turn can have replaced it (review of round 5, D R3). All this is for a turn
      // the list does not name: one it names places its messages itself (restoreServerUnread).
      const sessionId = data["sessionId"];
      const followedLive = pendingRequestId.value !== null && pendingTurnRecovery.value?.requestId !== pendingRequestId.value
        && !heldFinalStatuses.has(pendingRequestId.value);
      const opener = followedLive && pendingTurnSessionId === sessionId ? messages.value[turnOpenerIndex(messages.value)] : undefined;
      restoreServerUnread(sessionId, data["messages"], opener?.id);
      return;
    }

    if (type === "status") {
      const data = msg["data"] as Record<string, unknown>;
      if (!isLiveTurnEvent(data)) {
        if (data) noteDetachedTurnEnd(data);
        return;
      }
      notePendingTurnActivity();

      const status = data["status"] as string;

      if (status === "accepted") {
        const feedback = buildAcceptedStatusMessage(data);
        if (feedback) {
          updateStreamingStatus(feedback, { appendHistory: true });
        }
        return;
      }

      // An allowlist rather than a passthrough, because the runtime also emits internal
      // bookkeeping phases (`shared_finding_auto`, `shared_finding_skipped`) that mean nothing
      // to a reader. But it had fallen behind what the runtime emits: `steering`, `oversight`
      // and `recovered` were all being dropped on the floor. Those are the three a reader most
      // wants — that an interjection was folded in, that the turn corrected itself, and that it
      // recovered from a failure — and dropping them is why a long turn looks silent.
      if (["routing", "reviewing", "synthesizing", "guardrail", "delegating",
        "steering", "oversight", "recovered"].includes(status)) {
        // A specialist's start and finish come as what they are (lifecycle) and are worded here,
        // in the turn's language; the runtime's message is its English log line.
        const sourceAgent = typeof data["sourceAgent"] === "string" ? data["sourceAgent"] : undefined;
        const lifecycle = data["delegated"] === true && sourceAgent ? data["lifecycle"] : undefined;
        const message = lifecycle === "started" ? turnText.specialistStarted(liveLanguage(), sourceAgent!)
          : lifecycle === "completed" ? turnText.specialistFinished(liveLanguage(), sourceAgent!)
            : String(data["message"] ?? "").trim();
        if (message) {
          updateStreamingStatus(message, { appendHistory: true });
          if (data["delegated"] === true) {
            recordDelegationProgress(sourceAgent, message);
          } else if (NARRATION_PHASES.has(status)) {
            recordNarration(status, message);
          }
        }
        return;
      }

      // A turn that ends with a status this page did not cause — no Stop here — may have been
      // replaced by a message from another tab: the session is read first (endUnlessReplaced).
      if ((status === "blocked" || status === "error") && stoppedRequestId !== data["requestId"] && finalStatusRead !== data["requestId"]) {
        void endUnlessReplaced(data);
        return;
      }

      if (status === "ok" || status === "blocked") {
        flushStreamTextNow(); // apply any buffered streamed text before snapshotting it
        flushReasoningNow();  // …and the buffered reasoning, which is snapshotted with it
        // Replace streaming placeholder with final message
        const idx = messages.value.findIndex(m => m.id === "streaming");
        const isBlocked = status === "blocked";
        // The final status of a turn this page stopped: blocked ("Request cancelled") — the user's
        // Stop, shown as such rather than as an error.
        const stoppedHere = isBlocked && stoppedRequestId === data["requestId"];
        const streamingMessage = idx >= 0 ? messages.value[idx] : undefined;
        const swarmState = normalizeSwarmState(data["swarmState"]) ?? liveSwarmState.value ?? streamingMessage?.swarmState ?? syntheticSwarmState.value;
        const rawPerf = data["performance"] as Record<string, unknown> | undefined;
        const finalMsg: ChatMessage = {
          id: crypto.randomUUID(),
          role: "assistant",
          content: mergeFinalAssistantContent(data["response"], streamingText.value, streamingMessage?.toolCalls),
          timestamp: new Date(),
          guardrailEvents: data["guardrailEvents"] as ChatMessage["guardrailEvents"],
          toolCalls: streamingMessage?.toolCalls,
          attachments: streamingMessage?.attachments,
          blocked: isBlocked,
          statusText: streamingMessage?.statusText,
          statusHistory: cloneStatusHistory(streamingMessage?.statusHistory),
          steps: settleSteps(streamingMessage?.steps, Date.now()),
          // The whole turn's figures, on its answer: the segments before a mid-turn message
          // keep only their own work.
          swarmState: swarmState ?? undefined,
          usage: data["usage"] as TurnUsage | undefined,
          perf: rawPerf ? {
            turnDurationMs: Number(rawPerf["turnDurationMs"] ?? 0),
            llmCalls: Number(rawPerf["llmCalls"] ?? 0),
            llmTimeMs: Number(rawPerf["llmTimeMs"] ?? 0),
            toolIterations: Number(rawPerf["toolIterations"] ?? 0),
            finishReason: String(rawPerf["finishReason"] ?? ""),
            ...turnModelTotals(rawPerf),
          } : undefined,
          reasoning: streamingReasoning.value.trim() || undefined,
          subAgentReasoning: streamingSubAgentReasoning.value.length > 0
            ? streamingSubAgentReasoning.value.map((entry) => ({ ...entry }))
            : undefined,
          requestId: String(data["requestId"]),
          ...(stoppedHere ? { stopped: true } : {}),
          ...(streamingMessage?.language ? { language: streamingMessage.language } : {}),
        };
        messages.value = landTurn(messages.value, String(data["requestId"]), finalMsg, Date.now());
        streamingText.value = "";
        streamingReasoning.value = "";
        streamingSubAgentReasoning.value = [];
        pendingRequestId.value = null;
        isStreaming.value = false;
        clearTurnStallState();
        clearPendingTurnRecovery();
        if (isBlocked && !stoppedHere) flashError(3000);
        else clearErrorFlash();
        // The turn is over, and so is what it suggested the operator do about it.
        pendingIntervention.value = null;
        dropQuestionsOfTurn(String(data["requestId"]));
        appendSwarmRun(isBlocked ? "blocked" : "ok", swarmState);
        liveSwarmState.value = null;
        syntheticSwarmState.value = null;
        settleUnreadSteering(String(data["requestId"]), readSteeringEntries(data["unconsumedSteering"]), true);
        return;
      }

      if (status === "error") {
        const errorText = String(data["error"] ?? "An unexpected error occurred.");
        failPendingTurn(errorText, false, readSteeringEntries(data["unconsumedSteering"]));
      }
    }
  }

  async function rpc(method: string, params?: Record<string, unknown>, timeoutMs = RPC_TIMEOUT_MS): Promise<unknown> {
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error("Not connected");
    const id = Math.random().toString(36).slice(2);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingRpcs.delete(id);
        reject(new Error(RPC_TIMEOUT));
      }, timeoutMs);
      pendingRpcs.set(id, {
        resolve,
        reject,
        timeout,
      });
      ws!.send(JSON.stringify({ id, method, params }));
    });
  }

  /** The conversation that is being made: whoever wants one meanwhile gets the same, and what is typed meanwhile is for that one. */
  let creating: Promise<string> | undefined;
  function createSession(): Promise<string> {
    return creating ??= beginSession().finally(() => { creating = undefined; });
  }

  /** Whoever writes now writes into a new one: what still runs is in the conversation that is left. */
  const startsAnew = (): boolean => creating !== undefined;
  /** The conversation that what is written now is for: the one that is being made, else the one on the page. */
  const chatToWriteIn = async (): Promise<string> => (startsAnew() || !currentSessionId.value ? createSession() : currentSessionId.value);

  async function beginSession(): Promise<string> {
    const result = await rpc("session.create", { channel: "webchat" }) as Record<string, unknown>;
    const sid = result["sessionId"] as string;
    currentSessionId.value = sid;
    resetLocalSessionState();
    currentSessionImageSettingsPrompt.value = "ask";
    applyCurrentSessionRunSelection(sid);
    // It is there. Nobody waits for the list, nor does one that does not come make it fail.
    void refreshSessions().catch(() => undefined);
    return sid;
  }

  /** The page shows no chat from now on. Nothing ends: a turn goes on, and the next page still begins with this chat. */
  function leaveSession(): void {
    tabSessionId.value = "";
    resetLocalSessionState();
  }

  async function loadScenes(): Promise<void> {
    try {
      scenes.value = (await rpc("scenes.list")) as SceneInfo[];
    } catch {
      // scenes unavailable — not critical
    }
  }

  /**
   * Answers an approval. `spoken`: said, not clicked; `differently`: a no whose message says what is to
   * be different. False when the server did not take it: it was over by then, or needs a click.
   */
  async function respondApproval(approvalId: string, approved: boolean, how: { spoken?: boolean; differently?: boolean } = {}): Promise<boolean> {
    const click = { approved, clicked: true };
    if (!how.spoken) noteApprovalAnswer(approvalId, click);
    // A click that was not taken is no answer. What the gateway told of it since stays.
    const forgetClick = (): void => { if (approvalAnswers.get(approvalId) === click) approvalAnswers.delete(approvalId); };
    const result = await rpc("approval.respond", { approvalId, approved, ...how }).catch((error: unknown) => {
      forgetClick();
      checkConnection();
      throw error;
    }) as { ok?: unknown; expired?: unknown; errors?: unknown } | undefined;
    const late = result?.expired === true || isExpiredAnswer(readFieldErrors(result?.errors));
    if (late) forgetClick();
    // One that needs a click stays on the screen.
    if (result?.ok === false && !late) return false;
    closePrompt(approvalId);
    // Spoken, the voice bar says it.
    if (late && !how.spoken) tellTooLate("approval", chatText.approvalWasOver(browserLanguage()));
    return !late;
  }

  /** Nobody may believe they were heard when they were not. */
  function tellTooLate(category: "approval" | "input", message: string): void {
    notifications.pushLocalNotification({ title: chatText.answerTooLate(browserLanguage()), message, level: "warn", category });
  }

  /**
   * Answer the agent's question. False when the answer came too late: the server had already
   * given the agent an empty one, and says so rather than let the person believe they were heard.
   */
  async function respondInput(inputId: string, answer: string): Promise<boolean> {
    const result = await rpc("input.respond", { inputId, answer }).catch((error: unknown) => {
      checkConnection();
      throw error;
    }) as { ok?: unknown; errors?: unknown } | undefined;
    closePrompt(inputId);
    if (result?.ok !== false || !isExpiredAnswer(readFieldErrors(result.errors))) return true;
    tellTooLate("input", chatText.questionWasOver(browserLanguage()));
    return false;
  }

  function dismissIntervention(): void {
    pendingIntervention.value = null;
  }

  async function cancelTurn(): Promise<void> {
    const rid = pendingRequestId.value;
    if (!rid) return;
    // A turn this page follows by reading the transcript was started on another connection —
    // before a reload, in another tab — and that connection is the one holding it.
    const elsewhere = pendingTurnRecovery.value?.requestId === rid;
    const sessionId = pendingTurnSessionId ?? currentSessionId.value;
    // Noted before the cancel goes out: the stopped turn's own final status can arrive first,
    // and what it never read must not then be sent on as though it had ended by itself.
    stoppedRequestId = rid;
    // Its final status is here, held for a read of the session: the turn has ended, and that
    // status says how. The Stop's note in its place read an error the page already had as the
    // user's Stop (review of round 5, D R2).
    const held = takeHeldStatus(rid);
    if (held) {
      landHeldStatus(held);
      return;
    }
    let reply: { cancelled?: unknown; known?: unknown } | undefined;
    try {
      reply = await rpc("chat.cancel", { requestId: rid }) as typeof reply;
    } catch (error) {
      // The gateway has heard it, and says no: no connection to come would change that.
      if (forbiddenReason(String(error)) !== null) {
        stoppedRequestId = null;
        throw error;
      }
      // Noted before anything else is tried: the next connection can be there before that has come to nothing.
      unheardStop.value = rid;
      resumeConnection();
    }
    let stopped = reply ? reply.cancelled === true : undefined;
    // Stopped by its session only when the server does not know the turn — another instance
    // holds it — or could not be asked. One it knows has ended, or was stopped already by a
    // message from another tab: a session-wide Stop sent for it stopped the turn running there
    // now (review of round 2, B #2).
    if (elsewhere && stopped !== true && (!reply || reply.known === false) && sessionId) {
      const active = await stopSessionTurn(sessionId);
      // Over the web only its specialists are asked to come to an end, and the turn goes on to its answer.
      // For one the gateway was not asked about by name, only that none runs there settles it.
      stopped = reply || active === false ? active : undefined;
    }
    // Nobody could be asked, or nobody has said that it has stopped. It goes on there, and is not said to have ended here.
    if (stopped === undefined) {
      // The next connection tells it, or has by now. One that is only thought to be there is looked at first.
      if (connected.value) await recoverFromStalledTurn();
      if (unheardStop.value === rid) await tellStop(rid);
      return;
    }
    // The stopped turn's own final status can arrive while the cancel is out, and land the turn
    // itself; a new message may even have started the next one. Either way this turn is no
    // longer pending, and failing "it" now would add a second error — or fail the new turn.
    if (pendingRequestId.value !== rid) return;
    // Nothing was running to stop: it ended on its own, or was stopped already. Its answer, if it
    // has one, is in the transcript — read once, not waited on: a turn running there now is another.
    if (elsewhere && stopped === false) {
      if (unheardStop.value === rid) unheardStop.value = null;
      stoppedRequestId = null;
      if (pendingTurnRecovery.value?.requestId === rid) pendingTurnRecovery.value.stopped = true;
      void recoverPendingTurn();
      return;
    }
    failPendingTurn("Turn cancelled by user.", false, [], true);
  }

  /** A Stop that waited for the connection, by the turn's own id only: one for its session would hit whatever runs there by now. */
  async function tellStop(requestId: string): Promise<void> {
    // Lost again, it waits for the next one. A no is an answer: the turn goes on, and nothing waits any more.
    const reply = await rpc("chat.cancel", { requestId }).catch((error: unknown) => {
      if (forbiddenReason(String(error)) === null) return undefined;
      stoppedRequestId = null;
      const language = browserLanguage();
      if (pendingRequestId.value === requestId) notifications.pushLocalNotification({ title: chatText.notStopped(language), message: failureText(language, chatText.couldNotStop, error), level: "warn", sticky: true });
      return {};
    }) as { known?: unknown } | undefined;
    if (!reply || unheardStop.value !== requestId) return;
    unheardStop.value = null;
    // It has ended with that, or before. Of a turn the gateway does not know, the read says what became of it.
    if (reply.known !== true) return;
    if (pendingTurnRecovery.value?.requestId === requestId) pendingTurnRecovery.value.stopped = true;
    // Over the connection it was asked for on: nothing is read there.
    else if (pendingRequestId.value === requestId) failPendingTurn("Turn cancelled by user.", false, [], true);
  }

  /** Stop whatever turn runs on a session. True when one was running, undefined when the request failed. */
  async function stopSessionTurn(sessionId: string): Promise<boolean | undefined> {
    try {
      const res = await authorizedFetch(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: "POST" });
      const data = await res.json() as { stopping?: unknown; active?: unknown };
      return data?.stopping === true || data?.active === true;
    } catch {
      return undefined;
    }
  }

  /**
   * End a turn a newer message replaced — this page's, or another tab's (finishRecoveredTurn) —
   * with a stub where its live bubble was.
   *
   * Keep what the cancelled turn already DID. Deleting the placeholder outright threw away
   * its steps and any file it had produced, so an image generated a minute into a turn
   * vanished from the conversation the moment the user sent something else. A turn that
   * did nothing yet still disappears, as before. A turn picked up part-way has the step it was
   * in above its live bubble too (withResumedStep). `didWork` when the server's copy says the turn
   * did something the live bubble does not show: a step with words stays above it, and without
   * the stub that step read as the turn's answer.
   */
  function landReplacedTurn(rid: string, didWork = false): void {
    const list = withResumedStep(messages.value, rid);
    const placeholder = list.find((message) => message.id === "streaming");
    const steps = settleSteps(placeholder?.steps, Date.now());
    const stub: ChatMessage | null = placeholder && (didWork || steps?.length || placeholder.toolCalls?.length || placeholder.attachments?.length)
      ? {
          id: crypto.randomUUID(),
          role: "assistant",
          content: "_Stopped — replaced by your next message._",
          timestamp: new Date(),
          pageOnly: true,
          stopped: true,
          steps,
          toolCalls: placeholder.toolCalls,
          attachments: placeholder.attachments,
          requestId: rid,
        }
      : null;
    messages.value = landTurn(list, rid, stub, Date.now());
  }

  async function supersedePendingTurn(): Promise<void> {
    const rid = pendingRequestId.value;
    if (!rid) return;

    try {
      await rpc("chat.cancel", { requestId: rid });
    } catch {
      // Ignore transport failures here so a replacement turn can still start.
    }
    // It landed on its own while the cancel was out; its answer stands, and there is no live
    // bubble left to turn into a stub.
    if (pendingRequestId.value !== rid) return;

    landReplacedTurn(rid);
    settleUnreadSteering(rid, [], false);

    streamingText.value = "";
    streamingReasoning.value = "";
    streamingSubAgentReasoning.value = [];
    pendingRequestId.value = null;
    dropQuestionsOfTurn(rid);
    pendingIntervention.value = null;
    liveSwarmState.value = null;
    syntheticSwarmState.value = null;
    isStreaming.value = false;
    clearTurnStallState();
    clearPendingTurnRecovery();
  }

  /**
   * Delete a session on the gateway, then here. A refusal or a lost connection throws and leaves
   * the list alone: it used to be swallowed, the row vanished, and the session was back on the
   * next refresh. Only "it is already gone" counts as done.
   */
  async function deleteSession(sessionId: string): Promise<void> {
    if (ws?.readyState !== WebSocket.OPEN) throw new Error("Not connected to the gateway");
    try {
      await rpc("session.delete", { sessionId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/not found|no such session|unknown session|does not exist/i.test(message)) throw error;
    }
    const next = { ...swarmRunsBySession.value };
    delete next[sessionId];
    swarmRunsBySession.value = next;
    dropPromptsOfChat(sessionId);
    if (currentSessionId.value === sessionId) {
      currentSessionId.value = null;
      resetLocalSessionState();
    }
    // It does not come back, and its words no more than the rest.
    unreadSteering.delete(sessionId);
    sessions.value = sessions.value.filter((session) => session.id !== sessionId);
  }

  async function archiveSession(sessionId: string): Promise<void> {
    if (ws?.readyState === WebSocket.OPEN) {
      await rpc("session.archive", { sessionId });
    }
    dropPromptsOfChat(sessionId);
    sessions.value = sessions.value.map((session) => session.id === sessionId
      ? { ...session, archivedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
      : session);
    if (currentSessionId.value === sessionId) {
      currentSessionId.value = null;
      resetLocalSessionState();
    }
    // Nothing is sent there any more.
    unreadSteering.delete(sessionId);
  }

  /**
   * Rewind the current session to just before the message with the given client ID.
   * The message's text is returned so the caller can pre-fill the composer.
   * The local messages array is truncated to exclude that message and everything after it.
   *
   * Both sides are cut, or neither: when the server's copy of the message cannot be found, this
   * throws and nothing changes — cutting only here left the page and the server telling two
   * different conversations. Never while a turn runs, which would cut its history under it.
   */
  async function rewindToMessage(msgId: string): Promise<string> {
    const sid = currentSessionId.value;
    if (!sid) throw new Error("No active session");
    if (pendingRequestId.value) throw new Error("a turn is still running — stop it first");

    const msgIndex = messages.value.findIndex((m) => m.id === msgId);
    if (msgIndex < 0) throw new Error("Message not found");

    const msg = messages.value[msgIndex]!;
    const text = msg.content;

    let historyIndex = transcriptHistoryIndex(msgId);
    if (historyIndex === null) {
      // Sent from this page, so known here by a local id: find its place in the transcript, reading
      // older pages until the transcript reaches back to it.
      let transcript: GatewaySessionTranscriptMessage[] = [];
      let beforeMessageId: string | undefined;
      for (let page = 0; page < REWIND_MAX_TRANSCRIPT_PAGES; page += 1) {
        const result = await getSessionTranscript(sid, { limit: 200, ...(beforeMessageId ? { beforeMessageId } : {}) });
        transcript = [...result.transcript, ...transcript];
        beforeMessageId = result.nextBeforeMessageId;
        if (!needsOlderTranscript(messages.value, msgIndex, transcript) || !beforeMessageId) break;
      }
      historyIndex = rewindHistoryIndex(messages.value, msgIndex, transcript);
    }
    if (historyIndex === null) throw new Error("that message is not in the saved conversation");
    if (currentSessionId.value !== sid || pendingRequestId.value) throw new Error("the conversation changed while restarting");

    await rpc("session.rewind", { sessionId: sid, historyIndex });

    // Truncate local messages to exclude the target message and everything after
    messages.value = messages.value.slice(0, msgIndex);
    return text;
  }

  async function appendPendingUserMessage(content: string, attachments?: ChatAttachment[]): Promise<string> {
    if (!currentSessionId.value) await createSession();

    const id = crypto.randomUUID();
    // The message that opens the next turn (one whose attachments had to be read first). A
    // message sent INTO a running turn does not come through here: it goes to the end marked
    // queued, and moves to where the turn read it (steerRunningTurn).
    messages.value.push({
      id,
      role: "user",
      content,
      timestamp: new Date(),
      attachments: cloneAttachments(attachments),
    });
    return id;
  }

  /**
   * Hand a message to the RUNNING turn on this session: the server queues it for the model's
   * next step and says whether a turn took it. Never throws. A transport or HTTP failure —
   * including the input guardrail refusing the text — comes back as `error`, never as "no turn
   * is running", because the caller must not treat a refused message as one to send anew.
   *
   * `requestId` names the turn it was typed into, and only that turn takes it. Without it the
   * server queued it into whichever turn held the session: a page still showing a turn another
   * tab had replaced steered the replacement, and the message stayed "Queued" under a turn that
   * would never read it, or went twice after a Resend (review of round 5, D E3). The server's
   * refusal comes back as `ended`, its words, with the turn running now as `runningNow` when it
   * names one, and as `replacedBy` the turn that took the session from the one it was typed into,
   * when one did — named even after that turn has ended too.
   */
  async function steerTurn(
    sessionId: string,
    message: string,
    clientMessageId?: string,
    requestId?: string,
  ): Promise<{ steered: boolean; active: boolean; id?: string; error?: string; ended?: string; runningNow?: string; replaced?: true; replacedBy?: string }> {
    try {
      const res = await authorizedFetch(`/api/sessions/${encodeURIComponent(sessionId)}/steer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, ...(clientMessageId ? { clientMessageId } : {}), ...(requestId ? { requestId } : {}) }),
      });
      const data = await res.json() as { steered?: boolean; active?: boolean; id?: string; error?: unknown; activeTurnRequestId?: unknown; replaced?: unknown; replacedBy?: unknown };
      return {
        steered: data?.steered === true,
        active: data?.active === true,
        ...(typeof data?.id === "string" ? { id: data.id } : {}),
        ...(data?.steered !== true && typeof data?.error === "string" ? { ended: data.error } : {}),
        ...(typeof data?.activeTurnRequestId === "string" && data.activeTurnRequestId ? { runningNow: data.activeTurnRequestId } : {}),
        // A turn no chat.send started (a job, AG-UI) takes the session with no id to name: `replaced`
        // alone says the chat moved on (turn-ids review round 2, LOW 2).
        ...(data?.steered !== true && data?.replaced === true ? { replaced: true as const } : {}),
        ...(data?.steered !== true && typeof data?.replacedBy === "string" && data.replacedBy ? { replacedBy: data.replacedBy } : {}),
      };
    } catch (error) {
      return { steered: false, active: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  function findSteer(clientId: string): ChatMessage | undefined {
    return messages.value.find((message) => message.role === "user" && message.steer?.clientId === clientId);
  }

  /**
   * Send a message into the running turn. Its bubble goes at the END first, marked queued, and
   * only then is it sent: the server can read it before the reply to this request arrives, and
   * that read needs a bubble to move. The running turn is never cancelled for it — a message
   * that cannot be delivered says so and offers a resend.
   */
  async function steerRunningTurn(text: string, options: { spoken?: SpokenMark } = {}): Promise<SteerOutcome | null> {
    const requestId = pendingRequestId.value;
    const sessionId = currentSessionId.value;
    if (!requestId || !sessionId) return null;
    const clientId = crypto.randomUUID();
    // Steered even while this turn's final status is held for a read of the session: the turn that
    // replaced it may be the one running now, and /steer reaches it. Landing the held status first
    // and sending the message by chat.send stopped that other tab's turn (review of round 6, G1).
    // A message no running turn took, typed into a turn no other replaced, lands the held status in
    // deliverSteer, then goes out as the next turn.
    messages.value.push(newSteerMessage({ id: crypto.randomUUID(), clientId, text, requestId, at: new Date() }) as ChatMessage);
    if (options.spoken) spokenSteers.add(clientId);
    return deliverSteer(sessionId, clientId);
  }

  /**
   * Null only when nothing went out. Every other answer means the text is on its way or in the
   * chat, and the caller must not hand it back to the composer, where Enter sent it twice.
   * "sent": it has already gone out as the next turn.
   */
  async function deliverSteer(sessionId: string, clientId: string): Promise<SteerOutcome | null> {
    const pending = findSteer(clientId);
    if (!pending) return null;
    const { content: text, requestId } = pending;
    const reply = await steerTurn(sessionId, text, clientId, requestId);
    // Look again: while the request was out, the turn may have read it, ended, or failed — or
    // the user moved to another session.
    const message = findSteer(clientId);
    if (!message?.steer || currentSessionId.value !== sessionId) {
      // The turn's final status listed it before this reply came back, and it has already gone
      // out as the next turn, without its mark.
      if (sentAsFollowUp.has(clientId)) return "sent";
      // The turn has it: it reads it, or lists it when it ends (noteDetachedTurnEnd).
      if (reply.steered) return "queued";
      // Nothing took it, and nothing here may send it on — the session on screen may be another.
      const error = reply.error ?? "The turn ended before it read this.";
      if (message?.steer?.state === "queued") message.steer = { clientId, state: "undelivered", error };
      keepUnread(sessionId, requestId, [{ id: clientId, text }], error);
      return "undelivered";
    }
    if (message.steer.state !== "queued") return message.steer.state;
    if (reply.error) {
      message.steer = { clientId, state: "undelivered", error: reply.error };
      return "undelivered";
    }
    if (reply.steered && pendingRequestId.value === message.requestId) return "queued";
    // Another turn holds the session, or took it from the one this was typed into and has ended
    // since (`replacedBy`): a message from another tab moved the chat on. It is not the other
    // turn's to read unasked — offered to Resend, which sends it into the turn the page follows by
    // then — and the page moves on to that turn. With nothing running it was taken for a turn that
    // simply ended, and went out by itself as a new turn after the other tab's (turn-ids review, LOW 2).
    if (reply.ended !== undefined && (reply.active || reply.replaced === true || reply.replacedBy !== undefined)) {
      message.steer = { clientId, state: "undelivered", error: reply.ended };
      followReplacement(sessionId, message.requestId, reply.runningNow);
      return "undelivered";
    }
    // No running turn holds it, and none took the session from the turn it was typed into: the
    // server had already finished that turn (its final status is still on its way), or that turn
    // ended without listing it. Either way it goes out as the next turn.
    // The turn's final status may be here, held for a read of the session (endUnlessReplaced): it
    // lands first, so the message goes out as the next turn once it has. scheduleHeldSend, not an
    // awaited send, so the page still sees the landed turn's loading edge (review of round 6, G2).
    const held = message.requestId ? heldFinalStatuses.get(message.requestId) : undefined;
    if (held) {
      heldFinalStatuses.delete(message.requestId!);
      landHeldStatus(held);
    }
    const again = findSteer(clientId);
    if (again?.steer) again.steer = { clientId, state: "held" };
    scheduleHeldSend();
    return "held";
  }

  /**
   * The server refused a message typed into `requestId`: that turn has ended, and another holds
   * the session — `runningNow`, when the server names it. The page moves on to that turn as it
   * would once a read showed it. Followed by reading the transcript, the turn is read at once
   * rather than at the next poll; followed live, its final status is on its way or held for a read
   * of the session (endUnlessReplaced), and either moves on. Landed already, as it came — the read
   * was out before the other turn started — the turn running now is picked up as a Continue does.
   * A turn that took the session and has ended too (`replacedBy`, nothing running) leaves none to
   * pick up.
   */
  function followReplacement(sessionId: string, requestId: string | undefined, runningNow: string | undefined): void {
    if (currentSessionId.value !== sessionId) return;
    if (requestId && pendingRequestId.value === requestId) {
      if (pendingTurnRecovery.value?.requestId === requestId) {
        clearTurnRecoveryTimer();
        scheduleTurnRecovery(0);
      }
      return;
    }
    if (!pendingRequestId.value && runningNow) void loadSession(sessionId).catch(() => undefined);
  }

  /**
   * Send what is held as the next turn, once nothing runs. Deferred a tick so the turn that just
   * ended is SEEN to end: the finished-turn watchers (read the answer aloud, re-arm the voice
   * loop) fire on that edge, and starting the next turn in the same tick would swallow it.
   */
  function scheduleHeldSend(): void {
    if (heldSendTimer !== null) return;
    heldSendTimer = setTimeout(() => {
      heldSendTimer = null;
      void sendHeldSteers();
    }, 0);
  }

  async function sendHeldSteers(): Promise<void> {
    // A running turn sends them itself when it lands.
    if (pendingRequestId.value) return;
    const followUp = takeFollowUp(messages.value, new Date(), belongsOnScreen, () => crypto.randomUUID());
    if (!followUp) return;
    for (const clientId of followUp.clientIds) sentAsFollowUp.add(clientId);
    for (const oldest of sentAsFollowUp) {
      if (sentAsFollowUp.size <= 200) break;
      sentAsFollowUp.delete(oldest);
    }
    messages.value = followUp.messages;
    const spoken = followUp.clientIds.some((clientId) => spokenSteers.has(clientId));
    spokenSteers.clear();
    try {
      await sendMessage(followUp.text, lastEnableThinking, followUp.shown, followUp.attachments, {
        userMessageId: followUp.messageId,
        // The next turn begins at once: nothing of the answer that has just come was read aloud.
        ...(spoken ? { spoken: { spoken: true as const, heardReply: "" } } : {}),
      });
    } catch (error) {
      // sendMessage has already turned the failure into an error bubble. The words are nowhere else.
      offerAgain(({ id }) => id === followUp.messageId, error instanceof Error ? error.message : String(error));
    }
  }

  /** Try an undelivered message again: into the running turn when there is one, else as a turn of its own. */
  async function resendSteer(messageId: string): Promise<void> {
    const message = messages.value.find((entry) => entry.id === messageId && entry.steer?.state === "undelivered");
    const sessionId = currentSessionId.value;
    if (!message?.steer || !sessionId || !belongsOnScreen(message)) return;
    const clientId = message.steer.clientId;
    // Sent from the page now, however it was made: nobody has just cut an answer off with it.
    spokenSteers.delete(clientId);
    // Attachments cannot join a running turn: with them, it waits for that one's end.
    if (pendingRequestId.value && !message.attachments?.length) {
      messages.value = resteer(messages.value, messageId, "queued", pendingRequestId.value, new Date());
      await deliverSteer(sessionId, clientId);
      return;
    }
    messages.value = resteer(messages.value, messageId, "held", null, new Date());
    await sendHeldSteers();
  }

  /** The runtime read the queued mid-turn messages: cut the live bubble at that point (see turnSegments). */
  function splitStreamingAtSteering(data: Record<string, unknown>): void {
    const read = readSteeringEntries(data["messages"]);
    if (read.length === 0) return;
    flushStreamTextNow();
    flushReasoningNow();
    const live = getStreamingMessage();
    const at = typeof data["at"] === "string" && !Number.isNaN(Date.parse(data["at"])) ? new Date(data["at"]) : new Date();
    const segmentText = data["discardedDraft"] === true || typeof data["segmentText"] !== "string" ? "" : data["segmentText"];
    messages.value = splitAtSteering(messages.value, { requestId: String(data["requestId"]), at, messages: read }, {
      // The server's word for what the transcript keeps of the part before the cut, so a reload
      // reads the same. Never the streamed text: a step that calls tools does not stream its
      // words, so all that can be in the stream at a cut is a draft the runtime rejected and
      // never kept — frozen above the user's message as if it were part of the answer.
      content: mergeSegmentAssistantContent(segmentText, live?.toolCalls),
      reasoning: streamingReasoning.value,
      subAgentReasoning: streamingSubAgentReasoning.value,
      swarmState: liveSwarmState.value ?? syntheticSwarmState.value ?? undefined,
    }, () => crypto.randomUUID());
    // The segment took the live text and thinking with it; the bubble after the cut starts empty.
    // isStreaming stays as it is: the turn is still running, and the reasoning lane only keeps
    // what arrives while it is set.
    streamingText.value = "";
    streamingReasoning.value = "";
    streamingSubAgentReasoning.value = [];
  }

  async function sendMessage(
    text: string,
    enableThinking?: boolean,
    displayContent?: string,
    attachments?: ChatAttachment[],
    options: SendMessageOptions = {},
  ): Promise<void> {
    // One that is on the page already belongs to the conversation that is there.
    if (!currentSessionId.value || (creating && !options.userMessageId)) {
      await createSession();
      // Another message waited for the same conversation, and its turn runs there by now: this one was typed after it.
      if (pendingRequestId.value && !attachments?.length) {
        await steerRunningTurn(text, options);
        return;
      }
    }
    if (pendingRequestId.value) {
      await supersedePendingTurn();
    }

    lastEnableThinking = enableThinking;
    const displayText = displayContent ?? text;
    const forModel = text === displayText ? undefined : text;
    const existingUserMessage = options.userMessageId
      ? messages.value.find((message) => message.id === options.userMessageId && message.role === "user")
      : undefined;
    const openerId = existingUserMessage?.id ?? crypto.randomUUID();
    const requestId = Math.random().toString(36).slice(2);
    // The turn's message names the turn, as the server's copy of it does: another tab's message
    // in the same words is then never taken for it (hydration's sameMessage).
    if (existingUserMessage) {
      existingUserMessage.content = displayText;
      existingUserMessage.attachments = cloneAttachments(attachments);
      existingUserMessage.requestId = requestId;
      existingUserMessage.forModel = forModel;
    } else {
      messages.value.push({
        id: openerId,
        role: "user",
        content: displayText,
        timestamp: new Date(),
        attachments: cloneAttachments(attachments),
        requestId,
        ...(forModel === undefined ? {} : { forModel }),
      });
    }

    pendingRequestId.value = requestId;
    pendingTurnSessionId = currentSessionId.value;
    if (pendingTurnSessionId) turnSessions.set(requestId, pendingTurnSessionId);
    liveToolEventsTurn = null;
    streamingText.value = "";
    streamingReasoning.value = "";
    streamingSubAgentReasoning.value = [];
    liveSwarmState.value = null;
    syntheticSwarmState.value = null;
    pendingIntervention.value = null;
    turnLikelyStalled.value = false;

    // Add streaming placeholder
    const language = turnLanguageFor(text);
    messages.value.push({
      id: "streaming",
      role: "assistant",
      content: "",
      timestamp: new Date(),
      statusText: turnText.working(language),
      statusHistory: [turnText.working(language)],
      steps: [],
      requestId,
      language,
    });
    armPendingTurnWatchdog();

    const sentTo = currentSessionId.value;
    try {
      const reply = await requestTurn(sentTo, requestId, text, enableThinking, displayText, attachments, options.spoken);
      if (reply?.accepted === true) acceptedRequestId = requestId;
      // What the turn this one replaced never read, retired as this one started: this page's own
      // messages are marked already (supersedePendingTurn), but one sent into it from another tab
      // was kept for the session and dropped by this very start, shown to nobody (review of
      // round 2, B #5). Typed before this turn's message, they go above it.
      if (sentTo) restoreServerUnread(sentTo, reply?.unreadSteering, openerId);
    } catch (error) {
      if (error instanceof Error) unsent.set(error, openerId);
      // Stopped meanwhile, or its conversation left: the turn on screen by now is another one.
      if (pendingRequestId.value === requestId) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (errorMessage === RPC_TIMEOUT && connected.value) return;
        failPendingTurn(errorMessage);
      }
      throw error;
    }
  }

  /** Asks the gateway for a turn on this message. It replies once the turn runs, or was refused. */
  async function requestTurn(
    sessionId: string | null,
    requestId: string,
    text: string,
    enableThinking: boolean | undefined,
    displayContent: string,
    attachments: ChatAttachment[] | undefined,
    spoken?: SpokenMark,
  ): Promise<{ accepted?: unknown; unreadSteering?: unknown } | undefined> {
    return await rpc("chat.send", {
      sessionId,
      message: text,
      requestId,
      displayContent,
      attachments: attachmentsForRpc(attachments),
      ...(enableThinking !== undefined && { enableThinking }),
      // Answered for the ear: the opening of the answer is read aloud (core agent/spoken-turn.ts).
      ...spoken,
      // Answered in a caption, with the rest on the stage beside it (core agent/stage.ts).
      ...(stageOnScreen.value ? { stage: true } : {}),
      // A time of day the person names is theirs: the gateway runs in UTC and knows no other.
      ...browserTimeZone(),
    }) as { accepted?: unknown; unreadSteering?: unknown } | undefined;
  }

  /**
   * Send a message into the chat it was written in, which is not on screen any more: its attachments took
   * a moment, and another chat was opened. The turn runs there, as one does whose chat is left while it
   * runs (detachPendingTurn), and is picked up when they go back to it.
   */
  async function sendIntoLeftChat(
    sessionId: string,
    text: string,
    enableThinking: boolean | undefined,
    displayContent: string,
    attachments: ChatAttachment[],
  ): Promise<void> {
    const requestId = Math.random().toString(36).slice(2);
    const reply = await requestTurn(sessionId, requestId, text, enableThinking, displayContent, attachments);
    if (reply?.accepted !== true) throw new Error("The gateway did not take the message");
    detachedTurns.set(sessionId, { requestId, connection: connectionEpoch });
    restoreServerUnread(sessionId, reply.unreadSteering);
  }

  async function convertFileToMarkdown(file: File): Promise<FileToMarkdownResult> {
    const formData = new FormData();
    formData.append("file", file, file.name);
    const response = await authorizedFetch("/api/multimodal/file-to-markdown", {
      method: "POST",
      body: formData,
    });
    return await response.json() as FileToMarkdownResult;
  }

  /**
   * Persist a document into the session's workspace uploads/ folder and return
   * its workspace-relative path. Sent as an attachment on the next message so the
   * runtime's document-RAG hook ingests it into engram (instead of inlining the
   * whole file into the prompt).
   */
  async function persistAttachment(
    file: File,
    sessionId: string,
  ): Promise<{ filename: string; relativePath: string; contentType: string; size: number }> {
    const formData = new FormData();
    formData.append("file", file, file.name);
    formData.append("sessionId", sessionId);
    const response = await authorizedFetch("/api/multimodal/persist-attachment", {
      method: "POST",
      body: formData,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error ?? `Attachment upload failed (HTTP ${response.status})`);
    }
    return await response.json() as { filename: string; relativePath: string; contentType: string; size: number };
  }

  async function transcribeAudio(
    file: Blob | File,
    options: { language?: string; prompt?: string; model?: string; signal?: AbortSignal } = {},
  ): Promise<SpeechToTextResult> {
    const formData = new FormData();
    // A recogniser can go by the name's extension: a WAV recording is not "recording.webm".
    const filename = file instanceof File ? file.name : /wav/i.test(file.type) ? "recording.wav" : "recording.webm";
    formData.append("file", file, filename);
    if (options.language) formData.append("language", options.language);
    if (options.prompt) formData.append("prompt", options.prompt);
    if (options.model) formData.append("model", options.model);

    const response = await authorizedFetch("/api/multimodal/transcribe", {
      method: "POST",
      body: formData,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return await response.json() as SpeechToTextResult;
  }

  // ── Orchestration tuning ────────────────────────────────────────────────
  async function getOrchestrationConfig(): Promise<OrchestrationConfigResponse> {
    const response = await authorizedFetch("/api/orchestration/config");
    return await response.json() as OrchestrationConfigResponse;
  }

  async function saveOrchestrationConfig(config: OrchestrationConfig): Promise<OrchestrationConfig> {
    const response = await authorizedFetch("/api/orchestration/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    });
    return await response.json() as OrchestrationConfig;
  }

  // ── Effort profiles (global default tier) ───────────────────────────────
  async function getEffortConfig(): Promise<{ config: { default: EffortTier }; tiers: EffortTier[] }> {
    const response = await authorizedFetch("/api/effort/config");
    return await response.json() as { config: { default: EffortTier }; tiers: EffortTier[] };
  }

  async function saveEffortDefault(tier: EffortTier): Promise<void> {
    await authorizedFetch("/api/effort/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ default: tier }),
    });
  }

  async function getSkillLibraryConfig(): Promise<SkillFeatureConfig> {
    const response = await authorizedFetch("/api/skill-library/config");
    return await response.json() as SkillFeatureConfig;
  }

  async function saveSkillLibraryConfig(config: Partial<SkillFeatureConfig>): Promise<SkillFeatureConfig> {
    const response = await authorizedFetch("/api/skill-library/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    });
    return await response.json() as SkillFeatureConfig;
  }

  async function getDocumentRagConfig(): Promise<DocumentRagConfig> {
    const response = await authorizedFetch("/api/retrieval/document-rag/config");
    return (await response.json() as { documentRag: DocumentRagConfig }).documentRag;
  }

  async function saveDocumentRagConfig(config: Partial<DocumentRagConfig>): Promise<DocumentRagConfig> {
    const response = await authorizedFetch("/api/retrieval/document-rag/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentRag: config }),
    });
    return (await response.json() as { documentRag: DocumentRagConfig }).documentRag;
  }

  // ── Document RAG management ─────────────────────────────────────────────
  async function listDocuments(): Promise<DocumentListResponse> {
    const response = await authorizedFetch("/api/documents");
    return await response.json() as DocumentListResponse;
  }

  async function uploadDocument(file: File, scope: "user" | "workspace" | "session", sessionId?: string): Promise<{ documentId: string; title: string; scope: string; chunkCount: number }> {
    const formData = new FormData();
    formData.append("file", file, file.name);
    formData.append("scope", scope);
    if (sessionId) formData.append("sessionId", sessionId);
    const response = await authorizedFetch("/api/documents", { method: "POST", body: formData });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error ?? `Upload failed (HTTP ${response.status})`);
    }
    return await response.json() as { documentId: string; title: string; scope: string; chunkCount: number };
  }

  async function invalidateDocument(id: string, sessionId?: string): Promise<void> {
    const q = sessionId ? `?${new URLSearchParams({ sessionId })}` : "";
    const response = await authorizedFetch(`/api/documents/${encodeURIComponent(id)}/invalidate${q}`, { method: "POST" });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error ?? `Mark-outdated failed (HTTP ${response.status})`);
    }
  }

  async function deleteDocument(id: string, scope?: string, sessionId?: string): Promise<void> {
    const q = new URLSearchParams();
    if (scope) q.set("scope", scope);
    if (sessionId) q.set("sessionId", sessionId);
    const qs = q.toString();
    const response = await authorizedFetch(`/api/documents/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`, { method: "DELETE" });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error ?? `Delete failed (HTTP ${response.status})`);
    }
  }

  async function fetchDocumentFileBlob(id: string): Promise<Blob> {
    const response = await authorizedFetch(`/api/documents/${encodeURIComponent(id)}/file`);
    if (!response.ok) throw new Error(`Could not load the original file (HTTP ${response.status})`);
    return await response.blob();
  }

  async function getUserModel(): Promise<UserModelProfile> {
    const response = await authorizedFetch("/api/user-model");
    return await response.json() as UserModelProfile;
  }

  async function saveUserModel(input: UserModelInput): Promise<UserModelProfile> {
    const response = await authorizedFetch("/api/user-model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return await response.json() as UserModelProfile;
  }

  async function resetUserModel(): Promise<UserModelProfile> {
    const response = await authorizedFetch("/api/user-model/reset", { method: "POST" });
    return await response.json() as UserModelProfile;
  }

  async function getMemoryCuration(): Promise<MemoryCurationReport> {
    const response = await authorizedFetch("/api/memory/curation");
    return await response.json() as MemoryCurationReport;
  }

  async function curateMemory(): Promise<{ before: MemoryCurationReport; after: { kept: number; removed: number; merged: number } }> {
    const response = await authorizedFetch("/api/memory/curate", { method: "POST" });
    return await response.json() as { before: MemoryCurationReport; after: { kept: number; removed: number; merged: number } };
  }

  async function listVoices(): Promise<{ voices: SavedTtsVoice[]; speakers: string[]; models: Record<string, unknown>; currentModel?: string }> {
    const response = await authorizedFetch("/api/multimodal/voices");
    return await response.json() as { voices: SavedTtsVoice[]; speakers: string[]; models: Record<string, unknown>; currentModel?: string };
  }

  /** A TTS-STT gateway's voices: each engine's own and the saved (cloned) ones. */
  async function listHubVoices(): Promise<{ voices: HubVoiceInfo[]; engines: string[] }> {
    const response = await authorizedFetch("/api/multimodal/voices");
    const body = await response.json() as { voices?: unknown; engines?: unknown };
    const voices = Array.isArray(body.voices) ? body.voices.filter((voice): voice is HubVoiceInfo =>
      Boolean(voice) && typeof (voice as HubVoiceInfo).id === "string" && typeof (voice as HubVoiceInfo).engine === "string") : [];
    return { voices, engines: Array.isArray(body.engines) ? body.engines.map(String) : [] };
  }

  /** Clones a voice from a recording on a TTS-STT gateway; returns its reference ("saved:<id>"). */
  async function cloneHubVoice(input: {
    name: string;
    audio: Blob;
    filename: string;
    language?: string;
    referenceText?: string;
    mode?: "xvector" | "icl";
    replace?: boolean;
  }): Promise<{ voice: string; name: string; referenceText?: string }> {
    const form = new FormData();
    form.append("name", input.name);
    form.append("file", input.audio, input.filename);
    if (input.language) form.append("language", input.language);
    if (input.referenceText) form.append("referenceText", input.referenceText);
    if (input.mode) form.append("mode", input.mode);
    if (input.replace) form.append("replace", "true");
    const response = await authorizedFetch("/api/multimodal/voices/clone", { method: "POST", body: form });
    return await response.json() as { voice: string; name: string; referenceText?: string };
  }

  /** A voice designed from a description, speaking `text` (audio; nothing is saved). */
  async function designHubVoice(input: { description: string; text: string; language?: string }): Promise<Blob> {
    const response = await authorizedFetch("/api/multimodal/voices/design", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return await response.blob();
  }

  async function listTrainingJobs(): Promise<{ enabled: boolean; jobs: VoiceTrainingJob[] }> {
    const response = await authorizedFetch("/api/multimodal/voices/training");
    return await response.json() as { enabled: boolean; jobs: VoiceTrainingJob[] };
  }

  async function startVoiceTraining(input: { name: string; language: string; files: File[] }): Promise<{ jobId: string }> {
    const form = new FormData();
    form.append("name", input.name);
    form.append("language", input.language);
    for (const file of input.files) form.append("file", file, file.name);
    const response = await authorizedFetch("/api/multimodal/voices/training", { method: "POST", body: form });
    return await response.json() as { jobId: string };
  }

  async function cancelVoiceTraining(jobId: string): Promise<void> {
    await authorizedFetch(`/api/multimodal/voices/training/${encodeURIComponent(jobId)}`, { method: "DELETE" });
  }

  async function removeTtsVoice(voiceId: string): Promise<void> {
    const response = await authorizedFetch(`/api/multimodal/voices/${encodeURIComponent(voiceId)}`, {
      method: "DELETE",
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error ?? `Failed to delete voice: ${response.status}`);
    }
  }

  async function saveTtsVoice(input: {
    file: File;
    name: string;
    language?: string;
    referenceText?: string;
  }): Promise<SavedTtsVoiceResult> {
    const formData = new FormData();
    formData.append("file", input.file, input.file.name);
    formData.append("name", input.name);
    if (input.language) formData.append("language", input.language);
    if (input.referenceText) formData.append("referenceText", input.referenceText);

    const response = await authorizedFetch("/api/multimodal/voices/save", {
      method: "POST",
      body: formData,
    });
    return await response.json() as SavedTtsVoiceResult;
  }

  async function synthesizeSpeech(input: {
    text: string;
    voice?: string;
    voiceId?: string;
    speaker?: string;
    language?: string;
    quality?: string;
    gender?: string;
    speed?: number;
  }, options: { signal?: AbortSignal } = {}): Promise<Blob> {
    const response = await authorizedFetch("/api/multimodal/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return await response.blob();
  }

  /** Speech that can be played while the rest of it is still being made; whole where the service has only that. */
  async function streamSpeech(input: { text: string; language?: string }, options: { signal?: AbortSignal } = {}): Promise<SpeechAudio> {
    return await receiveSpeech(await authorizedFetch("/api/multimodal/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...input, stream: true }),
      ...(options.signal ? { signal: options.signal } : {}),
    }));
  }

  /**
   * What something said over the assistant's voice, while it works, or after its wake word amounts to: a
   * listener's "mhm" or words to somebody else, a stop, a wish for silence while it works on, or a message.
   * Whatever goes wrong makes it a message, so nothing said is lost.
   */
  async function interpretInterjection(
    input: { text: string; during: "work" | "reply" | "call"; saying?: string; before?: string; request?: string; approval?: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<Interjection> {
    try {
      const response = await authorizedFetch("/api/voice/interjection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...input, ...(currentSessionId.value ? { sessionId: currentSessionId.value } : {}) }),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const { kind } = await response.json() as { kind?: unknown };
      return INTERJECTIONS.find((known) => known === kind) ?? "message";
    } catch {
      return "message";
    }
  }

  /** Notes how long a spoken exchange took. Best effort: nobody waits for it. */
  async function reportVoiceTiming(sessionId: string | null, timing: VoiceTiming): Promise<void> {
    await authorizedFetch("/api/multimodal/voice-timing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...timing, ...(sessionId ? { sessionId } : {}) }),
    }).catch(() => undefined);
  }

  /**
   * Keeps the voice for `language` loaded on the speech service, which unloads an idle one — and
   * the first sentence after that waits for the load. Returns how long the synthesis took.
   */
  async function warmSpeech(language: string): Promise<number | undefined> {
    const response = await authorizedFetch("/api/multimodal/tts/warm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ language }),
    });
    const body = await response.json() as { ms?: unknown };
    return typeof body.ms === "number" ? body.ms : undefined;
  }

  async function analyzeImageFile(file: File): Promise<string> {
    const form = new FormData();
    form.append("file", file);
    const response = await authorizedFetch("/api/multimodal/analyze-image", { method: "POST", body: form });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error ?? `Image analysis failed: ${response.status}`);
    }
    const body = await response.json() as { analysis?: string; error?: string };
    if (!body.analysis) throw new Error(body.error ?? "No analysis returned");
    return body.analysis;
  }

  async function uploadToWorkspace(file: File, subdir = "uploads"): Promise<{ workspacePath: string; relativePath: string; filename: string }> {
    const form = new FormData();
    form.append("file", file);
    form.append("subdir", subdir);
    const response = await authorizedFetch("/api/workspace/upload", { method: "POST", body: form });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error ?? `Upload failed: ${response.status}`);
    }
    return await response.json() as { workspacePath: string; relativePath: string; filename: string };
  }

  async function fetchWorkspaceArtifactBlob(path: string, options: { archive?: boolean; disposition?: "inline" | "attachment" } = {}): Promise<{ blob: Blob; filename: string; contentType: string }> {
    const archive = options.archive ?? false;
    const disposition = options.disposition ?? "inline";
    const search = new URLSearchParams({ path });
    if (!archive) search.set("disposition", disposition);

    const response = await authorizedFetch(`${archive ? "/api/workspace/archive" : "/api/workspace/file"}?${search.toString()}`);
    const blob = await response.blob();
    const filename = parseContentDispositionFilename(response.headers.get("content-disposition"))
      ?? (archive ? `${filenameFromRelativePath(path)}.zip` : filenameFromRelativePath(path));
    const contentType = response.headers.get("content-type") ?? blob.type ?? inferContentTypeFromPath(filename);
    return { blob, filename, contentType };
  }

  async function downloadWorkspaceArtifact(path: string, options: { archive?: boolean; suggestedFilename?: string } = {}): Promise<void> {
    const artifact = await fetchWorkspaceArtifactBlob(path, {
      archive: options.archive,
      disposition: "attachment",
    });
    const url = URL.createObjectURL(artifact.blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = options.suggestedFilename ?? artifact.filename;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /**
   * Build a URL for the workspace static site preview server.
   * The directory is base64url-encoded into a single PATH segment so RELATIVE
   * urls inside the HTML (theme.css, sub-pages like bom.html, images) resolve
   * against the document path — the older ?root=&file= form dropped them to
   * /api/workspace/<file> and 404'd, leaving multi-page sites unstyled with dead
   * inter-page links. The token rides in ?token= on this first request only: the
   * gateway answers it with a redirect to an address that has a key for this one
   * directory in that segment (core/src/gateway/folder-key.ts). So what the page
   * loads beside itself is let in, and no script in it can read the sign-in.
   * `root` is the workspace-relative directory. `file` is relative to that root.
   */
  function buildWorkspacePreviewUrl(root: string, file = "index.html"): string {
    const enc = base64UrlEncode(root);
    const filePath = file.replace(/^\/+/, "") || "index.html";
    const params = new URLSearchParams({ token: token.value });
    return `${restBaseUrl()}/api/workspace/site/${enc}/${filePath}?${params.toString()}`;
  }

  /** base64url-encode a (UTF-8) string for use as a single URL path segment. */
  function base64UrlEncode(value: string): string {
    const utf8 = Array.from(new TextEncoder().encode(value), (b) => String.fromCharCode(b)).join("");
    return btoa(utf8).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  // WebSocket URL for the authenticated noVNC proxy (browser-session handoff).
  // The token rides in ?token= because a browser can't set headers on a WS
  // handshake — the gateway verifies it pre-handshake.
  function buildBrowserVncUrl(sessionId: string): string {
    const parsed = new URL(normalizeGatewayWsUrl(wsUrl.value));
    parsed.pathname = `/ws/browser-vnc/${encodeURIComponent(sessionId)}`;
    parsed.search = token.value ? `?token=${encodeURIComponent(token.value)}` : "";
    parsed.hash = "";
    return parsed.toString();
  }

  async function downloadSessionDebugMarkdown(sessionId: string): Promise<void> {
    try {
      const response = await authorizedFetch(`/api/sessions/${encodeURIComponent(sessionId)}/debug-markdown`);
      const blob = await response.blob();
      const filename = parseContentDispositionFilename(response.headers.get("content-disposition"))
        ?? `starlingai-session-${sessionId.slice(0, 8)}-debug.md`;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      notifications.pushLocalNotification({
        title: "Debug export unavailable",
        message: error instanceof Error ? error.message : String(error),
        level: "warn",
        category: "export",
        sessionId,
      });
    }
  }

  async function downloadSessionAuditMarkdown(sessionId: string): Promise<void> {
    try {
      const response = await authorizedFetch(`/api/sessions/${encodeURIComponent(sessionId)}/audit-markdown`);
      const blob = await response.blob();
      const filename = parseContentDispositionFilename(response.headers.get("content-disposition"))
        ?? `starlingai-session-${sessionId.slice(0, 8)}-audit.md`;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      notifications.pushLocalNotification({
        title: "Audit export unavailable",
        message: error instanceof Error ? error.message : String(error),
        level: "warn",
        category: "export",
        sessionId,
      });
    }
  }

  async function summarizeForSpeech(input: {
    text: string;
    maxSentences?: number;
  }, options: { signal?: AbortSignal } = {}): Promise<string> {
    const response = await authorizedFetch("/api/multimodal/summarize-for-speech", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      throw new Error(`Summarisation failed: ${response.status}`);
    }
    const body = await response.json() as { summary?: string; error?: string };
    if (!body.summary) throw new Error(body.error ?? "Empty summary returned");
    return body.summary;
  }

  const isLoading = computed(() => pendingRequestId.value !== null);
  /**
   * A reload would cost something (composables/appUpdate.ts): the turn that runs would be followed by
   * its transcript only, without its steps and its live text; and what the person typed into a turn
   * that never read it, in this conversation or one they left, is on this page and nowhere else, until it goes out as the next one.
   */
  const reloadCosts = computed(() => isLoading.value || unreadSteering.size > 0
    || messages.value.some(({ steer }) => steer?.state === "held" || steer?.state === "undelivered"));
  /** This session's open cards, the first asked first. */
  const sessionUserInputs = computed(() => openInputsFor(userInputs.value, currentSessionId.value));
  const hasOpenUserInput = computed(() => sessionUserInputs.value.length > 0);
  /** Which step each card sits under; the rest have no step on screen and are shown after the conversation. */
  const userInputPlacement = computed(() => placeUserInputs(sessionUserInputs.value, messages.value, "streaming"));
  const currentSessionSwarmRuns = computed<SwarmRunRecord[]>(() => {
    if (!currentSessionId.value) return [];
    return swarmRunsBySession.value[currentSessionId.value] ?? [];
  });
  const activeSessions = computed(() => sessions.value.filter((session) => !session.archivedAt));
  const archivedSessions = computed(() => sessions.value.filter((session) => Boolean(session.archivedAt)));
  const currentSessionHasOlderMessages = computed(() => Boolean(currentSessionTranscriptNextBeforeMessageId.value));
  const swarmSessionHistory = computed<SwarmSessionHistory[]>(() => Object.entries(swarmRunsBySession.value)
    .map(([sessionId, runs]) => {
      const latestRun = runs[runs.length - 1];
      if (!latestRun) return null;
      return {
        sessionId,
        runCount: runs.length,
        lastRecordedAt: latestRun.recordedAt,
        lastStatus: latestRun.status,
        lastObjective: latestRun.state.objective,
      };
    })
    .filter((entry): entry is SwarmSessionHistory => entry !== null)
    .sort((left, right) => right.lastRecordedAt.localeCompare(left.lastRecordedAt)));
  const visibleSwarmState = computed<SwarmState | null>(() => {
    if (liveSwarmState.value) return liveSwarmState.value;
    if (syntheticSwarmState.value) return syntheticSwarmState.value;
    if (selectedSwarmRunId.value) {
      const selected = currentSessionSwarmRuns.value.find((run) => run.id === selectedSwarmRunId.value);
      if (selected) return selected.state;
    }
    for (let index = messages.value.length - 1; index >= 0; index -= 1) {
      const swarmState = messages.value[index]?.swarmState;
      if (swarmState) return swarmState;
    }
    const latestRun = currentSessionSwarmRuns.value[currentSessionSwarmRuns.value.length - 1];
    if (latestRun) return latestRun.state;
    return null;
  });

  return {
    token,
    wsUrl,
    connected,
    connecting,
    allowedMethods,
    mayCall,
    reconnecting,
    modelUnreachable,
    authFailed,
    accessDenied,
    currentSessionId,
    sessions,
    activeSessions,
    archivedSessions,
    currentSessionTranscriptTotalMessages,
    currentSessionTranscriptLoading,
    currentSessionHasOlderMessages,
    currentSessionEffort,
    currentSessionTimeLimitSec,
    currentSessionImageSettingsPrompt,
    scenes,
    messages,
    streamingText,
    streamingReasoning,
    streamingSubAgentReasoning,
    currentSessionSwarmRuns,
    swarmSessionHistory,
    selectedSwarmRunId,
    visibleSwarmState,
    isLoading,
    reloadCosts,
    isStreaming,
    isError,
    turnLikelyStalled,
    liveProgress,
    pendingApproval,
    awaitedApprover,
    pendingApprovals,
    waitsForMe,
    approvalAnswer,
    pendingInputRequest,
    openQuestions,
    chatOnScreen,
    stageOnScreen,
    pendingIntervention,
    userInputs,
    sessionUserInputs,
    hasOpenUserInput,
    userInputPlacement,
    configuringUserInputId,
    connect,
    disconnect,
    catchUpOnNotices,
    rpc,
    refreshSessions,
    getSessionTranscript,
    loadSession,
    switchSession,
    leaveSession,
    updateSessionSettings,
    loadOlderCurrentSessionTranscript,
    createSession,
    chatToWriteIn,
    startsAnew,
    unsentInChat,
    offerUnsent,
    loadScenes,
    appendPendingUserMessage,
    sendMessage,
    sendIntoLeftChat,
    steerTurn,
    steerRunningTurn,
    resendSteer,
    rewindToMessage,
    convertFileToMarkdown,
    persistAttachment,
    transcribeAudio,
    listVoices,
    saveTtsVoice,
    listHubVoices,
    cloneHubVoice,
    designHubVoice,
    listTrainingJobs,
    startVoiceTraining,
    cancelVoiceTraining,
    removeTtsVoice,
    synthesizeSpeech,
    streamSpeech,
    interpretInterjection,
    reportVoiceTiming,
    warmSpeech,
    summarizeForSpeech,
    analyzeImageFile,
    getOrchestrationConfig,
    saveOrchestrationConfig,
    getEffortConfig,
    saveEffortDefault,
    getSkillLibraryConfig,
    saveSkillLibraryConfig,
    getDocumentRagConfig,
    saveDocumentRagConfig,
    listDocuments,
    invalidateDocument,
    uploadDocument,
    deleteDocument,
    fetchDocumentFileBlob,
    getUserModel,
    saveUserModel,
    resetUserModel,
    getMemoryCuration,
    curateMemory,
    uploadToWorkspace,
    fetchWorkspaceArtifactBlob,
    downloadWorkspaceArtifact,
    buildWorkspacePreviewUrl,
    buildBrowserVncUrl,
    restBaseUrl,
    authorizedFetch,
    downloadSessionDebugMarkdown,
    downloadSessionAuditMarkdown,
    respondApproval,
    respondInput,
    respondUserInput,
    openUserInputForm,
    closeUserInputForm,
    previewUserInputCandidate,
    dismissIntervention,
    cancelTurn,
    stopUnheard,
    archiveSession,
    deleteSession,
    getSwarmRuns,
    selectSwarmRun,
  };
});
