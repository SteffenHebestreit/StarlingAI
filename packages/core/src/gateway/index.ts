import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { cors } from "hono/cors";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { z } from "zod";
import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage, ServerResponse } from "node:http";
import { getConfig, previewConfigUpdate, updateConfig } from "../config/loader.js";
import { verifyToken, extractBearerToken, checkAuthRateLimit, recordAuthFailure, clearAuthFailures, authenticatedUser, authenticatedUserFromToken, callerIdentity, userHasRole } from "./auth.js";
import { runWithRequestContext } from "../runtime/request-context.js";
import { registerSubAgentRoutes } from "./sub-agent-routes.js";
import { registerSkillLibraryRoutes } from "./skill-routes.js";
import { registerDocumentRoutes } from "./document-routes.js";
import { registerKnowledgeBaseRoutes } from "./knowledge-base-routes.js";
import { registerMemoryGraphRoutes } from "./memory-graph-routes.js";
import { registerScheduleRoutes } from "./schedule-routes.js";
import { linkedComputerHub } from "../agent/linked-computers/hub.js";
import { acceptLinkedComputer, linkedComputerOfUpgrade, MAX_APP_MESSAGE_BYTES, registerLinkedComputerRoutes } from "./linked-computer-routes.js";
import { registerSessionDashboardRoutes } from "./session-dashboard-routes.js";
import { registerMissionRoutes } from "./mission-routes.js";
import { registerLongRunningRoutes } from "./long-running-routes.js";
import { registerWorkspaceRoutes } from "./workspace-routes.js";
import { buildContentDisposition } from "./content-disposition.js";
import { sendReply } from "./send-reply.js";
import { discardUnreadBody } from "./unread-body.js";
import { deadLetterAccess, registerChannelRoutes } from "./channels-routes.js";
import { registerModelPresetRoutes } from "./model-preset-routes.js";
import { registerModelProfileRoutes } from "./model-profile-routes.js";
import { registerUserRoutes } from "./user-routes.js";
import { registerAuthRoutes } from "./auth-routes.js";
import { registerAccountRoutes } from "./account-routes.js";
import { registerAccountMigrationRoutes } from "./account-migration-routes.js";
import { registerSecurityConfigRoutes } from "./security-config-routes.js";
import { registerVoiceRoutes } from "./voice-routes.js";
import { registerAvatarRoutes } from "./avatar-routes.js";
import { registerCheckpointRoutes } from "./checkpoint-routes.js";
import { mountFederationRoutes } from "./federation-router.js";
import { registerHealthRoutes } from "./routes/health.js";
import { handleFederationDelegateStream } from "./federation-stream.js";
import { refuseRequestTarget, refuseUpgradeTarget, routableRequestUrl } from "./request-target.js";
import { isForbiddenMethod, refuseConnectRequest, refuseForbiddenMethod } from "./request-method.js";
import { RpcConnection, steerChatTurn } from "./rpc.js";
import { turnPrompts } from "./turn-prompts.js";
import { probeDockerReachability } from "../agent/container-runner.js";
import {
  buildSessionAuditMarkdownDetached,
  buildSessionDebugMarkdownDetached,
  SessionExportBusyError,
} from "../agent/debug-session-export.js";
import { listAllScenes, getScene, saveScene, deleteScene } from "../credentials/scenes.js";
import {
  listAllJobs as listJobDefinitions,
  getJobDefinition,
  saveJobDefinition,
  deleteJobDefinition,
  resolveJobSteps,
} from "../credentials/jobs.js";
import { webhookKeyAdmits } from "./webhook-keys.js";
import { handleAguiStream } from "./agui.js";
import { runSubAgent, type SubAgentRunOptions } from "../agent/sub-agent.js";
import { createJob, cancelJob, getJob as getExecutionJob, listJobs, deleteSceneJob } from "../agent/jobs.js";
import { canSeeSceneJob, presentSceneJob, sceneJobViewer } from "./scene-job-access.js";
import { resolveApproval, getPendingApproval, listPendingApprovals } from "../approval/store.js";
import { autoApprovingCallback } from "../tools/registry.js";
import { approvalConfirmationPage, approvalNoDecisionPage, approvalResultPage, readApprovalCallbackBody } from "./approval-pages.js";
import { childLogger } from "../logger.js";
import { handleSlackEvent } from "../channels/slack.js";
import { handleWhatsappEvent, handleWhatsappVerify } from "../channels/whatsapp.js";
import { buildSpeechSummarySystemPrompt, buildSpeechSummaryUserPrompt } from "./speech-summary.js";
import { warmTextLanguageDetector } from "../agent/text-language.js";
import { getRuntimeStatusSnapshot } from "../runtime/status.js";
import { decideRoutedApproval } from "../approval/routed.js";
import { getModelEndpointHealthSnapshot, syncModelEndpointRuntimeStatus } from "../runtime/model-endpoints.js";
import { getDeadLetterCount, readDeadLetters } from "../channels/dead-letter.js";
import { checkImageGenerationHealth, imageGenerationServiceConfigured, imageRequestBoundsError, requestImageGeneration } from "../multimodal/image-generation.js";
import { bodyAsItArrives, readBodyWithin, sendChunkedTtsRequests, splitTextForTts } from "../multimodal/tts-chunking.js";
import { hubVoiceFor, requestHubSpeech, type HubConnection, type HubVoice } from "../multimodal/tts-stt-gateway.js";
import { HubVoiceError, cancelTraining, cloneHubVoice, deleteHubVoice, designHubVoice, listTrainingJobs, startTraining } from "../multimodal/tts-stt-voices.js";
import { resolveProviderEndpointForModel, syncChatProviderRuntimeStatus } from "../providers/index.js";
import { assertModelEndpointAllowed, modelEndpointRefusal, ModelEndpointRefusedError, type ModelEndpointPurpose } from "../providers/endpoint-policy.js";
import { assertSpeechEndpointAllowed } from "../multimodal/speech-endpoint.js";
import { transcriptConfidence } from "../multimodal/transcript-confidence.js";
import { logAudit } from "../audit/logger.js";
import { checkInput } from "../guardrails/input.js";
import { jobTaskParams, screenWorkflowParams, templateParamNames, workflowParamRefusalMessage } from "../guardrails/workflow-params.js";
import { getConcurrencySnapshot, getGlobalConcurrencySnapshot } from "../swarm/concurrency.js";
import { isSwarmBusConnected } from "../swarm/bus.js";
import { getAgentCapabilitySnapshot } from "../swarm/capabilities.js";
import { getBidderWorkerStatus } from "../swarm/bidder-worker.js";
import { getSceneJobWorkerStatus } from "../agent/scene-worker.js";
import { getAgentMessageBacklog, readAllFacts } from "../swarm/memory.js";
import { deriveSharedSessionId } from "../tools/memory.js";
import { userWorkspaceRoot } from "../tools/workspace-path.js";
import { endControlUnlessOwn } from "../agent/linked-computers/control.js";
import { turnSteeringManager } from "../agent/turn-steering.js";
import { getLoadedDynamicTools, listPromotionCandidates, approvePromotion, rejectPromotion, getDynamicToolStats } from "../tools/dynamic-tools.js";
import { capabilityGapReader, listCapabilityGaps } from "../agent/self-improve.js";
import { getWardenAlerts } from "../agent/warden.js";
import { ModelConfigSchema, RetrievalRerankerSchema, SkillLibrarySchema, ToolPipelineSchema, DocumentRagSchema, EffortSchema, EFFORT_TIERS, type Config } from "../config/schema.js";
import { mergeOrchestrationConfigUpdate } from "./orchestration-config-merge.js";
import { agentNameOutsideItsWork, callerHasRank, callerMayNameEphemeralAgents, callerMayReadAuditEvent, callerMayUseBrowserSession, callerMayUseSession, owningChatSessionId, visibleSessionsFor } from "./session-route-access.js";
import { unexpectedErrorAnswer } from "./error-answer.js";
import { checkMultimodalConfigSave, mergeMultimodalConfigUpdate } from "./multimodal-config-merge.js";
import {
  agentModelSecretDestinations,
  documentRagSecretDestinations,
  maskConfigSecrets,
  maskCredentialValues,
  modelEndpointSecretDestinations,
  refuseMovedMcpHeaders,
  refuseMovedSecrets,
  resolveCredentialPlaceholders,
  resolveSecretPlaceholders,
} from "./config-secrets.js";
import { secretEndpointContext } from "./secret-endpoint-context.js";
import { getMcpConnections } from "../mcp/registry.js";
import {
  upstreamUrl,
  upstreamHeaders,
  fetchWithTimeout,
  extractUpstreamError,
  parseUpstreamJsonResponse,
  callMultimodalToolViaMcp,
  checkEndpointHealth,
  checkOpenAiTtsHealth,
  multimodalServiceConfigured,
  unwrapConversionResult,
  disabledServiceStatus,
  disabledServiceResponse,
} from "./upstream-http.js";
import { fetchTtsVoiceCatalog } from "../multimodal/tts-voice-catalog.js";
import { handleMcpHttpRequest, getMcpHttpSessionCount } from "../mcp/server-http.js";
import { getMcpExposeSummary } from "../mcp/server.js";
import { browserSessionManager } from "../agent/browser-session.js";
import { longRunningGenerationManager } from "../agent/long-running-generation.js";
import { proposeConversationConfigChange } from "../agent/config-assistant.js";
import {
  applyPromptChange,
  appendConversationConfigProposalFeedback,
  applyObjectPath,
  createConversationConfigProposal,
  getConversationConfigProposal,
  hasPromptTarget,
  configChangeRefusal,
  MAIN_ASSISTANT_PROMPT_TARGET,
  peerAgentRefusal,
  stalePromptChange,
  proposalAgentNames,
  updateConversationConfigProposal,
} from "../agent/config-assistant-proposals.js";
import { appendFlowMemoryEntry } from "../agent/flow-memory.js";
import { principalIdentity, recordAccount } from "../runtime/user-scope.js";
import { presentProposal, requestTextReader } from "./config-assistant-visibility.js";


import { JobConfigSchema } from "../config/schema.js";
import { syncConfiguredJobTriggers } from "../runtime/job-triggers.js";

import { mountExtensionRoutes } from "../extension/loader.js";
import { routePolicyChain, routePolicyForbiddenMessage } from "./route-policies.js";
import { decideRoutePolicyChainForTokens, gateRawHttp, presentedTokens, upgradePolicyRefusal } from "./raw-policy-gate.js";
import { formatListenAddress, gatewayListenHost } from "./listen-address.js";
import { autoApproveMinRole, mayAutoApprove } from "./auto-approve-policy.js";

const log = childLogger("gateway");

/** Warn-once guard for the deprecated POST /a2a/agents/:name route. */
let warnedLegacyA2aRoute = false;

function applyTemplate(template: string, params: Record<string, string>): string {
  return template.replace(/\{\{(\w+)(?:\|([^}]*))?\}\}/g, (match, key: string, defaultVal?: string) => {
    if (key in params) return params[key] ?? "";
    if (defaultVal !== undefined) return defaultVal;
    return match;
  });
}

/**
 * Whether a presented approval secret equals the pending request's, in constant time. Both sides
 * are hashed first, so the comparison never depends on their lengths and never throws:
 * timingSafeEqual on the raw values threw when a presented value had the expected number of
 * characters but not of bytes (a character outside ASCII), and that 500 came only from a request
 * that is pending. Webhook keys are matched by their digest as well (webhook-keys.ts).
 */
function secretMatches(expected: string, presented: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(expected), digest(presented));
}

/**
 * Whether POST /api/approval/:id is left to the route rather than the operator-rank gate: for a
 * routed approval, whose policy names its approvers by role (a sibling role below operator can be
 * one), and for an id that names no pending approval, which the route answers as not found without
 * changing anything (an approver answering a request another approver has just decided). A channel
 * approval stays behind the gate, as before.
 */
function approvalDecidedByRoute(path: string): boolean {
  const match = /^\/api\/approval\/([^/]+)$/.exec(path);
  if (!match) return false;
  let id: string;
  try {
    id = decodeURIComponent(match[1]!);
  } catch {
    return false;
  }
  const pending = getPendingApproval(id);
  return !pending || pending.kind === "routed";
}

function originFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** How long a spoken summary may take before the dashboard reads the answer itself. */
const SPEECH_SUMMARY_TIMEOUT_MS = 30_000;

export function createGateway() {
  const config = getConfig();
  const app = new Hono();

  // Route-policy RBAC gate (gateway/route-policies.ts): declarative per-route
  // role lists, registered by core extensions and core. Runs before every /api
  // handler; unpoliced routes, and callers the deciding policies pass on, fall
  // through to the route's own auth checks. The surfaces the Node server answers
  // before Hono are gated in createServer and the upgrade listener
  // (raw-policy-gate.ts).
  app.use("/api/*", async (c, next) => {
    const chain = routePolicyChain(c.req.method, c.req.path);
    if (chain.length === 0) return next();
    // A roles policy reads the Authorization header, as it always has. A deny policy lets a caller
    // without one through to the route's own auth, and several routes take a ?token= or a cookie
    // instead, so it checks every session token the request presents.
    const authorization = c.req.header("Authorization");
    const headerTokens = presentedTokens({ authorization });
    const everyToken = chain.some((policy) => policy.denyRoles)
      ? presentedTokens({ authorization, query: c.req.query("token"), cookie: c.req.header("Cookie") })
      : headerTokens;
    const { verdict, policy, caller } = await decideRoutePolicyChainForTokens(chain, (candidate) => (candidate.denyRoles ? everyToken : headerTokens));
    if (verdict === "unauthorized") return c.json({ error: "Unauthorized" }, 401);
    if (verdict === "forbidden" && policy && caller) {
      logAudit("rbac_denied", {
        surface: "rest",
        method: c.req.method.toUpperCase(),
        path: c.req.path,
        role: caller.role,
      }, { userId: caller.username, severity: "warn" });
      return c.json({ error: routePolicyForbiddenMessage(policy, caller.role) }, 403);
    }
    return next();
  });
  // Establish the per-user request context so /api routes resolve user-scoped
  // stores (durable memory, dialectic user-model, personality override) to the
  // authenticated user. Only under active multi-user auth; a plain no-op for
  // single-operator / auth-disabled installs (userScopedDir also gates on this).
  app.use("/api/*", async (c, next) => {
    if (!getConfig().auth?.enabled) return next();
    const authHeader = c.req.header("Authorization");
    const user = await authenticatedUser(authHeader);
    // Revocation enforcement across ALL /api routes, not just the ~11 authenticatedUser
    // call sites: a validly-signed token whose account no longer resolves — a deleted or
    // disabled user, or a role the store no longer grants — is rejected here so the many
    // routes that gate on bare verifyToken cannot keep honoring a revoked token for its
    // full ~24h TTL. A request with NO token falls through untouched, so public/pre-auth
    // routes (login, /api/auth/mode, oidc, health) and each route's own 401 still work.
    // Token classes that legitimately resolve outside an account and are NOT rejected
    // here: bootstrap tokens (the `bst` claim; TTL-bound instance credentials — see
    // authenticatedUser) and any signed token while the deployment holds no account
    // (the bootstrap window; without it the first account could never be created).
    // Every other token names its account id (`aid`), builtin or identity-provider, and
    // resolves only while that account holds it.
    if (!user) {
      const token = extractBearerToken(authHeader);
      if (token && await verifyToken(token)) {
        return c.json({ error: "Unauthorized (account no longer valid)" }, 401);
      }
    }
    // The caller's identity, whole: its account id (or bootstrap kind) travels with its name, and
    // every per-user store derives from it (runtime/user-scope.ts segmentFor).
    return runWithRequestContext({ identity: callerIdentity(user) }, () => next());
  });
  const turnTimeoutMs = config.gateway.turnTimeoutMs;
  const currentMultimodalConfig = () => getConfig().multimodal;
  const ModelEndpointGuardSchema = z.object({
    enabled: z.boolean(),
    model: z.string().min(1),
    baseUrl: z.string().url(),
    apiKey: z.string(),
  });
  const ModelEndpointConfigSchema = z.object({
    orchestrator: ModelConfigSchema.pick({
      primary: true,
      baseUrl: true,
      apiKey: true,
    }),
    embeddings: z.object({
      embeddingModel: z.string().min(1).optional(),
      embeddingBaseUrl: z.string().url().optional(),
      embeddingApiKey: z.string().optional(),
    }),
    reranker: RetrievalRerankerSchema.pick({
      enabled: true,
      model: true,
      baseUrl: true,
      apiKey: true,
    }),
    guard: ModelEndpointGuardSchema,
  });
  const ConfigAssistantRequestSchema = z.object({
    request: z.string().min(1).max(4000),
    mode: z.enum(["setup", "enhancement", "prompt"]).default("enhancement"),
    targetAgent: z.string().min(1).optional(),
  });
  const ConfigAssistantFeedbackSchema = z.object({
    outcome: z.enum(["success", "failure", "partial", "rejected"]),
    lesson: z.string().min(1).max(400).optional(),
    notes: z.string().min(1).max(600).optional(),
  });

  // ── Request body size limit ──────────────────────────────────────────────
  const maxBodyBytes = config.gateway.maxBodyBytes ?? 1_048_576;
  app.use("*", async (c, next) => {
    const contentLength = c.req.header("Content-Length");
    const maxMultimodalBodyBytes = currentMultimodalConfig().maxUploadBytes ?? maxBodyBytes;
    // File uploads (/api/multimodal/*, the document-RAG upload, and the workspace
    // upload) get the larger multimodal limit; everything else stays on the small
    // JSON-body limit.
    const isUpload = c.req.path.startsWith("/api/multimodal/") || c.req.path === "/api/documents" || c.req.path === "/api/workspace/upload";
    const limit = isUpload ? maxMultimodalBodyBytes : maxBodyBytes;
    if (contentLength && Number(contentLength) > limit) {
      return c.json({ error: "Request body too large" }, 413);
    }
    await next();
  });

  app.use("*", cors({
    origin: Array.from(new Set([
      `http://localhost:${config.channels.webchat.port}`,
      `http://127.0.0.1:${config.channels.webchat.port}`,
      `http://host.docker.internal:${config.channels.webchat.port}`,
      "http://localhost:3001",   // Vite dev server
      "http://127.0.0.1:3001",
      "http://host.docker.internal:3001",
      originFromUrl(config.gateway.publicUrl),
      ...(config.gateway.corsAllowedOrigins ?? []).map((entry) => originFromUrl(entry)),
    ].filter((origin): origin is string => Boolean(origin)))),
    credentials: true,
  }));

  // upstream-URL/header helpers extracted to ./upstream-http.ts

  function bytesToBlob(bytes: Uint8Array, contentType: string): Blob {
    const arrayBuffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    return new Blob([arrayBuffer], { type: contentType });
  }

  function currentModelEndpointConfig(cfg = getConfig()) {
    return {
      orchestrator: {
        primary: cfg.agents.defaults.model.primary,
        baseUrl: cfg.agents.defaults.model.baseUrl,
        apiKey: cfg.agents.defaults.model.apiKey,
      },
      embeddings: {
        embeddingModel: cfg.agents.defaults.model.embeddingModel,
        embeddingBaseUrl: cfg.agents.defaults.model.embeddingBaseUrl,
        embeddingApiKey: cfg.agents.defaults.model.embeddingApiKey,
      },
      reranker: {
        enabled: cfg.retrieval.reranker.enabled,
        model: cfg.retrieval.reranker.model,
        baseUrl: cfg.retrieval.reranker.baseUrl,
        apiKey: cfg.retrieval.reranker.apiKey,
      },
      guard: {
        enabled: cfg.guardrails.modelModeration.enabled,
        model: cfg.guardrails.modelModeration.model,
        baseUrl: cfg.guardrails.modelModeration.baseUrl,
        apiKey: cfg.guardrails.modelModeration.apiKey,
      },
    };
  }

  // upstream-HTTP + MCP-response helpers extracted to ./upstream-http.ts

  async function checkSttHealthByApi(api: "auto" | "openai-compatible" | "transcribe-only", baseUrl: string, apiKey: string | undefined, timeoutMs: number, model: string): Promise<{ ok: boolean; status?: number; error?: string }> {
    if (!multimodalServiceConfigured(baseUrl)) {
      return disabledServiceStatus("Disabled: no STT endpoint configured.");
    }

    if (api === "transcribe-only") {
      const healthProbe = await checkEndpointHealth({
        baseUrl,
        apiKey,
        timeoutMs,
        path: "/health",
        successStatuses: [200],
      });

      if (healthProbe.ok) return healthProbe;

      return checkEndpointHealth({
        baseUrl,
        apiKey,
        timeoutMs,
        path: "/transcribe",
        method: "POST",
        body: new FormData(),
        successStatuses: [200, 400, 401, 422],
      });
    }

    const openAiProbe = await checkEndpointHealth({
      baseUrl,
      apiKey,
      timeoutMs,
      path: "/v1/audio/transcriptions",
      method: "POST",
      body: (() => {
        const probe = new FormData();
        probe.append("model", model);
        return probe;
      })(),
      successStatuses: [200, 400, 401, 422],
    });

    if (api === "openai-compatible" || openAiProbe.ok || (openAiProbe.status !== 404 && openAiProbe.status !== 405)) {
      return openAiProbe;
    }

    const healthProbe = await checkEndpointHealth({
      baseUrl,
      apiKey,
      timeoutMs,
      path: "/health",
      successStatuses: [200],
    });

    return healthProbe.ok ? healthProbe : openAiProbe;
  }

  async function sendSttRequest(input: {
    api: "auto" | "openai-compatible" | "transcribe-only";
    baseUrl: string;
    apiKey?: string;
    timeoutMs: number;
    model: string;
    audioBlob: Blob;
    filename: string;
    language?: string;
    prompt?: string;
    /** The browser's hang-up (c.req.raw.signal): it ends the request to the service, and no further one is sent. */
    signal?: AbortSignal;
  }): Promise<Response> {
    // Staff dictation is what was said: only to a speech service the model-endpoint policies allow.
    assertSpeechEndpointAllowed(input.baseUrl, { model: input.model });
    const normalizedLanguage = normalizeSttLanguage(input.language);

    if (input.api === "transcribe-only") {
      const directResponse = await sendDirectTranscribeRequest({
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        timeoutMs: input.timeoutMs,
        audioBlob: input.audioBlob,
        filename: input.filename,
        language: normalizedLanguage,
        prompt: input.prompt,
        signal: input.signal,
      });

      if (shouldRetryTranscribeWithoutLanguage(directResponse.status, normalizedLanguage)) {
        return sendDirectTranscribeRequest({
          baseUrl: input.baseUrl,
          apiKey: input.apiKey,
          timeoutMs: input.timeoutMs,
          audioBlob: input.audioBlob,
          filename: input.filename,
          prompt: input.prompt,
          signal: input.signal,
        });
      }

      return directResponse;
    }

    // "auto" means: let the service detect the language. It is not sent: the OpenAI API refuses it.
    // verbose_json returns the language the service detected, which picks the voice that answers;
    // a service that does not know verbose_json is asked again for plain JSON.
    const sendOpenAiTranscription = (verbose: boolean) => {
      const openAiForm = new FormData();
      openAiForm.append("file", input.audioBlob, input.filename);
      openAiForm.append("model", input.model);
      if (normalizedLanguage && normalizedLanguage !== "auto") openAiForm.append("language", normalizedLanguage);
      if (input.prompt) openAiForm.append("prompt", input.prompt);
      if (verbose) openAiForm.append("response_format", "verbose_json");
      return fetchWithTimeout(
        upstreamUrl(input.baseUrl, "/v1/audio/transcriptions"),
        {
          method: "POST",
          headers: upstreamHeaders(input.apiKey),
          body: openAiForm,
          signal: input.signal,
        },
        input.timeoutMs,
      );
    };
    let openAiResponse = await sendOpenAiTranscription(true);
    if (openAiResponse.status === 400 || openAiResponse.status === 422) {
      openAiResponse = await sendOpenAiTranscription(false);
    }

    if (openAiResponse.status !== 404 && openAiResponse.status !== 405) {
      return openAiResponse;
    }

    if (input.api === "openai-compatible") {
      return openAiResponse;
    }

    const directFallbackResponse = await sendDirectTranscribeRequest({
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      timeoutMs: input.timeoutMs,
      audioBlob: input.audioBlob,
      filename: input.filename,
      language: normalizedLanguage,
      prompt: input.prompt,
      signal: input.signal,
    });

    if (shouldRetryTranscribeWithoutLanguage(directFallbackResponse.status, normalizedLanguage)) {
      return sendDirectTranscribeRequest({
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        timeoutMs: input.timeoutMs,
        audioBlob: input.audioBlob,
        filename: input.filename,
        prompt: input.prompt,
        signal: input.signal,
      });
    }

    return directFallbackResponse;
  }

  function normalizeSttLanguage(language: string | undefined): string | undefined {
    if (!language) return undefined;
    const normalized = language.trim();
    if (!normalized) return undefined;

    const lower = normalized.toLowerCase().replace(/_/g, "-");
    const directMap: Record<string, string> = {
      auto: "auto",
      german: "de",
      "de-de": "de",
      de: "de",
      english: "en",
      "en-us": "en",
      en: "en",
      polish: "pl",
      "pl-pl": "pl",
      pl: "pl",
    };
    if (directMap[lower]) return directMap[lower];

    if (/^[a-z]{2,3}(?:-[a-z0-9]{2,8})+$/i.test(lower)) {
      return lower.split("-")[0];
    }

    return normalized;
  }

  function shouldRetryTranscribeWithoutLanguage(status: number, language: string | undefined): boolean {
    if (!language || language === "auto") return false;
    return status === 400 || status === 422 || status >= 500;
  }

  async function sendDirectTranscribeRequest(input: {
    baseUrl: string;
    apiKey?: string;
    timeoutMs: number;
    audioBlob: Blob;
    filename: string;
    language?: string;
    prompt?: string;
    signal?: AbortSignal;
  }): Promise<Response> {
    assertSpeechEndpointAllowed(input.baseUrl);
    const fallbackForm = new FormData();
    fallbackForm.append("audio", input.audioBlob, input.filename);
    if (input.language) fallbackForm.append("language", input.language);
    if (input.prompt) fallbackForm.append("initial_prompt", input.prompt);

    return fetchWithTimeout(
      upstreamUrl(input.baseUrl, "/transcribe"),
      {
        method: "POST",
        headers: upstreamHeaders(input.apiKey),
        body: fallbackForm,
        signal: input.signal,
      },
      input.timeoutMs,
    );
  }

  /**
   * An audio sample under `root`. A path the REQUEST names is read from the caller's own root
   * (userWorkspaceRoot), with the workspace boundary and the denylist read_file enforces: it was
   * joined to the SHARED root behind a bare prefix check, so an account's "users/<other>/x.wav",
   * or a secret file, went to the TTS service as the voice to clone.
   */
  async function readWorkspaceBinaryFile(path: string, root: string): Promise<{ filename: string; contentType: string; bytes: Uint8Array }> {
    const { guardPath } = await import("../tools/filesystem.js");
    const guarded = guardPath(path, root);
    if (!guarded.safe) {
      throw new Error("Audio example path escapes the workspace or names protected workspace data");
    }
    const targetPath = guarded.resolved;
    const fileStat = await stat(targetPath);
    if (!fileStat.isFile()) {
      throw new Error(`Audio example is not a file: ${path}`);
    }
    const bytes = await readFile(targetPath);
    const extension = extname(targetPath).toLowerCase();
    const contentTypes: Record<string, string> = {
      ".wav": "audio/wav",
      ".mp3": "audio/mpeg",
      ".m4a": "audio/mp4",
      ".webm": "audio/webm",
      ".ogg": "audio/ogg",
      ".flac": "audio/flac",
    };
    return {
      filename: basename(targetPath),
      contentType: contentTypes[extension] ?? "application/octet-stream",
      bytes,
    };
  }

  function normalizeQwenLanguage(language: string): string {
    const normalized = language.trim();
    const map: Record<string, string> = {
      en: "English",
      "en-us": "English",
      en_us: "English",
      english: "English",
      de: "German",
      "de-de": "German",
      de_de: "German",
      german: "German",
      es: "Spanish",
      spanish: "Spanish",
      fr: "French",
      french: "French",
      it: "Italian",
      italian: "Italian",
      pt: "Portuguese",
      portuguese: "Portuguese",
      ru: "Russian",
      russian: "Russian",
      ja: "Japanese",
      japanese: "Japanese",
      ko: "Korean",
      korean: "Korean",
      zh: "Chinese",
      chinese: "Chinese",
    };
    return map[normalized.toLowerCase()] ?? normalized;
  }

  function normalizeTtsLanguage(language: string, api: "qwen-compatible" | "openai-compatible"): string {
    return api === "qwen-compatible" ? normalizeQwenLanguage(language) : language.trim();
  }

  // TTL-cached TTS capability snapshot (avoid hitting /models on every TTS request)
  let _ttsCapabilityCache: { result: Awaited<ReturnType<typeof getQwenTtsCapabilitySnapshotUncached>>; cachedAt: number } | null = null;
  const TTS_CAPABILITY_CACHE_TTL_MS = 60_000;

  async function getQwenTtsCapabilitySnapshot(input: {
    baseUrl: string;
    apiKey?: string;
    timeoutMs: number;
    requestedModel?: string;
  }) {
    if (_ttsCapabilityCache && (Date.now() - _ttsCapabilityCache.cachedAt) < TTS_CAPABILITY_CACHE_TTL_MS) {
      return _ttsCapabilityCache.result;
    }
    const result = await getQwenTtsCapabilitySnapshotUncached(input);
    _ttsCapabilityCache = { result, cachedAt: Date.now() };
    return result;
  }

  async function getQwenTtsCapabilitySnapshotUncached(input: {
    baseUrl: string;
    apiKey?: string;
    timeoutMs: number;
    requestedModel?: string;
  }): Promise<{
    modelId?: string;
    modelName?: string;
    capabilities?: string[];
    voiceCloneSupported?: boolean;
    customVoiceSupported?: boolean;
  } | null> {
    try {
      const response = await fetchWithTimeout(
        upstreamUrl(input.baseUrl, "/models"),
        { headers: upstreamHeaders(input.apiKey) },
        input.timeoutMs,
      );
      if (!response.ok) return null;

      const body = await parseUpstreamJsonResponse(response, "TTS model list returned a non-JSON response");
      const models = body["models"];
      if (!models || typeof models !== "object") return null;

      const modelMap = models as Record<string, unknown>;
      const requestedModel = input.requestedModel?.trim();
      const currentModel = typeof body["current_model"] === "string" ? body["current_model"] : undefined;
      const modelKey = requestedModel && requestedModel in modelMap
        ? requestedModel
        : currentModel && currentModel in modelMap
          ? currentModel
          : undefined;
      if (!modelKey) return null;

      const modelInfo = modelMap[modelKey];
      if (!modelInfo || typeof modelInfo !== "object") return null;

      const typedModelInfo = modelInfo as Record<string, unknown>;
      const capabilities = Array.isArray(typedModelInfo["capabilities"])
        ? (typedModelInfo["capabilities"] as unknown[]).map(String)
        : [];

      return {
        modelId: modelKey,
        modelName: typeof typedModelInfo["name"] === "string" ? typedModelInfo["name"] : modelKey,
        capabilities,
        voiceCloneSupported: capabilities.includes("voice_clone"),
        customVoiceSupported: capabilities.includes("custom_voice"),
      };
    } catch (err) {
      log.debug({ err }, "Failed to fetch TTS capability snapshot");
      return null;
    }
  }

  function qwenBuiltInSpeakerSupport(snapshot: {
    voiceCloneSupported?: boolean;
    customVoiceSupported?: boolean;
  } | null): boolean | undefined {
    if (!snapshot) return undefined;
    if (snapshot.customVoiceSupported) return true;
    if (snapshot.voiceCloneSupported) return false;
    return undefined;
  }

  async function sendTtsRequest(input: {
    api: "qwen-compatible" | "openai-compatible";
    baseUrl: string;
    apiKey?: string;
    timeoutMs: number;
    text: string;
    model?: string;
    language: string;
    speaker?: string;
    savedVoiceId?: string;
    audioExample?: { filename: string; contentType: string; bytes: Uint8Array };
    referenceText?: string;
    saveVoiceAs?: string;
    allowVoiceCloneFallback?: boolean;
    quality?: string;
    gender?: string;
    speed?: number;
    /** The browser's hang-up (c.req.raw.signal): it ends the request to the service, and no further piece is sent. */
    signal?: AbortSignal;
  }): Promise<Response> {
    if (input.saveVoiceAs) {
      return sendSingleTtsRequest(input);
    }

    return sendChunkedTtsRequests(input, {
      requestChunk: sendSingleTtsRequest,
      bodyTimeoutMs: input.timeoutMs,
    });
  }

  /** The TTS-STT gateway a TTS config names. */
  function hubConnection(tts: { baseUrl: string; apiKey?: string; timeoutMs: number }): HubConnection {
    return { baseUrl: tts.baseUrl, ...(tts.apiKey ? { apiKey: tts.apiKey } : {}), timeoutMs: tts.timeoutMs };
  }

  /** A voice-library failure as the route answers it: the service's own status and sentence. */
  function hubVoiceFailure(c: Context, error: unknown): Response {
    if (error instanceof HubVoiceError) {
      const status = error.status >= 400 && error.status < 600 ? error.status : 502;
      return c.json({ error: error.message }, status as ContentfulStatusCode);
    }
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }

  /**
   * Speech from a TTS-STT gateway (multimodal/tts-stt-gateway.ts), long text in chunks as on the other APIs.
   * Those are put together here, so only a text of one chunk is asked for as a stream.
   */
  async function sendHubTtsRequest(input: { text: string; language: string; voice?: HubVoice; speed?: number; stream?: boolean; signal?: AbortSignal }): Promise<Response> {
    const tts = currentMultimodalConfig().tts;
    const connection = hubConnection(tts);
    const stream = input.stream === true && splitTextForTts(input.text).length <= 1;
    return sendChunkedTtsRequests({ text: input.text }, {
      requestChunk: (chunk) => requestHubSpeech({ ...connection, ...input, text: chunk.text, stream }),
      bodyTimeoutMs: tts.timeoutMs,
    });
  }

  async function sendSingleTtsRequest(input: {
    api: "qwen-compatible" | "openai-compatible";
    baseUrl: string;
    apiKey?: string;
    timeoutMs: number;
    text: string;
    model?: string;
    language: string;
    speaker?: string;
    savedVoiceId?: string;
    audioExample?: { filename: string; contentType: string; bytes: Uint8Array };
    referenceText?: string;
    saveVoiceAs?: string;
    allowVoiceCloneFallback?: boolean;
    quality?: string;
    gender?: string;
    speed?: number;
    signal?: AbortSignal;
  }): Promise<Response> {
    // A reply read aloud, or a voice sample: only to a speech service the policies allow.
    assertSpeechEndpointAllowed(input.baseUrl, input.model ? { model: input.model } : {});
    const language = normalizeTtsLanguage(input.language, input.api);
    const model = input.model?.trim();

    if (input.api === "openai-compatible") {
      if (input.audioExample || input.saveVoiceAs || input.referenceText) {
        throw new Error("Voice cloning is only supported for qwen-compatible TTS backends.");
      }

      return fetchWithTimeout(
        upstreamUrl(input.baseUrl, "/v1/audio/speech"),
        {
          method: "POST",
          headers: upstreamHeaders(input.apiKey, { "Content-Type": "application/json" }),
          body: JSON.stringify({
            model: model || "tts-1",
            input: input.text,
            voice: input.savedVoiceId ?? input.speaker ?? "alloy",
            response_format: "wav",
            ...(input.speed !== undefined ? { speed: input.speed } : {}),
          }),
          signal: input.signal,
        },
        input.timeoutMs,
      );
    }

    if (model) {
      // Without the signal: the model is the whole service's, and a voice to be saved is saved after it.
      const loadModelResponse = await fetchWithTimeout(
        upstreamUrl(input.baseUrl, "/load_model"),
        {
          method: "POST",
          headers: upstreamHeaders(input.apiKey, { "Content-Type": "application/json" }),
          body: JSON.stringify({ model }),
        },
        input.timeoutMs,
      );
      if (!loadModelResponse.ok) return loadModelResponse;
    }

    // Without the signal: the snapshot is kept for every later request, and a hang-up would store "unknown".
    const qwenCapabilitySnapshot = await getQwenTtsCapabilitySnapshot({
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      timeoutMs: input.timeoutMs,
      requestedModel: model,
    });

    if (input.savedVoiceId) {
      if (qwenCapabilitySnapshot?.voiceCloneSupported === false) {
        const modelName = qwenCapabilitySnapshot.modelName ?? qwenCapabilitySnapshot.modelId ?? "The selected model";
        return new Response(JSON.stringify({
          error: `${modelName} does not support saved-voice playback. Switch to a qwen-compatible model with voice_clone capability.`,
        }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      const formData = new FormData();
      formData.append("text", input.text);
      formData.append("lang", language);
      return fetchWithTimeout(
        upstreamUrl(input.baseUrl, `/voices/${encodeURIComponent(input.savedVoiceId)}/tts`),
        { method: "POST", headers: upstreamHeaders(input.apiKey), body: formData, signal: input.signal },
        input.timeoutMs,
      );
    }

    if (input.audioExample) {
      const cloneSupported = qwenCapabilitySnapshot?.voiceCloneSupported;
      if (cloneSupported === false) {
        if (input.allowVoiceCloneFallback) {
          const builtInSpeakerSupported = qwenBuiltInSpeakerSupport(qwenCapabilitySnapshot);
          if (builtInSpeakerSupported === false) {
            const modelName = qwenCapabilitySnapshot?.modelName ?? qwenCapabilitySnapshot?.modelId ?? "The selected model";
            return new Response(JSON.stringify({
              error: `${modelName} does not support either voice cloning or built-in speaker synthesis in this qwen-compatible backend. Switch models or remove the voice sample and configure a saved voice ID instead.`,
            }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            });
          }

          return fetchWithTimeout(
            upstreamUrl(input.baseUrl, "/tts"),
            {
              method: "POST",
              headers: upstreamHeaders(input.apiKey, { "Content-Type": "application/json" }),
              body: JSON.stringify({
                text: input.text,
                lang: language,
                speaker: input.speaker ?? "Vivian",
                instruct: input.gender ?? input.quality ?? "",
              }),
              signal: input.signal,
            },
            input.timeoutMs,
          );
        }

        return new Response(JSON.stringify({
          error: "The selected qwen-compatible TTS model does not support voice cloning. Remove the voice sample or switch to a model with voice_clone capability.",
        }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (input.saveVoiceAs) {
        // Without the signal: a voice being saved is saved, whoever is still waiting for it.
        const saveForm = new FormData();
        saveForm.append("name", input.saveVoiceAs);
        saveForm.append("lang", language);
        saveForm.append("file", bytesToBlob(input.audioExample.bytes, input.audioExample.contentType), input.audioExample.filename);
        const saveResponse = await fetchWithTimeout(
          upstreamUrl(input.baseUrl, "/voices/save"),
          { method: "POST", headers: upstreamHeaders(input.apiKey), body: saveForm },
          input.timeoutMs,
        );
        if (!saveResponse.ok) return saveResponse;
        const savedVoice = await parseUpstreamJsonResponse(saveResponse, "Saved voice response was not JSON");
        const voiceId = typeof savedVoice["voice_id"] === "string" ? savedVoice["voice_id"] : input.saveVoiceAs;
        const formData = new FormData();
        formData.append("text", input.text);
        formData.append("lang", language);
        return fetchWithTimeout(
          upstreamUrl(input.baseUrl, `/voices/${encodeURIComponent(voiceId)}/tts`),
          { method: "POST", headers: upstreamHeaders(input.apiKey), body: formData, signal: input.signal },
          input.timeoutMs,
        );
      }

      const formData = new FormData();
      formData.append("text", input.text);
      formData.append("lang", language);
      formData.append("file", bytesToBlob(input.audioExample.bytes, input.audioExample.contentType), input.audioExample.filename);
      const route = input.referenceText ? "/clone-with-ref-text" : "/clone";
      if (input.referenceText) formData.append("ref_text", input.referenceText);
      return fetchWithTimeout(
        upstreamUrl(input.baseUrl, route),
        { method: "POST", headers: upstreamHeaders(input.apiKey), body: formData, signal: input.signal },
        input.timeoutMs,
      );
    }

    if (qwenBuiltInSpeakerSupport(qwenCapabilitySnapshot) === false) {
      const modelName = qwenCapabilitySnapshot?.modelName ?? qwenCapabilitySnapshot?.modelId ?? "The selected model";
      return new Response(JSON.stringify({
        error: `${modelName} does not support built-in speaker synthesis in this qwen-compatible backend. Use a saved voice ID or audio example, or switch to a model with custom_voice capability.`,
      }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    return fetchWithTimeout(
      upstreamUrl(input.baseUrl, "/tts"),
      {
        method: "POST",
        headers: upstreamHeaders(input.apiKey, { "Content-Type": "application/json" }),
        body: JSON.stringify({
          text: input.text,
          lang: language,
          speaker: input.speaker ?? "Vivian",
          instruct: input.gender ?? input.quality ?? "",
        }),
        signal: input.signal,
      },
      input.timeoutMs,
    );
  }

  // ── Health / readiness / diagnostic endpoints ───────────────────────────
  // Extracted to gateway/routes/health.ts (pure move). Registered here so the
  // order relative to the surrounding middleware is preserved.
  registerHealthRoutes(app);

  // ── Role-based access control (Wave B) ───────────────────────────────────
  // Mutating verbs (POST/PUT/PATCH/DELETE) require the operator role by
  // default.  Viewers can read every dashboard endpoint but cannot mutate
  // persistent state.  Routes that don't fit this default — e.g. login
  // (no user yet) and externally-driven webhooks — are explicitly bypassed.
  //
  // The middleware is a no-op when:
  //   - `auth.enabled` is false (legacy single-operator mode)
  //   - the request has no Authorization header (existing auth check elsewhere returns 401)
  //   - the route's verb is read-only (GET / HEAD / OPTIONS)
  //   - the route is on the bypass allowlist
  const ROLE_GATE_BYPASS = new Set<string>([
    "/api/auth/login",
    "/channels/slack/events",
    "/channels/discord/events",
    "/channels/whatsapp/webhook",
    "/channels/email/webhook",
    "/channels/signal/webhook",
  ]);
  app.use("/api/*", async (c, next) => {
    if (!getConfig().auth.enabled) return next();
    const method = c.req.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
    if (ROLE_GATE_BYPASS.has(c.req.path)) return next();
    const user = await authenticatedUser(c.req.header("Authorization"));
    // No user → fall through; the route's own auth check will return 401.
    if (!user) return next();
    // A routed approval names its approvers by role, not by rank, so the route decides who may
    // answer it (approval/routed.ts); see approvalDecidedByRoute.
    if (method === "POST" && approvalDecidedByRoute(c.req.path)) return next();
    if (!userHasRole(user, "operator")) {
      logAudit("rbac_denied", {
        username: user.username,
        role: user.role,
        method,
        path: c.req.path,
      }, { userId: user.username, severity: "warn" });
      return c.json({ error: "Operator role required for this action" }, 403);
    }
    return next();
  });

  // ── Multi-user authentication (Wave A) ───────────────────────────────────
  // Routes are mounted unconditionally; behavior gates on auth.enabled at
  // request time so the operator can flip the flag without a restart.

  // Sign-in: the login mode, OIDC SSO, username/password and /me — extracted to ./auth-routes.ts.
  registerAuthRoutes(app);

  // ── User management (roster, create, delete) — extracted to ./user-routes.ts ──
  registerUserRoutes(app);
  // Identity-provider accounts (rename, retire, release, decline legacy data), admin-only.
  registerAccountRoutes(app);
  // The account migration's dry run (a bootstrap token only); its apply runs in a maintenance boot.
  registerAccountMigrationRoutes(app);

  // Federation routes — gated at request time on federation.enabled, so
  // toggling the config flag takes effect without a gateway restart.
  mountFederationRoutes(app);

  // ── Federation dashboard endpoints (user-JWT auth, not HMAC) ─────────────
  // These power the /federation Vue page; they read from the local capability
  // cache + audit ring buffer rather than re-fetching on every poll.
  app.get("/api/federation/peers", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const fedConfig = getConfig().federation;
    if (!fedConfig.enabled) {
      return c.json({ enabled: false, instanceId: fedConfig.instanceId, peers: [] });
    }

    const { fetchPeerCapability, pingPeer } = await import("../federation/index.js");
    const wantsPing = c.req.query("ping") === "1";
    const wantsRefresh = c.req.query("refresh") === "1";

    const peers = await Promise.all(fedConfig.peers.map(async (peer) => {
      const summary: Record<string, unknown> = {
        id: peer.id,
        url: peer.url,
        description: peer.description ?? null,
        tags: peer.tags,
      };
      try {
        const capability = await fetchPeerCapability(peer.id, { force: wantsRefresh });
        summary["instanceId"] = capability.instanceId;
        summary["protocolVersion"] = capability.protocolVersion;
        summary["agents"] = capability.agents;
        summary["toolNames"] = capability.toolNames;
        summary["capabilitiesFetchedAt"] = capability.generatedAt;
      } catch (err) {
        summary["capabilityError"] = (err as Error).message;
      }
      if (wantsPing) {
        summary["ping"] = await pingPeer(peer.id);
      }
      return summary;
    }));

    return c.json({
      enabled: true,
      instanceId: fedConfig.instanceId,
      peers,
    });
  });

  app.get("/api/federation/activity", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit")) || 50));
    const { getRecentFederationEvents } = await import("../federation/index.js");
    // What the socket's audit stream carried before the page opened, so by the stream's rule: every
    // caller that signed in read the tasks and searches of every account, with its session ids (found
    // in review, 2026-12-22). The limit is taken of what the caller may read.
    const caller = await authenticatedUser(c.req.header("Authorization"));
    const recent = getRecentFederationEvents(200);
    const events = recent.filter((event) => callerMayReadAuditEvent(caller, event)).slice(-limit);
    return c.json({ events });
  });

  // ── Cost governance (dashboard) ─────────────────────────────────────────
  // Both routes are read-only and surface aggregated token usage + estimated
  // dollar spend.  The summary prefers the durable QuestDB `llm_usage` series
  // (survives restarts, full history) and falls back to the in-process cost
  // aggregator when QuestDB is unavailable or empty.  When cost.enabled is
  // false the aggregator stays idle and the endpoints return zeroed buckets —
  // operators can still wire the dashboard up without committing to alerting.
  app.get("/api/cost/summary", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const range = Math.min(90, Math.max(1, Number(c.req.query("range")) || 30));
    const cfg = getConfig().cost;
    // Of the sessions, those the caller may open, by the rule GET /api/status and the socket's session
    // list follow, archived ones included (this is a history): the id, tokens and cost of every
    // account's sessions went to any caller that signed in (found in review, 2026-12-22). A nested
    // run's row is its chat's; usage no session holds is an admin's, and not the account's that
    // started a chat under that row's name.
    // The totals stay the deployment's, as the budgets they are read against are. Of the agents in them
    // an ephemeral one is "ephemeral" to whoever does not reach every account's work: its name is the
    // model's word for what it works on.
    const caller = await authenticatedUser(c.req.header("Authorization"));
    const { getCostSummary, UNATTRIBUTED_SESSION } = await import("../observability/cost.js");
    const listsSession = (sessionId: string): boolean => (
      sessionId !== UNATTRIBUTED_SESSION && callerMayUseSession(caller, owningChatSessionId(sessionId))
    );
    // Whoever reaches every session gets the largest rows as they are booked, read as such.
    const reader = {
      ...(callerHasRank(caller, "admin") ? {} : { session: (sessionId: string) => (listsSession(sessionId) ? sessionId : undefined) }),
      ...(callerMayNameEphemeralAgents(caller) ? {} : { agent: agentNameOutsideItsWork }),
    };
    const { getCostSummaryFromTimeseries } = await import("../observability/telemetry.js");
    const durable = await getCostSummaryFromTimeseries(range, reader);
    return c.json({
      enabled: cfg.enabled,
      budgets: cfg.budgets,
      source: durable ? "questdb" : "memory",
      summary: durable ?? getCostSummary(range, reader),
    });
  });

  app.get("/api/cost/projection", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const window = Math.min(30, Math.max(1, Number(c.req.query("window")) || 7));
    const { getCostProjection } = await import("../observability/cost.js");
    return c.json(getCostProjection(window));
  });

  // ── Tracing status (dashboard) ───────────────────────────────────────────
  app.get("/api/tracing/status", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const cfg = getConfig().tracing;
    const { isTracingEnabled } = await import("../observability/tracing.js");
    return c.json({
      configured: cfg.enabled,
      active: isTracingEnabled(),
      endpoint: cfg.otlpEndpoint,
      serviceName: cfg.serviceName,
      sampleRate: cfg.sampleRate,
    });
  });

  // ── Plugin SDK dashboard endpoint ────────────────────────────────────────
  // Lists plugins loaded at startup with their tool surface.  Operators can
  // sanity-check what third-party code is running.
  app.get("/api/plugins", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const { listLoadedPlugins, resolvePluginsDir } = await import("../plugin/loader.js");
    return c.json({
      enabled: getConfig().plugins?.enabled === true,
      directory: resolvePluginsDir(),
      plugins: listLoadedPlugins(),
    });
  });

  // ── MCP integration (Stage 12 — Open Interop) ────────────────────────────
  //
  //   GET    /api/mcp/servers           — list configured + active inbound servers
  //   POST   /api/mcp/servers           — add/replace one (validates against schema, persists, syncs)
  //   PATCH  /api/mcp/servers/:id       — partial update (e.g. flip autoStart)
  //   DELETE /api/mcp/servers/:id       — remove + tear down
  //   POST   /api/mcp/servers/:id/reconnect — force a fresh handshake
  //
  //   GET    /api/mcp/expose            — outbound server status + advertised surface
  //   PATCH  /api/mcp/expose            — toggle / re-allowlist exposure
  //
  // Mutating routes inherit the existing operator-only RBAC middleware
  // mounted at the top of /api/*; no extra role check required here.
  //
  // The list is open to every signed-in account, so a server's environment and header values,
  // where its keys belong, go out masked (config-secrets.ts maskCredentialValues), and a mask sent
  // back on a POST or PATCH stands for the value stored at the same place. A stored header value
  // stays with its url: a save that moves the url types it in again.

  app.get("/api/mcp/servers", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const config = getConfig();
    const connections = getMcpConnections();
    const servers = Object.entries(config.mcp.servers ?? {}).map(([id, cfg]) => {
      const conn = connections.get(id);
      return {
        id,
        config: maskCredentialValues(cfg, ["mcp", "servers", id]),
        status: conn ? "connected" : (cfg.autoStart ? "disconnected" : "disabled"),
        toolCount: conn?.tools.length ?? 0,
        tools: conn?.tools.map((t) => ({ name: t.name, description: t.description })) ?? [],
      };
    });
    return c.json({ servers });
  });

  app.post("/api/mcp/servers", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    let body: { id?: unknown; config?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id || !/^[a-z0-9_-]+$/i.test(id)) {
      return c.json({ error: "id is required and must match /^[a-z0-9_-]+$/i" }, 400);
    }

    // A whole server sent again under its id, as the list showed it: each mask stands for the value stored there.
    const stored = getConfig().mcp.servers?.[id];
    let config: unknown;
    try {
      config = resolveCredentialPlaceholders(body.config, stored, ["mcp", "servers", id]);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    const { McpServerConfigSchema } = await import("../config/schema.js");
    const parsed = McpServerConfigSchema.safeParse(config);
    if (!parsed.success) {
      return c.json({ error: "Invalid MCP server config", issues: parsed.error.issues }, 400);
    }
    const moved = refuseMovedMcpHeaders(body.config, stored, parsed.data);
    if (!moved.ok) return c.json({ error: moved.error, details: { field: moved.field } }, 400);

    updateConfig((raw) => {
      const mcp = (raw["mcp"] ??= {}) as Record<string, unknown>;
      const servers = (mcp["servers"] ??= {}) as Record<string, unknown>;
      servers[id] = config as Record<string, unknown>;
    });

    const { syncMcpServers } = await import("../mcp/registry.js");
    try {
      await syncMcpServers();
    } catch (err) {
      logAudit("mcp_server_connect_failed", { id, reason: String(err) }, { severity: "warn" });
      return c.json({ ok: false, id, error: String(err) }, 502);
    }

    logAudit("mcp_server_added", { id, transport: parsed.data.transport });
    const conn = getMcpConnections().get(id);
    return c.json({
      ok: true,
      id,
      status: conn ? "connected" : "disconnected",
      toolCount: conn?.tools.length ?? 0,
    });
  });

  app.patch("/api/mcp/servers/:id", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const id = c.req.param("id");
    const existing = getConfig().mcp.servers?.[id];
    if (!existing) return c.json({ error: "Unknown MCP server id" }, 404);

    let patch: Record<string, unknown>;
    try {
      patch = await c.req.json<Record<string, unknown>>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    // Shallow, as before (an `env` or `headers` in the patch replaces the stored map), with each mask
    // in it restored from the value stored at its place, key by key.
    let merged: Record<string, unknown>;
    try {
      merged = { ...existing, ...(resolveCredentialPlaceholders(patch, existing, ["mcp", "servers", id]) as Record<string, unknown>) };
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    const { McpServerConfigSchema } = await import("../config/schema.js");
    const parsed = McpServerConfigSchema.safeParse(merged);
    if (!parsed.success) {
      return c.json({ error: "Invalid MCP server config", issues: parsed.error.issues }, 400);
    }
    const moved = refuseMovedMcpHeaders(patch, existing, parsed.data);
    if (!moved.ok) return c.json({ error: moved.error, details: { field: moved.field } }, 400);

    updateConfig((raw) => {
      const mcp = (raw["mcp"] ??= {}) as Record<string, unknown>;
      const servers = (mcp["servers"] ??= {}) as Record<string, unknown>;
      servers[id] = merged;
    });

    const { syncMcpServers } = await import("../mcp/registry.js");
    try {
      await syncMcpServers();
    } catch (err) {
      logAudit("mcp_server_connect_failed", { id, reason: String(err) }, { severity: "warn" });
      return c.json({ ok: false, id, error: String(err) }, 502);
    }

    logAudit("mcp_server_updated", { id, transport: parsed.data.transport });
    return c.json({ ok: true, id });
  });

  app.delete("/api/mcp/servers/:id", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const id = c.req.param("id");
    if (!getConfig().mcp.servers?.[id]) {
      return c.json({ error: "Unknown MCP server id" }, 404);
    }

    updateConfig((raw) => {
      const mcp = (raw["mcp"] ??= {}) as Record<string, unknown>;
      const servers = (mcp["servers"] ??= {}) as Record<string, unknown>;
      delete servers[id];
    });

    const { syncMcpServers } = await import("../mcp/registry.js");
    try {
      await syncMcpServers();
    } catch (err) {
      log.warn({ err, id }, "MCP sync after delete threw");
    }

    logAudit("mcp_server_removed", { id });
    return c.json({ ok: true, id });
  });

  app.post("/api/mcp/servers/:id/reconnect", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const id = c.req.param("id");
    if (!getConfig().mcp.servers?.[id]) {
      return c.json({ error: "Unknown MCP server id" }, 404);
    }

    const { syncMcpServers } = await import("../mcp/registry.js");
    try {
      await syncMcpServers();
      logAudit("mcp_server_reconnected", { id });
      const conn = getMcpConnections().get(id);
      return c.json({
        ok: true,
        id,
        status: conn ? "connected" : "disconnected",
        toolCount: conn?.tools.length ?? 0,
      });
    } catch (err) {
      logAudit("mcp_server_connect_failed", { id, reason: String(err) }, { severity: "warn" });
      return c.json({ ok: false, id, error: String(err) }, 502);
    }
  });

  app.get("/api/mcp/expose", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    return c.json({
      ...getMcpExposeSummary(),
      activeHttpSessions: getMcpHttpSessionCount(),
      stdioCommandHint: "node packages/core/dist/mcp-stdio.js",
    });
  });

  // ── Public A2A protocol — peer + expose management ──────────────────────
  app.get("/api/a2a/status", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const a2a = getConfig().a2a;
    const { listA2APeers } = await import("../a2a/client.js");
    return c.json({
      enabled: a2a.enabled,
      exposeAgents: a2a.exposeAgents,
      requireSharedBearer: !!a2a.inboundBearerToken,
      peers: listA2APeers().map((p) => ({
        id: p.id,
        url: p.url,
        description: p.description,
        skillCount: p.skills.length,
        skills: p.skills.map((s) => ({ id: s.id, name: s.name, description: s.description, tags: s.tags })),
        virtualAgents: p.virtualAgents,
        lastPolledAt: p.lastPolledAt,
        lastError: p.lastError,
      })),
    });
  });

  app.post("/api/a2a/peers", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    let body: Record<string, unknown>;
    try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON body" }, 400); }
    const { A2APeerSchema } = await import("../config/schema.js");
    const parsed = A2APeerSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid A2A peer", issues: parsed.error.issues }, 400);
    }

    updateConfig((raw) => {
      const a2a = (raw["a2a"] ??= {}) as Record<string, unknown>;
      const peers = (a2a["peers"] ??= []) as Array<Record<string, unknown>>;
      const idx = peers.findIndex((p) => p["id"] === parsed.data.id);
      if (idx >= 0) peers[idx] = parsed.data;
      else peers.push(parsed.data);
    });

    const { startA2AClient } = await import("../a2a/client.js");
    await startA2AClient();
    return c.json({ ok: true, id: parsed.data.id });
  });

  app.delete("/api/a2a/peers/:id", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const id = c.req.param("id");

    updateConfig((raw) => {
      const a2a = (raw["a2a"] ??= {}) as Record<string, unknown>;
      const peers = (a2a["peers"] as Array<Record<string, unknown>> | undefined) ?? [];
      a2a["peers"] = peers.filter((p) => p["id"] !== id);
    });

    const { startA2AClient } = await import("../a2a/client.js");
    await startA2AClient();
    return c.json({ ok: true, id });
  });

  app.patch("/api/mcp/expose", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    let patch: Record<string, unknown>;
    try {
      patch = await c.req.json<Record<string, unknown>>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const { McpServerExposeSchema } = await import("../config/schema.js");
    const merged = { ...getConfig().mcp.expose, ...patch };
    const parsed = McpServerExposeSchema.safeParse(merged);
    if (!parsed.success) {
      return c.json({ error: "Invalid expose config", issues: parsed.error.issues }, 400);
    }

    updateConfig((raw) => {
      const mcp = (raw["mcp"] ??= {}) as Record<string, unknown>;
      mcp["expose"] = parsed.data;
    });

    return c.json({ ok: true, expose: getMcpExposeSummary() });
  });

  // ── Status endpoint (auth required) ─────────────────────────────────────
  app.get("/api/status", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    // Under multi-user auth the sessions the caller may see, as the socket's session list: its own
    // and unowned ones, every one for an admin. Every session's id, channel and turn count went to any
    // caller that signed in. With auth off, every session, as before.
    let viewer: Parameters<typeof visibleSessionsFor>[0];
    if (getConfig().auth?.enabled === true) {
      const caller = await authenticatedUser(c.req.header("Authorization"));
      viewer = { identity: callerIdentity(caller), role: caller?.role };
    }
    return c.json({
      version: "0.1.0",
      uptime: process.uptime(),
      sessions: visibleSessionsFor(viewer).map(s => ({
        id: s.id,
        channel: s.channel,
        createdAt: s.createdAt,
        turns: s.getTurnCount(),
      })),
    });
  });

  app.get("/api/runtime/status", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    try {
      await syncChatProviderRuntimeStatus();
    } catch {
      // Return the last known runtime snapshot even if the refresh probe fails.
    }

    return c.json(getRuntimeStatusSnapshot());
  });

  app.get("/api/model-endpoints/status", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const endpoints = await syncModelEndpointRuntimeStatus();
    return c.json({
      healthy: endpoints.every((endpoint) => endpoint.ok),
      endpoints: endpoints.length > 0 ? endpoints : getModelEndpointHealthSnapshot(),
    });
  });

  app.get("/api/providers/status", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    return c.json(await syncChatProviderRuntimeStatus());
  });

  // ── Model presets + Claude OAuth routes — extracted to ./model-preset-routes.ts ──
  registerModelPresetRoutes(app);
  // The Models page: profiles, server facts, the probe, fingerprint changes (./model-profile-routes.ts).
  registerModelProfileRoutes(app);

  // Keys masked on the way out and a masked key kept on the way in, as for the multimodal config.
  app.get("/api/model-endpoints/config", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    return c.json(maskConfigSecrets(currentModelEndpointConfig()));
  });

  app.put("/api/model-endpoints/config", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const cfg = getConfig();
    const current = currentModelEndpointConfig(cfg);
    const parsed = ModelEndpointConfigSchema.safeParse(resolveSecretPlaceholders(body, current));
    if (!parsed.success) {
      return c.json({ error: "Invalid model endpoint configuration", details: parsed.error.flatten() }, 400);
    }
    const applyModelEndpoints = (raw: Record<string, unknown>) => {
      const agents = (raw["agents"] as Record<string, unknown> | undefined) ?? {};
      const defaults = (agents["defaults"] as Record<string, unknown> | undefined) ?? {};
      const defaultModel = (defaults["model"] as Record<string, unknown> | undefined) ?? {};
      const retrieval = (raw["retrieval"] as Record<string, unknown> | undefined) ?? {};
      const reranker = (retrieval["reranker"] as Record<string, unknown> | undefined) ?? {};
      const guardrails = (raw["guardrails"] as Record<string, unknown> | undefined) ?? {};
      const modelModeration = (guardrails["modelModeration"] as Record<string, unknown> | undefined) ?? {};

      raw["agents"] = {
        ...agents,
        defaults: {
          ...defaults,
          model: {
            ...defaultModel,
            primary: parsed.data.orchestrator.primary,
            baseUrl: parsed.data.orchestrator.baseUrl,
            apiKey: parsed.data.orchestrator.apiKey,
            embeddingModel: parsed.data.embeddings.embeddingModel,
            embeddingBaseUrl: parsed.data.embeddings.embeddingBaseUrl,
            embeddingApiKey: parsed.data.embeddings.embeddingApiKey,
          },
        },
      };

      raw["retrieval"] = {
        ...retrieval,
        reranker: {
          ...reranker,
          enabled: parsed.data.reranker.enabled,
          model: parsed.data.reranker.model,
          baseUrl: parsed.data.reranker.baseUrl,
          apiKey: parsed.data.reranker.apiKey,
        },
      };

      raw["guardrails"] = {
        ...guardrails,
        modelModeration: {
          ...modelModeration,
          enabled: parsed.data.guard.enabled,
          model: parsed.data.guard.model,
          baseUrl: parsed.data.guard.baseUrl,
          apiKey: parsed.data.guard.apiKey,
        },
      };
    };
    // Judged on the config the save leaves in effect, not on the body. A key the body leaves out is
    // written as unset, which the overlay cannot store, so a key a config shard sets stayed — and
    // went to the body's endpoint while the rule saw no key at all. And an env-pinned model
    // (SAI_PRIMARY_MODEL) outranks the body's, and with it whose key stands in for an unset one.
    // `before` is the config as it loads from disk too, not the loaded one: a save reloads from
    // disk, so what it changes is disk against disk. Against the loaded config, a sub-agent model
    // patched only in memory read as its key moving back to the endpoint on disk, and every save was
    // refused until a reload (r3 A-security #1). That patch is saved now (sub-agent-routes.ts).
    let before: Config;
    let after: Config;
    try {
      before = previewConfigUpdate(() => {});
      after = previewConfigUpdate(applyModelEndpoints);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    const ctx = secretEndpointContext(before);
    const moved = refuseMovedSecrets(modelEndpointSecretDestinations(ctx), body, currentModelEndpointConfig(before), currentModelEndpointConfig(after));
    if (!moved.ok) {
      return c.json({ error: moved.error, details: { field: moved.field } }, 400);
    }
    // The default model is every sub-agent's base: one with a key of its own and no endpoint of
    // its own is sent that key at the DEFAULT endpoint, so moving the default moves its key too.
    // Judged over the whole config, the keys this body typed mapped to where they are stored.
    const sent = body as { orchestrator?: { apiKey?: unknown }; embeddings?: { embeddingApiKey?: unknown } } | null;
    const inherited = refuseMovedSecrets(
      agentModelSecretDestinations(ctx),
      { agents: { defaults: { model: { apiKey: sent?.orchestrator?.apiKey, embeddingApiKey: sent?.embeddings?.embeddingApiKey } } } },
      before,
      after,
    );
    if (!inherited.ok) {
      return c.json({
        error: `A sub-agent follows the default model where it sets no endpoint or key of its own, so this save would send a key to an endpoint it does not go to today (${inherited.field}). Set that sub-agent's own endpoint and key first.`,
        details: { field: inherited.field },
      }, 400);
    }

    try {
      const updatedConfig = updateConfig(applyModelEndpoints);
      await syncModelEndpointRuntimeStatus();
      return c.json(maskConfigSecrets(currentModelEndpointConfig(updatedConfig)));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.get("/api/multimodal/status", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const multimodalConfig = currentMultimodalConfig();
    // A service the model-endpoint policies refuse is not probed (no request, no key) and reads as refused, not as
    // up or down (providers/endpoint-policy.ts; asked as an inquiry, a probe attempts no call).
    const refusedService = (purpose: ModelEndpointPurpose, baseUrl: string | undefined, extra: { model?: string; providerId?: string } = {}) => {
      if (!baseUrl?.trim()) return null;
      const refusal = modelEndpointRefusal({ purpose, baseUrl, ...extra, inquiry: true });
      return refusal ? disabledServiceStatus(new ModelEndpointRefusedError(refusal).message) : null;
    };
    const sttRefused = refusedService("speech", multimodalConfig.stt.baseUrl, { model: multimodalConfig.stt.model });
    const ttsRefused = refusedService("speech", multimodalConfig.tts.baseUrl);

    const imageGenHealthPromise = multimodalConfig.imageGeneration
      ? checkImageGenerationHealth(multimodalConfig.imageGeneration)
      : Promise.resolve(null);
    const ttsCapabilityPromise = !ttsRefused && multimodalConfig.tts.api === "qwen-compatible" && multimodalServiceConfigured(multimodalConfig.tts.baseUrl)
      ? getQwenTtsCapabilitySnapshot({
          baseUrl: multimodalConfig.tts.baseUrl,
          apiKey: multimodalConfig.tts.apiKey,
          timeoutMs: multimodalConfig.tts.timeoutMs,
          requestedModel: multimodalConfig.tts.model,
        })
      : Promise.resolve(null);

    const visionModel = multimodalConfig.files.visionModel;
    const visionEndpointForStatus = visionModel
      ? resolveProviderEndpointForModel(visionModel, { baseUrl: multimodalConfig.files.visionBaseUrl, apiKey: multimodalConfig.files.visionApiKey }, getConfig())
      : null;
    const visionRefusedStatus = visionEndpointForStatus
      ? refusedService("vision", visionEndpointForStatus.baseUrl, { model: visionModel, providerId: visionEndpointForStatus.providerId })
      : null;
    const vision = visionRefusedStatus
      ? Promise.resolve(visionRefusedStatus)
      : visionModel
      ? checkEndpointHealth({
          baseUrl: resolveProviderEndpointForModel(
            visionModel,
            {
              baseUrl: multimodalConfig.files.visionBaseUrl,
              apiKey: multimodalConfig.files.visionApiKey,
            },
            getConfig(),
          ).baseUrl,
          apiKey: resolveProviderEndpointForModel(
            visionModel,
            {
              baseUrl: multimodalConfig.files.visionBaseUrl,
              apiKey: multimodalConfig.files.visionApiKey,
            },
            getConfig(),
          ).apiKey,
          timeoutMs: multimodalConfig.files.timeoutMs,
          path: "/models",
        })
      : Promise.resolve(null);

    const filesRefused = refusedService("conversion", multimodalConfig.files.baseUrl);
    const [files, stt, tts, imageGeneration, visionHealth, ttsCapabilitySnapshot] = await Promise.all([
      filesRefused ? Promise.resolve(filesRefused) : checkEndpointHealth({
        baseUrl: multimodalConfig.files.baseUrl,
        apiKey: multimodalConfig.files.apiKey,
        timeoutMs: multimodalConfig.files.timeoutMs,
        path: "/api/health",
      }),
      sttRefused ? Promise.resolve(sttRefused) : checkSttHealthByApi(multimodalConfig.stt.api, multimodalConfig.stt.baseUrl, multimodalConfig.stt.apiKey, multimodalConfig.stt.timeoutMs, multimodalConfig.stt.model),
      ttsRefused ? Promise.resolve(ttsRefused) : !multimodalServiceConfigured(multimodalConfig.tts.baseUrl)
        ? Promise.resolve(disabledServiceStatus("Disabled: no TTS endpoint configured."))
        : multimodalConfig.tts.api === "openai-compatible"
          ? checkOpenAiTtsHealth({
              baseUrl: multimodalConfig.tts.baseUrl,
              apiKey: multimodalConfig.tts.apiKey,
              timeoutMs: multimodalConfig.tts.timeoutMs,
            })
          : checkEndpointHealth({
              baseUrl: multimodalConfig.tts.baseUrl,
              apiKey: multimodalConfig.tts.apiKey,
              timeoutMs: multimodalConfig.tts.timeoutMs,
              path: "/health",
            }),
      imageGenHealthPromise,
      vision,
      ttsCapabilityPromise,
    ]);

    return c.json({
      files,
      vision: visionHealth,
      stt,
      tts: {
        ...tts,
        ...(ttsCapabilitySnapshot ?? {}),
      },
      imageGeneration,
      wakeWord: multimodalConfig.wakeWord,
    });
  });


  // Every signed-in account can read this, so the keys go out masked (see config-secrets.ts).
  app.get("/api/multimodal/config", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    return c.json(maskConfigSecrets(currentMultimodalConfig()));
  });

  // A partial update: keys the body leaves out are kept, `null` removes one, and a masked key
  // stands for the stored one (see multimodal-config-merge.ts and config-secrets.ts).
  app.put("/api/multimodal/config", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    // A bad body, or one that would send a saved key to a new endpoint, is a 400 before anything
    // is touched; the merge that persists runs inside the mutator, over the RAW stored section,
    // as the orchestration PUT does.
    const checked = checkMultimodalConfigSave(currentMultimodalConfig(), body, secretEndpointContext());
    if (!checked.ok) {
      return c.json({ error: checked.error, details: checked.details }, 400);
    }

    try {
      const updatedConfig = updateConfig((raw) => {
        const merged = mergeMultimodalConfigUpdate(raw["multimodal"], checked.patch);
        if (!merged.ok) throw new Error(merged.error);
        raw["multimodal"] = merged.stored;
      });
      return c.json(maskConfigSecrets(updatedConfig.multimodal));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // ── Orchestration tuning ──────────────────────────────────────────────────
  // GET /api/orchestration/config — returns current config plus built-in defaults
  // PUT /api/orchestration/config — validates and persists the orchestration section
  app.get("/api/orchestration/config", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    return c.json({
      config: getConfig().orchestration,
      defaults: {
        maxParallelSlices: 2,
        subAgentToolCaps: { web_search: 14, web_fetch: 16, web_table: 8, write_file: 3, delegate_to_agent: 3, computer_snapshot: 8 },
        coordinatorToolCaps: { delegate_to_agent: 6, swarm_delegate: 6, web_search: 20, web_fetch: 25 },
        perTurnCaps: { delegate_to_agent: 5, computer_click: 8, computer_type: 6, computer_hotkey: 6, computer_snapshot: 3 },
      },
    });
  });

  app.put("/api/orchestration/config", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    // A bad body is a 400 before anything is touched: validate against the live section. The
    // merge that persists runs INSIDE the mutator, over the RAW stored section — merging over the
    // resolved config would write every materialized default and overlay value back into the
    // store, and would race a shard edit made while the request was in flight.
    const preview = mergeOrchestrationConfigUpdate(getConfig().orchestration, body);
    if (!preview.ok) {
      return c.json({ error: preview.error, details: preview.details }, 400);
    }

    try {
      const updatedConfig = updateConfig((raw) => {
        const merged = mergeOrchestrationConfigUpdate(raw["orchestration"], body);
        if (!merged.ok) throw new Error(merged.error);
        raw["orchestration"] = merged.stored;
      });
      return c.json(updatedConfig.orchestration);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // ── Effort profiles ───────────────────────────────────────────────────────
  // GET /api/effort/config — current effort config (default tier + any profile
  //   overrides) plus the list of tier names.
  // PUT /api/effort/config — validate + persist the effort section. The Settings
  //   UI only edits `default`; per-tier profile overrides are tuned via config
  //   shards (see runtime/effort-context.ts BUILTIN_EFFORT_PROFILES).
  app.get("/api/effort/config", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ config: getConfig().effort, tiers: EFFORT_TIERS });
  });

  app.put("/api/effort/config", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    // Merge over the current effort config so a partial PUT (just `default` from
    // the Settings UI) does not blank out any shard-defined profile overrides.
    const merged = { ...getConfig().effort, ...(body as Record<string, unknown>) };
    const parsed = EffortSchema.safeParse(merged);
    if (!parsed.success) {
      return c.json({ error: "Invalid effort configuration", details: parsed.error.flatten() }, 400);
    }

    try {
      const updatedConfig = updateConfig((raw) => {
        raw["effort"] = parsed.data;
      });
      return c.json(updatedConfig.effort);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // ── Skill Library + Tool Pipeline feature config ──────────────────────────
  // GET returns both feature sections; PUT accepts a partial { skillLibrary?,
  // toolPipeline? } and validates each section independently.
  app.get("/api/skill-library/config", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const cfg = getConfig();
    return c.json({ skillLibrary: cfg.skillLibrary, toolPipeline: cfg.toolPipeline });
  });

  app.put("/api/skill-library/config", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    let body: { skillLibrary?: unknown; toolPipeline?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    let skillLibrary: ReturnType<typeof SkillLibrarySchema.parse> | undefined;
    let toolPipeline: ReturnType<typeof ToolPipelineSchema.parse> | undefined;
    if (body.skillLibrary !== undefined) {
      const parsed = SkillLibrarySchema.safeParse(body.skillLibrary);
      if (!parsed.success) return c.json({ error: "Invalid skillLibrary configuration", details: parsed.error.flatten() }, 400);
      skillLibrary = parsed.data;
    }
    if (body.toolPipeline !== undefined) {
      const parsed = ToolPipelineSchema.safeParse(body.toolPipeline);
      if (!parsed.success) return c.json({ error: "Invalid toolPipeline configuration", details: parsed.error.flatten() }, 400);
      toolPipeline = parsed.data;
    }
    if (!skillLibrary && !toolPipeline) {
      return c.json({ error: "Provide skillLibrary and/or toolPipeline" }, 400);
    }

    try {
      const updated = updateConfig((raw) => {
        if (skillLibrary) raw["skillLibrary"] = skillLibrary;
        if (toolPipeline) raw["toolPipeline"] = toolPipeline;
      });
      return c.json({ skillLibrary: updated.skillLibrary, toolPipeline: updated.toolPipeline });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // GET /api/retrieval/document-rag/config — current document-RAG (engram) settings, the key masked
  // PUT /api/retrieval/document-rag/config — validate + persist the documentRag section
  app.get("/api/retrieval/document-rag/config", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ documentRag: maskConfigSecrets(getConfig().retrieval.documentRag) });
  });

  app.put("/api/retrieval/document-rag/config", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    let body: { documentRag?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (body.documentRag === undefined) return c.json({ error: "Provide documentRag" }, 400);
    // A field the body leaves out keeps its value: the page sends the fields it shows, and the save
    // put the engram address back to its default and dropped the key with every other one.
    const current = getConfig().retrieval.documentRag;
    const received = resolveSecretPlaceholders(body.documentRag, current);
    const parsed = DocumentRagSchema.safeParse(
      received && typeof received === "object" && !Array.isArray(received) ? { ...current, ...received } : received,
    );
    if (!parsed.success) return c.json({ error: "Invalid documentRag configuration", details: parsed.error.flatten() }, 400);
    const moved = refuseMovedSecrets(documentRagSecretDestinations, body.documentRag, current, parsed.data);
    if (!moved.ok) return c.json({ error: moved.error, details: { field: moved.field } }, 400);

    try {
      const updated = updateConfig((raw) => {
        const retrieval = (raw["retrieval"] && typeof raw["retrieval"] === "object" ? raw["retrieval"] : {}) as Record<string, unknown>;
        retrieval["documentRag"] = parsed.data;
        raw["retrieval"] = retrieval;
      });
      return c.json({ documentRag: maskConfigSecrets(updated.retrieval.documentRag) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // ── Document RAG management routes — extracted to ./document-routes.ts ─────
  registerDocumentRoutes(app);

  // ── Knowledge bases (crawled documentation corpora) — ./knowledge-base-routes.ts ──
  registerKnowledgeBaseRoutes(app);

  // ── Skill Library inspector — routes extracted to ./skill-routes.ts ─────
  registerSkillLibraryRoutes(app);

  // Persist an attachment into the session's workspace uploads/ folder and
  // return its workspace-relative path. The chat composer calls this on send so
  // the file reaches the turn as an attachment with a relativePath; the runtime's
  // document-RAG hook then extracts + ingests it into engram (instead of inlining
  // the whole document into the prompt). Returns { filename, relativePath, ... }.
  app.post("/api/multimodal/persist-attachment", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const formData = await c.req.raw.formData();
    const uploadedFile = formData.get("file");
    if (!(uploadedFile instanceof File)) {
      return c.json({ error: "file is required" }, 400);
    }
    const rawSessionId = formData.get("sessionId");
    const sessionId = typeof rawSessionId === "string" && /^[\w-]{1,64}$/.test(rawSessionId) ? rawSessionId : "shared";

    try {
      const { basename } = await import("node:path");
      // Sanitize to a bare, safe filename (no traversal) and de-collide with a timestamp.
      const safe = basename(uploadedFile.name).replace(/[^\w.-]+/g, "_").slice(-180) || "upload";
      const finalName = `${Date.now()}-${safe}`;
      const relativePath = `uploads/${sessionId}/${finalName}`;
      const bytes = Buffer.from(await uploadedFile.arrayBuffer());
      const contentType = uploadedFile.type || "application/octet-stream";

      // Scan for malware, then persist (object store or local disk). Infected /
      // scanner-down => reject before the attachment is stored or used as context.
      const { scanAndStoreUpload } = await import("../storage/uploads.js");
      const stored = await scanAndStoreUpload(relativePath, new Uint8Array(bytes), contentType, { sessionId, filename: uploadedFile.name });
      if (!stored.ok) return c.json({ error: stored.error }, stored.status);
      return c.json({
        filename: uploadedFile.name,
        relativePath,
        contentType,
        size: bytes.length,
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post("/api/multimodal/file-to-markdown", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const multimodalConfig = currentMultimodalConfig();

    const formData = await c.req.raw.formData();
    const uploadedFile = formData.get("file");
    if (!(uploadedFile instanceof File)) {
      return c.json({ error: "file is required" }, 400);
    }

    const isImage = uploadedFile.type.startsWith("image/");
    const fileBytes = await uploadedFile.arrayBuffer();

    // Buffer image bytes once — needed for both upstream and the vision fallback
    const imageBytes = isImage ? fileBytes : null;

    let markdownFromUpstream: string;

    if (multimodalConfig.files.mcpServer) {
      try {
        const body = unwrapConversionResult(await callMultimodalToolViaMcp({
          serverName: multimodalConfig.files.mcpServer,
          toolName: multimodalConfig.files.toolName,
          filename: uploadedFile.name,
          contentType: uploadedFile.type,
          fileBytes,
          timeoutMs: multimodalConfig.files.timeoutMs,
        }));
        markdownFromUpstream = (typeof body["markdown"] === "string" ? body["markdown"] : "").trim();
        if (markdownFromUpstream) {
          return c.json({ ...body, filename: typeof body["filename"] === "string" ? body["filename"] : uploadedFile.name });
        }
      } catch (err) {
        if (!isImage) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
        }
        log.warn({ err, filename: uploadedFile.name, server: multimodalConfig.files.mcpServer }, "MCP file_to_markdown failed for image — trying REST/vision fallbacks");
      }
    }

    const upstreamFormData = new FormData();
    if (imageBytes) {
      upstreamFormData.append("file", new Blob([imageBytes], { type: uploadedFile.type }), uploadedFile.name);
    } else {
      upstreamFormData.append("file", uploadedFile, uploadedFile.name);
    }

    try {
      // The whole file goes to the converter: only where the model-endpoint policies allow it (purpose "conversion").
      assertModelEndpointAllowed({ purpose: "conversion", baseUrl: multimodalConfig.files.baseUrl });
      const upstream = await fetchWithTimeout(
        upstreamUrl(multimodalConfig.files.baseUrl, `/api/tools/${multimodalConfig.files.toolName}`),
        {
          method: "POST",
          headers: upstreamHeaders(multimodalConfig.files.apiKey),
          body: upstreamFormData,
        },
        multimodalConfig.files.timeoutMs,
      );
      if (upstream.ok) {
        const body = unwrapConversionResult(await parseUpstreamJsonResponse(upstream, "File conversion returned a non-JSON response") as Record<string, unknown>);
        markdownFromUpstream = (typeof body["markdown"] === "string" ? body["markdown"] : "").trim();
        if (markdownFromUpstream) return c.json(body);
        const innerError = typeof body["error"] === "string" ? body["error"].trim() : "";
        if (!isImage && innerError) {
          return new Response(JSON.stringify({ error: `File conversion failed: ${innerError}` }), {
            status: 502,
            headers: { "Content-Type": "application/json" },
          });
        }
      } else if (!isImage) {
        return new Response(JSON.stringify({ error: await extractUpstreamError(upstream, "File conversion failed") }), {
          status: upstream.status,
          headers: { "Content-Type": "application/json" },
        });
      }
    } catch (err) {
      if (!isImage) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
      }
      log.warn({ err, filename: uploadedFile.name }, "file_to_markdown upstream failed for image — trying vision fallback");
    }

    // ── Vision model fallback for images ──────────────────────────────────────
    // Triggered when: file is an image AND upstream returned empty markdown (no vision LLM
    // configured in markitdown) OR upstream call failed entirely.
    if (isImage && imageBytes && multimodalConfig.files.visionModel) {
      try {
        const base64 = Buffer.from(imageBytes).toString("base64");
        const dataUrl = `data:${uploadedFile.type};base64,${base64}`;
        // The resolver the status and analyze-image routes use, and the one the moved-key rule
        // judges by (secret-endpoint-context.ts). Reading providers.lmstudio here sent the primary
        // key to a vision endpoint the rule had judged by the vision model's provider: with an
        // anthropic/* model and no Anthropic credentials it saw no key to protect.
        const visionEndpoint = resolveProviderEndpointForModel(
          multimodalConfig.files.visionModel,
          { baseUrl: multimodalConfig.files.visionBaseUrl, apiKey: multimodalConfig.files.visionApiKey },
          getConfig(),
        );
        // A refused vision endpoint (providers/endpoint-policy.ts) fails like an unreachable one: nothing is sent.
        assertModelEndpointAllowed({ purpose: "vision", providerId: visionEndpoint.providerId, model: multimodalConfig.files.visionModel, baseUrl: visionEndpoint.baseUrl });
        const visionBaseUrl = visionEndpoint.baseUrl.replace(/\/$/, "");
        const visionApiKey = visionEndpoint.apiKey;
        // Strip provider prefix (e.g. "lmstudio/qwen2-vl-7b-instruct" → "qwen2-vl-7b-instruct")
        const modelId = multimodalConfig.files.visionModel.replace(/^[^/]+\//, "");

        const visionRes = await fetchWithTimeout(
          `${visionBaseUrl}/chat/completions`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${visionApiKey}` },
            body: JSON.stringify({
              model: modelId,
              messages: [{
                role: "user",
                content: [
                  { type: "image_url", image_url: { url: dataUrl } },
                  { type: "text", text: "Analyze this image in detail. Extract all visible text exactly as written. Identify key UI elements, data, charts, error messages, or any other relevant content. Provide a structured Markdown description." },
                ],
              }],
              max_tokens: 2048,
              temperature: 0.1,
            }),
          },
          multimodalConfig.files.timeoutMs,
        );

        if (visionRes.ok) {
          const visionBody = await visionRes.json() as { choices?: Array<{ message?: { content?: string } }> };
          const description = visionBody.choices?.[0]?.message?.content?.trim() ?? "";
          if (description) {
            log.info({ filename: uploadedFile.name, model: modelId }, "Vision model fallback succeeded");
            return c.json({ markdown: description, filename: uploadedFile.name });
          }
        } else {
          log.warn({ status: visionRes.status, filename: uploadedFile.name }, "Vision model fallback returned non-OK status");
        }
      } catch (err) {
        log.warn({ err, filename: uploadedFile.name }, "Vision model fallback failed");
      }
    }

    // Return empty markdown — frontend keeps the image placeholder and the assistant can decide
    // whether to use direct vision analysis or delegate specialist follow-up.
    return c.json({ markdown: "", filename: uploadedFile.name });
  });

  app.post("/api/multimodal/transcribe", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const multimodalConfig = currentMultimodalConfig();

    const formData = await c.req.raw.formData();
    const uploadedFile = formData.get("file");
    if (!(uploadedFile instanceof File)) {
      return c.json({ error: "file is required" }, 400);
    }
    if (uploadedFile.size <= 0) {
      return c.json({ error: "Audio upload was empty. Record a little longer and try again." }, 400);
    }
    if (!multimodalServiceConfigured(multimodalConfig.stt.baseUrl)) {
      return disabledServiceResponse("STT is disabled: configure multimodal.stt.baseUrl to enable transcription.");
    }

    const audioBlob = new Blob([await uploadedFile.arrayBuffer()], { type: uploadedFile.type || "application/octet-stream" });
    const filename = uploadedFile.name || "audio.wav";
    const model = String(formData.get("model") ?? multimodalConfig.stt.model);

    const languageValue = formData.get("language");
    const language = typeof languageValue === "string" && languageValue.trim()
      ? languageValue.trim()
      : multimodalConfig.stt.language;

    const promptValue = formData.get("prompt");
    const prompt = typeof promptValue === "string" && promptValue.trim() ? promptValue.trim() : undefined;

    try {
      const upstream = await sendSttRequest({
        api: multimodalConfig.stt.api,
        baseUrl: multimodalConfig.stt.baseUrl,
        apiKey: multimodalConfig.stt.apiKey,
        timeoutMs: multimodalConfig.stt.timeoutMs,
        model,
        audioBlob,
        filename,
        language,
        prompt,
        signal: c.req.raw.signal,
      });
      if (!upstream.ok) {
        return new Response(JSON.stringify({ error: await extractUpstreamError(upstream, "Transcription failed") }), {
          status: upstream.status,
          headers: { "Content-Type": "application/json" },
        });
      }
      const body = await parseUpstreamJsonResponse(upstream, "Transcription returned a non-JSON response");
      const segments = Array.isArray(body["segments"])
        ? body["segments"].map((segment) => {
            if (typeof segment === "string") return segment;
            if (segment && typeof segment === "object" && "text" in segment) return String(segment["text"] ?? "");
            return "";
          }).filter(Boolean).join(" ").trim()
        : "";
      // The first of the text fields that IS text: a service that wraps its result in an object came
      // back as "[object Object]".
      const text = [body["text"], body["transcription"], body["result"]].find((value): value is string => typeof value === "string")
        ?? segments;
      const detected = [body["language"], body["detected_language"], body["lang"]].find((value): value is string => typeof value === "string" && value.trim() !== "");
      const duration = typeof body["duration"] === "number" ? body["duration"] : undefined;
      const confidence = transcriptConfidence(body["segments"], duration);
      return c.json({
        text: text.trim(),
        ...(detected ? { language: detected.trim() } : {}),
        ...(duration !== undefined ? { duration } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  app.get("/api/multimodal/voices", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const multimodalConfig = currentMultimodalConfig();

    if (!multimodalServiceConfigured(multimodalConfig.tts.baseUrl)) {
      return disabledServiceResponse("TTS is disabled: configure multimodal.tts.baseUrl to enable voice discovery.");
    }

    try {
      return c.json(await fetchTtsVoiceCatalog(multimodalConfig.tts));
    } catch (error) {
      return unexpectedErrorAnswer(c, error, 502);
    }
  });

  app.post("/api/multimodal/voices/save", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const multimodalConfig = currentMultimodalConfig();

    if (!multimodalServiceConfigured(multimodalConfig.tts.baseUrl)) {
      return disabledServiceResponse("TTS is disabled: configure multimodal.tts.baseUrl to enable voice saving.");
    }

    const formData = await c.req.raw.formData();
    const uploadedFile = formData.get("file");
    if (!(uploadedFile instanceof File)) {
      return c.json({ error: "file is required" }, 400);
    }

    const nameValue = formData.get("name");
    const name = typeof nameValue === "string" ? nameValue.trim() : "";
    if (!name) {
      return c.json({ error: "name is required" }, 400);
    }

    const ttsApi = multimodalConfig.tts.api;
    if (ttsApi === "tts-stt-gateway") {
      return c.json({ error: "Save a voice through the voice library (/api/multimodal/voices/clone) on a TTS-STT gateway." }, 400);
    }
    const languageValue = formData.get("language");
    const language = typeof languageValue === "string" && languageValue.trim()
      ? normalizeTtsLanguage(languageValue.trim(), ttsApi)
      : normalizeTtsLanguage(multimodalConfig.tts.defaultLanguage, ttsApi);
    const referenceTextValue = formData.get("referenceText") ?? formData.get("ref_text");
    const referenceText = typeof referenceTextValue === "string" && referenceTextValue.trim()
      ? referenceTextValue.trim()
      : "";

    if (multimodalConfig.tts.api !== "qwen-compatible") {
      return c.json({ error: "Voice sample saving is only supported for qwen-compatible TTS backends." }, 400);
    }

    try {
      // The sample is what was said: only to a speech service the policies allow.
      assertSpeechEndpointAllowed(multimodalConfig.tts.baseUrl);
      if (multimodalConfig.tts.model?.trim()) {
        const loadModelResponse = await fetchWithTimeout(
          upstreamUrl(multimodalConfig.tts.baseUrl, "/load_model"),
          {
            method: "POST",
            headers: upstreamHeaders(multimodalConfig.tts.apiKey, { "Content-Type": "application/json" }),
            body: JSON.stringify({ model: multimodalConfig.tts.model }),
          },
          multimodalConfig.tts.timeoutMs,
        );
        if (!loadModelResponse.ok) {
          return new Response(JSON.stringify({ error: await extractUpstreamError(loadModelResponse, "Failed to load Qwen3 TTS model") }), {
            status: loadModelResponse.status,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      const qwenCapabilitySnapshot = await getQwenTtsCapabilitySnapshot({
        baseUrl: multimodalConfig.tts.baseUrl,
        apiKey: multimodalConfig.tts.apiKey,
        timeoutMs: multimodalConfig.tts.timeoutMs,
        requestedModel: multimodalConfig.tts.model,
      });
      if (qwenCapabilitySnapshot?.voiceCloneSupported === false) {
        const modelName = qwenCapabilitySnapshot.modelName ?? qwenCapabilitySnapshot.modelId ?? "The selected model";
        return c.json({
          error: `${modelName} does not support saving or replaying cloned voices. Switch to a qwen-compatible Base model with voice_clone capability.`,
        }, 400);
      }

      const upstreamForm = new FormData();
      upstreamForm.append("name", name);
      upstreamForm.append("lang", language);
      upstreamForm.append("file", uploadedFile, uploadedFile.name);
      if (referenceText) upstreamForm.append("ref_text", referenceText);

      const upstream = await fetchWithTimeout(
        upstreamUrl(multimodalConfig.tts.baseUrl, "/voices/save"),
        {
          method: "POST",
          headers: upstreamHeaders(multimodalConfig.tts.apiKey),
          body: upstreamForm,
        },
        multimodalConfig.tts.timeoutMs,
      );

      if (!upstream.ok) {
        return new Response(JSON.stringify({ error: await extractUpstreamError(upstream, "Saving voice sample failed") }), {
          status: upstream.status,
          headers: { "Content-Type": "application/json" },
        });
      }

      return c.json(await parseUpstreamJsonResponse(upstream, "Saved voice response was not JSON"));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  app.delete("/api/multimodal/voices/:id", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const multimodalConfig = currentMultimodalConfig();

    if (!multimodalServiceConfigured(multimodalConfig.tts.baseUrl)) {
      return disabledServiceResponse("TTS is disabled: configure multimodal.tts.baseUrl to enable voice management.");
    }

    const voiceId = c.req.param("id");
    if (!voiceId?.trim()) return c.json({ error: "voice id is required" }, 400);

    if (multimodalConfig.tts.api === "tts-stt-gateway") {
      // A voice the chat speaks a language with is not deleted from under it.
      const usedFor = Object.entries(multimodalConfig.tts.voices).filter(([, ref]) => ref === voiceId).map(([language]) => language);
      if (usedFor.length) {
        return c.json({ error: `This voice speaks ${usedFor.join(", ")} — choose another voice for it first.` }, 409);
      }
      try {
        await deleteHubVoice(hubConnection(multimodalConfig.tts), voiceId);
        return c.json({ ok: true, voice_id: voiceId });
      } catch (error) {
        return hubVoiceFailure(c, error);
      }
    }

    if (multimodalConfig.tts.api !== "qwen-compatible") {
      return c.json({ error: "Voice deletion is only supported for qwen-compatible TTS backends." }, 400);
    }

    try {
      assertSpeechEndpointAllowed(multimodalConfig.tts.baseUrl, { inquiry: true });
      const upstream = await fetchWithTimeout(
        upstreamUrl(multimodalConfig.tts.baseUrl, `/voices/${encodeURIComponent(voiceId)}`),
        {
          method: "DELETE",
          headers: upstreamHeaders(multimodalConfig.tts.apiKey),
        },
        multimodalConfig.tts.timeoutMs,
      );

      if (!upstream.ok) {
        return new Response(JSON.stringify({ error: await extractUpstreamError(upstream, "Failed to delete voice") }), {
          status: upstream.status,
          headers: { "Content-Type": "application/json" },
        });
      }

      return c.json({ ok: true, voice_id: voiceId });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  // ── A TTS-STT gateway's voice library (multimodal/tts-stt-voices.ts) ──────
  // Clone, design and train voices on the speech service, which the browser cannot reach itself.

  /** The configured speech service, or the response saying why there is none to manage. */
  const hubForVoices = (c: Context): HubConnection | Response => {
    const tts = currentMultimodalConfig().tts;
    if (!multimodalServiceConfigured(tts.baseUrl)) {
      return disabledServiceResponse("TTS is disabled: configure multimodal.tts.baseUrl to manage voices.");
    }
    if (tts.api !== "tts-stt-gateway") {
      return c.json({ error: "This works with a TTS-STT gateway (multimodal.tts.api \"tts-stt-gateway\")." }, 400);
    }
    return hubConnection(tts);
  };

  app.post("/api/multimodal/voices/clone", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const hub = hubForVoices(c);
    if (hub instanceof Response) return hub;
    const form = await c.req.raw.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return c.json({ error: "file is required" }, 400);
    const text = (key: string) => {
      const value = form.get(key);
      return typeof value === "string" && value.trim() ? value.trim() : undefined;
    };
    const name = text("name");
    if (!name) return c.json({ error: "name is required" }, 400);
    const mode = text("mode");
    try {
      return c.json(await cloneHubVoice(hub, {
        name,
        audio: file,
        filename: file.name || "sample.wav",
        language: text("language"),
        referenceText: text("referenceText"),
        ...(mode === "icl" || mode === "xvector" ? { mode } : {}),
        replace: text("replace") === "true",
      }));
    } catch (error) {
      return hubVoiceFailure(c, error);
    }
  });

  app.post("/api/multimodal/voices/design", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const hub = hubForVoices(c);
    if (hub instanceof Response) return hub;
    let body: Record<string, unknown>;
    try {
      body = await c.req.json<Record<string, unknown>>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const description = typeof body["description"] === "string" ? body["description"].trim() : "";
    const text = typeof body["text"] === "string" ? body["text"].trim() : "";
    if (!description || !text) return c.json({ error: "description and text are required" }, 400);
    try {
      const audio = await designHubVoice(hub, {
        description,
        text,
        ...(typeof body["language"] === "string" ? { language: body["language"] } : {}),
      });
      return new Response(audio, { status: 200, headers: { "Content-Type": audio.type || "audio/wav", "Cache-Control": "no-store" } });
    } catch (error) {
      return hubVoiceFailure(c, error);
    }
  });

  app.get("/api/multimodal/voices/training", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const hub = hubForVoices(c);
    if (hub instanceof Response) return hub;
    try {
      return c.json(await listTrainingJobs(hub));
    } catch (error) {
      return unexpectedErrorAnswer(c, error, 502);
    }
  });

  app.post("/api/multimodal/voices/training", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const hub = hubForVoices(c);
    if (hub instanceof Response) return hub;
    const form = await c.req.raw.formData();
    const files = form.getAll("file").filter((entry): entry is File => entry instanceof File);
    const name = form.get("name");
    const language = form.get("language");
    const epochs = Number(form.get("epochs"));
    try {
      return c.json(await startTraining(hub, {
        name: typeof name === "string" ? name : "",
        ...(typeof language === "string" ? { language } : {}),
        ...(Number.isInteger(epochs) && epochs > 0 ? { epochs } : {}),
        files: files.map((file) => ({ audio: file, filename: file.name || "recording.wav" })),
      }));
    } catch (error) {
      return hubVoiceFailure(c, error);
    }
  });

  app.delete("/api/multimodal/voices/training/:jobId", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const hub = hubForVoices(c);
    if (hub instanceof Response) return hub;
    try {
      await cancelTraining(hub, c.req.param("jobId"));
      return c.json({ ok: true });
    } catch (error) {
      return hubVoiceFailure(c, error);
    }
  });

  app.post("/api/multimodal/tts", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const multimodalConfig = currentMultimodalConfig();

    if (!multimodalServiceConfigured(multimodalConfig.tts.baseUrl)) {
      return disabledServiceResponse("TTS is disabled: configure multimodal.tts.baseUrl to enable speech synthesis.");
    }

    let body: Record<string, unknown>;
    try {
      body = await c.req.json<Record<string, unknown>>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const text = String(body["text"] ?? "").trim();
    if (!text) return c.json({ error: "text is required" }, 400);

    try {
      const explicitAudioExamplePath = typeof body["audioExamplePath"] === "string" && body["audioExamplePath"].trim()
        ? body["audioExamplePath"].trim()
        : undefined;
      const explicitReferenceText = typeof body["referenceText"] === "string" && body["referenceText"].trim()
        ? body["referenceText"].trim()
        : undefined;
      const explicitSaveVoiceAs = typeof body["saveVoiceAs"] === "string" && body["saveVoiceAs"].trim()
        ? body["saveVoiceAs"].trim()
        : undefined;
      const audioExamplePath = explicitAudioExamplePath
        ? explicitAudioExamplePath
        : multimodalConfig.tts.voiceSamplePath;
      const requestedLanguage = typeof body["language"] === "string" && body["language"].trim()
        ? body["language"].trim()
        : multimodalConfig.tts.defaultLanguage;
      const upstream = multimodalConfig.tts.api === "tts-stt-gateway"
        ? await sendHubTtsRequest({
            text,
            language: requestedLanguage,
            voice: hubVoiceFor(
              multimodalConfig.tts.voices,
              requestedLanguage,
              typeof body["voice"] === "string" ? body["voice"] : typeof body["voiceId"] === "string" ? body["voiceId"] : undefined,
            ),
            speed: typeof body["speed"] === "number" ? body["speed"] : undefined,
            stream: body["stream"] === true,
            signal: c.req.raw.signal,
          })
        : await sendTtsRequest({
        api: multimodalConfig.tts.api,
        baseUrl: multimodalConfig.tts.baseUrl,
        apiKey: multimodalConfig.tts.apiKey,
        timeoutMs: multimodalConfig.tts.timeoutMs,
        text,
        model: typeof body["model"] === "string" && body["model"].trim()
          ? body["model"].trim()
          : multimodalConfig.tts.model,
        language: typeof body["language"] === "string" && body["language"].trim()
          ? body["language"].trim()
          : multimodalConfig.tts.defaultLanguage,
        speaker: typeof body["speaker"] === "string" && body["speaker"].trim()
          ? body["speaker"].trim()
          : multimodalConfig.tts.defaultSpeaker,
        savedVoiceId: typeof body["voiceId"] === "string" && body["voiceId"].trim()
          ? body["voiceId"].trim()
          : typeof body["voice"] === "string" && body["voice"].trim()
            ? body["voice"].trim()
            : multimodalConfig.tts.defaultVoiceId,
        // The configured sample belongs to the deployment and stays at the shared root.
        audioExample: audioExamplePath
          ? await readWorkspaceBinaryFile(audioExamplePath, explicitAudioExamplePath ? userWorkspaceRoot(getConfig().workspacePath) : getConfig().workspacePath)
          : undefined,
        referenceText: explicitReferenceText ?? multimodalConfig.tts.voiceSampleText,
        saveVoiceAs: explicitSaveVoiceAs,
        allowVoiceCloneFallback: !explicitAudioExamplePath && !explicitReferenceText && !explicitSaveVoiceAs,
        quality: typeof body["quality"] === "string" ? body["quality"] : multimodalConfig.tts.defaultQuality,
        gender: typeof body["gender"] === "string" ? body["gender"] : undefined,
        speed: typeof body["speed"] === "number" ? body["speed"] : undefined,
        signal: c.req.raw.signal,
      });

      if (!upstream.ok) {
        return new Response(JSON.stringify({ error: await extractUpstreamError(upstream, "Speech synthesis failed") }), {
          status: upstream.status,
          headers: { "Content-Type": "application/json" },
        });
      }

      const headers = { "Content-Type": upstream.headers.get("content-type") ?? "audio/wav", "Cache-Control": "no-store" };
      if (body["stream"] === true && upstream.body) {
        // X-Accel-Buffering keeps nginx (docker/web/nginx.conf) from collecting the sound before it sends any.
        return new Response(await bodyAsItArrives(upstream.body, multimodalConfig.tts.timeoutMs, (error) => {
          // Of a client that hung up it is no failure.
          if (!c.req.raw.signal.aborted) log.warn({ err: error }, "Speech broke off after its beginning was sent");
        }), {
          status: 200,
          headers: { ...headers, "X-Accel-Buffering": "no" },
        });
      }
      const audio = await readBodyWithin(upstream, multimodalConfig.tts.timeoutMs);
      return new Response(audio, { status: 200, headers });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  // ── Summarize-for-speech ─────────────────────────────────────────────────
  // POST /api/multimodal/summarize-for-speech
  //   Body: { text: string, maxSentences?: number }
  //   Returns: { summary: string }
  // Condenses a long assistant reply to a spoken-friendly summary using the
  // configured LLM.  Used by the auto-speak feature in the web UI.

  app.post("/api/multimodal/summarize-for-speech", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    let body: Record<string, unknown>;
    try {
      body = await c.req.json<Record<string, unknown>>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const text = String(body["text"] ?? "").trim();
    if (!text) return c.json({ error: "text is required" }, 400);

    const multimodalConfig = currentMultimodalConfig();
    const maxSentences = typeof body["maxSentences"] === "number"
      ? Math.min(Math.max(1, Math.round(body["maxSentences"])), 5)
      : (multimodalConfig.tts.speakReplySummaryMaxSentences ?? 3);

    // A spoken summary is a few sentences the listener is waiting for: the routing tier (the fast
    // model, thinking off), a ceiling on its length, and a time limit. It ran on the main model
    // with none of the three, and the voice started only after a full main-model generation.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), SPEECH_SUMMARY_TIMEOUT_MS);
    try {
      const { resolveRoutingTierProvider } = await import("../agent/routing-tier-provider.js");
      const provider = resolveRoutingTierProvider();
      // The prompt names the reply's language; the detector is normally loaded at boot already.
      await warmTextLanguageDetector();
      const llmResponse = await provider.complete(
        [
          {
            role: "system",
            content: buildSpeechSummarySystemPrompt(maxSentences, text),
          },
          {
            role: "user",
            content: buildSpeechSummaryUserPrompt(text),
          },
        ],
        [],
        abort.signal,
        { controls: { enableThinking: false, reasoningEffort: "none" }, maxTokens: 120 * maxSentences },
      );
      const summary = (llmResponse.content ?? "").trim();
      if (!summary) return c.json({ error: "Summarisation returned empty response" }, 500);
      return c.json({ summary });
    } catch (error) {
      if (abort.signal.aborted) return c.json({ error: `Summarisation timed out after ${SPEECH_SUMMARY_TIMEOUT_MS / 1000} s` }, 504);
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
    } finally {
      clearTimeout(timer);
    }
  });

  /**
   * Warms the voice that speaks `language`: a few words are synthesised and thrown away. A speech
   * service unloads an idle model (5 minutes on the TTS-STT gateway), and the first sentence after
   * that waited for the load — 13 s for a cloned voice. Only real synthesis keeps it loaded; a health
   * check does not. The dashboard calls this when speech output is switched on, and every few minutes
   * while it stays on.
   */
  app.post("/api/multimodal/tts/warm", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const multimodalConfig = currentMultimodalConfig();
    if (!multimodalServiceConfigured(multimodalConfig.tts.baseUrl)) {
      return disabledServiceResponse("TTS is disabled: configure multimodal.tts.baseUrl to enable speech synthesis.");
    }
    let body: Record<string, unknown> = {};
    try {
      body = await c.req.json<Record<string, unknown>>();
    } catch {
      // No body: the default language.
    }
    const language = typeof body["language"] === "string" && body["language"].trim()
      ? body["language"].trim()
      : multimodalConfig.tts.defaultLanguage;
    const text = /^de|^german/i.test(language) ? "Hallo." : "Hello.";
    const startedAt = Date.now();
    try {
      const upstream = multimodalConfig.tts.api === "tts-stt-gateway"
        ? await sendHubTtsRequest({ text, language, voice: hubVoiceFor(multimodalConfig.tts.voices, language) })
        : await sendTtsRequest({
            api: multimodalConfig.tts.api,
            baseUrl: multimodalConfig.tts.baseUrl,
            apiKey: multimodalConfig.tts.apiKey,
            timeoutMs: multimodalConfig.tts.timeoutMs,
            text,
            model: multimodalConfig.tts.model,
            language,
            speaker: multimodalConfig.tts.defaultSpeaker,
            savedVoiceId: multimodalConfig.tts.defaultVoiceId,
          });
      if (!upstream.ok) {
        return c.json({ ok: false, error: await extractUpstreamError(upstream, "Speech synthesis failed") }, 502);
      }
      await readBodyWithin(upstream, multimodalConfig.tts.timeoutMs);
      return c.json({ ok: true, ms: Date.now() - startedAt });
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  // ── Direct image analysis ────────────────────────────────────────────────
  // POST /api/multimodal/analyze-image
  //   Multipart form: field "file" — any image (PNG, JPEG, WebP, GIF, BMP)
  //   Optional form field "prompt" — custom question about the image
  //   Returns: { analysis: string }
  // Encodes the image as base64 and sends it directly to the vision LLM —
  // nothing is written to disk.

  app.post("/api/multimodal/analyze-image", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const formData = await c.req.raw.formData();
    const uploadedFile = formData.get("file");
    if (!(uploadedFile instanceof File)) return c.json({ error: "file field is required" }, 400);

    const promptValue = formData.get("prompt");
    const userPrompt = typeof promptValue === "string" && promptValue.trim()
      ? promptValue.trim()
      : "Analyze this image in detail. Extract all visible text exactly as written. Identify all UI elements, data, charts, diagrams, error messages, and any other relevant content. Provide a structured Markdown description.";

    const imageBytes = new Uint8Array(await uploadedFile.arrayBuffer());
    const base64 = Buffer.from(imageBytes).toString("base64");
    const mimeType = uploadedFile.type || "image/png";
    const dataUrl = `data:${mimeType};base64,${base64}`;

    const cfg = getConfig();
    const multimodalConfig = currentMultimodalConfig();
    const visionModelRaw = multimodalConfig.files.visionModel ?? cfg.agents.defaults.model.primary;
    const visionEndpoint = resolveProviderEndpointForModel(
      visionModelRaw,
      {
        baseUrl: multimodalConfig.files.visionBaseUrl,
        apiKey: multimodalConfig.files.visionApiKey,
      },
      cfg,
    );
    const visionRefusal = modelEndpointRefusal({ purpose: "vision", providerId: visionEndpoint.providerId, model: visionModelRaw, baseUrl: visionEndpoint.baseUrl });
    if (visionRefusal) return c.json({ error: new ModelEndpointRefusedError(visionRefusal).message }, 502);
    const visionBaseUrl = visionEndpoint.baseUrl.replace(/\/$/, "");
    const visionApiKey = visionEndpoint.apiKey;

    // Use dedicated vision model if configured, otherwise fall back to default LLM
    // (qwen3.5-35b is vision-enabled so no separate model is needed)
    const modelId = visionModelRaw.replace(/^[^/]+\//, "");

    try {
      const res = await fetchWithTimeout(
        `${visionBaseUrl}/chat/completions`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${visionApiKey}` },
          body: JSON.stringify({
            model: modelId,
            messages: [{
              role: "user",
              content: [
                { type: "image_url", image_url: { url: dataUrl } },
                { type: "text", text: userPrompt },
              ],
            }],
            max_tokens: 2048,
            temperature: 0.1,
          }),
        },
        // The vision model's own time (120 s by default), as the analyze_image tool gives it
        // (tools/multimodal.ts). This route waited files.timeoutMs, the file converter's 60 s:
        // a 5 MB picture attached in the chat was cut off at a minute and the message not sent.
        multimodalConfig.files.visionTimeoutMs ?? multimodalConfig.files.timeoutMs,
      );

      if (!res.ok) {
        return c.json({ error: await extractUpstreamError(res, "Vision LLM returned an error") }, 502);
      }

      const body = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
      const analysis = body.choices?.[0]?.message?.content?.trim() ?? "";
      if (!analysis) return c.json({ error: "Vision model returned empty analysis" }, 500);

      return c.json({ analysis, model: modelId, filename: uploadedFile.name });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  // ── Image generation ─────────────────────────────────────────────────────
  // POST /api/multimodal/generate-image
  //   Body: { prompt, negativePrompt?, width?, height?, steps?, guidanceScale?, seed? }
  //   Returns: { image: "<base64-png>", width, height, seed, model, elapsed_ms }
  // Proxies to the configured image-generation service. The agent generate_image tool uses the
  // same service directly; this endpoint is for dashboard / programmatic use.

  app.post("/api/multimodal/generate-image", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const multimodalConfig = currentMultimodalConfig();

    if (!multimodalConfig.imageGeneration) {
      return c.json({ error: "Image generation is not configured. Add multimodal.imageGeneration to starlingai.json." }, 503);
    }
    if (!imageGenerationServiceConfigured(multimodalConfig.imageGeneration.baseUrl)) {
      return disabledServiceResponse("Image generation is disabled: configure multimodal.imageGeneration.baseUrl to enable it.");
    }

    let body: Record<string, unknown>;
    try {
      body = await c.req.json() as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const prompt = typeof body["prompt"] === "string" ? body["prompt"].trim() : "";
    if (!prompt) return c.json({ error: "prompt is required" }, 400);

    // Steps or a size outside what may be rendered are the caller's to fix, not the backend failing:
    // a 400, where requestImageGeneration's own refusal came back through the catch below as a 502.
    const outOfBounds = imageRequestBoundsError({
      ...(typeof body["width"] === "number" ? { width: body["width"] } : {}),
      ...(typeof body["height"] === "number" ? { height: body["height"] } : {}),
      ...(typeof body["steps"] === "number" ? { steps: body["steps"] } : {}),
    });
    if (outOfBounds) return c.json({ error: `${outOfBounds}. Nothing was rendered.` }, 400);

    const imgConfig = multimodalConfig.imageGeneration;
    try {
      // Only what the CALLER asked for. requestImageGeneration fills the rest per tier —
      // this route used to fill it itself and got it wrong: naming `image-quality` without a
      // tier sent the FAST tier's guidance (which roughly doubles that model's ~170s render)
      // against the FAST tier's 120s timeout, so every default-sized request aborted at 120s
      // while the device kept rendering an image nobody would receive.
      const result = await requestImageGeneration(imgConfig, {
        prompt,
        ...(typeof body["tier"] === "string" && body["tier"] === "quality" ? { tier: "quality" as const } : {}),
        ...(typeof body["model"] === "string" && body["model"].trim() ? { model: body["model"].trim() } : {}),
        ...(typeof body["negativePrompt"] === "string" ? { negativePrompt: body["negativePrompt"] } : {}),
        ...(typeof body["width"] === "number" ? { width: body["width"] } : {}),
        ...(typeof body["height"] === "number" ? { height: body["height"] } : {}),
        ...(typeof body["steps"] === "number" ? { steps: body["steps"] } : {}),
        ...(typeof body["guidanceScale"] === "number" ? { guidanceScale: body["guidanceScale"] } : {}),
        ...(typeof body["seed"] === "number" ? { seed: body["seed"] } : {}),
      });

      return c.json({
        image: result.imageBase64,
        contentType: result.mimeType,
        extension: result.extension,
        width: result.width,
        height: result.height,
        seed: result.seed,
        model: result.model,
        elapsed_ms: result.elapsedMs,
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  // ── Workspace file routes — extracted to ./workspace-routes.ts ──
  registerWorkspaceRoutes(app);

  // ── Memory + knowledge-graph inspector routes — extracted to ./memory-graph-routes.ts ──
  registerMemoryGraphRoutes(app);

  // ── Scheduled tasks (follow-ups, watches) — ./schedule-routes.ts ──
  registerScheduleRoutes(app);
  registerLinkedComputerRoutes(app);

  app.get("/api/triggers/cron", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    try {
      const { listCronJobs } = await import("../runtime/scheduler.js");
      const { scheduledTaskCronIds } = await import("../runtime/scheduled-task-runner.js");
      // A scheduled task's cron job carries its owner's task text and this listing has no owner
      // filter: those are listed, each to its owner, by /api/schedules.
      const own = scheduledTaskCronIds();
      const jobs = listCronJobs().filter((job) => !own.has(job.id));
      return c.json({ jobs });
    } catch (err) {
      return unexpectedErrorAnswer(c, err);
    }
  });

  app.get("/api/sessions/:sessionId/debug-markdown", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const sessionId = c.req.param("sessionId")?.trim();
    if (!sessionId) {
      return c.json({ error: "sessionId is required" }, 400);
    }
    // The export is the whole transcript: someone else's is not the caller's to download.
    if (!callerMayUseSession(await authenticatedUser(c.req.header("Authorization")), sessionId)) {
      return c.json({ error: "Session not found" }, 404);
    }

    try {
      const markdown = await buildSessionDebugMarkdownDetached(sessionId);
      const filename = `starlingai-session-${sessionId.slice(0, 8)}-debug.md`;
      return c.body(markdown, 200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": buildContentDisposition(filename, "attachment"),
      });
    } catch (error) {
      if (error instanceof SessionExportBusyError) {
        return c.json({ error: error.message }, 409);
      }
      if (error instanceof Error && error.message.includes("Session not found")) {
        return c.json({ error: error.message }, 404);
      }
      return unexpectedErrorAnswer(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/audit-markdown", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const sessionId = c.req.param("sessionId")?.trim();
    if (!sessionId) {
      return c.json({ error: "sessionId is required" }, 400);
    }
    if (!callerMayUseSession(await authenticatedUser(c.req.header("Authorization")), sessionId)) {
      return c.json({ error: "Session not found" }, 404);
    }

    try {
      const markdown = await buildSessionAuditMarkdownDetached(sessionId);
      const filename = `starlingai-session-${sessionId.slice(0, 8)}-audit.md`;
      return c.body(markdown, 200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": buildContentDisposition(filename, "attachment"),
      });
    } catch (error) {
      if (error instanceof SessionExportBusyError) {
        return c.json({ error: error.message }, 409);
      }
      if (error instanceof Error && error.message.includes("Session not found")) {
        return c.json({ error: error.message }, 404);
      }
      return unexpectedErrorAnswer(c, error);
    }
  });

  // GET /api/sessions/:sessionId/shared-facts — the swarm's shared session memory
  // (what sub-agents published via share_finding + auto-extracted findings) for a session.
  // Read-only; powers the MemoryInspector "Shared facts" view so a run's evidence is
  // inspectable (e.g. what image_sourcer shared vs. what content_writer embedded).
  app.get("/api/sessions/:sessionId/shared-facts", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const sessionId = c.req.param("sessionId")?.trim();
    if (!sessionId) return c.json({ error: "sessionId is required" }, 400);

    // The facts carry what the run found, image paths included. Ownership is checked on the id
    // whose facts are read: a sub-agent id resolves to its root session.
    const sharedSessionId = deriveSharedSessionId(sessionId);
    if (!callerMayUseSession(await authenticatedUser(c.req.header("Authorization")), sharedSessionId)) {
      return c.json({ error: "Session not found" }, 404);
    }

    try {
      const facts = await readAllFacts(sharedSessionId);
      // Curated (share_finding) facts first, then auto-extracted `auto_*` findings; each group alphabetical.
      const items = Object.entries(facts)
        .map(([key, value]) => ({ key, value, auto: key.startsWith("auto_") }))
        .sort((a, b) => (a.auto === b.auto ? a.key.localeCompare(b.key) : (a.auto ? 1 : -1)));
      return c.json({ sessionId, sharedSessionId, count: items.length, facts: items });
    } catch (error) {
      return unexpectedErrorAnswer(c, error);
    }
  });

  // POST /api/sessions/:sessionId/steer — fold a user message into a RUNNING turn
  // (mid-turn steering). Only queues when a turn is actually in flight; returns
  // steered:false otherwise so the client can fall back to sending a normal message.
  // The reply carries the message's id — the client's clientMessageId when it sent a
  // valid one — which the agent.steering_consumed event later names, and a retry
  // with the same id is queued once. With a requestId, only that chat turn takes it
  // (steerChatTurn).
  app.post("/api/sessions/:sessionId/steer", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const sessionId = c.req.param("sessionId")?.trim();
    if (!sessionId) return c.json({ error: "sessionId is required" }, 400);

    let message: string;
    let clientMessageId: string | undefined;
    let requestId: string | undefined;
    try {
      const body = await c.req.json() as { message?: unknown; clientMessageId?: unknown; requestId?: unknown };
      message = typeof body?.message === "string" ? body.message : "";
      clientMessageId = typeof body?.clientMessageId === "string" ? body.clientMessageId : undefined;
      requestId = typeof body?.requestId === "string" && body.requestId.trim() ? body.requestId : undefined;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (!message.trim()) return c.json({ error: "message is required" }, 400);

    // Steering text becomes part of someone's running turn — and now reaches every specialist
    // delegated after it as that user's own words — so it gets what any message gets: the
    // session ownership check and the input guardrail.
    const caller = await authenticatedUser(c.req.header("Authorization"));
    if (!callerMayUseSession(caller, sessionId)) {
      return c.json({ error: "Session not found" }, 404);
    }
    const inputCheck = checkInput(message);
    if (!inputCheck.allowed) {
      logAudit("guardrail_blocked", { type: "input", surface: "steer", reason: inputCheck.reason, patterns: inputCheck.detectedPatterns }, {
        sessionId,
        severity: "warn",
      });
      return c.json({ error: `I can't process that message: ${inputCheck.reason ?? "Prompt injection detected"}` }, 400);
    }

    // active says whether any turn runs at all, so the client knows whether to
    // fall back to a normal new-message send.
    const outcome = steerChatTurn(sessionId, message, clientMessageId, requestId);
    // Words the turn did not take are in nobody's way.
    if (outcome.steered) endControlUnlessOwn(callerIdentity(caller), sessionId);
    return c.json(outcome);
  });

  // Cancel an in-flight turn — gracefully by default, hard only when asked.
  //
  // Closing the SSE stream already aborts a turn, but it aborts it the hard way and only
  // from the one client holding the stream. Two primitives already existed for this and
  // neither was reachable per-session: requestStop() latches a graceful wind-down that the
  // sub-agent loop's isStopRequested poll turns into a synthesised best-available result
  // (so a half-finished build still comes back with its artifact), and the swarm's
  // requestDistributedSessionCancel() hard-aborts the turn across instances.
  //
  // Graceful is the default because on a long build the difference is a partial artifact
  // versus none. `force` is for a run that is genuinely wedged and will not reach its next
  // poll. The stop latch is cleared at the start of each orchestrator turn, so neither
  // choice carries into the next message.
  app.post("/api/sessions/:sessionId/stop", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const sessionId = c.req.param("sessionId")?.trim();
    if (!sessionId) return c.json({ error: "sessionId is required" }, 400);

    let force = false;
    try {
      const body = await c.req.json() as { force?: unknown };
      force = body?.force === true;
    } catch {
      // No body is the common case for a plain cancel — treat it as graceful, not a 400.
    }

    // A caller may not stop another user's run. An unresolvable id matters most here: the
    // `force` path cancels the turn cluster-wide, so an owner this process cannot see must not
    // read as "unowned" (see callerMayUseSession).
    const caller = await authenticatedUser(c.req.header("Authorization"));
    if (!callerMayUseSession(caller, sessionId)) return c.json({ error: "Session not found" }, 404);

    // Report whether a turn was actually running. A stop against an idle session is not an
    // error — the client may be racing the turn's own completion — but the caller needs to
    // know, so it can stop showing a "cancelling…" state that will never resolve.
    const active = turnSteeringManager.isTurnActive(sessionId);
    const actor = caller?.username ?? "user";

    if (force) {
      turnPrompts.stopSession(sessionId);
      const { requestDistributedSessionCancel } = await import("../swarm/control.js");
      const { commandId, abortedLocally } = await requestDistributedSessionCancel(sessionId, {
        reason: "user_cancel", actor,
      });
      return c.json({ stopping: active, active, mode: "force", commandId, abortedLocally });
    }

    // Attributed to the person, not to the stall detector whose default name the audit
     // record otherwise carries.
    longRunningGenerationManager.requestStop(sessionId, `user_cancel:${actor}`, actor);
    return c.json({ stopping: active, active, mode: "graceful" });
  });

  // ── Voice conversation: what was said over the assistant, and how long an exchange took ─────
  registerVoiceRoutes(app);

  // ── The avatar that an interface of one's own can show in place of the orb ─────
  registerAvatarRoutes(app);

  // ── Site credentials + guardrails config routes — extracted to ./security-config-routes.ts ──
  registerSecurityConfigRoutes(app);

  // ── Sub-agents API + personality — extracted to ./sub-agent-routes.ts ───
  registerSubAgentRoutes(app);

  // ── Dialectic user model ──────────────────────────────────────────────────
  app.get("/api/user-model", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const { loadUserModel } = await import("../user-model/service.js");
    return c.json(loadUserModel());
  });

  app.put("/api/user-model", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    try {
      const body = await c.req.json<Record<string, unknown>>();
      const toList = (v: unknown): string[] | undefined =>
        Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : undefined;
      const { updateUserModel } = await import("../user-model/service.js");
      const profile = updateUserModel({
        goals: toList(body["goals"]),
        expertise: toList(body["expertise"]),
        workingStyle: toList(body["workingStyle"]),
        communication: toList(body["communication"]),
        openQuestions: toList(body["openQuestions"]),
        append: body["append"] === true,
        reset: body["reset"] === true,
      }, "user");
      return c.json(profile);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/user-model/reset", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const { updateUserModel } = await import("../user-model/service.js");
    return c.json(updateUserModel({ reset: true }, "user"));
  });

  app.post("/api/config-assistant/proposals", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const parsed = ConfigAssistantRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid config-assistant request", details: parsed.error.flatten() }, 400);
    }

    const cfg = getConfig();
    if (!hasPromptTarget(cfg, parsed.data.targetAgent)) {
      return c.json({ error: `Agent '${parsed.data.targetAgent}' not found` }, 404);
    }
    const peerAgent = peerAgentRefusal([parsed.data.targetAgent]);
    if (peerAgent) return c.json({ error: peerAgent }, 409);

    try {
      const result = await proposeConversationConfigChange({
        request: parsed.data.request,
        mode: parsed.data.mode,
        targetAgent: parsed.data.targetAgent,
        workspacePath: cfg.workspacePath,
      });

      const proposal = createConversationConfigProposal(cfg.workspacePath, {
        status: "pending",
        mode: parsed.data.mode,
        request: parsed.data.request,
        summary: result.draft.summary,
        assistantAgent: result.assistantAgent,
        targetAgent: parsed.data.targetAgent,
        configChanges: result.draft.configChanges,
        promptChanges: result.draft.promptChanges,
        validations: result.draft.validations,
        tags: result.draft.tags,
        lesson: result.draft.lesson,
        // Whose request it is: under multi-user auth its text goes back to them and an admin only.
        account: recordAccount(),
      });

      const flowEntry = appendFlowMemoryEntry(cfg.workspacePath, {
        scope: parsed.data.mode,
        request: parsed.data.request,
        summary: proposal.summary,
        assistantAgent: proposal.assistantAgent,
        targetAgent: proposal.targetAgent,
        actions: [
          ...proposal.configChanges.map((change) => `set ${change.path}`),
          ...proposal.promptChanges.map((change) => `${change.strategy} prompt ${change.agentName}`),
        ],
        outcome: "proposed",
        lesson: proposal.lesson,
        tags: proposal.tags,
        account: proposal.account,
      });

      // Structured attribution audit trail — creation event (GAP-3)
      logAudit("config_proposal_created", {
        proposalId: proposal.id,
        proposingAgent: proposal.assistantAgent ?? null,
        targetAgent: proposal.targetAgent ?? null,
        mode: proposal.mode,
        summary: proposal.summary,
      }, { severity: "info", channel: "config-assistant" });

      return c.json({ proposal: presentProposal(proposal, () => true), flowMemoryId: flowEntry.id }, 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.post("/api/config-assistant/proposals/:id/apply", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const id = c.req.param("id");
    const cfg = getConfig();
    const proposal = getConversationConfigProposal(cfg.workspacePath, id);
    if (!proposal) return c.json({ error: "Proposal not found" }, 404);
    if (proposal.status !== "pending") {
      return c.json({ error: `Proposal is already ${proposal.status}` }, 409);
    }

    // The drafting filter's own reasons (configChangeRefusal), so Apply refuses what drafting left out
    // in the same words.
    const refusal = proposal.configChanges.map(configChangeRefusal).find(Boolean);
    if (refusal) return c.json({ error: `Cannot be applied automatically: ${refusal}` }, 400);
    const missingAgent = proposal.promptChanges.find((change) => !hasPromptTarget(cfg, change.agentName));
    if (missingAgent) {
      return c.json({ error: `Prompt target agent '${missingAgent.agentName}' not found` }, 404);
    }
    const peerAgent = peerAgentRefusal(proposalAgentNames(proposal));
    if (peerAgent) return c.json({ error: peerAgent }, 409);
    const stale = proposal.promptChanges.map((change) => stalePromptChange(cfg, change)).find(Boolean);
    if (stale) return c.json({ error: stale }, 409);

    const applyProposal = (raw: Record<string, unknown>) => {
      for (const change of proposal.configChanges) {
        applyObjectPath(raw, change.path, change.value);
      }

      if (proposal.promptChanges.length > 0) {
        for (const change of proposal.promptChanges) {
          applyPromptChange(raw, change);
        }
      }
    };
    // An endpoint path is not protected, but moving one moves the key that goes with it: a default
    // or sub-agent baseUrl, an embeddingBaseUrl, even a sub-agent's model (another provider's key
    // at its endpoint). So the proposal is judged on the config it would leave IN EFFECT
    // (previewConfigUpdate: a shard's value survives an unset, an env-pinned model outranks the
    // proposal's), by the same rule as the settings pages — with nothing typed in, since a
    // proposal carries no key. Against the config as it loads from disk, not the loaded one, as
    // the model-endpoints save is (r3 A-security #1).
    let before: Config;
    let proposed: Config;
    try {
      before = previewConfigUpdate(() => {});
      proposed = previewConfigUpdate(applyProposal);
    } catch (error) {
      return c.json({ error: `The proposal does not leave a valid config: ${error instanceof Error ? error.message : String(error)}` }, 400);
    }
    const moved = refuseMovedSecrets(agentModelSecretDestinations(secretEndpointContext(before)), {}, before, proposed);
    if (!moved.ok) {
      return c.json({
        error: `The proposal would send the key at ${moved.field} to an endpoint it does not go to today. Change endpoints and keys in Settings (Model Routing, or the agent's model) instead.`,
        details: { field: moved.field },
      }, 400);
    }

    try {
      updateConfig(applyProposal);

      const updated = updateConversationConfigProposal(cfg.workspacePath, id, (current) => ({
        ...current,
        status: "applied",
        appliedAt: new Date().toISOString(),
      }));

      // Structured attribution audit trail for self-improvement traceability (GAP-3)
      logAudit("self_improvement_applied", {
        proposalId: id,
        proposingAgent: proposal.assistantAgent ?? null,
        targetAgent: proposal.targetAgent ?? null,
        mode: proposal.mode,
        configChanges: proposal.configChanges.map((change) => ({ path: change.path, newValue: change.value })),
        promptChanges: proposal.promptChanges.map((change) => ({
          agentName: change.agentName === MAIN_ASSISTANT_PROMPT_TARGET ? "main_assistant" : change.agentName,
          strategy: change.strategy,
        })),
        summary: proposal.summary,
      }, { severity: "info", channel: "config-assistant" });

      logAudit("config_proposal_applied", {
        proposalId: id,
        proposingAgent: proposal.assistantAgent ?? null,
        targetAgent: proposal.targetAgent ?? null,
      }, { severity: "info", channel: "config-assistant" });

      appendFlowMemoryEntry(cfg.workspacePath, {
        scope: proposal.mode,
        request: proposal.request,
        summary: proposal.summary,
        assistantAgent: proposal.assistantAgent,
        targetAgent: proposal.targetAgent,
        actions: [
          ...proposal.configChanges.map((change) => `set ${change.path}`),
          ...proposal.promptChanges.map((change) => `${change.strategy} prompt ${change.agentName === MAIN_ASSISTANT_PROMPT_TARGET ? "main assistant" : change.agentName}`),
        ],
        outcome: "applied",
        lesson: proposal.lesson,
        tags: proposal.tags,
        // The request is still its author's, whoever applies it.
        account: proposal.account,
      });

      // Any operator may apply any proposal; it goes back whole to its author and an admin only.
      const mayRead = await requestTextReader(c.req.header("Authorization"));
      return c.json({ proposal: presentProposal(updated ?? proposal, mayRead) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.post("/api/config-assistant/proposals/:id/feedback", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const id = c.req.param("id");
    const cfg = getConfig();
    const proposal = getConversationConfigProposal(cfg.workspacePath, id);
    if (!proposal) return c.json({ error: "Proposal not found" }, 404);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const parsed = ConfigAssistantFeedbackSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid feedback payload", details: parsed.error.flatten() }, 400);
    }

    const withFeedback = appendConversationConfigProposalFeedback(cfg.workspacePath, id, {
      outcome: parsed.data.outcome,
      lesson: parsed.data.lesson,
      notes: parsed.data.notes,
    });
    const updated = parsed.data.outcome === "rejected"
      ? updateConversationConfigProposal(cfg.workspacePath, id, (current) => ({
          ...current,
          status: "rejected",
        }))
      : withFeedback;

    appendFlowMemoryEntry(cfg.workspacePath, {
      scope: proposal.mode,
      request: proposal.request,
      summary: proposal.summary,
      assistantAgent: proposal.assistantAgent,
      targetAgent: proposal.targetAgent,
      actions: [
        ...proposal.configChanges.map((change) => `set ${change.path}`),
        ...proposal.promptChanges.map((change) => `${change.strategy} prompt ${change.agentName}`),
      ],
      outcome: parsed.data.outcome,
      lesson: parsed.data.lesson ?? proposal.lesson,
      tags: proposal.tags,
      // The request is still its author's, whoever gives the feedback.
      account: proposal.account,
    });

    // The proposal goes back whole to its author and an admin only.
    const mayRead = await requestTextReader(c.req.header("Authorization"));
    return c.json({ proposal: presentProposal(updated ?? proposal, mayRead) });
  });

  // ── AG-UI streaming chat (SSE) ────────────────────────────────────────────
  // POST /api/chat/stream  →  Server-Sent Events following the AG-UI protocol
  // Frontend can use @ag-ui/client HttpAgent or plain EventSource / fetch + ReadableStream.

  // ── A2A sub-agent endpoints ───────────────────────────────────────────────
  // POST /a2a/agents/:name  →  JSON-RPC 2.0 task delegation to a named sub-agent
  // Exposes each configured subAgent as an A2A-compatible HTTP endpoint.

  // ── HTTP server handles AG-UI + A2A directly (bypasses Hono for streaming) ─
  // Both endpoints are wired in the httpServer.on("request") handler below.

  // ── Scenes API ────────────────────────────────────────────────────────────
  // GET    /api/scenes           — list all scenes (config + store, auth required)
  // POST   /api/scenes/:name     — create or update a scene in the store
  // DELETE /api/scenes/:name     — delete a scene from the store (config scenes are read-only)
  // POST   /api/scenes/:name/run — trigger a scene; auth via Bearer token OR
  //                                ?key=<webhookKey> / X-Scene-Key header
  //
  // The lists are open to every signed-in account, and a webhook key alone runs its scene or job
  // without a token: it goes out masked (config-secrets.ts maskCredentialValues), and a mask sent
  // back on a save stands for the key stored for that scene or job, as the settings do.

  app.get("/api/scenes", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    return c.json(listAllScenes().map((scene) => maskCredentialValues(scene, ["scenes", scene.name])));
  });

  app.post("/api/scenes/:name", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const name = c.req.param("name");
    const existing = getScene(name);
    if (existing?.source === "config") {
      return c.json({ error: "Scenes declared in starlingai.json are read-only in the dashboard" }, 403);
    }

    let body: Record<string, unknown>;
    try { body = await c.req.json<Record<string, unknown>>(); } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    // The list served the key masked: a mask stands for the key stored for this scene, or for none.
    try {
      body = resolveCredentialPlaceholders(body, existing, ["scenes", name]) as Record<string, unknown>;
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    const description = String(body["description"] ?? "").trim();
    const task = String(body["task"] ?? "").trim();
    if (!description || !task) return c.json({ error: "description and task are required" }, 400);
    if (task.length > 32_768) return c.json({ error: "task exceeds maximum length of 32 768 characters" }, 400);

    // Optional structured extras — persisted with full fidelity (no longer dropped).
    const asStringArray = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : undefined;

    try {
      saveScene(name, {
        description,
        task,
        webhookKey: body["webhookKey"] ? String(body["webhookKey"]) : undefined,
        allowedAgents: asStringArray(body["allowedAgents"]),
        humanInLoopSteps: asStringArray(body["humanInLoopSteps"]),
        approvalChannel: body["approvalChannel"] ? String(body["approvalChannel"]) : undefined,
        approvalTimeoutMs: typeof body["approvalTimeoutMs"] === "number" ? body["approvalTimeoutMs"] : undefined,
        expectArtifact: typeof body["expectArtifact"] === "boolean" ? body["expectArtifact"] : undefined,
        params: body["params"] && typeof body["params"] === "object" ? body["params"] as Record<string, { description?: string; default?: string }> : undefined,
        triggers: body["triggers"] && typeof body["triggers"] === "object" ? body["triggers"] as never : undefined,
      });
      return c.json({ ok: true, name });
    } catch (err) {
      return c.json({ error: String(err) }, 400);
    }
  });

  app.delete("/api/scenes/:name", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const name = c.req.param("name");
    const existing = getScene(name);
    if (!existing) return c.json({ error: `Scene not found: ${name}` }, 404);
    if (existing.source === "config") return c.json({ error: "Config-file scenes cannot be deleted via the API — edit starlingai.json instead" }, 403);
    deleteScene(name);
    return c.json({ ok: true });
  });

  app.post("/api/scenes/:name/run", async (c) => {
    const sceneName = c.req.param("name");

    // Auth: Bearer token OR this scene's webhook key, decided before the scene is looked up: a
    // caller with neither gets the same 401 for a scene that exists and one that does not, in the
    // same time (webhookKeyAdmits never looks the name up), so the names cannot be listed by
    // trying them.
    const bearerToken = extractBearerToken(c.req.header("Authorization"));
    const keyParam = c.req.query("key") ?? c.req.header("X-Scene-Key") ?? "";

    const authed = (bearerToken && await verifyToken(bearerToken)) || webhookKeyAdmits("scene", sceneName, keyParam);

    if (!authed) return c.json({ error: "Unauthorized" }, 401);
    const scene = getScene(sceneName);
    if (!scene) return c.json({ error: `Scene not found: ${sceneName}` }, 404);

    // Run identity: an authenticated operator's dropdown run executes under THEIR
    // username, so per-user RBAC-scoped resources (site credentials with
    // allowedUsers, mail accounts) resolve exactly as if they ran the scene from
    // chat. Webhook-key triggers have no user → fall back to the scene identity
    // (which only resolves credentials that aren't user-scoped).
    const triggeredBy = bearerToken ? await authenticatedUser(c.req.header("Authorization")) : null;
    // Whole: the caller's account (or bootstrap kind) runs with its name, else the scene's principal.
    const runIdentity = callerIdentity(triggeredBy) ?? principalIdentity(`scene:${sceneName}`, "synthetic");

    // Read optional params from request body to apply template substitution
    let bodyParams: Record<string, string> = {};
    try {
      const body = await c.req.json<Record<string, unknown>>();
      if (body && typeof body["params"] === "object" && body["params"] !== null) {
        bodyParams = Object.fromEntries(
          Object.entries(body["params"] as Record<string, unknown>).map(([k, v]) => [k, String(v)])
        );
      }
    } catch { /* body is optional */ }

    // The caller's values are untrusted, though the scene's task they are templated into is not.
    const sceneParamScreen = screenWorkflowParams(bodyParams, {
      source: "rest",
      workflow: sceneName,
      taskParams: templateParamNames(scene.task),
      userId: runIdentity.userId,
    });
    if (!sceneParamScreen.ok) {
      return c.json({ error: workflowParamRefusalMessage(sceneName, sceneParamScreen), param: sceneParamScreen.param }, 400);
    }

    // Merge scene defaults with request params
    const mergedParams: Record<string, string> = {};
    for (const [key, def] of Object.entries(scene.params ?? {})) {
      if (def.default !== undefined) mergedParams[key] = def.default;
    }
    Object.assign(mergedParams, bodyParams);

    const task = mergedParams && Object.keys(mergedParams).length > 0
      ? applyTemplate(scene.task, mergedParams)
      : scene.task;

    const job = await createJob({
      sceneName,
      definitionType: "scene",
      ...runIdentity,
      // A signed-in caller's role, which the worker resolves again when the run starts; a
      // webhook-key run has none and runs with no role, as before.
      ...(triggeredBy ? { requestedByRole: triggeredBy.role } : {}),
      task,
      allowedAgents: scene.allowedAgents,
      humanInLoopSteps: scene.humanInLoopSteps,
      approvalChannel: scene.approvalChannel,
      approvalTimeoutMs: scene.approvalTimeoutMs,
      params: mergedParams,
      turnTimeoutMs,
    });
    log.info({ sceneName, sessionId: job.sessionId, jobId: job.id }, "Scene job queued");

    return c.json({ ok: true, sceneName, jobId: job.id, sessionId: job.sessionId, status: job.status });
  });

  app.get("/api/jobs", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    return c.json(listJobDefinitions().map((job) => maskCredentialValues(job, ["jobs", job.name])));
  });

  app.post("/api/jobs/:name", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const name = c.req.param("name");
    const existing = getJobDefinition(name);
    if (existing?.source === "config") {
      return c.json({ error: "Jobs declared in starlingai.json are read-only in the dashboard" }, 403);
    }

    let body: Record<string, unknown>;
    try { body = await c.req.json<Record<string, unknown>>(); } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    try {
      // The list served each trigger's key masked: a mask names its key by a code, and one that names
      // no stored key is refused (resolveCredentialPlaceholders).
      const input = JobConfigSchema.parse(resolveCredentialPlaceholders(body, existing, ["jobs", name]));
      saveJobDefinition(name, input);
      syncConfiguredJobTriggers(turnTimeoutMs);
      return c.json({ ok: true, name });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete("/api/jobs/:name", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const name = c.req.param("name");
    const existing = getJobDefinition(name);
    if (!existing) return c.json({ error: `Job not found: ${name}` }, 404);
    if (existing.source === "config") return c.json({ error: "Config-file jobs cannot be deleted via the API — edit starlingai.json instead" }, 403);
    deleteJobDefinition(name);
    syncConfiguredJobTriggers(turnTimeoutMs);
    return c.json({ ok: true });
  });

  app.post("/api/jobs/:name/run", async (c) => {
    const jobName = c.req.param("name");

    // As on the scene run route: the caller is checked before the job is looked up, so a caller
    // with no token and no valid key gets the same 401, in the same time, for every name.
    const bearerToken = extractBearerToken(c.req.header("Authorization"));
    const keyParam = c.req.query("key") ?? c.req.header("X-Job-Key") ?? "";
    const authed = (bearerToken && await verifyToken(bearerToken)) || webhookKeyAdmits("job", jobName, keyParam);
    if (!authed) return c.json({ error: "Unauthorized" }, 401);
    const definition = getJobDefinition(jobName);
    if (!definition) return c.json({ error: `Job not found: ${jobName}` }, 404);

    // Run identity: authenticated operator → their username (per-user RBAC
    // resolves their credentials); webhook key → synthetic job identity.
    const triggeredBy = bearerToken ? await authenticatedUser(c.req.header("Authorization")) : null;
    const runIdentity = callerIdentity(triggeredBy) ?? principalIdentity(`job:${jobName}`, "synthetic");

    let bodyParams: Record<string, string> = {};
    try {
      const body = await c.req.json<Record<string, unknown>>();
      if (body && typeof body["params"] === "object" && body["params"] !== null) {
        bodyParams = Object.fromEntries(
          Object.entries(body["params"] as Record<string, unknown>).map(([key, value]) => [key, String(value)])
        );
      }
    } catch { /* body is optional */ }

    // The caller's values are untrusted, though the scene tasks they are templated into are not.
    const jobParamScreen = screenWorkflowParams(bodyParams, {
      source: "rest",
      workflow: jobName,
      taskParams: jobTaskParams(definition),
      userId: runIdentity.userId,
    });
    if (!jobParamScreen.ok) {
      return c.json({ error: workflowParamRefusalMessage(jobName, jobParamScreen), param: jobParamScreen.param }, 400);
    }

    let steps;
    try {
      steps = resolveJobSteps(definition, bodyParams);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    const queued = await createJob({
      sceneName: jobName,
      definitionType: "job",
      ...runIdentity,
      // As for a scene run: the signed-in caller's role, resolved again when the run starts.
      ...(triggeredBy ? { requestedByRole: triggeredBy.role } : {}),
      steps,
      turnTimeoutMs,
    });
    log.info({ jobName, sessionId: queued.sessionId, jobId: queued.id }, "Job workflow queued");

    return c.json({ ok: true, sceneName: jobName, definitionType: "job", jobId: queued.id, sessionId: queued.sessionId, status: queued.status });
  });

  // ── Routed approvals (approval/routed.ts) ────────────────────────────────
  // A call of a tool whose approval policy names its approvers waits as a "routed" approval. It has
  // no secret, and only a signed-in caller the policy admits decides it, so these two take a routed
  // id ahead of the callback endpoints below, which serve the approval channels; any other id falls
  // through to them. The link carries no caller: it is answered as an unknown id is.
  app.get("/api/approval/:approvalId", async (c, next) => {
    if (getPendingApproval(c.req.param("approvalId"))?.kind !== "routed") return next();
    return c.html("<html><body><h2>Approval request not found or already resolved.</h2></body></html>", 404);
  });

  // Decided with an approver's session only, and with a second person required not by the
  // requester. No secret is accepted, and a caller with no valid session is answered as an unknown
  // id is. Who decided is recorded with the decision.
  app.post("/api/approval/:approvalId", async (c, next) => {
    const id = c.req.param("approvalId");
    if (getPendingApproval(id)?.kind !== "routed") return next();
    const user = await authenticatedUser(c.req.header("Authorization"));
    if (!user) return c.json({ error: "Approval request not found or already resolved" }, 404);
    let body: Record<string, unknown>;
    try { body = await c.req.json<Record<string, unknown>>(); } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const approved = Boolean(body["approved"]);
    const identity = callerIdentity(user);
    const decision = decideRoutedApproval(id, approved, { ...(identity ? { identity } : {}), role: user.role });
    if (decision.outcome === "refused") {
      logAudit("rbac_denied", {
        username: user.username,
        role: user.role,
        method: "POST",
        path: c.req.path,
        reason: decision.reason === "requester" ? "distinct_approver_required" : "not_an_approver",
      }, { userId: user.username, severity: "warn" });
      return decision.reason === "requester"
        ? c.json({ error: "A second person must approve this request" }, 403)
        : c.json({ error: `Requires role: ${decision.approverRoles.join(" | ")}` }, 403);
    }
    // Another approver may have decided it while this caller was being resolved.
    if (decision.outcome === "not_found") return c.json({ error: "Approval request not found or already resolved" }, 404);
    return c.json({ ok: true, approved });
  });

  // ── Approval callback endpoints ──────────────────────────────────────────
  // GET  /api/approval/:id?approved=true|false&secret=X
  //        — the link in a Slack / WhatsApp / email message. Returns an HTML page
  //          with Approve and Deny buttons; the GET itself changes nothing.
  // POST /api/approval/:id
  //        — the page's buttons (form: approved=true|false&secret=X), and
  //          programmatic callbacks (n8n / outbound_webhook receivers), JSON
  //          whatever their Content-Type:
  //          Body: { approved: boolean, secret: string }
  //          OR   Authorization: Bearer <secret>  +  body: { approved: boolean }

  // Dashboard surface: list every pending approval so an authenticated operator
  // can respond from the UI (not just via the Slack/webhook callback links).
  // Covers detached scene/job runs triggered from the dropdown.
  // Each caller sees what they may decide: a routed approval (a tool call whose approval policy
  // names who may grant it) if its policy admits their role and they are not a requester who needs a
  // second person; a channel approval at operator rank. A viewer sees none.
  app.get("/api/approvals/pending", async (c) => {
    const user = await authenticatedUser(c.req.header("Authorization"));
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const identity = callerIdentity(user);
    return c.json(listPendingApprovals({
      ...(identity ? { identity } : {}),
      role: user.role,
      operatorRank: userHasRole(user, "operator"),
    }));
  });

  // Constant-time approval-secret comparison (secretMatches).
  const approvalSecretMatches = (expected: string, provided: string): boolean =>
    expected.length > 0 && secretMatches(expected, provided);

  // The per-approval secret is the only credential a callback link carries, so a wrong or missing
  // one is answered as an unknown id is: the id alone tells nothing about whether a request is
  // pending. The log keeps the distinction for the operator debugging a channel's secret.
  const APPROVAL_NOT_FOUND = "Approval request not found or already resolved";
  const APPROVAL_NOT_FOUND_PAGE = `<html><body><h2>${APPROVAL_NOT_FOUND}.</h2></body></html>`;
  const logRefusedApprovalSecret = (approvalId: string) =>
    log.warn({ approvalId }, "Approval callback refused: the secret does not match the pending request");

  app.get("/api/approval/:approvalId", async (c) => {
    const id = c.req.param("approvalId");
    const approved = c.req.query("approved") === "true";
    const secret = c.req.query("secret") ?? "";

    // Verify secret if one was set (slack/outbound_webhook channels always set one)
    const pending = getPendingApproval(id);
    if (!pending || (pending.secret && !approvalSecretMatches(pending.secret, secret))) {
      if (pending) logRefusedApprovalSecret(id);
      return c.html(APPROVAL_NOT_FOUND_PAGE, 404);
    }

    // The GET only shows the request. Link previewers, mail scanners and chat unfurlers fetch a
    // link with nobody behind it, and a GET that resolved the request approved or denied it by
    // itself. The person decides with a button, which posts the secret back to this path.
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    return c.html(approvalConfirmationPage({
      approvalId: id,
      toolName: pending.toolName,
      sceneName: pending.sceneName,
      secret,
      suggested: approved,
    }));
  });

  app.post("/api/approval/:approvalId", async (c) => {
    const id = c.req.param("approvalId");
    // The confirmation page (GET above) posts a form, and gets a page back whatever the outcome;
    // channel receivers and the dashboard send JSON and get JSON. Which one it is comes from the
    // body, not from the Content-Type alone (readApprovalCallbackBody). A body that decides nothing
    // gets 400 and the request stays pending.
    const body = readApprovalCallbackBody(await c.req.text(), c.req.header("Content-Type"));
    if (body.kind === "invalid-form") return c.html(approvalNoDecisionPage(), 400);
    if (body.kind === "invalid-json") return c.json({ error: "Invalid JSON body" }, 400);
    const fromForm = body.kind === "form";
    const notFound = () => (fromForm ? c.html(APPROVAL_NOT_FOUND_PAGE, 404) : c.json({ error: APPROVAL_NOT_FOUND }, 404));

    const { approved, secret: bodySecret } = body;
    const bearer = extractBearerToken(c.req.header("Authorization")) ?? "";

    // Two ways to authorize: the channel secret (Slack/webhook callbacks), OR a
    // valid operator JWT (the dashboard — so detached scene/job runs can be
    // approved from the UI without knowing the per-approval secret). A caller
    // with neither gets the answer an unknown id gets, pending or not.
    const operatorAuthed = bearer && await verifyToken(bearer);
    const pending = getPendingApproval(id);
    if (!pending) return notFound();
    if (!operatorAuthed && pending.secret && !approvalSecretMatches(pending.secret, bodySecret || bearer)) {
      logRefusedApprovalSecret(id);
      return notFound();
    }

    resolveApproval(id, approved);
    if (fromForm) {
      c.header("Cache-Control", "no-store");
      return c.html(approvalResultPage(pending.toolName, approved));
    }
    return c.json({ ok: true, approved });
  });

  // GET /api/scenes/jobs — list recent async scene execution jobs
  app.get("/api/scenes/jobs", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const limitParam = c.req.query("limit");
    const statusParam = c.req.query("status");
    const limit = limitParam ? Number.parseInt(limitParam, 10) : undefined;
    const allowedStatuses = new Set(["queued", "running", "cancelling", "cancelled", "completed", "failed"]);
    const status = statusParam && allowedStatuses.has(statusParam) ? statusParam as "queued" | "running" | "cancelling" | "cancelled" | "completed" | "failed" : undefined;

    // Under multi-user auth a non-admin lists the runs made as themselves (scene-job-access.ts),
    // chosen in the store before the limit.
    const viewer = await sceneJobViewer(c.req.header("Authorization"));
    if (!viewer.all && !viewer.identity) return c.json({ jobs: [] });
    const jobs = await listJobs({ limit, status, ...(viewer.all ? {} : { owner: viewer.identity }) });
    return c.json({
      jobs: jobs.map((job) => presentSceneJob(job, viewer)),
    });
  });

  // GET /api/scenes/jobs/:jobId — poll async scene execution status
  app.get("/api/scenes/jobs/:jobId", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const jobId = c.req.param("jobId");
    const job = await getExecutionJob(jobId);
    // Another account's run reads as missing: its id says nothing about whether it exists.
    const viewer = await sceneJobViewer(c.req.header("Authorization"));
    if (!job || !canSeeSceneJob(viewer, job)) return c.json({ error: `Job not found: ${jobId}` }, 404);
    return c.json(presentSceneJob(job, viewer));
  });

  app.post("/api/scenes/jobs/:jobId/cancel", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const jobId = c.req.param("jobId");
    // Only a run the caller may see can be cancelled; checked before cancelJob changes anything.
    const viewer = await sceneJobViewer(c.req.header("Authorization"));
    const current = await getExecutionJob(jobId);
    if (!current || !canSeeSceneJob(viewer, current)) return c.json({ error: `Job not found: ${jobId}` }, 404);
    const job = await cancelJob(jobId);
    if (!job) return c.json({ error: `Job not found: ${jobId}` }, 404);
    return c.json({ ok: true, job: presentSceneJob(job, viewer) });
  });

  // DELETE /api/scenes/jobs/:jobId — remove a finished scene-job execution row
  // from the store (operator cleanup of completed/failed/cancelled runs). The
  // store rejects deletion of active jobs (queued/running/cancelling) — cancel
  // them first; the session transcript itself is unaffected.
  app.delete("/api/scenes/jobs/:jobId", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const jobId = c.req.param("jobId");
    const existing = await getExecutionJob(jobId);
    const viewer = await sceneJobViewer(c.req.header("Authorization"));
    if (!existing || !canSeeSceneJob(viewer, existing)) return c.json({ error: `Job not found: ${jobId}` }, 404);
    if (existing.status === "queued" || existing.status === "running" || existing.status === "cancelling") {
      return c.json({ error: `Cannot delete an active job (status=${existing.status}). Cancel it first.` }, 409);
    }
    const deleted = await deleteSceneJob(jobId);
    if (!deleted) return c.json({ error: `Job could not be deleted (it may have transitioned back to active or already been removed).` }, 409);
    return c.json({ ok: true, deletedJobId: jobId });
  });

  // ── Channel webhook endpoints (no auth — use their own verification) ────────
  // Slack Events API
  app.post("/channels/slack/events", (c) => handleSlackEvent(c));

  // WhatsApp Meta Cloud API
  app.get("/channels/whatsapp/webhook", (c) => handleWhatsappVerify(c));
  app.post("/channels/whatsapp/webhook", (c) => handleWhatsappEvent(c));

  // ── Channel management API ────────────────────────────────────────────────
  // GET  /api/channels                — list all channels with status
  // GET  /api/channels/dead-letters   — dead-letter queue entry count
  // GET  /api/channels/:type          — get config for a channel type (tokens redacted)
  // PUT  /api/channels/:type          — save/update a channel config
  // DELETE /api/channels/:type        — remove a stored channel config

  app.get("/api/channels/dead-letters", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    // Under multi-user auth the count for operators and above, the entries for admins
    // (deadLetterAccess); any caller that signed in read both. With auth off, both, as before.
    const access = await deadLetterAccess(c.req.header("Authorization"));
    if (access === "none") return c.json({ error: "Operator role required" }, 403);
    try {
      return c.json({
        count: getDeadLetterCount(),
        entries: access === "entries" ? readDeadLetters({ limit: 50 }) : [],
      });
    } catch {
      return c.json({ count: 0, entries: [] });
    }
  });

  // ── Swarm status (concurrency + bus health) ──────────────────────────────
  app.get("/api/swarm/status", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const caller = await authenticatedUser(c.req.header("Authorization"));
    // An ephemeral agent's name is the model's word for its work: "ephemeral" where no session says
    // whose that is, and for whoever may not open the one it works for (GET /api/cost/summary).
    const everyName = callerMayNameEphemeralAgents(caller);
    const shownName = (agentName: string): string => (everyName ? agentName : agentNameOutsideItsWork(agentName));
    const concurrency = getConcurrencySnapshot().map((entry) => ({ ...entry, agentName: shownName(entry.agentName) }));
    const globalConcurrency = getGlobalConcurrencySnapshot();
    const busConnected = isSwarmBusConnected();
    // The agents and their load are the swarm's, for everyone. The session an agent works for, with its
    // task, and the sessions with messages waiting are named to whoever may open them (found in review,
    // 2026-12-22: every account's went to any caller that signed in).
    const agents = getAgentCapabilitySnapshot();
    const backlog = await getAgentMessageBacklog();
    const mayOpen = (sessionId: string): boolean => callerMayUseSession(caller, owningChatSessionId(sessionId));
    const capabilities = agents.map(({ sessionId, activeTaskId, ...agent }) => {
      if (sessionId === undefined) return { ...agent, agentName: shownName(agent.agentName), activeTaskId };
      return mayOpen(sessionId) ? { ...agent, sessionId, activeTaskId } : { ...agent, agentName: agentNameOutsideItsWork(agent.agentName) };
    });
    const directMessages = backlog.filter((entry) => mayOpen(entry.sessionId));
    const bottlenecks = concurrency
      .filter(s => s.oldestQueuedMs > 0 || s.utilization >= 0.9)
      .sort((left, right) => right.oldestQueuedMs - left.oldestQueuedMs || right.utilization - left.utilization);

    return c.json({
      bus: { connected: busConnected, mode: busConnected ? "redis" : "in-process" },
      bidderWorker: getBidderWorkerStatus(),
      sceneWorker: getSceneJobWorkerStatus(),
      capabilities,
      directMessages,
      concurrency,
      globalConcurrency,
      bottlenecks,
      summary: {
        activeAgents: concurrency.filter(s => s.active > 0).length,
        announcedAgents: capabilities.length,
        busyAgents: capabilities.filter((entry) => entry.availability === "busy" && !entry.stale).length,
        staleAnnouncements: capabilities.filter((entry) => entry.stale).length,
        pendingDirectMessages: directMessages.reduce((sum, entry) => sum + entry.pending, 0),
        queuedTasks: concurrency.reduce((sum, s) => sum + s.queued, 0),
        bottleneckCount: bottlenecks.length,
        peakQueuedWaitMs: concurrency.reduce((max, s) => Math.max(max, s.oldestQueuedMs), 0),
      },
    });
  });

  // The capability gaps a caller may read. A gap's text is the task some account's turn could not
  // route, and both routes below handed every gap to any valid token, a viewer's too. With one
  // operator every gap; under multi-user auth an admin every gap, anyone else the gaps their own
  // work recorded (agent/self-improve.ts capabilityGapReader).
  const readableCapabilityGaps = async (authHeader: string | undefined) =>
    listCapabilityGaps(capabilityGapReader({ admin: userHasRole(await authenticatedUser(authHeader), "admin") }));

  // ── Swarm health dashboard — aggregated operator view ────────────────────
  app.get("/api/swarm/health", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    // Every token reads this route. An alert about a session's work names the session and says what
    // happened there: it is shown to whoever may open its chat (found in review, 2026-12-22: every
    // account's went to any caller that signed in). One about work whose account it cannot name (a
    // channel's sender, a computer session) is an admin's.
    const caller = await authenticatedUser(c.req.header("Authorization"));
    const shown = getWardenAlerts().filter(({ sessionId, adminOnly }) => (
      adminOnly ? callerHasRank(caller, "admin") : sessionId === undefined || callerMayUseSession(caller, owningChatSessionId(sessionId))
    ));
    return c.json({
      wardenAlerts: shown.map((entry) => entry.alert),
      capabilityGaps: await readableCapabilityGaps(c.req.header("Authorization")),
      promotionCandidates: listPromotionCandidates(),
      dynamicToolStats: getDynamicToolStats(),
    });
  });

  // ── Dynamic tool promotion queue ─────────────────────────────────────────
  app.get("/api/tools/dynamic", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    // A definition carries the tool's source, its test runs and who approved it: an admin reads it
    // whole, everyone else what the tool is called and does.
    const caller = await authenticatedUser(c.req.header("Authorization"));
    const tools = getLoadedDynamicTools();
    return c.json({
      tools: callerHasRank(caller, "admin") ? tools : tools.map(({ name, description }) => ({ name, description })),
      stats: getDynamicToolStats(),
    });
  });

  app.get("/api/tools/dynamic/promotion", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    return c.json({ candidates: listPromotionCandidates() });
  });

  app.post("/api/tools/dynamic/:name/promote", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const name = c.req.param("name");
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const reviewedBy = typeof body["reviewedBy"] === "string" ? body["reviewedBy"] : "operator";

    const ok = approvePromotion(name, reviewedBy);
    if (!ok) return c.json({ error: "Tool not found or not in pending promotion state" }, 404);

    logAudit("tool_promoted", { toolName: name, reviewedBy }, { severity: "info", channel: "self-improvement" });
    return c.json({ success: true, toolName: name, reviewedBy });
  });

  app.post("/api/tools/dynamic/:name/reject-promotion", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const name = c.req.param("name");
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const reviewedBy = typeof body["reviewedBy"] === "string" ? body["reviewedBy"] : "operator";

    const ok = rejectPromotion(name, reviewedBy);
    if (!ok) return c.json({ error: "Tool not found or not in pending promotion state" }, 404);

    logAudit("tool_promotion_rejected", { toolName: name, reviewedBy }, { severity: "info", channel: "self-improvement" });
    return c.json({ success: true, toolName: name, reviewedBy });
  });

  // ── Capability gaps ───────────────────────────────────────────────────────
  app.get("/api/capability-gaps", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const status = c.req.query("status");
    let gaps = await readableCapabilityGaps(c.req.header("Authorization"));
    if (status) gaps = gaps.filter(g => g.status === status);
    return c.json({ gaps });
  });

  // ── Long-running task checkpoint routes — extracted to ./checkpoint-routes.ts ──
  registerCheckpointRoutes(app);

  // ── Channel config routes — extracted to ./channels-routes.ts ──
  registerChannelRoutes(app);

  // ── Computer + browser session dashboard routes — extracted to ./session-dashboard-routes.ts ──
  registerSessionDashboardRoutes(app);
  // Mission flight recorder + controls (UX-501/502) — reads for any authed user, cancel operator-gated.
  registerMissionRoutes(app);

  // ── Long-running-generation routes — extracted to ./long-running-routes.ts ──
  // Surface paused sub-agent runs to the dashboard and accept the decision on one.
  registerLongRunningRoutes(app);

  // ── REST chat endpoint ───────────────────────────────────────────────────
  // Never implemented: a turn is inherently streaming (tool calls, delegation,
  // progress), so there is no useful synchronous response shape. Kept as an
  // explicit, authenticated 501 rather than a 404 so integrators hitting the
  // obvious path get pointed at the two real entry points instead of guessing.
  // The request body is deliberately not parsed — nothing here consumes it.
  app.post("/api/chat", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return c.json({ error: "Synchronous REST chat is not implemented. Use POST /api/chat/stream (AG-UI SSE) or the WebSocket RPC channel." }, 501);
  });

  // ── HTTP server with WS upgrade ──────────────────────────────────────────
  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // ── A target read differently than it was sent ───────────────────────────
    // Every handler below, Hono included, routes on this URL. A path outside /api's routes whose
    // reading differs from the path as sent (a backslash, "//" at the start, a dot segment) is
    // refused before any of them, as is a target that does not read as a URL at all
    // (gateway/request-target.ts).
    const requestUrl = routableRequestUrl(req.url);
    if (!requestUrl) {
      refuseRequestTarget(req, res);
      return;
    }

    // ── A method no Request can carry ────────────────────────────────────────
    // Hono takes a request as a Request, which the Fetch standard does not build for TRACE or
    // TRACK: the bridge below threw, and the client went unanswered. Refused here, before every
    // handler, wherever its path lies. CONNECT goes to the "connect" listener below instead
    // (gateway/request-method.ts).
    if (isForbiddenMethod(req.method)) {
      refuseForbiddenMethod(req, res);
      return;
    }
    const pathname = requestUrl.pathname;

    // ── Federation streaming delegate ────────────────────────────────────────
    // Auth handled inside the helper (HMAC bearer, NOT user JWT).  Returns
    // true when matched + handled so we short-circuit before hitting Hono.
    if (await handleFederationDelegateStream(req, res)) {
      return;
    }

    // ── Route policies for the surfaces answered below, before Hono ─────────
    // The /api/* policy gate is Hono middleware and never sees them; this
    // applies the same policies (gateway/raw-policy-gate.ts). Unpoliced
    // requests go on unchanged.
    if (await gateRawHttp(req, res, pathname)) {
      return;
    }

    // ── Outbound MCP server (HTTP/SSE) ───────────────────────────────────────
    // Mounted at /mcp.  Handler enforces auth + transport dispatch; returns
    // true when the request belongs to MCP so we never hit Hono with it.
    if (await handleMcpHttpRequest(req, res)) {
      return;
    }

    // ── Public A2A protocol — agent card + JSON-RPC /a2a/v1 ───────────────
    // Note: this is the *public* A2A surface.  The internal `/a2a/agents/:name`
    // path below is the legacy in-process A2A and stays for backward compat.
    {
      const { handleA2ARequest } = await import("../a2a/server.js");
      if (await handleA2ARequest(req, res)) {
        return;
      }
    }

    // ── AG-UI streaming endpoint ─────────────────────────────────────────────
    if (req.method === "POST" && pathname === "/api/chat/stream") {
      const token = req.headers["authorization"]
        ? extractBearerToken(req.headers["authorization"] as string)
        : requestUrl.searchParams.get("token");

      if (!token || !await verifyToken(token)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      // Cap the buffered body so an authenticated client can't stream an
      // unbounded payload and exhaust gateway memory. Mirrors the Hono path's
      // maxBodyBytes; the chat message allowance matches a multimodal upload.
      const aguiMaxBytes = currentMultimodalConfig().maxUploadBytes ?? getConfig().gateway.maxBodyBytes ?? 1_048_576;
      const bodyChunks: Buffer[] = [];
      let aguiBodyBytes = 0;
      let aguiBodyAborted = false;
      req.on("data", (chunk: Buffer) => {
        if (aguiBodyAborted) return;
        aguiBodyBytes += chunk.length;
        if (aguiBodyBytes > aguiMaxBytes) {
          aguiBodyAborted = true;
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Request body too large" }));
          req.destroy();
          return;
        }
        bodyChunks.push(chunk);
      });
      req.on("end", async () => {
        if (aguiBodyAborted) return;
        try {
          // Decode once over the full body — per-chunk toString() corrupts a
          // multi-byte UTF-8 char split across TCP chunks (umlaut mojibake).
          const rawBody = Buffer.concat(bodyChunks).toString("utf8");
          const body = JSON.parse(rawBody) as { sessionId?: string; message: string };
          // Server-derived identity (from the verified token) so the turn's session
          // carries userId — document-RAG user scope + RBAC then match the caller's
          // uploads, exactly as the RPC chat path does.
          const aguiUser = await authenticatedUser(`Bearer ${token}`);
          // Under active auth a validly-signed token whose account no longer resolves
          // (deleted/disabled) must not run a turn: otherwise it proceeds with
          // userId=undefined and reads/writes the SHARED user-scope memory bucket. The
          // Hono /api/* middleware enforces the same, but this stream is handled at the
          // raw-Node layer before that middleware runs.
          if (getConfig().auth?.enabled === true && !aguiUser) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Unauthorized" }));
            return;
          }
          // A turn runs agents and their tools, which on /api takes the operator rank (the mutation
          // gate above); this stream checked only that the caller was signed in, so a viewer ran
          // full turns here. Ranked the same way, so an extension role at operator rank passes.
          if (getConfig().auth?.enabled === true && aguiUser && !userHasRole(aguiUser, "operator")) {
            logAudit("rbac_denied", {
              surface: "agui",
              username: aguiUser.username,
              role: aguiUser.role,
              method: "POST",
              path: pathname,
            }, { userId: aguiUser.username, severity: "warn" });
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Operator role required for this action" }));
            return;
          }
          await handleAguiStream(res, body, { userId: aguiUser?.username, role: aguiUser?.role, identity: callerIdentity(aguiUser) });
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON body" }));
        }
      });
      return;
    }

    // ── A2A agent endpoint ────────────────────────────────────────────────────
    // POST /a2a/agents/:name  — JSON-RPC 2.0 task delegation
    const a2aMatch = pathname.match(/^\/a2a\/agents\/([^/?]+)$/);
    if (req.method === "POST" && a2aMatch) {
      // Deprecated in favour of /a2a/v1, and served whatever a2a.enabled says; a deployment that does
      // not use it turns it off with a2a.legacyAgentRoute: false.
      if (getConfig().a2a?.legacyAgentRoute === false) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32601, message: "Method not found" }, id: null }));
        return;
      }
      const token = req.headers["authorization"]
        ? extractBearerToken(req.headers["authorization"] as string)
        : null;

      const verified = token ? await verifyToken(token) : null;
      // The account the task runs as. The route checked only that the token was signed and ran
      // the task with no user, so under multi-user auth a memory the caller asked to keep as their
      // own was stored to the shared workspace, where every other account reads it, and a deleted
      // account's token kept running agents here for the rest of its lifetime (found in review,
      // 2026-10-08). There the caller is now resolved against the user store, as on /api and the
      // AG-UI stream, and a token whose account no longer resolves is refused. With one operator
      // there is no user store and the run has no user, as before.
      const a2aUser = verified && getConfig().auth?.enabled === true
        ? await authenticatedUser(req.headers["authorization"] as string)
        : null;
      if (!verified || (getConfig().auth?.enabled === true && !a2aUser)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null }));
        return;
      }
      // Running an agent takes the operator rank, as on /api (the mutation gate) and on tasks/send at
      // /a2a/v1; a viewer ran any configured agent here. Ranked, so an extension role at operator
      // rank passes.
      if (a2aUser && !userHasRole(a2aUser, "operator")) {
        logAudit("rbac_denied", {
          surface: "a2a_legacy",
          username: a2aUser.username,
          role: a2aUser.role,
          method: "POST",
          path: pathname,
        }, { userId: a2aUser.username, severity: "warn" });
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32003, message: "Operator role required" }, id: null }));
        return;
      }
      if (!warnedLegacyA2aRoute) {
        warnedLegacyA2aRoute = true;
        log.warn("POST /a2a/agents/:name is deprecated: use JSON-RPC tasks/send at /a2a/v1, or set a2a.legacyAgentRoute to false if nothing calls it");
      }
      const a2aCaller = a2aUser?.username ?? (typeof verified.sub === "string" ? verified.sub : "authenticated");

      const agentName = decodeURIComponent(a2aMatch[1]!);
      // Bound the buffered body so any authenticated caller can't stream an unbounded
      // JSON-RPC payload and exhaust gateway memory (the last raw handler that lacked
      // the cap the public A2A / federation surfaces already enforce). A JSON-RPC
      // task message is small; the standard body limit is ample.
      const a2aMaxBytes = getConfig().gateway.maxBodyBytes ?? 1_048_576;
      const bodyChunks: Buffer[] = [];
      let a2aBodyBytes = 0;
      let a2aBodyAborted = false;
      req.on("data", (chunk: Buffer) => {
        if (a2aBodyAborted) return;
        a2aBodyBytes += chunk.length;
        if (a2aBodyBytes > a2aMaxBytes) {
          a2aBodyAborted = true;
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message: "Request body too large" }, id: null }));
          req.destroy();
          return;
        }
        bodyChunks.push(chunk);
      });
      req.on("end", async () => {
        if (a2aBodyAborted) return;
        let rpcId: unknown = null;
        try {
          // Decode once over the full body (per-chunk toString() corrupts UTF-8
          // multi-byte chars split across TCP chunks).
          const rawBody = Buffer.concat(bodyChunks).toString("utf8");
          const rpc = JSON.parse(rawBody) as { jsonrpc: string; method: string; params: Record<string, unknown>; id: unknown };
          rpcId = rpc.id;

          if (rpc.method !== "tasks/send") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32601, message: "Method not found — use tasks/send" }, id: rpcId }));
            return;
          }

          const task  = String(rpc.params?.["task"] ?? "");
          const ctx   = rpc.params?.["context"] ? String(rpc.params["context"]) : undefined;
          // The session the run works in. A caller-chosen id was used as it came, so under
          // multi-user auth one account could name another's session and the run read and wrote
          // that session's shared facts, peer messages and checkpoints (found in review,
          // 2026-10-08). There it now names a session in the caller's own namespace, the one
          // tasks/send on the public A2A surface uses; and an id the route mints is not a
          // timestamp another account could name. With one operator, both as before.
          const { callerScopedSessionId } = await import("../a2a/server.js");
          const multiUser = getConfig().auth?.enabled === true;
          const sessId = rpc.params?.["sessionId"]
            ? callerScopedSessionId(String(rpc.params["sessionId"]), callerIdentity(a2aUser) ?? { userId: a2aCaller })
            : `a2a:${multiUser ? randomUUID() : Date.now()}`;
          // autoApprove grants the run's approval-gated calls (never a humanInLoopSteps step, see
          // below, and a tool with an approval policy still goes to its approvers), so it is
          // honoured only from a role at gateway.overrides.autoApproveMinRole; below it the run asks
          // as it would without it (no channel here, so a gated call fails closed).
          let autoApprove = rpc.params?.["autoApprove"] === true;
          if (autoApprove && !mayAutoApprove(a2aUser?.role)) {
            autoApprove = false;
            logAudit("a2a_auto_approve_refused", {
              agent: agentName,
              username: a2aCaller,
              role: a2aUser?.role ?? null,
              minRole: autoApproveMinRole(),
            }, { userId: a2aCaller, severity: "warn" });
          }

          const runOptions: SubAgentRunOptions = {
            agentName,
            task,
            context: ctx,
            parentSessionId: sessId,
            // The caller's own workspace root, as the caller's chat runs have (AgentSession). In
            // the shared root a memory stored with the default 'workspace' scope is the shared
            // root's, and every account reads it.
            workspacePath: a2aUser
              ? userWorkspaceRoot(getConfig().workspacePath, callerIdentity(a2aUser))
              : getConfig().workspacePath,
            // autoApprove answers the run's approvals as --auto does, and like --auto it never
            // answers a scene's humanInLoopSteps step, which the run reaches through run_workflow.
            // There is nobody to ask here, so the step is refused, unless its scene sends it to an
            // approvalChannel (tools/workflow-catalog.ts).
            approvalCallback: autoApprove
              ? autoApprovingCallback()
              : undefined,
            // The caller's account on the run's tools (a 'user' memory stays theirs) and on the
            // request context the run's own memory reads take their account from; its role beside
            // it, for the run's role-aware tools and every delegation the run makes.
            ...(a2aUser ? { userId: a2aUser.username, identity: callerIdentity(a2aUser), userRole: a2aUser.role } : {}),
          };
          const result = a2aUser
            ? await runWithRequestContext({ identity: callerIdentity(a2aUser), callerRole: a2aUser.role }, () => runSubAgent(runOptions))
            : await runSubAgent(runOptions);

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", result: { output: result, agentName }, id: rpcId }));
        } catch (err) {
          log.error({ err, agentName }, "A2A task failed");
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: String(err) }, id: rpcId }));
        }
      });
      return;
    }

    // ── Delegate all other requests to Hono ───────────────────────────────────
    const method = req.method ?? "GET";
    // Stamp the REAL transport peer address into a trusted header the client
    // cannot forge (any inbound value is deleted first), so rate limiters can
    // key on it instead of the spoofable X-Forwarded-For.
    const forwardedHeaders: Record<string, string> = { ...(req.headers as Record<string, string>) };
    delete forwardedHeaders["x-gateway-peer-addr"];
    forwardedHeaders["x-gateway-peer-addr"] = req.socket.remoteAddress ?? "unknown";
    const bodyless = method === "GET" || method === "HEAD";
    // The Request's signal is the client's hang-up: it aborts when the connection closes before the
    // reply is out. A route that has somebody else working for it (the speech service, one request
    // at a time) hands it on as c.req.raw.signal; any other route runs to its end.
    const hangUp = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) hangUp.abort();
    });
    let honoReq: Request;
    try {
      honoReq = new Request(requestUrl, {
        method,
        headers: forwardedHeaders,
        body: bodyless ? undefined : Readable.toWeb(req),
        duplex: bodyless ? undefined : "half",
        signal: hangUp.signal,
      } as RequestInit & { duplex?: "half" });
    } catch {
      // No Request can be built on it, for a reason the two checks above do not know. Thrown here, it
      // left the client waiting on an open connection.
      refuseRequestTarget(req, res);
      return;
    }
    // A body the handler answered without reading is dropped after the reply, within bounds, so the
    // keep-alive connection can carry the client's next request (./unread-body.ts).
    if (!bodyless) res.once("finish", () => discardUnreadBody(req));
    void Promise.resolve(app.fetch(honoReq)).then((honoRes: Response) => sendReply(honoRes, res)).catch(() => {
      // Begun already: sendReply has closed the connection, or the client has.
      if (res.headersSent) return;
      res.writeHead(500);
      res.end("Internal Server Error");
    });
  });

  // ── CONNECT ──────────────────────────────────────────────────────────────────
  // Node hands a CONNECT request to this event, never to the handler above, and without a listener
  // dropped the connection unanswered. The gateway is no proxy: a 405 status line, and the socket
  // ends (gateway/request-method.ts).
  httpServer.on("connect", (_req, socket) => refuseConnectRequest(socket));

  // Three WebSocket surfaces share the one HTTP server: the RPC channel at /ws, the noVNC proxy at
  // /ws/browser-vnc/:id and the linked computers at /ws/computer. All use `noServer` and a single
  // upgrade dispatcher below — a `server`-bound WSS with a fixed `path` would
  // `abortHandshake` (destroy the socket) on any non-matching path, so the
  // surfaces can't each bind the same server with different paths.
  const wss = new WebSocketServer({ noServer: true });
  const vncWss = new WebSocketServer({
    noServer: true,
    // Echo a subprotocol so older noVNC clients (which require "binary") connect;
    // newer clients offer none and we reply with none.
    handleProtocols: (protocols: Set<string>) =>
      (protocols.has("binary") ? "binary" : (protocols.values().next().value ?? false)),
  });

  const computerWss = new WebSocketServer({ noServer: true, maxPayload: MAX_APP_MESSAGE_BYTES });

  wss.on("connection", async (ws, req) => {
    const ip = req.socket.remoteAddress ?? "unknown";

    // Auth check
    const url = new URL(req.url ?? "/", "http://localhost");
    const token = url.searchParams.get("token") ??
                  extractBearerToken(req.headers["authorization"]);

    const rlCheck = checkAuthRateLimit(ip);
    if (!rlCheck.allowed) {
      ws.close(4429, "Too many auth failures");
      return;
    }

    let conn: RpcConnection;
    if (getConfig().auth?.enabled === true) {
      // Under multi-user auth the socket's caller is resolved against the stores, as on /api: a
      // signed token of a deleted account, or one bound to an account id its name no longer holds,
      // is refused here. The connection keeps the resolved caller and checks it again before every
      // message and every pushed event, so a socket cannot outlive its account.
      const user = token ? await authenticatedUserFromToken(token) : null;
      if (!user) {
        recordAuthFailure(ip);
        ws.close(4401, "Unauthorized — provide token as ?token= or Authorization header");
        return;
      }
      clearAuthFailures(ip);
      conn = new RpcConnection(ws, user.username, user.role, user);
    } else {
      const payload = token ? await verifyToken(token) : null;
      if (!payload) {
        recordAuthFailure(ip);
        ws.close(4401, "Unauthorized — provide token as ?token= or Authorization header");
        return;
      }

      clearAuthFailures(ip);

      // Attribute the connection (and its sessions) to the authenticated user so
      // document-RAG user scope + RBAC key on the same identity as REST uploads.
      const connUserId = typeof payload.sub === "string" ? payload.sub : undefined;
      const connRole = typeof payload.role === "string" ? payload.role : undefined;
      conn = new RpcConnection(ws, connUserId, connRole);
    }

    ws.on("message", async (raw) => {
      await conn.handleMessage(raw.toString());
    });

    ws.on("close", () => conn.close());
    ws.on("error", (err) => log.error({ err, connId: conn.connId }, "WS error"));
  });

  // ── noVNC proxy ──────────────────────────────────────────────────────────────
  // The embedded @novnc client connects here; we authenticate the operator, then
  // bridge raw RFB frames to websockify inside the browser-vnc container. This
  // keeps port 6080 off the host — the live browser is reachable only *through*
  // the gateway's auth.
  vncWss.on("connection", (clientWs: WebSocket, req: IncomingMessage) => {
    const target = browserSessionManager.getVncTarget();
    if (!target) { clientWs.close(4404, "Browser preview not configured"); return; }

    const protoHeader = (req.headers["sec-websocket-protocol"] as string | undefined) ?? "";
    const protocols = protoHeader.split(",").map((s) => s.trim()).filter(Boolean);
    const backendUrl = `ws://${target.host}:${target.port}${target.path}`;
    const backendWs = new WebSocket(backendUrl, protocols.length ? protocols : undefined);

    const queue: unknown[] = [];
    const closeBoth = () => {
      try { if (clientWs.readyState === WebSocket.OPEN) clientWs.close(); } catch { /* noop */ }
      try { if (backendWs.readyState === WebSocket.OPEN || backendWs.readyState === WebSocket.CONNECTING) backendWs.close(); } catch { /* noop */ }
    };

    backendWs.on("open", () => {
      for (const buf of queue) backendWs.send(buf as Buffer, { binary: true });
      queue.length = 0;
    });
    backendWs.on("message", (data, isBinary) => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary });
    });
    clientWs.on("message", (data, isBinary) => {
      if (backendWs.readyState === WebSocket.OPEN) backendWs.send(data, { binary: isBinary });
      else if (backendWs.readyState === WebSocket.CONNECTING) queue.push(data);
    });

    backendWs.on("close", closeBoth);
    clientWs.on("close", closeBoth);
    backendWs.on("error", (err) => { log.warn({ err, backendUrl }, "noVNC backend error"); closeBoth(); });
    clientWs.on("error", () => closeBoth());
  });

  // ── WS upgrade dispatcher ────────────────────────────────────────────────────
  // Routes the HTTP upgrade to the right WSS by path, after auth for the VNC
  // surface (browsers can't set headers on a WS handshake, so the token rides in
  // ?token=). Unknown paths are rejected so stray upgrades don't hang.
  httpServer.on("upgrade", async (req, socket, head) => {
    const url = routableRequestUrl(req.url);

    // Node takes its own error listener off the socket before it emits "upgrade", and ws adds one
    // only inside handleUpgrade. The checks below await (the caller's token, the stores), and a
    // client that reset the connection meanwhile raised an "error" with no listener: an uncaught
    // exception, which shuts the gateway down. This covers the socket until it is handed over.
    const onSocketError = (err: Error) => {
      log.debug({ err, path: url?.pathname }, "WebSocket upgrade socket failed before its handshake");
      socket.destroy();
    };
    socket.on("error", onSocketError);
    const handOver = (server: WebSocketServer, done: (ws: WebSocket) => void): void => {
      if (socket.destroyed) return; // reset while the checks ran
      socket.off("error", onSocketError);
      server.handleUpgrade(req, socket, head, done);
    };

    // Every upgrade surface lies outside /api's routes, so a target read differently than it was
    // sent never reaches one: it is refused before the handshake, as is one that does not read as a
    // URL at all, or not as an http or https URL without credentials (gateway/request-target.ts).
    // So is a handshake with a method no Request can carry, which the policies below would decide
    // as a GET (gateway/request-method.ts).
    if (!url || isForbiddenMethod(req.method)) {
      refuseUpgradeTarget(socket);
      return;
    }
    const pathname = url.pathname;

    if (pathname === "/ws") {
      // A route policy for GET /ws (raw-policy-gate.ts). A browser sees only the close code of a
      // socket, not the status of a refused handshake (that surfaces as 1006 and the dashboard
      // retries forever), so the upgrade completes and the socket closes with 4401/4403.
      const refusal = await upgradePolicyRefusal(req);
      if (refusal) {
        if (refusal.status === 401) recordAuthFailure(req.socket.remoteAddress ?? "unknown");
        handOver(wss, (ws) => {
          if (refusal.status === 403) ws.close(4403, "Forbidden for this role");
          else ws.close(4401, "Unauthorized");
        });
        return;
      }
      handOver(wss, (ws) => wss.emit("connection", ws, req));
      return;
    }

    // Exactly the browser view's own paths: the proxy ignores the rest of the path, so a prefix match
    // handed it /ws/browser-vncX past a policy for /ws/browser-vnc/*.
    if (pathname === "/ws/browser-vnc" || pathname.startsWith("/ws/browser-vnc/")) {
      const ip = req.socket.remoteAddress ?? "unknown";
      const token = url.searchParams.get("token") ?? extractBearerToken(req.headers["authorization"]);
      const rl = checkAuthRateLimit(ip);
      if (!rl.allowed) { socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n"); socket.destroy(); return; }
      // A route policy for GET /ws/browser-vnc/* (raw-policy-gate.ts), refused before the upgrade.
      const refusal = await upgradePolicyRefusal(req);
      if (refusal) {
        if (refusal.status === 401) recordAuthFailure(ip);
        socket.write(refusal.status === 403 ? "HTTP/1.1 403 Forbidden\r\n\r\n" : "HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      // The live browser is reached only through this check, and the token rides in the query
      // string, past the /api middleware that refuses a revoked account: under multi-user auth the
      // caller is resolved against the stores here, so a deleted account's token cannot watch it.
      const multiUser = getConfig().auth?.enabled === true;
      const vncUser = token && multiUser ? await authenticatedUserFromToken(token) : null;
      const vncCallerValid = token
        ? (multiUser ? vncUser !== null : await verifyToken(token) !== null)
        : false;
      if (!vncCallerValid) {
        recordAuthFailure(ip);
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      clearAuthFailures(ip);
      // The bridge carries input both ways to the one shared automation browser, which may be signed
      // in to sites: driving it takes the operator rank, as on /api (the mutation gate). Ranked, so
      // an extension role at operator rank passes.
      if (vncUser && !userHasRole(vncUser, "operator")) {
        logAudit("rbac_denied", {
          surface: "browser_vnc",
          username: vncUser.username,
          role: vncUser.role,
          method: "GET",
          path: pathname,
        }, { userId: vncUser.username, severity: "warn" });
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      // Whose browser view it is. The path names a browser session (/ws/browser-vnc/<id>), and the
      // proxy used to ignore it: any operator-rank account — every account's default role — could
      // watch and drive the browser while another user's run had it, signed-in pages and all. Now
      // the view opens for the session's owner (the chat that delegated the run) or an admin, the
      // rule the REST routes for the same session already apply; a path with no session or an
      // unknown one is an admin's alone.
      if (multiUser && vncUser) {
        let viewId = "";
        try {
          viewId = pathname.startsWith("/ws/browser-vnc/") ? decodeURIComponent(pathname.slice("/ws/browser-vnc/".length)) : "";
        } catch { /* a malformed id names no session */ }
        const viewed = viewId ? browserSessionManager.getSession(viewId) : undefined;
        const allowed = viewed ? callerMayUseBrowserSession(vncUser, viewed) : userHasRole(vncUser, "admin");
        if (!allowed) {
          logAudit("rbac_denied", {
            surface: "browser_vnc",
            username: vncUser.username,
            role: vncUser.role,
            method: "GET",
            path: pathname,
            reason: viewed ? "not_session_owner" : "no_browser_session",
          }, { userId: vncUser.username, severity: "warn" });
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
      }
      handOver(vncWss, (ws) => vncWss.emit("connection", ws, req));
      return;
    }

    // The app on a linked computer, with its own key. A session token opens nothing here, and the key
    // nothing else (gateway/linked-computer-routes.ts).
    if (pathname === "/ws/computer") {
      let computer: ReturnType<typeof linkedComputerOfUpgrade>;
      try {
        computer = linkedComputerOfUpgrade(req);
      } catch {
        // The list cannot be read (logged there). Not a 401: the app would take itself for removed.
        socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!computer) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      handOver(computerWss, (ws) => acceptLinkedComputer(computer, ws, () => req.socket.bytesRead));
      return;
    }

    socket.destroy();
  });

  // Core-extension routes mount LAST so extensions can never shadow a core
  // endpoint (first-match-wins routing). Convention: /api/<extension>/...
  mountExtensionRoutes(app);

  return {
    async start(): Promise<void> {
      // Docker reachability gate. When the operator has enabled
      // agents.defaultContainerized, sub-agents will be expected to run inside
      // Docker by default. If Docker is unreachable, refusing to start is the
      // only safe choice — silently falling back to in-process execution would
      // erase the isolation guarantee the operator turned the flag on for.
      if (config.agents.defaultContainerized) {
        const probe = await probeDockerReachability();
        if (!probe.reachable) {
          const msg = `agents.defaultContainerized is true but Docker is unreachable (${probe.error ?? "unknown"}). ` +
            `Refusing to start — sub-agents would silently fall back to in-process execution. ` +
            `Either start Docker, set agents.defaultContainerized to false explicitly, or mark each agent with container.disabled: true.`;
          log.error({ probe }, msg);
          throw new Error(msg);
        }
        log.info({ serverVersion: probe.serverVersion, durationMs: probe.durationMs },
          "Docker reachable — defaultContainerized sub-agents enabled");
      }

      const port = config.gateway.port;
      const host = gatewayListenHost(config.gateway);
      return new Promise<void>((resolve, reject) => {
        const handleError = (error: Error) => {
          httpServer.off("error", handleError);
          reject(error);
        };

        httpServer.once("error", handleError);
        httpServer.listen(port, host, () => {
          httpServer.off("error", handleError);
          log.info({ host, port }, `Gateway listening — ws://${formatListenAddress(host, port)}/ws`);
          resolve();
        });
      });
    },
    stop(): Promise<void> {
      return new Promise((resolve) => {
        for (const client of wss.clients) {
          client.terminate();
        }
        for (const client of vncWss.clients) {
          client.terminate();
        }
        linkedComputerHub.shutdown();
        for (const client of computerWss.clients) {
          client.terminate();
        }

        wss.close();
        vncWss.close();
        computerWss.close();
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
    },
  };
}
