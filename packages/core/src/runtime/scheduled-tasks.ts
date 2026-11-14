/**
 * Durable store for runtime-created scheduled tasks ("standing agent" schedules).
 *
 * The in-memory scheduler (runtime/scheduler.ts) loses every job on restart, so a
 * schedule_task created at runtime would silently vanish on the next deploy — an
 * automation feature is only credible if it survives a restart. This persists the
 * schedule DEFINITIONS (cron + the free-text task to run) to a workspace JSON so they
 * can be rehydrated on boot. Lives in the workspace `.starlingai` zone (host bind, so
 * it rides restarts; not a wiped runtime DB volume).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfig } from "../config/loader.js";
import { childLogger } from "../logger.js";
import type { PrincipalKind } from "./accounts.js";

import { PRODUCT } from "../product/index.js";

const log = childLogger("scheduled-tasks");

export interface ScheduledTaskRecord {
  /** Stable id (survives rehydration); the in-memory cron job id is ephemeral. */
  id: string;
  /** 5- or 6-field cron expression of a schedule that repeats, on the clock of `timeZone` (UTC
   *  when there is none). A record has this or `at`. */
  cron?: string;
  /** When a schedule that runs once runs: an instant (ISO 8601, UTC). */
  at?: string;
  /** The IANA zone of the person who made the schedule: the clock `cron` runs on, and the one its
   *  times are shown in. */
  timeZone?: string;
  /** Short human label. */
  label: string;
  /** The free-text task run as a real turn (a scene) each time it fires. */
  task: string;
  /** Owner — scopes the scheduled run to a user (auth-on deployments). */
  userId?: string;
  /** With `userId`, from one identity: the owner's account id, or (instead) its principal kind.
   *  Under multi-user auth a schedule with a userId and neither predates account ids, and the
   *  runner skips it (scheduled-task-runner.ts). */
  account?: string;
  principal?: PrincipalKind;
  /** With `userId`: the role its maker signed in with. Every run is queued with it
   *  (CreateSceneJobInput.requestedByRole), so it runs with the owner's role as the account holds it
   *  when the run starts, as a job a person queued does. A schedule made where nobody signed in, or
   *  before schedules kept a role, has none and its runs carry none. */
  requestedByRole?: string;
  createdAt: string;
  /** Set when the schedule must not run again (its owner's account was deleted or retired). It is
   *  kept, not removed: its owner's data stays until a purge, and an admin can still read and remove
   *  it. The runner registers no cron job for it. */
  disabled?: { at: string; reason: string };
  /**
   * The conversation the schedule was made in. What its runs find is posted there
   * (runtime/follow-up.ts); a schedule without one keeps its results on the job runs alone, as
   * every schedule did.
   */
  sessionId?: string;
  /**
   * What ends a watch, in words ("the full release is out"). A run whose result does not meet it
   * says nothing and is only counted; the run that meets it is posted and the schedule removed.
   * Without it every run is posted.
   */
  until?: string;
  /** The most runs before the schedule ends by itself. A watch is given one, so that a condition
   *  that never comes true does not run for ever. */
  maxRuns?: number;
  /** Runs settled so far (a run a person cancelled is not counted). */
  runs?: number;
  /** When the last run was settled, and what it came to. */
  lastRunAt?: string;
  lastOutcome?: ScheduledRunOutcome;
  /** Failed runs in a row; the schedule is stopped at FAILED_RUNS_BEFORE_STOP (runtime/follow-up.ts). */
  failedRuns?: number;
  /** A one-shot's run has been queued: it is not queued again, whatever a restart finds. */
  firedAt?: string;
}

/** The runs a watch gets when its maker named no number. */
export const DEFAULT_WATCH_RUNS = 30;

/** What a settled run came to: it was posted, it found nothing that ends the watch, or it failed. */
export type ScheduledRunOutcome = "reported" | "nothing_new" | "failed";

let _cache: ScheduledTaskRecord[] | null = null;
let _pathOverride: string | null = null;

function storePath(): string {
  if (_pathOverride) return _pathOverride;
  return join(getConfig().workspacePath, PRODUCT.stateDirName, "scheduled-tasks.json");
}

function isValid(t: unknown): t is ScheduledTaskRecord {
  const r = t as ScheduledTaskRecord;
  return !!r && typeof r.id === "string" && (typeof r.cron === "string" || typeof r.at === "string")
    && typeof r.label === "string" && typeof r.task === "string";
}

/** Load all persisted schedules (cached after first read). */
export function loadScheduledTasks(): ScheduledTaskRecord[] {
  if (_cache) return _cache;
  const path = storePath();
  if (!existsSync(path)) { _cache = []; return _cache; }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { tasks?: unknown[] };
    _cache = Array.isArray(parsed.tasks) ? parsed.tasks.filter(isValid) : [];
  } catch (err) {
    log.error({ err }, "Failed to read scheduled-tasks store — starting empty");
    _cache = [];
  }
  return _cache;
}

function persist(tasks: ScheduledTaskRecord[]): void {
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ tasks }, null, 2)}\n`, { mode: 0o600 });
  _cache = tasks;
}

/** Add a schedule, or replace the one with the same id, and persist. */
export function saveScheduledTask(rec: ScheduledTaskRecord): void {
  const tasks = loadScheduledTasks().filter((t) => t.id !== rec.id);
  tasks.push(rec);
  persist(tasks);
}

/**
 * Change fields of a stored schedule and persist. Returns the record as stored, or undefined when
 * it is gone: a run that settles after its schedule was removed must not bring it back.
 */
export function updateScheduledTask(id: string, patch: Partial<Omit<ScheduledTaskRecord, "id">>): ScheduledTaskRecord | undefined {
  const tasks = loadScheduledTasks();
  const target = tasks.find((t) => t.id === id);
  if (!target) return undefined;
  const next = { ...target, ...patch };
  persist(tasks.map((t) => (t.id === id ? next : t)));
  return next;
}

export function getScheduledTask(id: string): ScheduledTaskRecord | undefined {
  return loadScheduledTasks().find((t) => t.id === id);
}

/** Mark a schedule disabled, in place, and persist. Returns false if it wasn't there or was
 *  disabled already. */
export function disableScheduledTask(id: string, disabled: { at: string; reason: string }): boolean {
  const tasks = loadScheduledTasks();
  const target = tasks.find((t) => t.id === id);
  if (!target || target.disabled) return false;
  persist(tasks.map((t) => (t.id === id ? { ...t, disabled } : t)));
  return true;
}

/** Remove a schedule by id. Returns false if it wasn't there. */
export function deleteScheduledTask(id: string): boolean {
  const tasks = loadScheduledTasks();
  const next = tasks.filter((t) => t.id !== id);
  if (next.length === tasks.length) return false;
  persist(next);
  return true;
}

export function listScheduledTaskRecords(): ScheduledTaskRecord[] {
  return [...loadScheduledTasks()];
}

/** Test hook: point the store at a temp file and clear the cache. */
export function _setScheduledTasksPathForTests(path: string | null): void {
  _pathOverride = path;
  _cache = null;
}
