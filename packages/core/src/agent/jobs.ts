import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import pg from "pg";
import type { TurnOutput, TurnPerformanceMetrics } from "./runtime.js";
import { childLogger } from "../logger.js";
import { publishNotification } from "../runtime/notifications.js";
import type { Identity, PrincipalKind } from "../runtime/accounts.js";
import { multiUserAuthActive, ownsRecord } from "../runtime/user-scope.js";

const log = childLogger("agent:jobs");

// In-process wake signal so a freshly-enqueued job is claimed immediately instead
// of waiting up to the worker's poll interval. The poll timer stays as a backstop
// (and covers a cross-process standalone worker). Disable via SAI_JOB_WAKE_DISABLED=1.
const _jobQueuedEmitter = new EventEmitter();
_jobQueuedEmitter.setMaxListeners(50);
export function onJobQueued(listener: () => void): () => void {
  _jobQueuedEmitter.on("queued", listener);
  return () => { _jobQueuedEmitter.off("queued", listener); };
}
const { Pool } = pg;
const STALE_JOB_MS = 120_000;

export type JobStatus = "queued" | "running" | "cancelling" | "cancelled" | "completed" | "failed";

export interface SceneJobProgress {
  stage: string;
  message?: string;
  percent?: number;
  totalSteps?: number;
  completedSteps?: number;
  currentStep?: string;
  toolCallsRequested: number;
  toolCallsCompleted: number;
  approvalsRequested: number;
  subAgentsStarted: number;
  swarmTasksTotal: number;
  swarmTasksCompleted: number;
  lastEventAt: string;
  lastEventType?: string;
  currentTool?: string;
  currentAgent?: string;
}

export interface SceneJob {
  id: string;
  sceneName: string;
  definitionType?: "scene" | "job";
  sessionId: string;
  userId?: string;
  /** The account the run belongs to, by its immutable id (the account_id column). */
  account?: string;
  /** Set instead of `account` for a principal's run (a bootstrap token, a scene, job or channel
   *  trigger); kept in the payload. A job with a userId and neither predates account ids. */
  principal?: PrincipalKind;
  status: JobStatus;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  response?: string;
  toolCallsExecuted?: number;
  blocked?: boolean;
  performance?: TurnPerformanceMetrics;
  error?: string;
  progress: SceneJobProgress;
}

export interface JobExecutionStep {
  sceneName: string;
  label: string;
  task: string;
  params?: Record<string, string>;
  allowedAgents?: string[];
  humanInLoopSteps?: string[];
  approvalChannel?: string;
}

export interface SceneJobPayload {
  definitionType?: "scene" | "job";
  task?: string;
  steps?: JobExecutionStep[];
  allowedAgents?: string[];
  humanInLoopSteps?: string[];
  approvalChannel?: string;
  approvalTimeoutMs?: number;
  params?: Record<string, string>;
  turnTimeoutMs: number;
  /** The principal kind of the run's owner (SceneJob.principal): the table has no column for it. */
  principal?: PrincipalKind;
  /**
   * The role the signed-in person who queued the run held then (CreateSceneJobInput.requestedByRole).
   * The worker does not run on it: it resolves the owner's role as the auth layer holds it when the
   * run starts. Its presence marks a run a person queued (or a run of a schedule a person made); a
   * configured cron, webhook-key or channel run has none and runs with no role, as before.
   */
  requestedByRole?: string;
  /** The scheduled task this run is one run of (runtime/scheduled-tasks.ts): the worker hands the
   *  run's end to runtime/follow-up.ts, which counts it and posts what it found. */
  scheduleId?: string;
  /**
   * Resumable-workflow checkpoint (B31): the outputs of steps that have FULLY completed,
   * persisted after each step. On worker recovery the workflow restores these and resumes
   * at the next step instead of re-running from step 0 (which duplicates side effects). A
   * persisted entry is the completion marker that makes skipping a step — including an
   * approval/humanInLoop step — safe: a step is only ever skipped because its result is
   * here, i.e. it already ran to completion (approval granted + executed). Lives on the
   * payload (which recoverStaleJobs preserves) so the UI-facing progress stays lean.
   */
  completedStepResults?: TurnOutput[];
  /**
   * How often the job was started without getting any further: since it was queued, or from the run on that
   * noted its last step. Every claim counts as one, and a start that a stop of the worker on purpose cut off
   * as less (noteSceneWorkerStop). The worker gives up a job that was started too often (agent/scene-worker.ts).
   * One queued before this was counted has none and begins at zero. The store in memory counts none: its jobs
   * end with the process.
   */
  starts?: number;
}

export interface CreateSceneJobInput {
  sceneName: string;
  definitionType?: "scene" | "job";
  userId?: string;
  /** With `userId`, from one identity (runtime/accounts.ts): the owner's account id ... */
  account?: string;
  /** ... or principal kind. */
  principal?: PrincipalKind;
  task?: string;
  steps?: JobExecutionStep[];
  allowedAgents?: string[];
  humanInLoopSteps?: string[];
  approvalChannel?: string;
  approvalTimeoutMs?: number;
  params?: Record<string, string>;
  turnTimeoutMs: number;
  /** Set by the scheduled-task runner: the schedule this run belongs to. */
  scheduleId?: string;
  /** Set by a surface a person queued the run from (the /job command, the scene and job run
   *  routes) and by the scheduled-task runner for a schedule a person made: the role they signed
   *  in with. See SceneJobPayload.requestedByRole. */
  requestedByRole?: string;
}

export interface ClaimedSceneJob extends SceneJob {
  payload: SceneJobPayload;
  claimedBy?: string;
  claimedAt?: string;
  heartbeatAt?: string;
  cancelRequestedAt?: string;
}

/** How a job stands for the worker that runs it: still its own, to be stopped because a person asked for
 *  that, or claimed by another worker after it had been put back into the queue. One that is gone counts as
 *  taken over: only an ended job can be deleted, so it has ended without this worker. */
export type JobStanding = "running" | "cancelled" | "taken over";

/** What the run of a job came back with. */
export interface SceneJobResult {
  response: string;
  toolCallsExecuted: number;
  /** The run gave up: the job counts as failed. */
  blocked: boolean;
  /** Why, when no guardrail did that: the model could not be reached, a rate limit or a budget was used up. */
  gaveUpBecause?: string;
  performance?: TurnPerformanceMetrics;
}

interface SceneJobStore {
  createJob(input: CreateSceneJobInput): Promise<SceneJob>;
  listJobs(opts?: ListJobsOptions): Promise<SceneJob[]>;
  getJob(id: string): Promise<SceneJob | undefined>;
  claimNextJob(workerId: string, runningHere: readonly string[]): Promise<ClaimedSceneJob | undefined>;
  /** Changes nothing on a job that another worker than `workerId` has claimed. */
  updateProgress(id: string, patch: Partial<SceneJobProgress>, workerId: string): Promise<void>;
  // The checkpoint and the three ends of a job return whether they were written: not when the job is gone,
  // nor, given the worker that runs it, when another worker has claimed it by then. An end claims the job as
  // well: when two workers came back from an outage with a run of it, both told its owner how it had ended.
  /** Persist the resumable-workflow checkpoint (completed step outputs) onto the payload. */
  saveWorkflowCheckpoint(id: string, completedStepResults: TurnOutput[], workerId?: string, starts?: number): Promise<boolean>;
  heartbeatJob(id: string, workerId: string, goesOn: () => boolean): Promise<JobStanding>;
  noteWorkerStop(workerId: string, countsAs: number, except: string | undefined): Promise<void>;
  /** Puts a job that `workerId` runs back into the queue. False when it is not that worker's to run any more, or
   *  when no queue outlives the process. */
  releaseJob(id: string, workerId: string, message: string): Promise<boolean>;
  /** `changed` is false for a job that has ended or is being cancelled already: there was nothing to cancel. */
  cancelJob(id: string): Promise<{ job: SceneJob; changed: boolean; scheduleId?: string } | undefined>;
  openScheduleIds(): Promise<string[]>;
  markCancelled(id: string, reason: string, workerId?: string): Promise<boolean>;
  completeJob(id: string, result: SceneJobResult, workerId?: string): Promise<boolean>;
  failJob(id: string, error: string, workerId?: string): Promise<boolean>;
  /**
   * Remove a finished job from the store. Returns true if the row was deleted,
   * false if no such job exists OR the job is still active (queued/running/
   * cancelling) — callers must cancel an active job first.
   */
  deleteJob(id: string): Promise<boolean>;
  hasStaleJobs(staleMs: number): Promise<boolean>;
  recoverStaleJobs(runningHere: readonly string[], staleMs: number): Promise<number>;
  close(): Promise<void>;
  reset?(): Promise<void>;
}

interface StoredSceneJob extends SceneJob {
  payload: SceneJobPayload;
  claimedBy?: string;
  claimedAt?: string;
  heartbeatAt?: string;
  cancelRequestedAt?: string;
}

interface SceneJobRow {
  id: string;
  scene_name: string;
  definition_type: string | null;
  session_id: string;
  user_id: string | null;
  account_id?: string | null;
  status: JobStatus;
  created_at: string | Date;
  started_at: string | Date | null;
  completed_at: string | Date | null;
  claimed_by: string | null;
  claimed_at: string | Date | null;
  heartbeat_at: string | Date | null;
  cancel_requested_at: string | Date | null;
  response: string | null;
  tool_calls_executed: number | null;
  blocked: boolean | null;
  error: string | null;
  performance: TurnPerformanceMetrics | null;
  progress: unknown;
  payload: unknown;
}

let _storePromise: Promise<SceneJobStore> | null = null;

export async function initSceneJobStore(): Promise<void> {
  await getStore();
}

export async function shutdownSceneJobStore(): Promise<void> {
  if (!_storePromise) return;
  const store = await _storePromise;
  await store.close();
  _storePromise = null;
}

export async function createJob(input: CreateSceneJobInput): Promise<SceneJob> {
  const job = await (await getStore()).createJob(input);
  if (process.env["SAI_JOB_WAKE_DISABLED"] !== "1") {
    try { _jobQueuedEmitter.emit("queued"); } catch { /* a listener must never break enqueue */ }
  }
  return job;
}

/** Which jobs a listing returns: the newest `limit` (default 50, at most 200) of those with the
 *  given status and, when `owner` is set, run as that identity. Both filters apply before the
 *  limit. */
export interface ListJobsOptions {
  limit?: number;
  status?: JobStatus;
  /**
   * Only the runs this identity owns (runtime/user-scope.ts ownsRecord): an account's by its id, a
   * principal's by its kind and name. It was the username the runs were made as, so an account
   * created again under a deleted one's name listed the old one's runs. A run from before account
   * ids, or made as nobody, is nobody's here.
   */
  owner?: Identity;
}

export async function listJobs(opts?: ListJobsOptions): Promise<SceneJob[]> {
  return (await getStore()).listJobs(opts);
}

export async function getJob(id: string): Promise<SceneJob | undefined> {
  return (await getStore()).getJob(id);
}

/**
 * Claims the job that has waited longest, which counts as a start of it (SceneJobPayload.starts). The jobs the
 * worker still has a run of (`runningHere`) are left out: one that is back in the queue is not started again
 * while that run goes on (heartbeatJob).
 */
export async function claimNextJob(workerId: string, runningHere: readonly string[] = []): Promise<ClaimedSceneJob | undefined> {
  return (await getStore()).claimNextJob(workerId, runningHere);
}

export async function updateJobProgress(id: string, patch: Partial<SceneJobProgress>, workerId: string): Promise<void> {
  await (await getStore()).updateProgress(id, patch, workerId);
}

/** Notes which steps of a workflow are done, for the worker that takes it up again. False as for the end of a
 *  job (markJobCancelled): what another worker has noted stands. `starts` is how often what is left of the job
 *  was started: once, by the run that notes this, or not at all when that run stops here. */
export async function saveWorkflowCheckpoint(id: string, completedStepResults: TurnOutput[], workerId?: string, starts = 1): Promise<boolean> {
  return (await getStore()).saveWorkflowCheckpoint(id, completedStepResults, workerId, starts);
}

/** Renews the sign of life of a job that `workerId` runs, and returns how the job stands for that worker. One
 *  that was put back into the queue while the worker could not renew it is its own again, unless another worker
 *  has claimed it, or its run no longer `goesOn`: then the worker has put it there itself, as it was stopped. */
export async function heartbeatJob(id: string, workerId: string, goesOn: () => boolean = () => true): Promise<JobStanding> {
  return (await getStore()).heartbeatJob(id, workerId, goesOn);
}

/** Notes in the jobs that `workerId` runs that it is being stopped: this start of them counts as `countsAs`, not
 *  as one (SceneJobPayload.starts), but for the job `except`. */
export async function noteSceneWorkerStop(workerId: string, countsAs: number, except?: string): Promise<void> {
  await (await getStore()).noteWorkerStop(workerId, countsAs, except);
}

/**
 * Puts a job back into the queue whose run ended because `workerId` is being stopped: the next worker runs it,
 * a workflow from the first step on that is not noted as done. False when that is not to be: a person has
 * asked to cancel it, another worker has claimed it, or the jobs are kept in this process's memory alone.
 */
export async function releaseSceneJob(id: string, workerId: string): Promise<boolean> {
  return (await getStore()).releaseJob(id, workerId, "Stopped together with the gateway. It goes on as soon as a worker is back");
}

/** The schedules with a run that has not ended, whichever process queued it. */
export async function openScheduleIds(): Promise<string[]> {
  return (await getStore()).openScheduleIds();
}

export async function cancelJob(id: string): Promise<SceneJob | undefined> {
  const store = await getStore();
  const result = await store.cancelJob(id);
  if (!result) return undefined;
  const { job, changed, scheduleId } = result;
  // Cancelled in the queue, it has no worker that does what follows from its end. It can have run before: one that
  // was stopped with its gateway waits there, with its session open.
  if (changed && job.status === "cancelled") {
    const [{ archiveSession }, { settleScheduledRun }] = await Promise.all([import("./session.js"), import("../runtime/follow-up.js")]);
    archiveSession(job.sessionId);
    await settleScheduledRun({ id: job.id, scheduleId }, { kind: "cancelled" });
  }
  if (changed) {
    publishNotification({
      title: job.status === "cancelled" ? "Job cancelled" : "Job cancellation requested",
      message: `${job.sceneName} ${job.status === "cancelled" ? "was cancelled" : "is being cancelled"}.`,
      level: "info",
      category: "job",
      sessionId: job.sessionId,
      jobId: job.id,
      targetPath: "/jobs",
      sticky: job.status === "cancelling",
      ...jobNotificationOwnerField(job),
    });
  }
  return job;
}

/**
 * Cancels every queued and running job of an account that was deleted or retired: a queued one
 * before it runs, a running one through its worker, as a cancel from the dashboard does. They ran
 * on as an account nobody can sign in as any more, in storage nobody can reach. Matched by the
 * account id (account_id in Postgres), never by name. Returns the ids it cancelled.
 */
export async function cancelAccountJobs(account: string): Promise<string[]> {
  const owner: Identity = { account };
  const cancelled: string[] = [];
  const seen = new Set<string>();
  for (const status of ["queued", "running"] as const) {
    // A listing returns at most 200; each round cancels what it lists, so the next lists the rest.
    // Bounded, should a job keep its status after a cancel.
    for (let round = 0; round < 50; round += 1) {
      const page = (await listJobs({ owner, status, limit: 200 })).filter((job) => !seen.has(job.id));
      if (page.length === 0) break;
      for (const job of page) {
        seen.add(job.id);
        const result = await cancelJob(job.id);
        if (result?.status === "cancelled" || result?.status === "cancelling") cancelled.push(job.id);
      }
    }
  }
  return cancelled;
}

/**
 * Ends a job, as completeJob and failJob below do, and tells its owner. A worker names itself: false means
 * that the job is no longer its own, claimed by another worker or gone, so nothing was written and nobody was
 * told. A worker that was cut off from the database learns of that only when it is back. It wrote the end of
 * its own run over the other one's, and the job was reported twice.
 */
export async function markJobCancelled(id: string, reason: string, workerId?: string): Promise<boolean> {
  const store = await getStore();
  if (!await store.markCancelled(id, reason, workerId)) return false;
  const job = await store.getJob(id);
  if (job) {
    publishNotification({
      title: "Job cancelled",
      message: `${job.sceneName} was cancelled. ${reason}`,
      level: "warn",
      category: "job",
      sessionId: job.sessionId,
      jobId: job.id,
      targetPath: "/jobs",
      sticky: true,
      ...jobNotificationOwnerField(job),
    });
  }
  return true;
}

export async function completeJob(id: string, result: SceneJobResult, workerId?: string): Promise<boolean> {
  const store = await getStore();
  if (!await store.completeJob(id, result, workerId)) return false;
  const job = await store.getJob(id);
  if (job) {
    const failure = result.blocked ? result.gaveUpBecause : undefined;
    publishNotification({
      title: failure ? "Job failed" : result.blocked ? "Job blocked" : "Job completed",
      message: failure
        ? `${job.sceneName} failed. ${failure}`
        : result.blocked ? `${job.sceneName} was blocked by guardrails.` : `${job.sceneName} finished successfully.`,
      level: failure ? "error" : result.blocked ? "warn" : "success",
      category: "job",
      sessionId: job.sessionId,
      jobId: job.id,
      targetPath: "/jobs",
      sticky: result.blocked,
      ...jobNotificationOwnerField(job),
    });
  }
  return true;
}

export async function failJob(id: string, error: string, workerId?: string): Promise<boolean> {
  const store = await getStore();
  if (!await store.failJob(id, error, workerId)) return false;
  const job = await store.getJob(id);
  if (job) {
    publishNotification({
      title: "Job failed",
      message: `${job.sceneName} failed. ${error}`,
      level: "error",
      category: "job",
      sessionId: job.sessionId,
      jobId: job.id,
      targetPath: "/jobs",
      sticky: true,
      ...jobNotificationOwnerField(job),
    });
  }
  return true;
}

/**
 * Delete a finished scene-job execution row from the store. Refuses to delete
 * an active job (queued/running/cancelling) — cancel it first. Returns true on
 * success, false if not found or still active.
 */
export async function deleteSceneJob(id: string): Promise<boolean> {
  return (await getStore()).deleteJob(id);
}

/** Whether there is a job whose worker has given no sign of life for `staleMs`. */
export async function hasStaleSceneJobs(staleMs = STALE_JOB_MS): Promise<boolean> {
  return (await getStore()).hasStaleJobs(staleMs);
}

/**
 * Puts the jobs back into the queue whose worker has given no sign of life for `staleMs`, except those
 * the calling worker runs itself (`runningHere`): one put back while it runs is started a second time.
 *
 * Only a worker calls this, and only once the database has answered it for a while
 * (agent/scene-worker.ts). Right after an outage the last sign of life of every worker is as old as the
 * outage, and opening the store took jobs back at once, whichever process opened it.
 */
export async function recoverStaleSceneJobs(runningHere: readonly string[], staleMs = STALE_JOB_MS): Promise<number> {
  return (await getStore()).recoverStaleJobs(runningHere, staleMs);
}

/** Codes of a connection that could not be made, or broke. */
const LOST_CONNECTION_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT",
  "EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH", "ENETDOWN", "ENOTFOUND", "EAI_AGAIN",
]);
/** What Postgres answers in place of doing anything: a connection failure (class 08), a server that is
 *  shutting down, has crashed or is starting up (57P01 to 57P03), a session it ended for being idle
 *  (57P05), no connection left (53300), a standby that answers where the primary was (25006). */
const NOT_SERVING_SQLSTATE = /^(?:08...|57P0[1235]|53300|25006)$/;
/** node-postgres' own errors for a lost connection: they carry no code. */
const LOST_CONNECTION_MESSAGE = /^(?:Connection terminated|timeout exceeded when trying to connect|Client (?:was closed|has encountered a connection error) and is not queryable)/;

/**
 * Whether a call of the job store failed because the database cannot be reached at the moment, so that
 * the same call can succeed later. Anything else is the database's answer to the statement itself (a
 * value it does not take, a table that is not there, a full disk) or a fault of our own, and comes back
 * however often the call is repeated.
 */
export function isDatabaseUnreachable(err: unknown): boolean {
  const { code, syscall, message } = (err ?? {}) as { code?: unknown; syscall?: unknown; message?: unknown };
  // Whatever kept a connection from being made: a Unix socket is gone (ENOENT) while Postgres is down.
  if (syscall === "connect") return true;
  if (typeof code === "string") return LOST_CONNECTION_CODES.has(code) || NOT_SERVING_SQLSTATE.test(code);
  return typeof message === "string" && LOST_CONNECTION_MESSAGE.test(message);
}

export async function resetJobsForTests(): Promise<void> {
  if (!_storePromise) return;
  const store = await _storePromise;
  if (store.reset) {
    await store.reset();
  }
  await store.close();
  _storePromise = null;
}

async function getStore(): Promise<SceneJobStore> {
  if (_storePromise) return _storePromise;
  _storePromise = (async () => {
    const url = process.env["DATABASE_URL"]?.trim();
    if (!url) return new InMemorySceneJobStore();
    const store = new PostgresSceneJobStore(url);
    await store.init();
    return store;
  })().catch(err => {
    _storePromise = null;
    throw err;
  });
  return _storePromise;
}

class InMemorySceneJobStore implements SceneJobStore {
  private readonly jobs = new Map<string, StoredSceneJob>();

  async createJob(input: CreateSceneJobInput): Promise<SceneJob> {
    this.pruneTerminalJobs();
    const createdAt = nowIso();
    const sessionId = randomUUID();
    const definitionType = input.definitionType ?? (input.steps?.length ? "job" : "scene");
    const job: StoredSceneJob = {
      id: randomUUID(),
      sceneName: input.sceneName,
      definitionType,
      sessionId,
      userId: input.userId,
      ...jobOwnerStamp(input),
      status: "queued",
      createdAt,
      progress: defaultProgress("queued", "Queued for worker execution"),
      payload: {
        definitionType,
        task: input.task,
        steps: input.steps,
        allowedAgents: input.allowedAgents,
        humanInLoopSteps: input.humanInLoopSteps,
        approvalChannel: input.approvalChannel,
        approvalTimeoutMs: input.approvalTimeoutMs,
        params: input.params,
        turnTimeoutMs: input.turnTimeoutMs,
        ...jobPrincipalStamp(input),
        ...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
        ...(input.requestedByRole ? { requestedByRole: input.requestedByRole } : {}),
      },
    };
    this.jobs.set(job.id, job);
    return toPublicJob(job);
  }

  async listJobs(opts?: ListJobsOptions): Promise<SceneJob[]> {
    this.pruneTerminalJobs();
    const limit = normalizeListLimit(opts?.limit);
    return [...this.jobs.values()]
      .filter((job) => !opts?.status || job.status === opts.status)
      .filter((job) => opts?.owner === undefined || ownsRecord(opts.owner, sceneJobIdentity(job)))
      .sort((left, right) => (right.completedAt ?? right.startedAt ?? right.createdAt).localeCompare(left.completedAt ?? left.startedAt ?? left.createdAt))
      .slice(0, limit)
      .map((job) => toPublicJob(job));
  }

  async getJob(id: string): Promise<SceneJob | undefined> {
    this.pruneTerminalJobs();
    const job = this.jobs.get(id);
    return job ? toPublicJob(job) : undefined;
  }

  async claimNextJob(workerId: string): Promise<ClaimedSceneJob | undefined> {
    this.pruneTerminalJobs();
    const next = [...this.jobs.values()]
      .filter(job => job.status === "queued")
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
    if (!next) return undefined;
    const claimedAt = nowIso();
    next.status = "running";
    next.startedAt = next.startedAt ?? claimedAt;
    next.claimedBy = workerId;
    next.claimedAt = claimedAt;
    next.heartbeatAt = claimedAt;
    next.progress = mergeProgress(next.progress, {
      stage: "running",
      message: "Worker claimed job",
      percent: Math.max(next.progress.percent ?? 0, 5),
      lastEventAt: claimedAt,
      lastEventType: "job_claimed",
    }, next.status);
    return structuredClone(next);
  }

  async updateProgress(id: string, patch: Partial<SceneJobProgress>): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    job.progress = mergeProgress(job.progress, patch, job.status);
  }

  async saveWorkflowCheckpoint(id: string, completedStepResults: TurnOutput[]): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job) return false;
    job.payload = { ...job.payload, completedStepResults };
    return true;
  }

  async heartbeatJob(id: string, workerId: string): Promise<JobStanding> {
    const job = this.jobs.get(id);
    if (job && job.claimedBy === workerId && job.status === "running") job.heartbeatAt = nowIso();
    return jobStanding(job, workerId);
  }

  async noteWorkerStop(): Promise<void> {
    // The jobs end with the process.
  }

  async releaseJob(): Promise<boolean> {
    // The queue ends with the process.
    return false;
  }

  async openScheduleIds(): Promise<string[]> {
    return scheduleIdsOf([...this.jobs.values()].filter(({ status }) => status === "queued" || status === "running" || status === "cancelling"));
  }

  async cancelJob(id: string): Promise<{ job: SceneJob; changed: boolean; scheduleId?: string } | undefined> {
    const job = this.jobs.get(id);
    if (!job) return undefined;

    if (job.status === "queued") {
      const completedAt = nowIso();
      job.status = "cancelled";
      job.completedAt = completedAt;
      job.cancelRequestedAt = completedAt;
      job.error = "Scene job cancelled before execution";
      job.progress = mergeProgress(job.progress, {
        stage: "cancelled",
        message: "Scene job cancelled before worker execution",
        percent: 100,
        lastEventAt: completedAt,
        lastEventType: "job_cancelled",
      }, job.status);
      return { job: toPublicJob(job), changed: true, scheduleId: job.payload.scheduleId };
    }

    const changed = job.status === "running";
    if (changed) {
      const cancelRequestedAt = nowIso();
      job.status = "cancelling";
      job.cancelRequestedAt = cancelRequestedAt;
      job.progress = mergeProgress(job.progress, {
        stage: "cancelling",
        message: "Cancellation requested",
        lastEventAt: cancelRequestedAt,
        lastEventType: "job_cancelling",
      }, job.status);
    }

    return { job: toPublicJob(job), changed };
  }

  async markCancelled(id: string, reason: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job) return false;
    const completedAt = nowIso();
    job.status = "cancelled";
    job.completedAt = completedAt;
    job.error = reason;
    job.progress = mergeProgress(job.progress, {
      stage: "cancelled",
      message: reason,
      percent: 100,
      lastEventAt: completedAt,
      lastEventType: "job_cancelled",
    }, job.status);
    return true;
  }

  async deleteJob(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job) return false;
    // Refuse to delete an active job — caller must cancel it first.
    if (job.status === "queued" || job.status === "running" || job.status === "cancelling") {
      return false;
    }
    this.jobs.delete(id);
    return true;
  }

  async completeJob(id: string, result: SceneJobResult): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job) return false;
    const completedAt = nowIso();
    job.status = result.blocked ? "failed" : "completed";
    job.completedAt = completedAt;
    job.response = result.response;
    job.toolCallsExecuted = result.toolCallsExecuted;
    job.blocked = result.blocked;
    job.performance = result.performance;
    job.error = result.blocked ? result.gaveUpBecause ?? "Scene job was blocked by guardrails" : undefined;
    job.progress = mergeProgress(job.progress, {
      stage: result.blocked ? "failed" : "completed",
      message: result.blocked ? result.gaveUpBecause ?? "Scene job blocked by guardrails" : "Scene job completed",
      percent: 100,
      lastEventAt: completedAt,
      lastEventType: result.blocked ? "job_failed" : "job_completed",
    }, job.status);
    return true;
  }

  async failJob(id: string, error: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job) return false;
    const completedAt = nowIso();
    job.status = "failed";
    job.completedAt = completedAt;
    job.error = error;
    job.progress = mergeProgress(job.progress, {
      stage: "failed",
      message: error,
      percent: 100,
      lastEventAt: completedAt,
      lastEventType: "job_failed",
    }, job.status);
    return true;
  }

  async hasStaleJobs(): Promise<boolean> {
    return false;
  }

  async recoverStaleJobs(): Promise<number> {
    return 0;
  }

  async close(): Promise<void> {
    this.jobs.clear();
  }

  async reset(): Promise<void> {
    this.jobs.clear();
  }

  private pruneTerminalJobs(): void {
    const cutoff = Date.now() - 12 * 60 * 60 * 1000;
    for (const [id, job] of this.jobs) {
      if ((job.status === "completed" || job.status === "failed" || job.status === "cancelled")
        && job.completedAt
        && new Date(job.completedAt).getTime() < cutoff) {
        this.jobs.delete(id);
      }
    }
  }
}

class PostgresSceneJobStore implements SceneJobStore {
  private readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: 5 });
    // A lost idle connection (a Postgres restart) is an error on the pool; unheard it ends the
    // process. The next query opens a new connection.
    this.pool.on("error", (err) => log.warn({ err }, "scene job pool lost an idle connection"));
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS scene_jobs (
        id                  UUID PRIMARY KEY,
        scene_name          TEXT NOT NULL,
        definition_type     TEXT,
        session_id          TEXT NOT NULL,
        user_id             TEXT,
        status              TEXT NOT NULL,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        started_at          TIMESTAMPTZ,
        completed_at        TIMESTAMPTZ,
        claimed_by          TEXT,
        claimed_at          TIMESTAMPTZ,
        heartbeat_at        TIMESTAMPTZ,
        cancel_requested_at TIMESTAMPTZ,
        response            TEXT,
        tool_calls_executed INTEGER,
        blocked             BOOLEAN,
        error               TEXT,
        performance         JSONB,
        progress            JSONB NOT NULL DEFAULT '{}'::jsonb,
        payload             JSONB NOT NULL DEFAULT '{}'::jsonb
      );
      CREATE INDEX IF NOT EXISTS idx_scene_jobs_status_created ON scene_jobs (status, created_at);
      CREATE INDEX IF NOT EXISTS idx_scene_jobs_session ON scene_jobs (session_id);
      CREATE INDEX IF NOT EXISTS idx_scene_jobs_heartbeat ON scene_jobs (heartbeat_at);
    `);
    await this.pool.query(`ALTER TABLE scene_jobs ADD COLUMN IF NOT EXISTS definition_type TEXT`);
    // The account a job runs for, by its immutable id: user_id is a username, and a name deleted
    // and created again is another person. The column exists from init on, so the account
    // migration only fills it in and never changes the table under a running gateway.
    await this.pool.query(`ALTER TABLE scene_jobs ADD COLUMN IF NOT EXISTS account_id TEXT`);
    await this.pool.query(`CREATE INDEX IF NOT EXISTS idx_scene_jobs_account ON scene_jobs (account_id)`);
    log.info("Scene job table ready");
  }

  async createJob(input: CreateSceneJobInput): Promise<SceneJob> {
    const id = randomUUID();
    const sessionId = randomUUID();
    const createdAt = nowIso();
    const progress = defaultProgress("queued", "Queued for worker execution");
    const definitionType = input.definitionType ?? (input.steps?.length ? "job" : "scene");
    const payload: SceneJobPayload = {
      definitionType,
      task: input.task,
      steps: input.steps,
      allowedAgents: input.allowedAgents,
      humanInLoopSteps: input.humanInLoopSteps,
      approvalChannel: input.approvalChannel,
      approvalTimeoutMs: input.approvalTimeoutMs,
      params: input.params,
      turnTimeoutMs: input.turnTimeoutMs,
      ...jobPrincipalStamp(input),
      ...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
      ...(input.requestedByRole ? { requestedByRole: input.requestedByRole } : {}),
    };

    await this.pool.query(
      `INSERT INTO scene_jobs (
         id, scene_name, definition_type, session_id, user_id, status, created_at, progress, payload, account_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10)`,
      [id, input.sceneName, definitionType, sessionId, input.userId ?? null, "queued", createdAt, JSON.stringify(progress), JSON.stringify(payload), jobOwnerStamp(input).account ?? null]
    );

    return {
      id,
      sceneName: input.sceneName,
      definitionType,
      sessionId,
      userId: input.userId,
      ...jobOwnerStamp(input),
      ...(payload.principal ? { principal: payload.principal } : {}),
      status: "queued",
      createdAt,
      progress,
    };
  }

  async listJobs(opts?: ListJobsOptions): Promise<SceneJob[]> {
    const limit = normalizeListLimit(opts?.limit);
    const values: Array<JobStatus | number | string> = [];
    const conditions: string[] = [];
    if (opts?.status) {
      values.push(opts.status);
      conditions.push(`status = $${values.length}`);
    }
    if (opts?.owner !== undefined) {
      // The same rule in SQL: an account's runs by account_id; a principal's by its name, its kind
      // (kept in the payload) and no account. Anything else owns nothing.
      const owner = opts.owner;
      if (owner.account) {
        values.push(owner.account);
        conditions.push(`account_id = $${values.length}`);
      } else if (owner.principal && owner.userId !== undefined) {
        values.push(owner.userId);
        const userParam = `$${values.length}`;
        values.push(owner.principal);
        conditions.push(`account_id IS NULL AND user_id = ${userParam} AND payload->>'principal' = $${values.length}`);
      } else if (!multiUserAuthActive() && owner.userId !== undefined) {
        // One operator: by the name the runs were made as, as always.
        values.push(owner.userId);
        conditions.push(`user_id = $${values.length}`);
      } else {
        conditions.push("FALSE");
      }
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    values.push(limit);
    const limitParam = `$${values.length}`;

    const result = await this.pool.query<SceneJobRow>(
      `SELECT *
       FROM scene_jobs
       ${where}
       ORDER BY COALESCE(completed_at, started_at, created_at) DESC
       LIMIT ${limitParam}`,
      values,
    );

    return result.rows.map((row) => toPublicJob(this.rowToStoredJob(row)));
  }

  async getJob(id: string): Promise<SceneJob | undefined> {
    const row = await this.getStoredJob(id);
    return row ? toPublicJob(row) : undefined;
  }

  async claimNextJob(workerId: string, runningHere: readonly string[]): Promise<ClaimedSceneJob | undefined> {
    const claimedAt = nowIso();
    // The first sign of life goes by the database's clock, as every later one does: by this process's
    // clock, or from before an outage that the statement waited out, a fresh claim could look abandoned.
    const result = await this.pool.query<SceneJobRow>(
      `WITH next_job AS (
         SELECT id
         FROM scene_jobs
         WHERE status = 'queued'
           AND id <> ALL($4::uuid[])
         ORDER BY created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE scene_jobs AS jobs
       SET status = 'running',
           started_at = COALESCE(jobs.started_at, $2::timestamptz),
           claimed_by = $1,
           claimed_at = $2::timestamptz,
           heartbeat_at = NOW(),
           progress = COALESCE(jobs.progress, '{}'::jsonb) || $3::jsonb,
           payload = jobs.payload || jsonb_build_object('starts', COALESCE((jobs.payload->>'starts')::numeric, 0) + 1)
       FROM next_job
       WHERE jobs.id = next_job.id
       RETURNING jobs.*`,
      [
        workerId,
        claimedAt,
        JSON.stringify({
          stage: "running",
          message: "Worker claimed job",
          percent: 5,
          lastEventAt: claimedAt,
          lastEventType: "job_claimed",
        }),
        runningHere,
      ]
    );

    const row = result.rows[0];
    return row ? this.rowToStoredJob(row) : undefined;
  }

  async updateProgress(id: string, patch: Partial<SceneJobProgress>, workerId: string): Promise<void> {
    const job = await this.getStoredJob(id);
    if (!job) return;
    const progress = mergeProgress(job.progress, patch, job.status);
    await this.pool.query(
      `UPDATE scene_jobs
       SET progress = $2::jsonb
       WHERE id = $1 AND (claimed_by IS NULL OR claimed_by = $3)`,
      [id, JSON.stringify(progress), workerId]
    );
  }

  async saveWorkflowCheckpoint(id: string, completedStepResults: TurnOutput[], workerId?: string, starts = 1): Promise<boolean> {
    const job = await this.getStoredJob(id);
    if (!job) return false;
    // The job has got on: what is left of it is counted anew.
    const payload: SceneJobPayload = { ...job.payload, completedStepResults, starts };
    const result = await this.pool.query(
      `UPDATE scene_jobs
       SET payload = $2::jsonb
       WHERE id = $1 AND ($3::text IS NULL OR claimed_by IS NULL OR claimed_by = $3)`,
      [id, JSON.stringify(payload), workerId ?? null]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async heartbeatJob(id: string, workerId: string, goesOn: () => boolean): Promise<JobStanding> {
    const renewed = await this.pool.query(
      `UPDATE scene_jobs
       SET heartbeat_at = NOW()
       WHERE id = $1 AND claimed_by = $2 AND status = 'running'`,
      [id, workerId]
    );
    // Not the worker's in the table: when it is only back in the queue, its run goes on. That was left to the
    // worker's next claim, and a worker makes none while its jobs take all its places: they stood as queued,
    // and the first worker with a free place started them again.
    if (!renewed.rowCount && goesOn()) {
      await this.pool.query(
        `UPDATE scene_jobs
         SET status = 'running',
             claimed_by = $2,
             claimed_at = NOW(),
             heartbeat_at = NOW(),
             progress = COALESCE(progress, '{}'::jsonb) || $3::jsonb
         WHERE id = $1 AND status = 'queued'`,
        [id, workerId, JSON.stringify({ stage: "running", message: "Scene job running", lastEventAt: nowIso(), lastEventType: "job_claimed" })]
      );
    }
    return jobStanding(await this.getStoredJob(id), workerId);
  }

  async noteWorkerStop(workerId: string, countsAs: number, except: string | undefined): Promise<void> {
    await this.pool.query(
      `UPDATE scene_jobs
       SET payload = payload || jsonb_build_object('starts', COALESCE((payload->>'starts')::numeric, 1) - 1 + $2::numeric)
       WHERE claimed_by = $1 AND status = 'running' AND id <> ALL($3::uuid[])`,
      [workerId, countsAs, except ? [except] : []]
    );
  }

  async releaseJob(id: string, workerId: string, message: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE scene_jobs
       SET status = 'queued',
           claimed_by = NULL,
           claimed_at = NULL,
           heartbeat_at = NULL,
           progress = COALESCE(progress, '{}'::jsonb) || $3::jsonb
       WHERE id = $1 AND claimed_by = $2 AND status = 'running'`,
      [id, workerId, JSON.stringify({ stage: "queued", message, lastEventAt: nowIso(), lastEventType: "job_released" })]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async openScheduleIds(): Promise<string[]> {
    const result = await this.pool.query<SceneJobRow>("SELECT * FROM scene_jobs WHERE status IN ('queued', 'running', 'cancelling')");
    return scheduleIdsOf(result.rows.map((row) => this.rowToStoredJob(row)));
  }

  async cancelJob(id: string): Promise<{ job: SceneJob; changed: boolean; scheduleId?: string } | undefined> {
    // Each change is made only to a job that still stands as it was read. A cancel that met the end of the run
    // was written over it: a job that had finished stood as "being cancelled", and its owner was told twice how
    // it had ended. Read again then: it may have been claimed, or put back into the queue, in that moment.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const job = await this.getStoredJob(id);
      if (!job) return undefined;
      const cancelled = await this.cancelAsRead(job);
      if (cancelled) return { job: cancelled, changed: true, scheduleId: job.payload.scheduleId };
      if (job.status !== "queued" && job.status !== "running") return { job: toPublicJob(job), changed: false };
    }
    throw new Error("The job changes hands too fast to be cancelled. Try again");
  }

  /** The job as cancelled or being cancelled; undefined when it does not stand as `job` any more, or has ended. */
  private async cancelAsRead(job: StoredSceneJob): Promise<SceneJob | undefined> {
    const { id } = job;
    if (job.status === "queued") {
      const completedAt = nowIso();
      const progress = mergeProgress(job.progress, {
        stage: "cancelled",
        message: "Scene job cancelled before worker execution",
        percent: 100,
        lastEventAt: completedAt,
        lastEventType: "job_cancelled",
      }, "cancelled");
      const update = await this.pool.query(
        `UPDATE scene_jobs
         SET status = 'cancelled',
             completed_at = $2::timestamptz,
             cancel_requested_at = $2::timestamptz,
             error = $3,
             progress = $4::jsonb
         WHERE id = $1 AND status = 'queued'`,
        [id, completedAt, "Scene job cancelled before execution", JSON.stringify(progress)]
      );
      if (!update.rowCount) return undefined;
      return { ...toPublicJob(job), status: "cancelled", completedAt, error: "Scene job cancelled before execution", progress };
    }

    if (job.status === "running") {
      const cancelRequestedAt = nowIso();
      const progress = mergeProgress(job.progress, {
        stage: "cancelling",
        message: "Cancellation requested",
        lastEventAt: cancelRequestedAt,
        lastEventType: "job_cancelling",
      }, "cancelling");
      const update = await this.pool.query(
        `UPDATE scene_jobs
         SET status = 'cancelling',
             cancel_requested_at = $2::timestamptz,
             progress = $3::jsonb
         WHERE id = $1 AND status = 'running'`,
        [id, cancelRequestedAt, JSON.stringify(progress)]
      );
      if (!update.rowCount) return undefined;
      return { ...toPublicJob(job), status: "cancelling", progress };
    }

    return undefined;
  }

  async markCancelled(id: string, reason: string, workerId?: string): Promise<boolean> {
    // Not one that was cancelled in the queue: its end has been told by then (cancelJob).
    const job = await this.getStoredJob(id);
    if (!job) return false;
    const completedAt = nowIso();
    const progress = mergeProgress(job.progress, {
      stage: "cancelled",
      message: reason,
      percent: 100,
      lastEventAt: completedAt,
      lastEventType: "job_cancelled",
    }, "cancelled");
    const result = await this.pool.query(
      `UPDATE scene_jobs
       SET status = 'cancelled',
           claimed_by = COALESCE($5::text, claimed_by),
           completed_at = $2::timestamptz,
           error = $3,
           progress = $4::jsonb
       WHERE id = $1 AND ($5::text IS NULL OR claimed_by IS NULL OR claimed_by = $5)
         AND (claimed_by IS NOT NULL OR status IN ('queued', 'running', 'cancelling'))`,
      [id, completedAt, reason, JSON.stringify(progress), workerId ?? null]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async deleteJob(id: string): Promise<boolean> {
    // Only finished jobs are deletable. The status filter in the WHERE clause
    // means the DELETE is a no-op if the job is still active — safer than a
    // read-then-delete race.
    const res = await this.pool.query(
      `DELETE FROM scene_jobs
       WHERE id = $1
         AND status IN ('completed', 'failed', 'cancelled')`,
      [id]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async completeJob(id: string, result: SceneJobResult, workerId?: string): Promise<boolean> {
    const completedAt = nowIso();
    const status: JobStatus = result.blocked ? "failed" : "completed";
    const current = await this.getStoredJob(id);
    const progress = mergeProgress(current?.progress ?? defaultProgress(status), {
      stage: result.blocked ? "failed" : "completed",
      message: result.blocked ? result.gaveUpBecause ?? "Scene job blocked by guardrails" : "Scene job completed",
      percent: 100,
      lastEventAt: completedAt,
      lastEventType: result.blocked ? "job_failed" : "job_completed",
    }, status);
    const update = await this.pool.query(
      `UPDATE scene_jobs
       SET status = $2,
           claimed_by = COALESCE($10::text, claimed_by),
           completed_at = $3::timestamptz,
           response = $4,
           tool_calls_executed = $5,
           blocked = $6,
           performance = $7::jsonb,
           error = $8,
           progress = $9::jsonb
       WHERE id = $1 AND ($10::text IS NULL OR claimed_by IS NULL OR claimed_by = $10)`,
      [
        id,
        status,
        completedAt,
        result.response,
        result.toolCallsExecuted,
        result.blocked,
        result.performance ? JSON.stringify(result.performance) : null,
        result.blocked ? result.gaveUpBecause ?? "Scene job was blocked by guardrails" : null,
        JSON.stringify(progress),
        workerId ?? null,
      ]
    );
    return (update.rowCount ?? 0) > 0;
  }

  async failJob(id: string, error: string, workerId?: string): Promise<boolean> {
    const completedAt = nowIso();
    const current = await this.getStoredJob(id);
    const progress = mergeProgress(current?.progress ?? defaultProgress("failed"), {
      stage: "failed",
      message: error,
      percent: 100,
      lastEventAt: completedAt,
      lastEventType: "job_failed",
    }, "failed");
    const result = await this.pool.query(
      `UPDATE scene_jobs
       SET status = 'failed',
           claimed_by = COALESCE($5::text, claimed_by),
           completed_at = $2::timestamptz,
           error = $3,
           progress = $4::jsonb
       WHERE id = $1 AND ($5::text IS NULL OR claimed_by IS NULL OR claimed_by = $5)`,
      [id, completedAt, error, JSON.stringify(progress), workerId ?? null]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async hasStaleJobs(staleMs: number): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1
       FROM scene_jobs
       WHERE status IN ('running', 'cancelling')
         AND heartbeat_at < NOW() - ($1 * INTERVAL '1 second')
       LIMIT 1`,
      [staleSeconds(staleMs)]
    );
    return result.rows.length > 0;
  }

  async recoverStaleJobs(runningHere: readonly string[], staleMs: number): Promise<number> {
    const staleIntervalSeconds = staleSeconds(staleMs);
    const recoveredRunning = await this.pool.query(
      `UPDATE scene_jobs
       SET status = 'queued',
           claimed_by = NULL,
           claimed_at = NULL,
           heartbeat_at = NULL,
           progress = COALESCE(progress, '{}'::jsonb) || $2::jsonb
       WHERE status = 'running'
         AND heartbeat_at IS NOT NULL
         AND heartbeat_at < NOW() - ($1 * INTERVAL '1 second')
         AND id <> ALL($3::uuid[])`,
      [staleIntervalSeconds, JSON.stringify({ message: "Recovered stale worker lease", stage: "queued", lastEventAt: nowIso(), lastEventType: "job_recovered" }), runningHere]
    );
    // The caller's own are not left out here: this starts nothing again, and it ends a job whose run
    // does not stop when it is told to.
    const recoveredCancelling = await this.pool.query(
      `UPDATE scene_jobs
       SET status = 'cancelled',
           completed_at = NOW(),
           heartbeat_at = NULL,
           claimed_by = NULL,
           claimed_at = NULL,
           error = COALESCE(error, 'Scene job cancelled during worker recovery'),
           progress = COALESCE(progress, '{}'::jsonb) || $2::jsonb
       WHERE status = 'cancelling'
         AND heartbeat_at IS NOT NULL
         AND heartbeat_at < NOW() - ($1 * INTERVAL '1 second')`,
      [staleIntervalSeconds, JSON.stringify({ message: "Scene job cancelled during worker recovery", stage: "cancelled", percent: 100, lastEventAt: nowIso(), lastEventType: "job_cancelled" })]
    );
    return (recoveredRunning.rowCount ?? 0) + (recoveredCancelling.rowCount ?? 0);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async getStoredJob(id: string): Promise<StoredSceneJob | undefined> {
    const result = await this.pool.query<SceneJobRow>(`SELECT * FROM scene_jobs WHERE id = $1`, [id]);
    const row = result.rows[0];
    return row ? this.rowToStoredJob(row) : undefined;
  }

  private rowToStoredJob(row: SceneJobRow): StoredSceneJob {
    const status = row.status;
    return {
      id: row.id,
      sceneName: row.scene_name,
      definitionType: row.definition_type === "job" ? "job" : "scene",
      sessionId: row.session_id,
      userId: row.user_id ?? undefined,
      ...(row.account_id ? { account: row.account_id } : {}),
      status,
      createdAt: toIso(row.created_at) ?? nowIso(),
      startedAt: toIso(row.started_at),
      completedAt: toIso(row.completed_at),
      response: row.response ?? undefined,
      toolCallsExecuted: typeof row.tool_calls_executed === "number" ? row.tool_calls_executed : undefined,
      blocked: typeof row.blocked === "boolean" ? row.blocked : undefined,
      performance: row.performance ?? undefined,
      error: row.error ?? undefined,
      progress: normalizeProgress(row.progress, status),
      payload: normalizePayload(row.payload),
      claimedBy: row.claimed_by ?? undefined,
      claimedAt: toIso(row.claimed_at),
      heartbeatAt: toIso(row.heartbeat_at),
      cancelRequestedAt: toIso(row.cancel_requested_at),
    };
  }
}

function jobStanding(job: StoredSceneJob | undefined, workerId: string): JobStanding {
  if (!job || (job.claimedBy !== undefined && job.claimedBy !== workerId)) return "taken over";
  return job.status === "cancelling" || job.status === "cancelled" ? "cancelled" : "running";
}

function staleSeconds(staleMs: number): number {
  return Math.max(1, Math.ceil(staleMs / 1000));
}

function normalizePayload(value: unknown): SceneJobPayload {
  if (!value || typeof value !== "object") {
    return { definitionType: "scene", task: "", turnTimeoutMs: 900_000 };
  }
  const payload = value as Record<string, unknown>;
  return {
    definitionType: payload.definitionType === "job" ? "job" : "scene",
    task: typeof payload.task === "string" ? payload.task : "",
    steps: Array.isArray(payload.steps)
      ? payload.steps.flatMap((step): JobExecutionStep[] => {
          if (!step || typeof step !== "object") return [];
          const value = step as Record<string, unknown>;
          if (typeof value.sceneName !== "string" || typeof value.label !== "string" || typeof value.task !== "string") return [];
          return [{
            sceneName: value.sceneName,
            label: value.label,
            task: value.task,
            params: typeof value.params === "object" && value.params !== null
              ? Object.fromEntries(Object.entries(value.params as Record<string, unknown>).map(([key, entry]) => [key, String(entry)]))
              : undefined,
            allowedAgents: Array.isArray(value.allowedAgents) ? value.allowedAgents.filter((entry): entry is string => typeof entry === "string") : undefined,
            humanInLoopSteps: Array.isArray(value.humanInLoopSteps) ? value.humanInLoopSteps.filter((entry): entry is string => typeof entry === "string") : undefined,
            approvalChannel: typeof value.approvalChannel === "string" ? value.approvalChannel : undefined,
          }];
        })
      : undefined,
    allowedAgents: Array.isArray(payload.allowedAgents) ? payload.allowedAgents.filter((entry): entry is string => typeof entry === "string") : undefined,
    humanInLoopSteps: Array.isArray(payload.humanInLoopSteps) ? payload.humanInLoopSteps.filter((entry): entry is string => typeof entry === "string") : undefined,
    approvalChannel: typeof payload.approvalChannel === "string" ? payload.approvalChannel : undefined,
    approvalTimeoutMs: typeof payload.approvalTimeoutMs === "number" && Number.isFinite(payload.approvalTimeoutMs) ? payload.approvalTimeoutMs : undefined,
    params: typeof payload.params === "object" && payload.params !== null
      ? Object.fromEntries(Object.entries(payload.params as Record<string, unknown>).map(([key, entry]) => [key, String(entry)]))
      : undefined,
    turnTimeoutMs: typeof payload.turnTimeoutMs === "number" && Number.isFinite(payload.turnTimeoutMs) ? payload.turnTimeoutMs : 900_000,
    ...(isPrincipalKind(payload.principal) ? { principal: payload.principal } : {}),
    ...(typeof payload.scheduleId === "string" && payload.scheduleId ? { scheduleId: payload.scheduleId } : {}),
    ...(typeof payload.requestedByRole === "string" && payload.requestedByRole ? { requestedByRole: payload.requestedByRole } : {}),
    ...(typeof payload.starts === "number" ? { starts: payload.starts } : {}),
    // B31 resumable-workflow checkpoint: MUST round-trip through the Postgres jsonb read
    // path or resume silently never happens (the field is written by saveWorkflowCheckpoint
    // but would otherwise be stripped here). Keep only entries with the TurnOutput shape
    // mergeWorkflowOutputs depends on, so a malformed row can't crash the resumed merge.
    completedStepResults: Array.isArray(payload.completedStepResults)
      ? payload.completedStepResults.filter((entry): entry is TurnOutput => {
          if (!entry || typeof entry !== "object") return false;
          const o = entry as Record<string, unknown>;
          return typeof o.response === "string"
            && typeof o.blocked === "boolean"
            && typeof o.toolCallsExecuted === "number"
            && Array.isArray(o.guardrailEvents)
            && typeof o.usage === "object" && o.usage !== null;
        })
      : undefined,
  };
}

/** Test-only: exercise the Postgres jsonb read path (rowToStoredJob → normalizePayload). */
export const _normalizePayloadForTests = normalizePayload;

function defaultProgress(status: JobStatus, message?: string): SceneJobProgress {
  const lastEventAt = nowIso();
  return {
    stage: status,
    message,
    percent: status === "completed" || status === "cancelled" || status === "failed" ? 100 : 0,
    totalSteps: 0,
    completedSteps: 0,
    toolCallsRequested: 0,
    toolCallsCompleted: 0,
    approvalsRequested: 0,
    subAgentsStarted: 0,
    swarmTasksTotal: 0,
    swarmTasksCompleted: 0,
    lastEventAt,
  };
}

function normalizeProgress(value: unknown, status: JobStatus): SceneJobProgress {
  const base = defaultProgress(status);
  if (!value || typeof value !== "object") return base;
  const progress = value as Record<string, unknown>;
  return {
    stage: typeof progress.stage === "string" ? progress.stage : base.stage,
    message: typeof progress.message === "string" ? progress.message : base.message,
    percent: clampPercent(progress.percent, base.percent),
    totalSteps: toCount(progress.totalSteps),
    completedSteps: toCount(progress.completedSteps),
    currentStep: typeof progress.currentStep === "string" ? progress.currentStep : undefined,
    toolCallsRequested: toCount(progress.toolCallsRequested),
    toolCallsCompleted: toCount(progress.toolCallsCompleted),
    approvalsRequested: toCount(progress.approvalsRequested),
    subAgentsStarted: toCount(progress.subAgentsStarted),
    swarmTasksTotal: toCount(progress.swarmTasksTotal),
    swarmTasksCompleted: toCount(progress.swarmTasksCompleted),
    lastEventAt: typeof progress.lastEventAt === "string" ? progress.lastEventAt : base.lastEventAt,
    lastEventType: typeof progress.lastEventType === "string" ? progress.lastEventType : undefined,
    currentTool: typeof progress.currentTool === "string" ? progress.currentTool : undefined,
    currentAgent: typeof progress.currentAgent === "string" ? progress.currentAgent : undefined,
  };
}

function mergeProgress(current: SceneJobProgress, patch: Partial<SceneJobProgress>, status: JobStatus): SceneJobProgress {
  const merged: SceneJobProgress = {
    ...current,
    ...patch,
    totalSteps: patch.totalSteps ?? current.totalSteps,
    completedSteps: patch.completedSteps ?? current.completedSteps,
    currentStep: patch.currentStep ?? current.currentStep,
    toolCallsRequested: patch.toolCallsRequested ?? current.toolCallsRequested,
    toolCallsCompleted: patch.toolCallsCompleted ?? current.toolCallsCompleted,
    approvalsRequested: patch.approvalsRequested ?? current.approvalsRequested,
    subAgentsStarted: patch.subAgentsStarted ?? current.subAgentsStarted,
    swarmTasksTotal: patch.swarmTasksTotal ?? current.swarmTasksTotal,
    swarmTasksCompleted: patch.swarmTasksCompleted ?? current.swarmTasksCompleted,
    lastEventAt: patch.lastEventAt ?? current.lastEventAt ?? nowIso(),
  };

  if (status === "completed" || status === "failed" || status === "cancelled") {
    merged.percent = 100;
  } else {
    merged.percent = clampPercent(merged.percent, derivePercent(merged, status));
  }

  return merged;
}

function derivePercent(progress: SceneJobProgress, status: JobStatus): number {
  if (status === "queued") return 0;
  if ((progress.totalSteps ?? 0) > 0) {
    const completedRatio = (progress.completedSteps ?? 0) / Math.max(1, progress.totalSteps ?? 0);
    return Math.max(5, Math.min(95, Math.round(5 + completedRatio * 75)));
  }
  if (progress.swarmTasksTotal > 0) {
    return Math.max(5, Math.min(95, Math.round((progress.swarmTasksCompleted / progress.swarmTasksTotal) * 100)));
  }
  if (progress.toolCallsRequested > 0) {
    const completedRatio = progress.toolCallsCompleted / Math.max(1, progress.toolCallsRequested);
    return Math.max(10, Math.min(95, Math.round(10 + completedRatio * 70)));
  }
  return status === "running" ? 5 : 0;
}

function clampPercent(value: unknown, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function toCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function toIso(value: string | Date | null | undefined): string | undefined {
  if (!value) return undefined;
  if (value instanceof Date) return value.toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeListLimit(value: number | undefined): number {
  if (!Number.isFinite(value) || !value) return 50;
  return Math.max(1, Math.min(200, Math.trunc(value)));
}

const scheduleIdsOf = (jobs: StoredSceneJob[]): string[] => [...new Set(jobs.flatMap(({ payload }) => payload.scheduleId ?? []))];

function toPublicJob(job: StoredSceneJob): SceneJob {
  return {
    id: job.id,
    sceneName: job.sceneName,
    definitionType: job.definitionType,
    sessionId: job.sessionId,
    userId: job.userId,
    ...(job.account ? { account: job.account } : {}),
    ...(!job.account && job.payload.principal ? { principal: job.payload.principal } : {}),
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    response: job.response,
    toolCallsExecuted: job.toolCallsExecuted,
    blocked: job.blocked,
    performance: job.performance,
    error: job.error,
    progress: structuredClone(job.progress),
  };
}

const PRINCIPAL_KINDS: readonly PrincipalKind[] = ["bootstrap", "channel", "peer", "synthetic"];

function isPrincipalKind(value: unknown): value is PrincipalKind {
  return typeof value === "string" && (PRINCIPAL_KINDS as readonly string[]).includes(value);
}

/** The account a new job is stamped with (the account_id column), when its owner is one. */
function jobOwnerStamp(input: Pick<CreateSceneJobInput, "account">): { account?: string } {
  return input.account ? { account: input.account } : {};
}

/** The principal kind a new job keeps in its payload, when its owner is one and no account. */
function jobPrincipalStamp(input: Pick<CreateSceneJobInput, "account" | "principal">): { principal?: PrincipalKind } {
  return !input.account && input.principal ? { principal: input.principal } : {};
}

/**
 * Who a job runs as, whole: its account with its username, or its principal kind with its name. A
 * job with a userId and neither was queued before account ids existed and is its name alone; with
 * no userId it names nobody.
 */
export function sceneJobIdentity(job: Pick<SceneJob, "userId" | "account" | "principal">): Identity | undefined {
  if (job.userId === undefined) return undefined;
  if (job.account) return { userId: job.userId, account: job.account };
  if (job.principal) return { userId: job.userId, principal: job.principal };
  return { userId: job.userId };
}

/**
 * Whose a job's notifications are (runtime/notifications.ts): the account it runs as, so they reach
 * that account alone. They name the job, its session and its error text, and went to everyone signed
 * in. A run that names no account (a scene trigger's, an instance credential's) has no owner, and its
 * notifications go to operators and above.
 */
export function jobNotificationOwner(job: Pick<SceneJob, "userId" | "account">): Identity | undefined {
  if (!job.account) return undefined;
  return { ...(job.userId !== undefined ? { userId: job.userId } : {}), account: job.account };
}

/** The `owner` field of a job's notification: present only when the job runs as an account. */
function jobNotificationOwnerField(job: Pick<SceneJob, "userId" | "account">): { owner?: Identity } {
  const owner = jobNotificationOwner(job);
  return owner ? { owner } : {};
}
