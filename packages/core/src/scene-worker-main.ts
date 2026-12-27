import "dotenv/config";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { initPostgresAudit } from "./audit/postgres.js";
import { flushAuditLog } from "./audit/logger.js";
import { initProviders } from "./providers/index.js";
import { childLogger } from "./logger.js";
import { initMcpServers, shutdownMcpServers } from "./mcp/registry.js";
import { initSceneJobStore, shutdownSceneJobStore } from "./agent/jobs.js";
import { startSceneJobWorker, stopSceneJobWorker } from "./agent/scene-worker.js";
import { flushSessionStore } from "./agent/session.js";
import { startSwarmBus, stopSwarmBus } from "./swarm/bus.js";
import { startAutonomousBidding, stopAutonomousBidding } from "./swarm/bidding.js";
import { startEventLoopMonitor, stopEventLoopMonitor } from "./observability/event-loop-monitor.js";
import { startProviderActivityMonitor, stopProviderActivityMonitor } from "./observability/provider-activity-monitor.js";
import { startRecoveryMetrics, stopRecoveryMetrics } from "./observability/recovery-metrics.js";
import { loadConfig } from "./config/loader.js";
import { stopAllCronJobs } from "./runtime/scheduler.js";
import { relocateAccountWorkspaceState } from "./runtime/workspace-state-relocation.js";
import { assertRequiredExtensions, loadCoreExtensions, runExtensionBoot, runExtensionShutdown } from "./extension/loader.js";

import "./tools/filesystem.js";
import "./tools/shell.js";
import "./tools/ssh.js";
import "./tools/ssh-upload.js";
import "./tools/ssh-download.js";
import "./tools/service-check.js";
import "./tools/ansible.js";
import "./tools/ansible-task.js";
import "./tools/proxmox.js";
import "./tools/terraform.js";
import "./tools/kubernetes.js";
import "./tools/prometheus.js";
import "./tools/grafana.js";
import "./tools/github.js";
import "./tools/accessibility.js";
import "./tools/credentials.js";
import "./tools/sub-agent.js";
import "./tools/workflow-catalog.js";
import "./tools/memory.js";
import "./personality/service.js";
import "./tools/workspace-search.js";
import "./tools/web.js";
import "./tools/multimodal.js";
import "./tools/video.js";
import "./tools/document-output.js";
import "./tools/website.js";
import "./tools/extractors.js";
import "./tools/artifact-emitters.js";
import "./tools/office-output.js";
import "./tools/bundle-zip.js";
import "./tools/computer-use.js";
import "./tools/pentest.js";
import "./tools/telegram.js";
import "./tools/cron.js";
import "./tools/http-request.js";
import "./tools/git.js";
import "./tools/messaging.js";
import { syncWebhookTools } from "./tools/webhooks.js";

const log = childLogger("scene-worker:main");

export async function main() {
  const config = loadConfig();
  log.info({ model: config.agents.defaults.model.primary }, "Standalone scene worker starting");

  // A standalone worker runs sandboxes too, and may start before the gateway: the same one-time move
  // of each account's workspace state out of its root, before any of them (src/index.ts).
  await relocateAccountWorkspaceState(config.workspacePath);

  // The core extensions, as in the gateway: this process claims jobs from the same queue and runs them as agent
  // turns, so the extensions' tools, guardrails, LLM-boundary transformers and policies must be in place here too,
  // and their roles and credential backend: a job runs with its owner's role as the auth layer holds it
  // (agent/scene-worker.ts), a role nobody declares signs nobody in (gateway/auth.ts declaredRole), and an
  // extension's credential backend is the only store its accounts are in. Registered first (imports only), before
  // anything here runs work for an account; booted once providers are up, as the gateway does; checked before any
  // job or MCP bridge runs. `ctx.host` tells a boot hook to leave process-wide duties to the gateway.
  // The audit sink first, so the extensions' load and boot failures (and a refused start) reach it too.
  await initPostgresAudit();
  const extensions = await loadCoreExtensions({ host: "scene-worker" });
  if (extensions.loaded > 0 || extensions.failed > 0) log.info(extensions, "Core extension loader complete");

  startEventLoopMonitor();
  startProviderActivityMonitor();
  startRecoveryMetrics();
  await initProviders();
  await runExtensionBoot();
  await assertRequiredExtensions();
  syncWebhookTools();
  await initMcpServers();
  // No channel is started here: what people write there is the gateway's to answer, and both answered it. A job sends
  // over them all the same (channels/telegram.ts sendTelegramMessage, channels/discord.ts, channels/slack.ts).
  await startSwarmBus();
  startAutonomousBidding();
  await initSceneJobStore();
  await startSceneJobWorker();

  const shutdown = async (signal: string) => {
    log.info({ signal }, "Stopping standalone scene worker");
    stopEventLoopMonitor();
    stopProviderActivityMonitor();
    stopRecoveryMetrics();
    await stopSceneJobWorker();
    stopAutonomousBidding();
    await stopSwarmBus();
    await shutdownMcpServers();
    await shutdownSceneJobStore();
    await runExtensionShutdown();
    stopAllCronJobs();
    await flushAuditLog();
    // Session-store writes are coalesced (agent/session.ts): land the last window before exiting.
    await flushSessionStore();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  log.info("Standalone scene worker ready");
}

function isDirectExecution(): boolean {
  const entrypoint = process.argv[1];
  if (!entrypoint) return false;
  return resolve(entrypoint) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  main().catch(err => {
    console.error("Fatal scene worker startup error:", err);
    process.exit(1);
  });
}