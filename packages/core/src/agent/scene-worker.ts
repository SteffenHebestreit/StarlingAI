import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ApprovalCallback, SwarmState } from "../tools/registry.js";
import type { InterventionNotice } from "./interventions.js";
import { createSession, getSession, type AgentSession } from "./session.js";
import { archiveSession } from "./session.js";
import { runTurn, type RunTurnOptions, type TurnOutput, type TurnPerformanceMetrics } from "./runtime.js";
import {
  claimNextJob,
  completeJob,
  failJob,
  getJob,
  hasStaleSceneJobs,
  heartbeatJob,
  initSceneJobStore,
  isDatabaseUnreachable,
  jobNotificationOwner,
  markJobCancelled,
  noteSceneWorkerStop,
  onJobQueued,
  recoverStaleSceneJobs,
  releaseSceneJob,
  saveWorkflowCheckpoint,
  sceneJobIdentity,
  updateJobProgress,
  type ClaimedSceneJob,
  type SceneJobProgress,
} from "./jobs.js";
import { sceneChannelApprovalCallback } from "../approval/index.js";
import { onlySenderApproves } from "../approval/routed.js";
import { buildApprovalIdempotencyKey } from "../approval/durable-store.js";
import { logAudit } from "../audit/logger.js";
import { childLogger } from "../logger.js";
import { publishNotification } from "../runtime/notifications.js";
import { settleScheduledRun, type ScheduledRunEnd } from "../runtime/follow-up.js";
import { buildWorkflowExecutionKey } from "./workflow-execution-key.js";
import { workflowStepPipeline } from "./workflow-step-pipeline.js";
import { getScene } from "../credentials/scenes.js";
import { isLegacyIdentity, multiUserAuthActive, principalIdentity } from "../runtime/user-scope.js";
import type { Identity } from "../runtime/accounts.js";
import { runWithRequestContext } from "../runtime/request-context.js";
import { revalidateAuthenticatedUser, storedAccountRole } from "../gateway/auth.js";

const log = childLogger("agent:scene-worker");
const POLL_INTERVAL_MS = 1_000;
const MONITOR_INTERVAL_MS = 5_000;
const STALE_JOB_MS = 120_000;
/** A worker asks the database something at least every MONITOR_INTERVAL_MS. More than this between two
 *  answers is a gap: an outage, or a machine that slept (its clock then jumps). */
const ANSWER_GAP_MS = 3 * MONITOR_INTERVAL_MS;
/** The pause before a write is repeated while the database cannot be reached: doubled each time. */
const FIRST_RETRY_MS = 1_000;
const LONGEST_RETRY_MS = 10_000;
/** How often a job is started without getting any further (SceneJobPayload.starts). A job can be what takes its
 *  worker down, by needing more memory than there is. It was started again two minutes after each restart, for
 *  good, and everything else that ran in the process went down with it each time. */
const MOST_STARTS = 3;
/** What a start counts that a stop of the worker on purpose cut off, an update of the gateway for example. A
 *  harmless job is started again after several of them in a row. It is not nothing, since the job can be why a
 *  person restarts the gateway each time, and that has to end as well. */
const STOPPED_START = 0.25;

interface ActiveSceneJob {
  controller: AbortController;
  completion: Promise<void>;
}

const workerId = `scene-worker-${process.pid}-${randomUUID().slice(0, 8)}`;
const activeJobs = new Map<string, ActiveSceneJob>();
let pumpTimer: ReturnType<typeof setInterval> | null = null;
let monitorTimer: ReturnType<typeof setInterval> | null = null;
let unsubJobQueued: (() => void) | null = null;
let pumping = false;
/** Aborts when the worker is stopped: a write that waits for the database is then given up. */
let workerStop = new AbortController();
/** The note of the stop in the jobs (noteSceneWorkerStop). What is written of a job after it waits for it: the
 *  note changes how often the job counts as started. */
let stopNoted: Promise<void> | undefined;
/** The job whose run the code at hand belongs to. */
const runningJob = new AsyncLocalStorage<string>();
/** Set when an error that nobody caught is about to end the process, with the job whose run raised it, where
 *  that can be told. The gateway stops its worker for one in the same way as for an update (src/index.ts). The
 *  start of that job counts in full, as when the process is killed: as a stop on purpose, a job that raises one
 *  each time would take nine gateways down. Of an error that belongs to no run any job can be the reason. */
let crash: { jobId: string | undefined } | undefined;
const noteCrash = (): void => { crash ??= { jobId: runningJob.getStore() }; };
/**
 * Since when the database has answered this worker without a gap and without an error; undefined while
 * it does not. Until that is STALE_JOB_MS ago nobody's job is taken back. A worker that lives had the
 * same outage, and its signs of life are as old: it renews them within MONITOR_INTERVAL_MS of the
 * database's return, or later when its connections hang in the network, and has as long for it as any
 * silent worker.
 */
let answeringSince: number | undefined;
let lastAnswerAt = 0;
/** What the timers have failed with and logged since the database last did all they asked: each trouble
 *  is logged once, not every second. */
const loggedTrouble = new Set<string>();

export async function startSceneJobWorker(): Promise<void> {
  if (pumpTimer || monitorTimer) return;
  await initSceneJobStore();
  // What a dead worker left is taken back by monitorActiveJobs, not here: the database may have come
  // back a moment ago, together with this process, and no living worker has renewed anything yet.
  answeringSince = undefined;

  // Not unref'd: it holds the process for as long as the worker runs. Nothing else held a standalone worker
  // without a job once its database connections were gone: a restart of Postgres ended it, with exit code 0.
  pumpTimer = setInterval(() => startUnawaited(pumpQueue), POLL_INTERVAL_MS);

  // Claim a freshly-enqueued job immediately instead of waiting for the next tick.
  // pumpQueue is re-entrant-safe (the `pumping` guard + FOR UPDATE SKIP LOCKED),
  // so a spurious wake is harmless.
  unsubJobQueued = onJobQueued(() => startUnawaited(pumpQueue));

  monitorTimer = setInterval(() => startUnawaited(monitorActiveJobs), MONITOR_INTERVAL_MS);
  monitorTimer.unref();

  // This only listens: who handles the error, and whether it ends the process, stays as it is.
  crash = undefined;
  process.on("uncaughtExceptionMonitor", noteCrash);

  await pumpQueue();
  log.info({ workerId, concurrency: resolveWorkerConcurrency() }, "Scene job worker started");
}

export async function stopSceneJobWorker(): Promise<void> {
  if (unsubJobQueued) { unsubJobQueued(); unsubJobQueued = null; }
  if (pumpTimer) {
    clearInterval(pumpTimer);
    pumpTimer = null;
  }
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
  process.off("uncaughtExceptionMonitor", noteCrash);

  // At once, not when the runs are over: the process does not wait long for one that does not stop. And only the
  // first time, when it is told to stop twice.
  const anyJobCanBeWhy = crash !== undefined && crash.jobId === undefined;
  if (!anyJobCanBeWhy && activeJobs.size > 0 && !workerStop.signal.aborted) {
    stopNoted = noteSceneWorkerStop(workerId, STOPPED_START, crash?.jobId).catch((err: unknown) => {
      log.warn({ err, workerId }, "The stop of the scene job worker could not be noted in its jobs: this start counts in full for them");
    });
  }
  workerStop.abort();
  const completions = [...activeJobs.values()].map(active => {
    if (!active.controller.signal.aborted) active.controller.abort("shutdown");
    return active.completion;
  });
  await Promise.allSettled([stopNoted, ...completions]);
  activeJobs.clear();
  workerStop = new AbortController();
  stopNoted = undefined;
}

export async function runSceneJobWorkerTick(): Promise<boolean> {
  await initSceneJobStore();
  return pumpQueue();
}

export function getSceneJobWorkerStatus(): { workerId: string; activeJobs: number; concurrency: number; running: boolean } {
  return {
    workerId,
    activeJobs: activeJobs.size,
    concurrency: resolveWorkerConcurrency(),
    running: pumpTimer !== null,
  };
}

/**
 * Runs what a timer or the wake signal starts and nobody awaits. Its error ends here, and the next tick
 * tries again: uncaught, it ended the standalone worker whenever Postgres was restarted.
 */
function startUnawaited(work: () => Promise<unknown>): void {
  work().catch((err: unknown) => {
    // A refusal counts as well: a full disk answers every question and takes nobody's sign of life.
    answeringSince = undefined;
    // An outage fails in several ways one after the other (cut off, refused, starting up): one line for it.
    const unreachable = isDatabaseUnreachable(err);
    const trouble = unreachable ? "unreachable" : errorText(err);
    if (loggedTrouble.has(trouble)) return;
    loggedTrouble.add(trouble);
    if (unreachable) log.warn({ err, workerId }, "The scene job database cannot be reached: no job is started until it answers. The worker keeps trying");
    else log.error({ err, workerId }, "A check of the scene job queue failed. The worker keeps trying");
  });
}

/** Notes that the database answered one of the timers' calls. */
function databaseAnswered(): void {
  const now = Date.now();
  if (answeringSince === undefined || Math.abs(now - lastAnswerAt) > ANSWER_GAP_MS) answeringSince = now;
  lastAnswerAt = now;
  // Over once both timers have had their turn without an error: one can go on failing while the other works.
  if (loggedTrouble.size === 0 || now - answeringSince <= MONITOR_INTERVAL_MS) return;
  loggedTrouble.clear();
  log.info({ workerId }, "The scene job worker can use its database again");
}

async function pumpQueue(): Promise<boolean> {
  if (pumping) return false;
  pumping = true;
  let startedJob = false;

  try {
    while (activeJobs.size < resolveWorkerConcurrency()) {
      const job = await claimNextJob(workerId, [...activeJobs.keys()]);
      databaseAnswered();
      if (!job) break;
      startedJob = true;
      startJob(job);
    }
  } finally {
    pumping = false;
  }

  return startedJob;
}

function startJob(job: ClaimedSceneJob): void {
  const controller = new AbortController();
  // Each job runs in an empty request context. A createJob wakes the worker inside its caller's
  // async context (onJobQueued), and the pump claims the oldest job, whoever queued it: without
  // this, that context (a turn's role, its user-input channel, its turn id) reached the run of
  // whichever job was claimed. Whom a job runs as is its session's to say.
  const completion = runningJob.run(job.id, () => runWithRequestContext({}, () => processJob(job, controller)))
    // Nobody awaits a job either (startUnawaited), only the stop of the worker, which reads no error.
    .catch((err: unknown) => {
      log.error({ err, jobId: job.id, sceneName: job.sceneName }, "How the scene job ended is not stored, so it still counts as active. A worker takes it back after two minutes without a sign of life: it runs the job again, or ends it as cancelled if a person had asked for that");
    })
    .finally(() => {
      activeJobs.delete(job.id);
    });
  activeJobs.set(job.id, { controller, completion });
}

async function monitorActiveJobs(): Promise<void> {
  // This worker's own signs of life first: after an outage they are as old as the outage.
  const renewed = await Promise.allSettled([...activeJobs.entries()].map(async ([jobId, active]) => {
    // The end of a run that was stopped for another worker is not stored (processJob). When that worker has lost
    // the job as well, it is not taken back for this run: it would stand as running and never end.
    if (active.controller.signal.reason === "taken over") return;
    const standing = await heartbeatJob(jobId, workerId, () => !stoppedWithWorker(active.controller));
    databaseAnswered();
    if (standing !== "running" && !active.controller.signal.aborted) active.controller.abort(standing);
  }));
  const failed = renewed.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;

  // Then what dead workers left, whether this one has a job or not: a gateway that died comes back
  // without one. Asked for before anything is taken back, since a statement sent into an outage is
  // carried out at its end, when every sign of life is old.
  const stale = await hasStaleSceneJobs(STALE_JOB_MS);
  databaseAnswered();
  if (!stale || answeringSince === undefined || Date.now() - answeringSince < STALE_JOB_MS) return;
  await recoverStaleSceneJobs([...activeJobs.keys()], STALE_JOB_MS);
}

/** Why a claimed job of `owner` cannot run, before any session is opened for it; undefined when it
 *  can. A config that cannot be read counts as multi-user. */
function legacyJobRefusal(owner: Identity | undefined): string | undefined {
  if (!multiUserAuthActive() || !isLegacyIdentity(owner)) return undefined;
  return LEGACY_JOB_REFUSAL;
}

/** The error a job queued before account ids ends with under multi-user auth. */
export const LEGACY_JOB_REFUSAL = "This job was queued before account ids: it names its owner by name alone, and no run derives storage from a name. Queue it again.";

/** The error a job ends with that was started MOST_STARTS times and got no further. Nothing tells the job that
 *  took its worker down from one that only ran beside it, so it names both. */
const GIVEN_UP_JOB_ERROR = `This job was started at least ${MOST_STARTS} times and got no further, because the gateway or worker that ran it stopped or fell silent each time. It is not started again. The job itself may be the reason, for example by needing more memory than there is, or another job that ran beside it, or a restart. Each start may have repeated what the job does first: look at that before you queue it again.`;

/** The error a job a person queued ends with when their account no longer signs in. */
export const OWNER_SIGNED_OUT_JOB_REFUSAL = "The account that queued this job no longer signs in, so the job does not run. Queue it again from an account that does.";

/**
 * The role a claimed job runs with. A job a person queued (its payload carries the role they queued
 * it with) runs with its owner's role as the auth layer holds it now, not as it was then: a job
 * waits in the queue, and an account demoted or deleted meanwhile must not run with the role it
 * lost. Null when the owner no longer signs in; undefined for a job nobody signed in to queue (a
 * configured cron, webhook-key or channel run), which runs with no role, as before.
 */
function liveJobOwnerRole(job: ClaimedSceneJob, owner: Identity | undefined): string | null | undefined {
  const requestedByRole = job.payload.requestedByRole;
  if (!requestedByRole) return undefined;
  if (owner?.userId === undefined) return null;
  const live = revalidateAuthenticatedUser({
    username: owner.userId,
    role: requestedByRole,
    ...(owner.account ? { account: owner.account } : {}),
    ...(owner.principal ? { principal: owner.principal } : {}),
  });
  if (!live) return null;
  // The revalidation above hands an identity-provider account the role claim back unchanged: the
  // role it was queued with. The store's word on it, where there is one, is the role its IdP granted
  // at its latest sign-in (storedAccountRole); a builtin account's is the one just read.
  if (!owner.account) return live.role;
  const stored = storedAccountRole({ userId: owner.userId, account: owner.account });
  return stored === undefined ? live.role : stored;
}

/**
 * A run of a scheduled task ended: its schedule counts it and posts what it found
 * (runtime/follow-up.ts). Not awaited: the post waits for the conversation to be idle, which can
 * take as long as a turn, and the worker has the next job to run. It never throws.
 */
function settleScheduled(job: ClaimedSceneJob, end: JobEnd): void {
  if (!job.payload.scheduleId) return;
  const told: ScheduledRunEnd = end.kind === "completed"
    ? { kind: "completed", response: end.output.response, blocked: end.output.blocked, ...gaveUp(end.output) }
    : end.kind === "failed" ? { kind: "failed", error: end.error } : { kind: "cancelled" };
  void settleScheduledRun({ id: job.id, scheduleId: job.payload.scheduleId }, told);
}

/** Ends a claimed job that never started: failed, audited and logged, so it is not left running
 *  for the stale-job recovery to queue again. */
async function failUnstartedJob(job: ClaimedSceneJob, error: string, err?: unknown): Promise<void> {
  await endJob(job, { kind: "failed", error });
  log.error({ ...(err ? { err } : {}), jobId: job.id, sceneName: job.sceneName }, "Scene job failed before it started");
}

async function processJob(job: ClaimedSceneJob, controller: AbortController): Promise<void> {
  if ((job.payload.starts ?? 0) > MOST_STARTS) {
    log.error({ jobId: job.id, sceneName: job.sceneName }, "The scene job is not started again: the worker that ran it stopped or fell silent each time");
    // Its last start left the session open.
    archiveSession(job.sessionId);
    await endJob(job, { kind: "failed", error: GIVEN_UP_JOB_ERROR });
    return;
  }

  // The run's owner, whole, as the enqueuer stamped it (its account id or principal kind with its
  // name), else the scene's own principal. A job queued before account ids carries its name alone.
  const owner = sceneJobIdentity({ userId: job.userId, account: job.account, principal: job.principal ?? job.payload.principal });

  // Under multi-user auth such a job's run would derive its storage from the name: the session
  // derivation refuses that for an account's username (AccountNotThreadedError) and any other name
  // makes a session whose turn is refused as predating account ids. The throw came before any
  // handler, so the job was never ended: it stayed running without a heartbeat, the stale-job
  // recovery queued it again two minutes later, and it was claimed and threw again, for good. It
  // fails now, before a session is opened, and so does a job whose session cannot be opened.
  const refusal = legacyJobRefusal(owner);
  if (refusal) {
    await failUnstartedJob(job, refusal);
    return;
  }
  // The role the run's tools see (ToolContext.userRole), through the session as a chat turn's do.
  // An extension's credential backend answers this lookup, and one that throws (its boot hook failed, for
  // one) fails the job here: a throw before any handler left it running.
  let userRole: string | null | undefined;
  try {
    userRole = liveJobOwnerRole(job, owner);
  } catch (err) {
    await failUnstartedJob(job, `The account that queued this job could not be looked up: ${err instanceof Error ? err.message : String(err)}`, err);
    return;
  }
  if (userRole === null) {
    await failUnstartedJob(job, OWNER_SIGNED_OUT_JOB_REFUSAL);
    return;
  }
  // A job resumed after a restart (B31) finds the session its first attempt opened, restored from
  // the session store with the role that attempt ran with, and createSession hands an open session
  // back unchanged. One that holds another role is closed, so the run opens a new one with the role
  // resolved now; a resumed workflow continues from the job's checkpoint, not from the session.
  const previous = getSession(job.sessionId);
  if (previous && previous.userRole !== userRole) archiveSession(job.sessionId);
  let session: AgentSession;
  try {
    session = createSession({
      sessionId: job.sessionId,
      channel: "scene",
      ...(owner ?? principalIdentity(`scene:${job.sceneName}`, "synthetic")),
      ...(userRole ? { userRole } : {}),
    });
  } catch (err) {
    await failUnstartedJob(job, `The job's session could not be opened: ${err instanceof Error ? err.message : String(err)}`, err);
    return;
  }

  const counters = {
    toolCallsRequested: job.progress.toolCallsRequested,
    toolCallsCompleted: job.progress.toolCallsCompleted,
    approvalsRequested: job.progress.approvalsRequested,
    subAgentsStarted: job.progress.subAgentsStarted,
  };

  const turnTimeoutMs = Math.max(1_000, job.payload.turnTimeoutMs);
  let timedOut = false;
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    controller.abort("timeout");
  }, turnTimeoutMs);
  timeoutHandle.unref();

  await safeProgressUpdate(job.id, {
    stage: "running",
    message: job.payload.steps?.length ? "Job workflow running" : "Scene job running",
    percent: 5,
    totalSteps: job.payload.steps?.length ?? 0,
    completedSteps: 0,
    currentStep: job.payload.steps?.[0]?.label,
    lastEventAt: new Date().toISOString(),
    lastEventType: "job_started",
  });

  let end: JobEnd;
  try {
    const output = job.payload.steps?.length
      ? await runWorkflowJob(job, session, controller, counters)
      : await runSingleSceneJob(job, session, controller, counters);
    // A run that comes back with its answer when the worker is stopped has done its work.
    end = controller.signal.aborted && !timedOut && !stoppedWithWorker(controller) ? { kind: "cancelled" } : { kind: "completed", output };
  } catch (err) {
    if (stoppedWithWorker(controller)) end = { kind: "released" };
    else if (timedOut) end = { kind: "failed", error: `Scene timed out after ${Math.round(turnTimeoutMs / 60000)} minutes` };
    else if (controller.signal.aborted) end = { kind: "cancelled" };
    else end = { kind: "failed", error: errorText(err), err };
  } finally {
    // The run is over, and how it ended stands: neither its timeout nor a stop of the worker changes
    // that while the end below waits for the database.
    clearTimeout(timeoutHandle);
  }

  // Drain the coalesced progress tail BEFORE the terminal-state write so the final
  // stage set by completeJob/markJobCancelled is not clobbered by a late flush.
  await flushProgressBatcher(job.id);
  // Stopped because the job is another worker's. The table is not asked again: that worker can have lost it by
  // now, and the end of a run that was stopped would cancel it for good.
  let stored: JobEnd | undefined;
  if (controller.signal.reason === "taken over") logTakenOver(job);
  else stored = await endJob(job, end);
  // One that goes on later keeps its session, as one whose gateway was killed does: the next run sees there what
  // this one has already done. That is one that is back in the queue, and one whose end could not be stored
  // (endJob throws), since it still counts as running.
  if (stored?.kind !== "released") archiveSession(session.id);
}

/** Whether a run was told to stop because its worker is being stopped. */
const stoppedWithWorker = (controller: AbortController): boolean => controller.signal.reason === "shutdown";

/** All that is left to do for a job that is no longer this worker's: how it ends is not for this one to say. */
function logTakenOver(job: ClaimedSceneJob): void {
  log.warn({ jobId: job.id, sceneName: job.sceneName }, "The scene job went on without this worker, after two minutes without a sign of life from here: another worker has taken it over, or it was cancelled in the queue. The run here no longer counts and is not reported. What it has done may happen a second time");
}

/** How a job's run ended, before it is stored. */
type JobEnd =
  | { kind: "completed"; output: TurnOutput }
  | { kind: "failed"; error: string; err?: unknown }
  | { kind: "cancelled" }
  /** Cut off by the stop of the worker: it goes back into the queue, for the next one. */
  | { kind: "released" };

/** Why a run gave up, when no guardrail did that. */
function gaveUp(output: TurnOutput): { gaveUpBecause?: string } {
  if (!output.blocked || output.blockedByGuardrail) return {};
  return { gaveUpBecause: output.guardrailEvents.filter(({ type }) => type === "blocked").at(-1)?.details || output.response };
}

/**
 * Stores how a job ended and then, once, what follows from it: the report of its schedule and the audit
 * event (the person's notification comes with the write, agent/jobs.ts). Until it is stored the job is
 * one of the active ones, so its signs of life go on and no worker starts it again. Throws when the
 * worker is stopped before the database could be reached, or when the database takes no end at all. Returns
 * the end that was stored.
 */
async function endJob(job: ClaimedSceneJob, end: JobEnd): Promise<JobEnd | undefined> {
  let stored: JobEnd | undefined;
  try {
    stored = await storeJobEnd(job, end);
  } catch (err) {
    if (isDatabaseUnreachable(err)) throw err;
    // The database does not take the end itself (a NUL character in the result, for one) and would not
    // take it later either. The job ends as failed, and its text says what became of the work.
    log.error({ err, jobId: job.id, sceneName: job.sceneName, end: end.kind, ...(end.kind === "failed" ? { jobError: end.error } : {}) }, "The database does not take how the scene job ended");
    const error = end.kind === "completed" && !end.output.blocked
      ? `The job did its work, but its result could not be stored: ${errorText(err)}. Running it again does the work a second time.`
      : `The job ended, but how it ended could not be stored: ${errorText(err)}`;
    stored = await storeJobEnd(job, { kind: "failed", error });
  }
  if (!stored) {
    logTakenOver(job);
    return undefined;
  }
  // Not over: its schedule waits for the end, and nobody has anything to do.
  if (stored.kind === "released") {
    log.info({ jobId: job.id, sceneName: job.sceneName }, "The scene job was stopped together with its worker and is back in the queue");
    return stored;
  }

  // The schedule is told how the run itself ended, whatever the table took of it: a result that could not be
  // stored was posted as a run that had not taken place, without the answer.
  settleScheduled(job, stored.kind === "cancelled" ? stored : end);
  if (stored.kind === "cancelled") {
    logAudit("scene_job_cancelled", {
      jobId: job.id,
      sceneName: job.sceneName,
      reason: "cancelled_by_operator",
    }, {
      sessionId: job.sessionId,
      channel: "scene",
      severity: "warn",
    });
  } else if (stored.kind === "completed") {
    const { output } = stored;
    logAudit("scene_job_completed", {
      jobId: job.id,
      sceneName: job.sceneName,
      status: output.blocked ? "failed" : "completed",
      responseLength: output.response.length,
      toolCallsExecuted: output.toolCallsExecuted,
      blocked: output.blocked,
      ...gaveUp(output),
      ...(output.performance ?? {}),
    }, {
      sessionId: job.sessionId,
      channel: "scene",
      severity: output.blocked ? "warn" : "info",
    });
  } else {
    logAudit("scene_job_failed", {
      jobId: job.id,
      sceneName: job.sceneName,
      error: stored.error,
    }, {
      sessionId: job.sessionId,
      channel: "scene",
      severity: "error",
    });
    if (stored.err) log.error({ err: stored.err, jobId: job.id, sceneName: job.sceneName }, "Scene job failed");
  }
  return stored;
}

/** Writes a job's end and returns the end written: a job that a person asked to cancel meanwhile ends
 *  as cancelled, also when its time ran out or the worker was stopped before its run had ended, and one that is
 *  cancelled already stays so. Undefined when nothing was written, because the job is no longer this worker's. */
function storeJobEnd(job: ClaimedSceneJob, end: JobEnd): Promise<JobEnd | undefined> {
  return repeatWhileUnreachable(job, "How the scene job ended", workerStop.signal, async () => {
    if (end.kind === "released") {
      await stopNoted;
      if (await releaseSceneJob(job.id, workerId)) return end;
    }
    const status = (await getJob(job.id))?.status;
    // Another worker has put it back already.
    if (end.kind === "released" && status === "queued") return end;
    if (end.kind === "cancelled" || end.kind === "released" || status === "cancelled" || status === "cancelling") {
      // Still running and yet not to be put back: the queue is in this process's memory, and ends with it.
      const reason = end.kind === "released" && status === "running"
        ? "Scene job stopped together with the gateway, which keeps no jobs without a database"
        : "Scene job cancelled by operator";
      return await markJobCancelled(job.id, reason, workerId) ? { kind: "cancelled" } : undefined;
    }
    const written = end.kind === "completed"
      ? await completeJob(job.id, { ...end.output, ...gaveUp(end.output) }, workerId)
      : await failJob(job.id, end.error, workerId);
    return written ? end : undefined;
  });
}

/**
 * Repeats a write of a job, after growing pauses, for as long as the database cannot be reached. It was
 * tried once, and a job that ended in the seconds of a Postgres restart never ended: its result was
 * gone, its report never came. Throws what the database answers instead of taking the write, and gives
 * up when `giveUp` aborts, after one more try.
 */
async function repeatWhileUnreachable<T>(job: ClaimedSceneJob, what: string, giveUp: AbortSignal, write: () => Promise<T>): Promise<T> {
  for (let pauseMs = FIRST_RETRY_MS; ; pauseMs = Math.min(pauseMs * 2, LONGEST_RETRY_MS)) {
    try {
      const result = await write();
      // Nothing was written when the job is another worker's by now, and that is logged there (logTakenOver).
      if (result && pauseMs > FIRST_RETRY_MS) log.info({ jobId: job.id, sceneName: job.sceneName }, `${what} has reached the database now`);
      return result;
    } catch (err) {
      if (!isDatabaseUnreachable(err) || giveUp.aborted) throw err;
      if (pauseMs === FIRST_RETRY_MS) {
        log.warn({ err, jobId: job.id, sceneName: job.sceneName }, `${what} cannot be stored, because the database cannot be reached. The worker tries again until it answers`);
      }
    }
    await pauseUnless(giveUp, pauseMs);
  }
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function pauseUnless(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Runs a turn of a job. One that is stopped on the way comes back as a blocked one, though no guardrail blocked
 * it, and was taken for that: a job whose time ran out was reported as blocked by guardrails, and so was one
 * that the next worker took up, since the stopped step had been noted as done. It throws here, so that the job
 * ends as timed out or as cancelled, or goes back into the queue (processJob). A turn whose answer stood by then
 * comes back with it, and that counts.
 */
async function runJobTurn(opts: RunTurnOptions): Promise<TurnOutput> {
  const output = await runTurn(opts);
  if (output.blocked && opts.signal?.aborted) throw new Error("The run was stopped before it was done");
  return output;
}

async function runSingleSceneJob(
  job: ClaimedSceneJob,
  session: ReturnType<typeof createSession>,
  controller: AbortController,
  counters: { toolCallsRequested: number; toolCallsCompleted: number; approvalsRequested: number; subAgentsStarted: number },
): Promise<TurnOutput> {
  return runJobTurn({
    session,
    userMessage: job.payload.task ?? "",
    // The scene's own task text: the input guardrail flags injection patterns in it, and does not
    // block them (a scene's security instructions would trip it). Only these turns are trusted so.
    _trustedWorkflowInput: true,
    ...buildTurnHooks(job, controller, counters),
    ...queuedWorkflowTurnOptions(
      [queuedWorkflowKey(job)],
      job.definitionType === "job" ? [] : workflowStepPipeline(getScene(job.sceneName)?.task, job.payload.allowedAgents),
    ),
  });
}

/** The queued scene or job on the execution stack, under the type it was queued as. */
function queuedWorkflowKey(job: ClaimedSceneJob): string {
  return buildWorkflowExecutionKey(job.sceneName, job.definitionType === "job" ? "job" : "scene");
}

/**
 * A queued scene, or a step of a queued job, runs a workflow that is already running, as a step run
 * from chat does (tools/workflow-catalog.ts), and gets the same two things. Without them the turn kept
 * search_workflows and run_workflow and was held to the catalog search like a chat turn, as the
 * inline step was in the E2E run of 2026-10-08: a search that found the running scene got the step's
 * delegation to its own agents dropped with "Call run_workflow now", and a second miss was rewritten
 * into a run of that scene, nested inside itself, since nothing was on the stack for the recursion
 * check to read. The stack also reaches the agents the turn delegates to, so a coordinator among them
 * cannot start the running workflow again either. The pipeline is the agents the scene's task names,
 * read from the scene as its author wrote it (the queued task has its parameters filled in), and keeps
 * the turn going while some of them have not run (agent/workflow-step-pipeline.ts).
 */
function queuedWorkflowTurnOptions(
  workflowExecutionStack: string[],
  pipeline: string[],
): { _workflowExecutionStack: string[]; _withoutWorkflowCatalog: true; _workflowStepPipeline?: string[] } {
  return {
    _workflowExecutionStack: workflowExecutionStack,
    _withoutWorkflowCatalog: true,
    ...(pipeline.length > 0 ? { _workflowStepPipeline: pipeline } : {}),
  };
}

async function runWorkflowJob(
  job: ClaimedSceneJob,
  session: ReturnType<typeof createSession>,
  controller: AbortController,
  counters: { toolCallsRequested: number; toolCallsCompleted: number; approvalsRequested: number; subAgentsStarted: number },
): Promise<TurnOutput> {
  const steps = job.payload.steps ?? [];

  // Resumable workflow (B31): if a prior worker died mid-run, its completed-step outputs
  // were checkpointed onto the payload (which recoverStaleJobs preserves). Restore them
  // and resume at the next step instead of re-running from step 0 — re-running already-
  // executed steps would duplicate their side effects. A step is ONLY skipped because its
  // result is present here, i.e. it ran to completion (incl. any approval), so skipping an
  // approval/humanInLoop step is safe by construction.
  const restored = job.payload.completedStepResults ?? [];
  const resumeFrom = Math.min(restored.length, steps.length);
  const outputs: TurnOutput[] = restored.slice(0, resumeFrom);

  if (resumeFrom > 0) {
    await safeProgressUpdate(job.id, {
      stage: "step",
      message: `Resuming workflow at step ${Math.min(resumeFrom + 1, steps.length)}/${steps.length} (${resumeFrom} already completed)`,
      totalSteps: steps.length,
      completedSteps: resumeFrom,
      percent: Math.max(5, Math.min(95, Math.round((resumeFrom / Math.max(1, steps.length)) * 100))),
      lastEventAt: new Date().toISOString(),
      lastEventType: "job_resumed",
    });
    // If a restored step was blocked, the original run had already stopped there — preserve
    // that early stop rather than continuing past a block on resume.
    if (outputs.some((o) => o.blocked)) return mergeWorkflowOutputs(outputs, steps);
  }

  for (const [index, step] of steps.entries()) {
    if (index < resumeFrom) continue; // already completed + persisted → skip (no re-run)
    if (controller.signal.aborted) break;

    await safeProgressUpdate(job.id, {
      stage: "step",
      message: `Running step ${index + 1}/${steps.length}: ${step.label}`,
      totalSteps: steps.length,
      completedSteps: index,
      currentStep: step.label,
      percent: Math.max(5, Math.round((index / Math.max(1, steps.length)) * 100)),
      lastEventAt: new Date().toISOString(),
      lastEventType: "job_step_started",
    });

    const output = await runJobTurn({
      session,
      userMessage: step.task,
      // The step's task text, trusted as the single scene's above.
      _trustedWorkflowInput: true,
      allowedAgents: step.allowedAgents,
      humanInLoopSteps: step.humanInLoopSteps,
      approvalCallback: buildApprovalCallback(job, controller, counters, step.approvalChannel, `step${index}`),
      signal: controller.signal,
      ...buildTurnStreamingHooks(job, counters, {
        totalSteps: steps.length,
        completedSteps: index,
        currentStep: step.label,
      }),
      // The job and the scene this step runs, as runJobInline stacks them.
      ...queuedWorkflowTurnOptions(
        [queuedWorkflowKey(job), buildWorkflowExecutionKey(step.sceneName, "scene")],
        workflowStepPipeline(getScene(step.sceneName)?.task, step.allowedAgents),
      ),
    });

    outputs.push(output);

    // Stopped just as the step came to its end: no further step starts. Noted is only what counts for the worker
    // that goes on with the job.
    const goesOnLater = stoppedWithWorker(controller);
    if (controller.signal.aborted && !goesOnLater) break;
    if (goesOnLater) await stopNoted;

    // Checkpoint the completed step BEFORE announcing completion so a crash after this
    // point resumes PAST this step rather than re-running it (and its side effects). The
    // unavoidable at-least-once window is a single in-flight step (a crash between the
    // step's side effect and this persist re-runs that one step).
    // A database that is away for a moment holds the job here; it ended the job, with its later steps
    // never run.
    const noted = await repeatWhileUnreachable(job, `Step ${index + 1} of the scene job`, controller.signal, () => saveWorkflowCheckpoint(job.id, outputs, workerId, goesOnLater ? 0 : 1));
    if (!noted) {
      // The job is another worker's by now, and so are the steps that are left.
      controller.abort("taken over");
      break;
    }

    // Drain this step's coalesced tool-progress before the step-boundary write so the
    // direct "step completed" update is not reordered behind a trailing batched flush.
    await flushProgressBatcher(job.id);
    await safeProgressUpdate(job.id, {
      stage: output.blocked ? "failed" : "step",
      message: output.blocked
        ? `Step ${index + 1}/${steps.length} blocked: ${step.label}`
        : `Completed step ${index + 1}/${steps.length}: ${step.label}`,
      totalSteps: steps.length,
      completedSteps: index + 1,
      currentStep: step.label,
      percent: Math.max(5, Math.min(95, Math.round(((index + 1) / Math.max(1, steps.length)) * 100))),
      lastEventAt: new Date().toISOString(),
      lastEventType: output.blocked ? "job_step_blocked" : "job_step_completed",
    });

    if (output.blocked) {
      return mergeWorkflowOutputs(outputs, steps);
    }
  }

  // Stopped on the way: the steps that are left did not run, and the others are not the job's result. One whose
  // time ran out before it could go on after an outage ended as completed with them.
  if (outputs.length < steps.length) throw new Error("The workflow was stopped before its last step");
  return mergeWorkflowOutputs(outputs, steps);
}

function buildTurnHooks(
  job: ClaimedSceneJob,
  controller: AbortController,
  counters: { toolCallsRequested: number; toolCallsCompleted: number; approvalsRequested: number; subAgentsStarted: number },
) {
  return {
    allowedAgents: job.payload.allowedAgents,
    humanInLoopSteps: job.payload.humanInLoopSteps,
    approvalCallback: buildApprovalCallback(job, controller, counters),
    signal: controller.signal,
    ...buildTurnStreamingHooks(job, counters),
  };
}

function buildTurnStreamingHooks(
  job: ClaimedSceneJob,
  counters: { toolCallsRequested: number; toolCallsCompleted: number; approvalsRequested: number; subAgentsStarted: number },
  stepMeta?: { totalSteps?: number; completedSteps?: number; currentStep?: string },
) {
  return {
    onToolCall: (_toolCallId: string, name: string) => {
      counters.toolCallsRequested += 1;
      queueProgress(job.id, {
        stage: "tool",
        message: `Running tool ${name}`,
        currentTool: name,
        totalSteps: stepMeta?.totalSteps,
        completedSteps: stepMeta?.completedSteps,
        currentStep: stepMeta?.currentStep,
        toolCallsRequested: counters.toolCallsRequested,
        toolCallsCompleted: counters.toolCallsCompleted,
        approvalsRequested: counters.approvalsRequested,
        subAgentsStarted: counters.subAgentsStarted,
        percent: computeRuntimePercent(counters.toolCallsRequested, counters.toolCallsCompleted),
        lastEventAt: new Date().toISOString(),
        lastEventType: "tool_call_requested",
      });
    },
    onToolResult: (_toolCallId: string, name: string) => {
      counters.toolCallsCompleted += 1;
      queueProgress(job.id, {
        stage: "tool",
        message: `Completed tool ${name}`,
        currentTool: name,
        totalSteps: stepMeta?.totalSteps,
        completedSteps: stepMeta?.completedSteps,
        currentStep: stepMeta?.currentStep,
        toolCallsRequested: counters.toolCallsRequested,
        toolCallsCompleted: counters.toolCallsCompleted,
        approvalsRequested: counters.approvalsRequested,
        subAgentsStarted: counters.subAgentsStarted,
        percent: computeRuntimePercent(counters.toolCallsRequested, counters.toolCallsCompleted),
        lastEventAt: new Date().toISOString(),
        lastEventType: "tool_call_completed",
      });
    },
    onIntervention: (notice: InterventionNotice) => {
      queueProgress(job.id, {
        ...progressFromIntervention(notice, counters),
        totalSteps: stepMeta?.totalSteps,
        completedSteps: stepMeta?.completedSteps,
        currentStep: stepMeta?.currentStep,
      });
    },
    onSwarmState: (state: SwarmState) => {
      queueProgress(job.id, {
        ...progressFromSwarmState(state, counters),
        totalSteps: stepMeta?.totalSteps,
        completedSteps: stepMeta?.completedSteps,
        currentStep: stepMeta?.currentStep,
      });
    },
  };
}

function mergeWorkflowOutputs(outputs: TurnOutput[], steps: NonNullable<ClaimedSceneJob["payload"]["steps"]>): TurnOutput {
  const combinedResponse = outputs.map((output, index) => {
    const label = steps[index]?.label ?? `Step ${index + 1}`;
    return `## ${label}\n\n${output.response.trim()}`.trim();
  }).join("\n\n").trim();

  return {
    response: combinedResponse,
    toolCallsExecuted: outputs.reduce((sum, output) => sum + output.toolCallsExecuted, 0),
    guardrailEvents: outputs.flatMap((output) => output.guardrailEvents),
    usage: outputs.reduce((usage, output) => ({
      promptTokens: usage.promptTokens + output.usage.promptTokens,
      completionTokens: usage.completionTokens + output.usage.completionTokens,
      totalTokens: usage.totalTokens + output.usage.totalTokens,
    }), { promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
    blocked: outputs.some((output) => output.blocked),
    ...(outputs.some((output) => output.blockedByGuardrail) ? { blockedByGuardrail: true as const } : {}),
    swarmState: outputs.at(-1)?.swarmState,
    performance: aggregatePerformance(outputs.map((output) => output.performance).filter((value): value is TurnPerformanceMetrics => Boolean(value))),
  };
}

function aggregatePerformance(metrics: TurnPerformanceMetrics[]): TurnPerformanceMetrics | undefined {
  if (metrics.length === 0) return undefined;
  return {
    turnDurationMs: metrics.reduce((sum, entry) => sum + entry.turnDurationMs, 0),
    firstModelResponseMs: metrics.find((entry) => entry.firstModelResponseMs !== undefined)?.firstModelResponseMs,
    llmCalls: metrics.reduce((sum, entry) => sum + entry.llmCalls, 0),
    llmTimeMs: metrics.reduce((sum, entry) => sum + entry.llmTimeMs, 0),
    toolCallsRequested: metrics.reduce((sum, entry) => sum + entry.toolCallsRequested, 0),
    toolExecutionTimeMs: metrics.reduce((sum, entry) => sum + entry.toolExecutionTimeMs, 0),
    systemPromptChars: metrics.reduce((sum, entry) => sum + entry.systemPromptChars, 0),
    collapsedHistoryMessages: metrics.reduce((sum, entry) => sum + entry.collapsedHistoryMessages, 0),
    collapsedHistoryChars: metrics.reduce((sum, entry) => sum + entry.collapsedHistoryChars, 0),
    promptChars: metrics.reduce((sum, entry) => sum + entry.promptChars, 0),
    completionChars: metrics.reduce((sum, entry) => sum + entry.completionChars, 0),
    toolIterations: metrics.reduce((sum, entry) => sum + entry.toolIterations, 0),
    finishReason: metrics.at(-1)?.finishReason ?? "workflow_completed",
    blocked: metrics.some((entry) => entry.blocked),
  };
}

function buildApprovalCallback(
  job: ClaimedSceneJob,
  controller: AbortController,
  counters: { toolCallsRequested: number; toolCallsCompleted: number; approvalsRequested: number; subAgentsStarted: number },
  approvalChannelOverride?: string,
  /** Stable per-step scope (e.g. "step2") so two distinct gated steps that call
   *  the same tool with the same args don't share a durable approval decision. */
  approvalScope?: string,
): ApprovalCallback | undefined {
  // Stable key (job + step + tool + args) so a durable decision made before a
  // restart is honoured when this step re-runs, instead of re-prompting the
  // human — and two distinct gated steps never share one decision.
  const viaChannel = sceneChannelApprovalCallback({
    name: job.sceneName,
    approvalChannel: approvalChannelOverride ?? job.payload.approvalChannel,
    humanInLoopSteps: job.payload.humanInLoopSteps,
    approvalTimeoutMs: job.payload.approvalTimeoutMs,
  }, {
    idempotencyKey: (toolName, args) => buildApprovalIdempotencyKey(job.id, toolName, args, approvalScope),
    signal: controller.signal,
  });
  if (!viaChannel) return undefined;

  return async (toolName, args, request) => {
    if (request?.creditsSender) throw onlySenderApproves(toolName); // nobody is asked, so nobody is told to answer
    counters.approvalsRequested += 1;
    await safeProgressUpdate(job.id, {
      stage: "approval",
      message: `Awaiting approval for ${toolName}`,
      currentTool: toolName,
      approvalsRequested: counters.approvalsRequested,
      toolCallsRequested: counters.toolCallsRequested,
      toolCallsCompleted: counters.toolCallsCompleted,
      subAgentsStarted: counters.subAgentsStarted,
      lastEventAt: new Date().toISOString(),
      lastEventType: "approval_requested",
    });

    // The account the job runs as, when it runs as one: the notice names its job, session and tool.
    const owner = jobNotificationOwner(job);
    publishNotification({
      title: "Approval required",
      message: `${job.sceneName} is waiting for approval to run ${toolName}.`,
      level: "warn",
      category: "approval",
      sessionId: job.sessionId,
      jobId: job.id,
      targetPath: "/jobs",
      sticky: true,
      ...(owner ? { owner } : {}),
    });

    let approved = false;
    try {
      approved = await viaChannel(toolName, args, request);
      return approved;
    } finally {
      await safeProgressUpdate(job.id, {
        stage: approved ? "running" : "approval",
        message: approved ? `Approval granted for ${toolName}` : `Approval denied or cancelled for ${toolName}`,
        currentTool: toolName,
        approvalsRequested: counters.approvalsRequested,
        toolCallsRequested: counters.toolCallsRequested,
        toolCallsCompleted: counters.toolCallsCompleted,
        subAgentsStarted: counters.subAgentsStarted,
        lastEventAt: new Date().toISOString(),
        lastEventType: approved ? "approval_resolved" : "approval_cancelled",
      });
    }
  };
}

function progressFromIntervention(
  notice: InterventionNotice,
  counters: { toolCallsRequested: number; toolCallsCompleted: number; approvalsRequested: number; subAgentsStarted: number }
): Partial<SceneJobProgress> {
  return {
    stage: "intervention",
    message: notice.summary,
    currentTool: notice.toolName,
    toolCallsRequested: counters.toolCallsRequested,
    toolCallsCompleted: counters.toolCallsCompleted,
    approvalsRequested: counters.approvalsRequested,
    subAgentsStarted: counters.subAgentsStarted,
    lastEventAt: new Date().toISOString(),
    lastEventType: `intervention:${notice.reasonCode}`,
  };
}

function progressFromSwarmState(
  state: SwarmState,
  counters: { toolCallsRequested: number; toolCallsCompleted: number; approvalsRequested: number; subAgentsStarted: number }
): Partial<SceneJobProgress> {
  const tasks = Object.values(state.tasks);
  const completedTasks = tasks.filter(task => task.status === "completed" || task.status === "partial").length;
  const runningTasks = tasks.filter(task => task.status === "running").length;
  const startedAttempts = tasks.reduce((sum, task) => sum + task.attempts.length, 0);

  return {
    stage: tasks.length > 0 ? "delegation" : "running",
    message: tasks.length > 0
      ? `${completedTasks}/${tasks.length} swarm tasks finished, ${runningTasks} still running`
      : "Running scene job",
    toolCallsRequested: counters.toolCallsRequested,
    toolCallsCompleted: counters.toolCallsCompleted,
    approvalsRequested: counters.approvalsRequested,
    subAgentsStarted: Math.max(counters.subAgentsStarted, startedAttempts),
    swarmTasksTotal: tasks.length,
    swarmTasksCompleted: completedTasks,
    percent: tasks.length > 0 ? Math.max(10, Math.min(95, Math.round((completedTasks / tasks.length) * 100))) : undefined,
    lastEventAt: new Date().toISOString(),
    lastEventType: "swarm_state_updated",
  };
}

async function safeProgressUpdate(jobId: string, patch: Partial<SceneJobProgress>): Promise<void> {
  try {
    await updateJobProgress(jobId, patch, workerId);
  } catch (err) {
    log.warn({ err, jobId }, "Failed to update scene job progress");
  }
}

// B19: scene jobs emit a progress write on EVERY tool call AND result (onToolCall /
// onToolResult fire per tool), so a multi-tool swarm turn produces O(toolCalls) DB
// writes. Coalesce them per job: progress patches are cumulative snapshots (absolute
// counters), so merging is a shallow last-wins merge. Write at most once per throttle
// window with a LEADING-edge write (the first event in a burst is still immediate) and
// a trailing flush for the coalesced remainder; flush once when the turn ends. Low-
// frequency writes (job start, step boundaries) stay direct.
function resolveProgressBatchMs(): number {
  const raw = Number.parseInt(process.env["SAI_PROGRESS_BATCH_MS"] ?? "250", 10);
  if (!Number.isFinite(raw) || raw < 0) return 250;
  return Math.min(raw, 5_000);
}

class ProgressBatcher {
  private pending: Partial<SceneJobProgress> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastWriteAt = 0;
  private closed = false;
  // Serialize the actual DB writes: the leading-edge write is fire-and-forget, so
  // without a chain a stale earlier snapshot (e.g. completed:0) could land AFTER a
  // later one (completed:1) and clobber it. Chaining keeps writes strictly ordered.
  private inFlight: Promise<void> = Promise.resolve();
  constructor(private readonly jobId: string, private readonly throttleMs: number) {}

  queue(patch: Partial<SceneJobProgress>): void {
    if (this.closed) return;
    this.pending = this.pending ? { ...this.pending, ...patch } : { ...patch };
    if (this.throttleMs === 0) { void this.write(); return; }
    const elapsed = Date.now() - this.lastWriteAt;
    if (elapsed >= this.throttleMs) {
      void this.write(); // leading edge — enough time since the last write
    } else if (this.timer === undefined) {
      this.timer = setTimeout(() => { this.timer = undefined; void this.write(); }, this.throttleMs - elapsed);
      this.timer.unref?.();
    }
  }

  private write(): Promise<void> {
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    const patch = this.pending;
    this.pending = null;
    if (!patch) return this.inFlight;
    this.lastWriteAt = Date.now();
    this.inFlight = this.inFlight.then(() => safeProgressUpdate(this.jobId, patch));
    return this.inFlight;
  }

  /** Flush any pending progress and stop batching (call once the turn/step ends). */
  async flush(): Promise<void> {
    this.closed = true;
    await this.write();
  }
}

const _progressBatchers = new Map<string, ProgressBatcher>();

/** Coalesced progress write for the high-frequency streaming hooks. */
function queueProgress(jobId: string, patch: Partial<SceneJobProgress>): void {
  let batcher = _progressBatchers.get(jobId);
  if (!batcher) {
    batcher = new ProgressBatcher(jobId, resolveProgressBatchMs());
    _progressBatchers.set(jobId, batcher);
  }
  batcher.queue(patch);
}

/** Drain + retire a job's progress batcher (no-op if it never emitted). */
async function flushProgressBatcher(jobId: string): Promise<void> {
  const batcher = _progressBatchers.get(jobId);
  if (!batcher) return;
  _progressBatchers.delete(jobId);
  await batcher.flush();
}

function computeRuntimePercent(toolCallsRequested: number, toolCallsCompleted: number): number {
  if (toolCallsRequested <= 0) return 10;
  return Math.max(10, Math.min(95, Math.round(10 + (toolCallsCompleted / Math.max(1, toolCallsRequested)) * 70)));
}

function resolveWorkerConcurrency(): number {
  const raw = Number.parseInt(process.env["SAI_SCENE_WORKER_CONCURRENCY"] ?? "2", 10);
  if (!Number.isFinite(raw) || raw < 1) return 2;
  return Math.min(raw, 8);
}