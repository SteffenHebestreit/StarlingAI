import "dotenv/config";
import { initTracing, shutdownTracing } from "./observability/tracing.js";
import { startCostAggregator, stopCostAggregator } from "./observability/cost.js";
import { startTimeseriesTelemetry, stopTimeseriesTelemetry } from "./observability/telemetry.js";
import { logSecretHygiene } from "./observability/secret-hygiene.js";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, watchConfig, getConfig } from "./config/loader.js";
import { buildAgentIndex } from "./providers/embeddings.js";
import { withPromotedAgents } from "./agent/promoted-agents.js";
import { getEmbeddingProvider, initProviders } from "./providers/index.js";
import { closePostgresAudit, initPostgresAudit } from "./audit/postgres.js";
import { createGateway } from "./gateway/index.js";
import { createToken } from "./gateway/auth.js";
import { childLogger } from "./logger.js";
import { initMcpServers, shutdownMcpServers, syncMcpServers } from "./mcp/registry.js";
import { stopManagedChannels, syncAllChannels } from "./channels/runtime.js";
import { runChannelHealthChecks } from "./channels/registry.js";
import { markRuntimeComponentAttempt, markRuntimeComponentFailure, markRuntimeComponentSuccess } from "./runtime/status.js";
import { loadAccountRegistry } from "./runtime/account-registry.js";
import { loadAccountTombstones } from "./runtime/account-tombstones.js";
import { accountMigrationMaintenance, reportAccountMigrationBacklog } from "./runtime/account-migration.js";
import { relocateAccountWorkspaceState } from "./runtime/workspace-state-relocation.js";
import { userStateBaseDir } from "./runtime/user-scope.js";
import { reportBareAclEntries } from "./guardrails/acl-entries-check.js";
import { startModelEndpointRechecks, syncModelEndpointRuntimeStatus, watchModelFingerprints } from "./runtime/model-endpoints.js";
import { syncApprovalRuntimeStatus } from "./approval/status.js";
import { startWarden, stopWarden } from "./agent/warden.js";
import { startEventLoopMonitor, stopEventLoopMonitor } from "./observability/event-loop-monitor.js";
import { startProviderActivityMonitor, stopProviderActivityMonitor } from "./observability/provider-activity-monitor.js";
import { startRecoveryMetrics, stopRecoveryMetrics } from "./observability/recovery-metrics.js";
import { initSceneJobStore, shutdownSceneJobStore } from "./agent/jobs.js";
import { startSceneJobWorker, stopSceneJobWorker } from "./agent/scene-worker.js";
import { flushSessionStore, initSessionRedis, startSessionPruner, stopSessionPruner } from "./agent/session.js";
import { startCacheWarmer, stopCacheWarmer } from "./agent/cache-warmer.js";
import { closeSessionRedis } from "./agent/session-redis.js";
import { syncConfiguredJobTriggers } from "./runtime/job-triggers.js";
import { rehydrateScheduledTasks } from "./runtime/scheduled-task-runner.js";
import { startSwarmBus, stopSwarmBus } from "./swarm/bus.js";
import { maybeStartMissionEventBridge } from "./swarm/mission-store.js";
import { maybeStartDistributedControl } from "./swarm/control.js";
import { maybeStartGraphRestartScan } from "./swarm/graph-restart.js";
import { startAutonomousBidding, stopAutonomousBidding } from "./swarm/bidding.js";
import { startBidderWorker, stopBidderWorker } from "./swarm/bidder-worker.js";

// Ephemeral store + dynamic tools
import { initEphemeralStore, registerEphemeralCleanupCron, shutdownEphemeralStore } from "./runtime/ephemeral-store/index.js";
import { loadDynamicTools, watchDynamicToolsDirectory, shutdownDynamicTools } from "./tools/dynamic-tools.js";
import { loadPlugins, watchPluginsDirectory, stopPluginWatcher, resolvePluginsDir } from "./plugin/loader.js";
import { existsSync, readdirSync } from "node:fs";
import { assertRequiredExtensions, loadCoreExtensions, runExtensionBoot, runExtensionShutdown } from "./extension/loader.js";
import { loadCheckpointsFromDisk } from "./swarm/checkpoints.js";
import { closeGraphDb } from "./db/neo4j.js";
import { ensureGraphVectorIndex, initGraphSchema } from "./db/graph-schema.js";
import { initVectorStore, closeVectorStore } from "./db/vector-store.js";
import { startGraphJobs } from "./runtime/graph-jobs.js";
import { loadPersistedSessions } from "./agent/tool-dev-session.js";
import { loadPersistedGaps } from "./agent/self-improve.js";

// Register all built-in tools (side-effect imports, via the shared barrel so the
// gateway and the offline eval harnesses register an identical tool surface).
import "./tools/register-builtins.js";
import "./personality/service.js";
import { syncWebhookTools } from "./tools/webhooks.js";

import { stopAllCronJobs } from "./runtime/scheduler.js";
import { PRODUCT } from "./product/index.js";

const log = childLogger("main");

/**
 * Boot the gateway process: loads config, starts the Postgres audit sink,
 * MemGraph schema bootstrap, scene-job store, Redis session cache, LLM
 * provider health checks, webhook sync, retrieval/runtime daemons, the
 * embedded scene worker (unless `SAI_DISABLE_EMBEDDED_SCENE_WORKER=1`), and
 * finally the HTTP + WebSocket listeners on `config.gateway.port`.
 *
 * Called from the package entrypoint; not expected to return before the
 * process exits. Side effects include binding sockets, writing to the
 * filesystem, and connecting to every configured backing service.
 */
export async function main() {
  log.info(`${PRODUCT.name} starting...`);
  const embeddedSceneWorkerEnabled = process.env["SAI_DISABLE_EMBEDDED_SCENE_WORKER"] !== "1";

  // Surface missing/weak/placeholder secrets before they break things downstream
  // (JWT signing falls back to a random per-boot secret; the credential store
  // throws on first use). One warning per finding so the operator can fix and
  // restart without parsing exceptions.
  logSecretHygiene();

  // Load and validate config
  const config = loadConfig();
  log.info({ model: config.agents.defaults.model.primary }, "Config loaded");

  // Each account's workspace state moves out of the account's own root, which its sandboxes can
  // write, before anything can run a sandbox; it is never moved on access, when a sandbox could have
  // created the old directory first (runtime/workspace-state-relocation.ts). Once: a no-op after the
  // first pass that completes for every account, and a pass that did not is tried again at the next boot.
  await relocateAccountWorkspaceState(config.workspacePath);

  // A maintenance boot for the account migration loads the stores it rewrites and serves the
  // migration only (runtime/account-migration.ts); nothing that writes those stores starts.
  if (accountMigrationMaintenance()) {
    await runAccountMigrationMaintenanceBoot();
    return;
  }

  // Bootstrap OpenTelemetry tracing as early as possible so subsequent
  // initialization steps inherit the tracing context.  No-op when disabled.
  await initTracing(config.tracing);

  // Cost aggregator subscribes to audit events; safe to start unconditionally
  // (handler is a no-op when cost.enabled is false).
  startCostAggregator();

  // Mirror system metrics (LLM usage/cost, tool latency, sub-agent runs) into
  // QuestDB as durable time-series; no-op when QUESTDB_URL is unset.
  startTimeseriesTelemetry();

  // Initialize Postgres audit sink (optional)
  await initPostgresAudit();

  // Bootstrap MemGraph schema (label indexes; the vector index follows the providers) — safe to call when unavailable
  await initGraphSchema();

  // Initialize durable scene-job storage before worker startup.
  await initSceneJobStore();

  // Seed in-process session cache from Redis (multi-instance session sharding).
  await initSessionRedis();

  // The account registry (identity-provider accounts) and the tombstones of ended accounts, read
  // now so a file that cannot be read is reported at boot rather than at the first sign-in or
  // channel message. Only under multi-user auth, which is the only mode that consults them.
  if (getConfig().auth?.enabled === true) {
    loadAccountRegistry();
    loadAccountTombstones();
    // What still waits for the account migration (accounts without an id cannot sign in): one
    // warning with the counts, nothing written.
    const { userMemoryBaseDir } = await import("./memory/service.js");
    reportAccountMigrationBacklog([getConfig().workspacePath, userMemoryBaseDir(), userStateBaseDir()]);
  }
  // allowedUsers entries are matched by identity kind under multi-user auth: name the bare ones that
  // no account holds, which grant nothing any more (a channel sender needs `principal:<raw>`).
  reportBareAclEntries();

  // Register the first-party core extensions (src/extensions/<name>/ — fork-owned domain packages; see
  // extension/index.ts) before the providers are built: their LLM-boundary transformers and endpoint policies
  // must be in place for the first model call, and a product's required extensions gate every model endpoint
  // (providers/endpoint-policy.ts). Registration adds their tools, tiers, roles, guardrail hooks and audit
  // events; their boot hooks run further down, once the subsystems they use are up. Fault-isolated per
  // extension, so a broken extension cannot take down the gateway (unless the product requires it, below).
  try {
    const ext = await loadCoreExtensions();
    if (ext.loaded > 0 || ext.failed > 0) {
      log.info({ loaded: ext.loaded, failed: ext.failed, dir: ext.dir }, "Core extension loader complete");
    }
  } catch (err) {
    log.warn({ err }, "Core extension loader threw — continuing without extensions");
  }

  // Check LLM provider health
  await initProviders();
  const bootEndpoints = await syncModelEndpointRuntimeStatus();
  // One not up yet at boot is probed again until it answers, instead of reading unhealthy until a reload.
  const stopModelEndpointRechecks = startModelEndpointRechecks({
    initiallyHealthy: bootEndpoints.every((endpoint) => endpoint.ok),
    // A different model behind a configured id is noticed (models.watchFingerprints).
    afterProbe: () => watchModelFingerprints(),
  });
  watchModelFingerprints();

  // Initialize the unified pgvector semantic store (probes the embedding model
  // for its dimension, so it must run after providers). Re-attempts lazily on
  // first use if the model is not ready yet; no-op without pgvector.
  await initVectorStore();
  // The graph's vector index is made at the embedding model's dimension too.
  await ensureGraphVectorIndex();

  // Validate approval routing configuration
  syncApprovalRuntimeStatus();

  // Register config-driven webhook tools (must run after config is loaded)
  syncWebhookTools();

  // Connect configured MCP servers and bridge their tools
  await initMcpServers();

  // Initialize ephemeral data stores (Redis, Postgres)
  await initEphemeralStore();
  registerEphemeralCleanupCron();

  // Load self-developed dynamic tools and start hot-deploy watcher
  loadDynamicTools();
  watchDynamicToolsDirectory();

  // Load third-party plugin packages from the configured plugins directory.
  // Errors during a single plugin's load are non-fatal — the loader logs
  // them and continues so a broken plugin can't take down the gateway.
  if (config.plugins?.enabled === true) {
    try {
      const result = await loadPlugins();
      if (result.loaded > 0 || result.rejected > 0) {
        log.info({ loaded: result.loaded, rejected: result.rejected }, "Plugin SDK loader complete");
      }
      // Watch for new plugins added at runtime so operators can drop a
      // .mjs file into the plugins directory without restarting.
      watchPluginsDirectory();
    } catch (err) {
      log.warn({ err }, "Plugin SDK loader threw — continuing without plugins");
    }
  } else {
    // The plugins.enabled default flipped true→false (SEC-105 hardening).
    // Warn installs whose plugins directory still has entries so they don't
    // silently stop loading plugins after upgrading.
    try {
      const pluginsDir = resolvePluginsDir();
      if (existsSync(pluginsDir) && readdirSync(pluginsDir).length > 0) {
        log.warn({ pluginsDir }, "Plugins directory contains entries but plugins.enabled is false — the default changed from true to false for security hardening (SEC-105); set plugins.enabled=true to load them.");
      }
    } catch { /* best-effort warning only */ }
  }

  // The core extensions' boot hooks (registered above): their async init (db schemas, knowledge loads),
  // fault-isolated per extension.
  try {
    await runExtensionBoot();
  } catch (err) {
    log.warn({ err }, "Core extension boot threw — continuing without extensions");
  }
  // A broken extension does not take the gateway down, unless the product names it as required
  // (product.json requiredExtensions): then the gateway does not start rather than serve without it.
  await assertRequiredExtensions();

  // Recover persisted dev sessions, capability gaps, and task checkpoints
  await loadPersistedSessions();
  await loadPersistedGaps();
  loadCheckpointsFromDisk(getConfig().workspacePath);

  // Pre-warm tool embeddings now that every loader (built-ins, MCP bridge,
  // plugins, dynamic tools) has registered.  The first `rerankToolsForTask`
  // call in a live turn is otherwise a thundering herd against the embedding
  // provider; warming up here amortizes that cost into startup.
  // Not awaited: the gateway starts serving whether or not the embedding provider answers. With
  // the model host unreachable (2026-10-23) the awaited warm-up held startup for good.
  void (async () => {
    try {
      const { warmToolEmbeddings } = await import("./tools/registry.js");
      const warm = await warmToolEmbeddings();
      if (warm.warmed > 0 || warm.skipped > 0) {
        log.info(
          { warmed: warm.warmed, skipped: warm.skipped, durationMs: warm.durationMs },
          "Tool embeddings warmed",
        );
        const { logAudit } = await import("./audit/logger.js");
        logAudit("tool_embeddings_warmed", {
          warmed: warm.warmed,
          skipped: warm.skipped,
          durationMs: warm.durationMs,
          source: "startup",
        });
      }
    } catch (err) {
      log.warn({ err }, "Tool embedding warm-up failed — continuing with lazy embeddings");
    }
  })();

  // Load the language detector before the first turn (~80 ms, ~30 MB), so the first turn's
  // status lines, banners and spoken summary name the right language instead of the default.
  // Never throws; a failure only means those fall back to the configured default language.
  {
    const { warmTextLanguageDetector } = await import("./agent/text-language.js");
    await warmTextLanguageDetector();
  }

  // Start the event-loop lag monitor before the gateway accepts traffic so any
  // main-thread stall (the real "gateway went unhealthy during a long local-model
  // call" cause) is measured and audited from the first request.
  startEventLoopMonitor();
  // In-flight provider visibility: is the remote LLM producing tokens, still
  // processing the prompt, or stalled? (The provider runs on a separate machine.)
  startProviderActivityMonitor();
  // Count which orchestration recovery nets actually fire (audit-stream subscriber)
  // so dead scaffolding can be retired with evidence. Persisted across restarts —
  // "this net hasn't fired in N weeks" is only meaningful when redeploys don't
  // reset the clock. (The scene worker stays in-memory: it can share this cwd, and
  // two writers would clobber each other's stats file.)
  startRecoveryMetrics({ persist: true });

  // Start gateway (WS + REST)
  const gateway = createGateway();
  await gateway.start();

  syncConfiguredJobTriggers(config.gateway.turnTimeoutMs);
  // Re-activate runtime-created standing-agent schedules persisted to disk so they
  // survive a restart (boot-only — config reload re-syncs config triggers, not these).
  await rehydrateScheduledTasks();

  // Start the scene-job worker after the API is ready unless an external worker is managing the queue.
  if (embeddedSceneWorkerEnabled) {
    await startSceneJobWorker();
  } else {
    log.info("Embedded scene worker disabled; expecting an external scene worker process");
  }

  // Start and reconcile dashboard-managed channels
  await syncAllChannels();

  // Channel health check interval (60s)
  const healthInterval = setInterval(() => { void runChannelHealthChecks(); }, 60_000);

  // Start swarm event bus (Redis Pub/Sub with in-process fallback)
  await startSwarmBus();

  // MIS-201 shadow mode: record task-lifecycle events into the durable mission
  // event log when mission.store is enabled (no execution behavior changes).
  maybeStartMissionEventBridge();

  // CTL-205: subscribe this process to distributed session-cancel commands.
  maybeStartDistributedControl();
  maybeStartGraphRestartScan();

  // Start first-pass autonomous bidding over the swarm bus
  startAutonomousBidding();

  // Start long-running bidder worker (independent autonomous bidding process)
  await startBidderWorker();

  // Start Warden — background anomaly monitor
  startWarden();

  // Start the archived-session pruner (gateway.sessionTtlMs / agents.sessionPruneIntervalMs)
  // so ended sessions don't accumulate unbounded in the store + Redis.
  startSessionPruner();

  // Ensure the upload bucket exists when using S3 storage (SeaweedFS starts empty).
  // Fire-and-forget so a slow/absent object store never blocks boot.
  void import("./storage/object-store.js").then(({ ensureUploadBucket }) => ensureUploadBucket()).catch(() => undefined);

  // Prompt-cache warm-keeper (agents.performance.promptCacheWarmKeeper, default off):
  // keep the orchestrator's base-prompt KV prefix warm during idle so the first turn
  // after boot / a delegating turn doesn't pay the cold prefill. No-op when disabled.
  startCacheWarmer();

  // Start the Skill Library self-improvement driver — periodically retires low
  // performers, archives duplicates, and promotes proven skills to scenes.
  if (getConfig().skillLibrary.enabled) {
    const { startSkillImprovementDriver } = await import("./skills/driver.js");
    startSkillImprovementDriver();
  }

  // Start the sleep-time memory consolidation driver — periodic idle pass that
  // compacts near-duplicate durable memory and backfills missing embeddings.
  if (getConfig().memory.sleepTimeConsolidation) {
    const { startMemoryConsolidationDriver } = await import("./memory/driver.js");
    startMemoryConsolidationDriver();
  }

  // Start the capability-gap → tool-development driver. Detection (recordCapabilityGap)
  // always runs, but the consumer that drives "proposed" gaps into ToolDevSessions was
  // never started — a severed loop. It self-guards on selfImprovement.enabled and unref()s,
  // so this is a no-op while the feature is off.
  if (getConfig().selfImprovement.enabled) {
    const { startSelfImprovementDriver } = await import("./agent/self-improve.js");
    startSelfImprovementDriver();
  }

  // Start transitive federation peer discovery (no-op when disabled)
  const { startPeerDiscovery } = await import("./federation/index.js");
  startPeerDiscovery();

  // Start public A2A client — pulls each configured peer's agent card and
  // registers every advertised skill as a virtual sub-agent.  No-op when
  // a2a.enabled is false.
  try {
    const { startA2AClient } = await import("./a2a/client.js");
    await startA2AClient();
  } catch (err) {
    log.warn({ err }, "A2A client failed to start — peer skills will be unavailable");
  }

  // Start MemGraph background jobs (centrality, community detection, similarity links)
  startGraphJobs();

  // Watch config for hot reload
  watchConfig((newConfig, changedSections) => {
    log.info({ model: newConfig.agents.defaults.model.primary, changedSections }, "Config reloaded");
    void (async () => {
      markRuntimeComponentAttempt("config_reload");
      try {
        if (changedSections.includes("providers") || changedSections.includes("_initial")) {
          await initProviders();
        }
        if (!changedSections.includes("providers") && !changedSections.includes("_initial") && (changedSections.includes("agents") || changedSections.includes("subAgents"))) {
          const embeddingModel = newConfig.agents.defaults.model.embeddingModel;
          if (embeddingModel) {
            buildAgentIndex(withPromotedAgents(newConfig.subAgents ?? {}, newConfig.workspacePath), getEmbeddingProvider(), embeddingModel).catch(() => undefined);
          }
        }
        if (["providers", "agents", "subAgents", "retrieval", "guardrails", "multimodal", "_initial"].some((section) => changedSections.includes(section))) {
          // Fire-and-forget: this probes every provider chain + embeddings/vision/
          // reranker/guard with 10s timeouts under Promise.all, so awaiting it inside
          // the reload handler stalls hot-reload up to 10s behind an unreachable
          // endpoint. It only feeds the health dashboard (own markRuntimeComponent
          // marks), so let it settle in the background. Boot call (above) stays awaited.
          void syncModelEndpointRuntimeStatus().catch(() => undefined);
        }
        if (changedSections.includes("jobs") || changedSections.includes("scenes") || changedSections.includes("_initial")) {
          syncConfiguredJobTriggers(newConfig.gateway.turnTimeoutMs);
        }
        syncApprovalRuntimeStatus();
        if (changedSections.includes("webhooks") || changedSections.includes("_initial")) {
          syncWebhookTools();
        }
        if (changedSections.includes("mcp") || changedSections.includes("_initial")) {
          await syncMcpServers();
        }
        if (changedSections.includes("channels") || changedSections.includes("_initial")) {
          await syncAllChannels();
        }
        {
          const { syncA2AClientWithConfig } = await import("./a2a/client.js");
          await syncA2AClientWithConfig(changedSections);
        }
        markRuntimeComponentSuccess("config_reload", { model: newConfig.agents.defaults.model.primary, changedSections });
      } catch (err) {
        markRuntimeComponentFailure("config_reload", err, { model: newConfig.agents.defaults.model.primary });
      }
    })();
  });

  // Graceful shutdown
  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return; // re-entrancy guard: a second signal / a throw mid-shutdown must not restart it
    shuttingDown = true;
    log.info({ signal }, "Shutting down...");
    clearInterval(healthInterval);
    stopModelEndpointRechecks();
    stopCacheWarmer();
    stopEventLoopMonitor();
    stopProviderActivityMonitor();
    stopRecoveryMetrics();
    stopWarden();
    stopSessionPruner();
    try {
      const { stopSkillImprovementDriver } = await import("./skills/driver.js");
      stopSkillImprovementDriver();
    } catch {
      // best-effort
    }
    try {
      const { stopMemoryConsolidationDriver } = await import("./memory/driver.js");
      stopMemoryConsolidationDriver();
    } catch {
      // best-effort
    }
    try {
      const { stopAnthropicTokenRefresher } = await import("./providers/anthropic-oauth.js");
      stopAnthropicTokenRefresher();
    } catch {
      // best-effort
    }
    const { stopPeerDiscovery } = await import("./federation/index.js");
    stopPeerDiscovery();
    try {
      const { stopA2AClient } = await import("./a2a/client.js");
      stopA2AClient();
    } catch {
      // best-effort
    }
    if (embeddedSceneWorkerEnabled) {
      await stopSceneJobWorker();
    }
    stopAutonomousBidding();
    stopBidderWorker();
    await stopSwarmBus();
    await stopManagedChannels();
    await gateway.stop();
    await shutdownSceneJobStore();
    try {
      const { shutdownMcpHttpSessions } = await import("./mcp/server-http.js");
      await shutdownMcpHttpSessions();
    } catch {
      // best-effort
    }
    await shutdownMcpServers();
    shutdownDynamicTools();
    await runExtensionShutdown();
    stopPluginWatcher();
    stopCostAggregator();
    stopTimeseriesTelemetry();
    await shutdownEphemeralStore();
    await closeGraphDb();
    await closeVectorStore();
    stopAllCronJobs();
    // ADR-007: kill plugin worker children with the gateway — an orphaned
    // worker would keep running trusted plugin code with no supervisor.
    try {
      const { disposeAllPluginWorkers } = await import("./plugin/worker-host.js");
      disposeAllPluginWorkers();
    } catch { /* best-effort */ }
    // Session-store writes are coalesced (one per 250 ms, agent/session.ts): write the last window,
    // and queue its Redis mirror, before the Redis connection closes.
    await flushSessionStore();
    await closeSessionRedis();
    try {
      const { closeRedis } = await import("./guardrails/redis-client.js");
      await closeRedis();
    } catch {
      // best-effort
    }
    // After the session store: a database that does not answer holds this for its bound, and Docker
    // kills the process 10 s after the stop.
    await closePostgresAudit();
    await shutdownTracing();
    process.exit(exitCode);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  // Survive a stray un-awaited rejection instead of letting it crash the whole
  // gateway (and every in-flight turn). A rejection is logged with context and
  // swallowed; an uncaught exception is logged then triggers a graceful shutdown
  // (the process is in an unknown state, so exit diagnosably rather than limp on).
  process.on("unhandledRejection", (reason) => {
    log.error({ err: reason instanceof Error ? reason : new Error(String(reason)) }, "Unhandled promise rejection — swallowed to keep the gateway alive");
  });
  process.on("uncaughtException", (err) => {
    log.fatal({ err }, "Uncaught exception — shutting down gracefully");
    // A hard deadline guards against shutdown hanging (e.g. gateway.stop() waiting on a
    // wedged socket). And if the graceful shutdown itself rejects — plausible precisely
    // when the process just had an uncaught exception that left a subsystem broken — do
    // NOT let that rejection be swallowed by the unhandledRejection handler above (which
    // would leave the process alive in exactly the unknown state this handler exists to
    // avoid). Force a non-zero exit instead.
    setTimeout(() => process.exit(1), 10_000).unref();
    shutdown("uncaughtException", 1).catch(() => process.exit(1));
  });

  log.info(
    { wsPort: config.gateway.port },
    `${PRODUCT.name} ready — ws://localhost:${config.gateway.port}/ws`
  );

  // Single-operator convenience: when multi-user auth is OFF, print a bootstrap
  // admin token so the operator can reach the dashboard. When auth is ENABLED, do
  // NOT mint a standing max-privilege token — it would bypass the whole RBAC/user
  // system and can't be revoked without rotating the JWT secret (which logs
  // everyone out). Operators log in with a configured account instead.
  if (getConfig().auth?.enabled !== true) {
    try {
      const token = await createToken("admin", { role: "admin" });
      log.info(`\n${"─".repeat(60)}\nGateway token (auth is OFF — copy to dashboard login):\n${token}\n${"─".repeat(60)}`);
    } catch {
      log.warn("Could not generate login token — ensure SAI_JWT_SECRET is set");
    }
  } else {
    log.info("Multi-user auth is enabled — log in with a configured account (no bootstrap token is printed).");
  }
}

/**
 * The maintenance boot for the account migration (SAI_MAINTENANCE=account-migration).
 *
 * It loads what the migration reads and rewrites: Postgres (the audit sink, the scene_jobs and
 * missions tables with their account_id columns), MemGraph, the session file and its Redis mirror,
 * and the account registry and tombstones. It serves only /healthz, /api/auth/mode and the migration
 * route (gateway/maintenance-gateway.ts). Nothing else starts: no WebSocket, channel, schedule, job
 * trigger or scene worker, swarm bus, bidder, warden or session pruner, sweep, MCP server, A2A,
 * plugin or dynamic tool. That is what lets the apply rewrite the shared ledgers, the session store
 * and the schedules with no lock: no other writer of them runs. The user removes the variable and
 * restarts the gateway when the migration is done.
 */
let _maintenanceGateway: { stop(): Promise<void> } | null = null;

/** Test-only: stop the server a maintenance boot started. */
export async function stopMaintenanceBootForTests(): Promise<void> {
  await _maintenanceGateway?.stop();
  _maintenanceGateway = null;
}

async function runAccountMigrationMaintenanceBoot(): Promise<void> {
  log.warn("Maintenance boot for the account migration: only the migration is served; remove SAI_MAINTENANCE and restart when it is done");
  await initPostgresAudit();
  await initGraphSchema();
  await initSceneJobStore();
  if (process.env["DATABASE_URL"]?.trim()) {
    // The missions table's own init adds its account_id column; the migration only fills it in.
    const { getMissionStore } = await import("./swarm/mission-store.js");
    await getMissionStore();
  }
  await initSessionRedis();
  if (getConfig().auth?.enabled === true) {
    loadAccountRegistry();
    loadAccountTombstones();
  }
  const { createMaintenanceGateway } = await import("./gateway/maintenance-gateway.js");
  const gateway = createMaintenanceGateway();
  await gateway.start();
  _maintenanceGateway = gateway;

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, "Maintenance boot shutting down...");
    await gateway.stop();
    await shutdownSceneJobStore();
    await closeGraphDb();
    await flushSessionStore();
    await closeSessionRedis();
    await closePostgresAudit();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

function isDirectExecution(): boolean {
  const entrypoint = process.argv[1];
  if (!entrypoint) return false;
  return resolve(entrypoint) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  main().catch(err => {
    console.error("Fatal startup error:", err);
    process.exit(1);
  });
}
