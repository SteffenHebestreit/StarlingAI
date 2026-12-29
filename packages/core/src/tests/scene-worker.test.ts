import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { RunTurnOptions } from "../agent/turn-types.js";
import { PRODUCT } from "../product/index.js";
import { testAccount } from "./support/test-account.js";
import { freeTestPort } from "./support/free-port.js";

describe("scene job worker", () => {
  afterEach(async () => {
    try {
      const configLoader = await import("../config/loader.js");
      configLoader.resetConfigForTests();
    } catch {
      // ignore cleanup errors during module resets
    }

    try {
      const auth = await import("../gateway/auth.js");
      auth.resetAuthStateForTests();
    } catch {
      // ignore cleanup errors during module resets
    }

    try {
      const worker = await import("../agent/scene-worker.js");
      await worker.stopSceneJobWorker();
    } catch {
      // ignore cleanup errors during module resets
    }

    try {
      const jobs = await import("../agent/jobs.js");
      await jobs.resetJobsForTests();
    } catch {
      // ignore cleanup errors during module resets
    }

    try {
      const sessions = await import("../agent/session.js");
      for (const session of sessions.getAllSessions()) {
        sessions.endSession(session.id);
      }
    } catch {
      // ignore cleanup errors during module resets
    }

    delete process.env["SAI_CONFIG_PATH"];
    delete process.env["SAI_JWT_SECRET"];
    delete process.env["SAI_MASTER_KEY"];
    delete process.env["SAI_CRED_STORE"];
    delete process.env["SAI_AUDIT_LOG"];
    delete process.env["DATABASE_URL"];

    vi.resetModules();
    vi.doUnmock("../agent/runtime.js");
  });

  it("executes queued scene jobs and records progress", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-scene-worker-"));
    const configPath = join(tempDir, "starlingai.json");

    writeFileSync(configPath, JSON.stringify({
      gateway: {
        jwtSecret: "s".repeat(32),
        turnTimeoutMs: 30_000,
      },
      workspacePath: tempDir,
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;

    vi.doMock("../agent/runtime.js", () => ({
      runTurn: vi.fn(async (opts: Record<string, unknown>) => {
        const onToolCall = opts["onToolCall"] as ((name: string, args: Record<string, unknown>) => void) | undefined;
        const onToolResult = opts["onToolResult"] as ((name: string, result: string) => void) | undefined;

        onToolCall?.("web_search", { query: "latest release" });
        onToolResult?.("web_search", "ok");

        return {
          response: "done",
          toolCallsExecuted: 1,
          guardrailEvents: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          blocked: false,
        };
      }),
    }));

    try {
      const [{ createJob, getJob }, { runSceneJobWorkerTick }] = await Promise.all([
        import("../agent/jobs.js"),
        import("../agent/scene-worker.js"),
      ]);

      const job = await createJob({
        sceneName: "research_scene",
        userId: "scene:research_scene",
        task: "Find the current release status.",
        turnTimeoutMs: 30_000,
      });

      expect(job.status).toBe("queued");

      const started = await runSceneJobWorkerTick();
      expect(started).toBe(true);

      const completed = await waitForJobStatus(getJob, job.id, "completed");
      expect(completed.toolCallsExecuted).toBe(1);
      expect(completed.progress.toolCallsRequested).toBe(1);
      expect(completed.progress.toolCallsCompleted).toBe(1);
      expect(completed.progress.stage).toBe("completed");
    } finally {
      await flushAuditLogForTests();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("without a database, ends a job that is stopped with the gateway, and does not say that a person did it", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-scene-worker-stop-"));
    writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({ gateway: { jwtSecret: "s".repeat(32) }, workspacePath: tempDir }), "utf8");
    process.env["SAI_CONFIG_PATH"] = join(tempDir, "starlingai.json");
    vi.doMock("../agent/runtime.js", () => ({
      runTurn: ({ signal }: { signal: AbortSignal }) => new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve({
          response: "Request cancelled or timed out", blocked: true, toolCallsExecuted: 0, guardrailEvents: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        }));
      }),
    }));
    try {
      const jobs = await import("../agent/jobs.js");
      const worker = await import("../agent/scene-worker.js");
      const job = await jobs.createJob({ sceneName: "long_scene", userId: "scene:long_scene", task: "Watch the kiln.", turnTimeoutMs: 30_000 });
      await worker.runSceneJobWorkerTick();
      await worker.stopSceneJobWorker();
      expect(await jobs.getJob(job.id)).toMatchObject({
        status: "cancelled", error: "Scene job stopped together with the gateway, which keeps no jobs without a database",
      });
    } finally {
      await flushAuditLogForTests();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("resumes a workflow from its checkpoint instead of re-running completed steps (B31)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-scene-resume-"));
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      gateway: { jwtSecret: "s".repeat(32), turnTimeoutMs: 30_000 },
      workspacePath: tempDir,
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;

    // Record every step task runTurn is actually invoked for, so we can prove the
    // already-completed step is NOT re-executed (and its approval not re-prompted).
    const ranTasks: string[] = [];
    vi.doMock("../agent/runtime.js", () => ({
      runTurn: vi.fn(async (opts: Record<string, unknown>) => {
        ranTasks.push(String(opts["userMessage"] ?? ""));
        return { response: `did:${opts["userMessage"]}`, toolCallsExecuted: 0, guardrailEvents: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, blocked: false };
      }),
    }));

    try {
      const [{ createJob, getJob, saveWorkflowCheckpoint }, { runSceneJobWorkerTick }] = await Promise.all([
        import("../agent/jobs.js"),
        import("../agent/scene-worker.js"),
      ]);

      const job = await createJob({
        sceneName: "wf",
        userId: "scene:wf",
        turnTimeoutMs: 30_000,
        steps: [
          // Step A is an APPROVAL step that already fully completed in a prior (crashed) run.
          { sceneName: "wf", label: "Step A", task: "alpha", humanInLoopSteps: ["approve"] },
          { sceneName: "wf", label: "Step B", task: "beta" },
        ],
      });

      // Simulate the prior worker: step A ran to completion (approval granted + executed)
      // and was checkpointed onto the payload before the worker died.
      await saveWorkflowCheckpoint(job.id, [
        { response: "did:alpha", toolCallsExecuted: 0, guardrailEvents: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, blocked: false },
      ]);

      const started = await runSceneJobWorkerTick();
      expect(started).toBe(true);

      await waitForJobStatus(getJob, job.id, "completed");
      const full = await getJob(job.id);

      // Step A (the approval step) was skipped — only step B executed on resume.
      expect(ranTasks).toEqual(["beta"]);
      // The final response merged the RESTORED step A with the newly-run step B.
      expect(full?.response).toContain("did:alpha");
      expect(full?.response).toContain("did:beta");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("marks a queued scene's task, and each job step's, as its own workflow text for the input guardrail", async () => {
    // The guardrail trusts that text, and only that: a client's chat into the same session is
    // screened like any message (agent/turn-prepare.ts, tests/scene-input-trust.test.ts).
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-scene-worker-trust-"));
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      gateway: { jwtSecret: "s".repeat(32), turnTimeoutMs: 30_000 },
      workspacePath: tempDir,
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;

    const turns: Array<{ userMessage: unknown; channel: unknown; trusted: unknown }> = [];
    vi.doMock("../agent/runtime.js", () => ({
      runTurn: vi.fn(async (opts: Record<string, unknown>) => {
        turns.push({
          userMessage: opts["userMessage"],
          channel: (opts["session"] as { channel?: string } | undefined)?.channel,
          trusted: opts["_trustedWorkflowInput"],
        });
        return { response: "done", toolCallsExecuted: 0, guardrailEvents: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, blocked: false };
      }),
    }));

    try {
      const [{ createJob, getJob }, { runSceneJobWorkerTick }] = await Promise.all([
        import("../agent/jobs.js"),
        import("../agent/scene-worker.js"),
      ]);

      const scene = await createJob({ sceneName: "brief", userId: "scene:brief", task: "Write the brief.", turnTimeoutMs: 30_000 });
      expect(await runSceneJobWorkerTick()).toBe(true);
      await waitForJobStatus(getJob, scene.id, "completed");

      const job = await createJob({
        sceneName: "packet",
        definitionType: "job",
        userId: "job:packet",
        turnTimeoutMs: 30_000,
        steps: [
          { sceneName: "brief", label: "Brief", task: "Write the brief." },
          { sceneName: "review", label: "Review", task: "Review the brief." },
        ],
      });
      expect(await runSceneJobWorkerTick()).toBe(true);
      await waitForJobStatus(getJob, job.id, "completed");

      expect(turns).toEqual([
        { userMessage: "Write the brief.", channel: "scene", trusted: true },
        { userMessage: "Write the brief.", channel: "scene", trusted: true },
        { userMessage: "Review the brief.", channel: "scene", trusted: true },
      ]);
    } finally {
      await flushAuditLogForTests();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("queues jobs via the gateway and supports cancellation", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-scene-cancel-"));
    const port = await freeTestPort();
    const configPath = join(tempDir, "starlingai.json");

    writeFileSync(configPath, JSON.stringify({
      gateway: {
        port,
        jwtSecret: "t".repeat(32),
        turnTimeoutMs: 30_000,
      },
      workspacePath: tempDir,
      scenes: {
        slow_scene: {
          description: "Slow scene",
          task: "Keep working until cancelled.",
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    process.env["SAI_MASTER_KEY"] = "m".repeat(32);
    process.env["SAI_CRED_STORE"] = join(tempDir, PRODUCT.stateDirName, "credentials.enc");
    process.env["SAI_AUDIT_LOG"] = join(tempDir, PRODUCT.stateDirName, "audit.jsonl");

    vi.doMock("../agent/runtime.js", () => ({
      runTurn: vi.fn((opts: Record<string, unknown>) => {
        const signal = opts["signal"] as AbortSignal;
        return new Promise((_resolve, reject) => {
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }),
    }));

    let gateway: { start: () => Promise<void>; stop: () => Promise<void> } | null = null;

    try {
      const configLoader = await import("../config/loader.js");

      configLoader.resetConfigForTests();
      configLoader.loadConfig();

      const [{ createGateway }, auth, worker] = await Promise.all([
        import("../gateway/index.js"),
        import("../gateway/auth.js"),
        import("../agent/scene-worker.js"),
      ]);

      gateway = createGateway();
      await gateway.start();
      await worker.startSceneJobWorker();

      const baseUrl = `http://127.0.0.1:${port}`;
      await waitForHealth(`${baseUrl}/healthz`);
      const token = await auth.createToken("admin", { role: "admin" });

      const runResponse = await fetch(`${baseUrl}/api/scenes/slow_scene/run`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ params: {} }),
      });
      expect(runResponse.status).toBe(200);

      const runBody = await runResponse.json() as { jobId: string; status: string };
      expect(runBody.status).toBe("queued");

      await waitForApiJobStatus(baseUrl, token, runBody.jobId, "running");

      const cancelResponse = await fetch(`${baseUrl}/api/scenes/jobs/${runBody.jobId}/cancel`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      expect(cancelResponse.status).toBe(200);

      const cancelled = await waitForApiJobStatus(baseUrl, token, runBody.jobId, "cancelled");
      expect(cancelled.error).toContain("cancelled");
      expect(cancelled.progress.stage).toBe("cancelled");
    } finally {
      if (gateway) await gateway.stop();
      await flushAuditLogForTests();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("withdraws what a step asked its approval channel when the run is stopped gracefully, and says so in the job", async () => {
    const asked: string[] = [];
    const channel = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
      req.on("end", () => {
        asked.push((JSON.parse(body) as { toolName: string }).toolName);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => channel.listen(0, "127.0.0.1", resolve));
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-scene-channel-"));
    writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({
      gateway: { jwtSecret: "s".repeat(32), turnTimeoutMs: 30_000, publicUrl: "http://127.0.0.1:9" },
      workspacePath: tempDir,
      approvalChannels: {
        chief: { type: "outbound_webhook", url: `http://127.0.0.1:${(channel.address() as AddressInfo).port}/approve`, secret: "outbound-secret-0123456789", timeoutMs: 60_000 },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = join(tempDir, "starlingai.json");

    let run = "";
    let told: unknown;
    let goOn!: () => void;
    const seen = new Promise<void>((resolve) => { goOn = resolve; });
    vi.doMock("../agent/runtime.js", () => ({
      runTurn: vi.fn(async (opts: RunTurnOptions) => {
        run = opts.session.id;
        const { whilePersonDecides } = await import("../agent/user-input-broker.js");
        // As executeTool asks. The run then answers with what it has.
        told = await whilePersonDecides({ sessionId: run }, (signal) => opts.approvalCallback!("send_letter", {}, { humanInLoopStep: true, signal }))
          .catch((err: Error) => err.message);
        await seen;
        return { response: "done", toolCallsExecuted: 0, guardrailEvents: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, blocked: false };
      }),
    }));

    try {
      const { createJob, getJob } = await import("../agent/jobs.js");
      const { runSceneJobWorkerTick } = await import("../agent/scene-worker.js");
      const { longRunningGenerationManager } = await import("../agent/long-running-generation.js");
      const { listPendingApprovals } = await import("../approval/store.js");
      const job = await createJob({
        sceneName: "referral_scene", userId: "scene:referral_scene", task: "Send the referral.", turnTimeoutMs: 30_000,
        humanInLoopSteps: ["send_letter"], approvalChannel: "chief",
      });
      expect(await runSceneJobWorkerTick()).toBe(true);
      await vi.waitFor(() => expect(asked).toEqual(["send_letter"]), { timeout: 10_000 });
      expect(listPendingApprovals()).toHaveLength(1);
      expect((await getJob(job.id))?.progress.lastEventType).toBe("approval_requested");

      longRunningGenerationManager.requestStop(run, "user_cancel:mira", "mira");
      await vi.waitFor(async () => expect((await getJob(job.id))?.progress.lastEventType).toBe("approval_cancelled"), { timeout: 5_000 });
      expect(listPendingApprovals()).toEqual([]);
      expect(told).toContain("approval was withdrawn");

      goOn();
      await waitForJobStatus(getJob, job.id, "completed");
    } finally {
      goOn();
      channel.closeAllConnections();
      await new Promise<void>((resolve) => channel.close(() => resolve()));
      await flushAuditLogForTests();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("executes webhook-authenticated scene jobs and persists completion audit events", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-scene-webhook-"));
    const port = await freeTestPort();
    const configPath = join(tempDir, "starlingai.json");
    const auditLogPath = join(tempDir, PRODUCT.stateDirName, "audit.jsonl");

    writeFileSync(configPath, JSON.stringify({
      gateway: {
        port,
        jwtSecret: "u".repeat(32),
        turnTimeoutMs: 30_000,
      },
      workspacePath: tempDir,
      scenes: {
        webhook_scene: {
          description: "Webhook-only scene",
          task: "Analyze {{topic|routing}} thoroughly.",
          webhookKey: "webhook-scene-key-123456",
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    process.env["SAI_MASTER_KEY"] = "m".repeat(32);
    process.env["SAI_CRED_STORE"] = join(tempDir, PRODUCT.stateDirName, "credentials.enc");
    process.env["SAI_AUDIT_LOG"] = auditLogPath;

    vi.doMock("../agent/runtime.js", () => ({
      runTurn: vi.fn(async () => ({
        response: "scene completed",
        toolCallsExecuted: 0,
        guardrailEvents: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        blocked: false,
      })),
    }));

    let gateway: { start: () => Promise<void>; stop: () => Promise<void> } | null = null;

    try {
      const configLoader = await import("../config/loader.js");

      configLoader.resetConfigForTests();
      configLoader.loadConfig();

      const [{ createGateway }, worker, audit, jobs] = await Promise.all([
        import("../gateway/index.js"),
        import("../agent/scene-worker.js"),
        import("../audit/logger.js"),
        import("../agent/jobs.js"),
      ]);

      gateway = createGateway();
      await gateway.start();
      await worker.startSceneJobWorker();

      const baseUrl = `http://127.0.0.1:${port}`;
      await waitForHealth(`${baseUrl}/healthz`);

      const runResponse = await fetch(`${baseUrl}/api/scenes/webhook_scene/run?key=webhook-scene-key-123456`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          params: { topic: "delegation" },
        }),
      });
      expect(runResponse.status).toBe(200);

      const runBody = await runResponse.json() as { jobId: string; status: string };
      expect(runBody.status).toBe("queued");

      const completed = await waitForJobStatus(jobs.getJob, runBody.jobId, "completed");
      expect(completed.progress.stage).toBe("completed");

      await audit.flushAuditLog();

      const completionEvents = readAuditEvents(auditLogPath).filter((event) => event.type === "scene_job_completed");
      expect(completionEvents).toHaveLength(1);
      expect(completionEvents[0]).toMatchObject({
        channel: "scene",
        severity: "info",
        data: {
          jobId: runBody.jobId,
          sceneName: "webhook_scene",
          status: "completed",
          blocked: false,
          toolCallsExecuted: 0,
        },
      });
    } finally {
      if (gateway) await gateway.stop();
      await flushAuditLogForTests();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // A job queued before account ids names its owner by name alone. Under multi-user auth its
  // session could not be opened for an account's username (the derivation refuses the name), and
  // the throw came before any handler: the job stayed running, the stale-job recovery queued it
  // again, and it threw again, for good. Such a job, and one whose session cannot be opened, ends
  // failed before it starts.
  it("fails a job queued before account ids, and one whose session cannot be opened, instead of leaving them running", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-scene-legacy-"));
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      gateway: { jwtSecret: "s".repeat(32), turnTimeoutMs: 30_000 },
      workspacePath: tempDir,
      auth: { enabled: true, provider: "builtin", users: [testAccount("alice").record] },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    const runTurn = vi.fn(async () => ({ response: "ran", toolCallsExecuted: 0, guardrailEvents: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, blocked: false }));
    vi.doMock("../agent/runtime.js", () => ({ runTurn }));

    try {
      const [{ createJob, getJob }, { runSceneJobWorkerTick, LEGACY_JOB_REFUSAL }, sessions] = await Promise.all([
        import("../agent/jobs.js"),
        import("../agent/scene-worker.js"),
        import("../agent/session.js"),
      ]);

      // An account's username, and a name nobody holds: both are the name alone.
      for (const userId of ["alice", "bob"]) {
        const job = await createJob({ sceneName: "nightly", userId, task: "Summarise the day.", turnTimeoutMs: 30_000 });
        expect(await runSceneJobWorkerTick()).toBe(true);
        await waitForJobStatus(getJob, job.id, "failed");
        expect((await getJob(job.id))?.error).toBe(LEGACY_JOB_REFUSAL);
        // No session was opened for it: none named by the name alone, and none for the job.
        expect(sessions.getSessionRecord(job.sessionId)).toBeUndefined();
      }

      // An owner whose session cannot be opened (an account id that is not one) fails too.
      const broken = await createJob({ sceneName: "nightly", userId: "alice", account: "not an id", task: "x", turnTimeoutMs: 30_000 });
      expect(await runSceneJobWorkerTick()).toBe(true);
      await waitForJobStatus(getJob, broken.id, "failed");
      expect((await getJob(broken.id))?.error).toMatch(/^The job's session could not be opened: .*not an account id/);

      expect(runTurn).not.toHaveBeenCalled();
    } finally {
      await flushAuditLogForTests();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

async function waitForHealth(url: string): Promise<void> {
  const deadline = Date.now() + 15_000;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // gateway still starting
    }

    await sleep(100);
  }

  throw new Error(`Gateway did not become ready: ${url}`);
}

describe("a process that runs nothing but the scene job worker", () => {
  it("lives on while the worker waits for a job, and ends once the worker is stopped", () => {
    const dir = mkdtempSync(join(tmpdir(), "scene-worker-alone-"));
    // Like a standalone worker without a job while Postgres is restarted: no connection is open, since the job
    // store is in memory. The timer that stops the worker holds no process, so it fires only if the worker does.
    const script = join(dir, "worker-alone.mjs");
    writeFileSync(script, `
      import { startSceneJobWorker, stopSceneJobWorker } from ${JSON.stringify(new URL("../agent/scene-worker.ts", import.meta.url).href)};
      await startSceneJobWorker();
      setTimeout(async () => { await stopSceneJobWorker(); console.log("stopped when told to"); }, 1_500).unref();
    `, "utf8");
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    try {
      const run = spawnSync(process.execPath, ["--import", tsx, script], {
        cwd: dir,
        env: { ...process.env, DATABASE_URL: "", LOG_LEVEL: "silent", SAI_SESSION_STORE: join(dir, "sessions.json") },
        encoding: "utf8",
        timeout: 100_000,
      });
      expect(run.stdout, run.stderr).toContain("stopped when told to");
      expect(run.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

async function waitForJobStatus(
  getJob: (id: string) => Promise<{ status: string; toolCallsExecuted?: number; progress: { stage: string; toolCallsRequested: number; toolCallsCompleted: number } } | undefined>,
  jobId: string,
  expectedStatus: string,
): Promise<{ status: string; toolCallsExecuted?: number; progress: { stage: string; toolCallsRequested: number; toolCallsCompleted: number } }> {
  const deadline = Date.now() + 10_000;

  while (Date.now() < deadline) {
    const job = await getJob(jobId);
    if (job?.status === expectedStatus) return job;
    await sleep(50);
  }

  throw new Error(`Job ${jobId} did not reach ${expectedStatus}`);
}

async function waitForApiJobStatus(
  baseUrl: string,
  token: string,
  jobId: string,
  expectedStatus: string,
): Promise<{ status: string; error?: string; progress: { stage: string } }> {
  const deadline = Date.now() + 15_000;

  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/api/scenes/jobs/${jobId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (response.ok) {
      const job = await response.json() as { status: string; error?: string; progress: { stage: string } };
      if (job.status === expectedStatus) return job;
    }

    await sleep(100);
  }

  throw new Error(`Job ${jobId} did not reach ${expectedStatus}`);
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

function readAuditEvents(auditLogPath: string): Array<{
  type: string;
  severity?: string;
  channel?: string;
  data?: Record<string, unknown>;
}> {
  if (!existsSync(auditLogPath)) return [];
  return readFileSync(auditLogPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as {
      type: string;
      severity?: string;
      channel?: string;
      data?: Record<string, unknown>;
    });
}

async function flushAuditLogForTests(): Promise<void> {
  try {
    const audit = await import("../audit/logger.js");
    await audit.flushAuditLog();
  } catch {
    // Some tests may not load the audit logger.
  }
}