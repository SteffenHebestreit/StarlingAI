import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Shared mock state (hoisted so the vi.mock factories can reference it).
const h = vi.hoisted(() => {
  let n = 0;
  return {
    cronJobs: new Map<string, { onTick: () => void | Promise<void>; timeZone?: string }>(),
    removed: [] as string[],
    createJobMock: vi.fn(async (_input?: Record<string, unknown>) => ({ id: "job_123" })),
    openScheduleIds: vi.fn(async () => [] as string[]),
    nextId: () => `cron_${++n}`,
    multiUser: false,
  };
});

// Mock the in-memory scheduler: capture the onTick + hand back a fake job id.
vi.mock("../runtime/scheduler.js", () => ({
  createCronJob: vi.fn((_expr: string, _label: string, _action: string, onTick: () => void | Promise<void>, timeZone?: string) => {
    const id = h.nextId();
    h.cronJobs.set(id, { onTick, timeZone });
    return { id };
  }),
  removeCronJob: vi.fn((id: string) => { h.removed.push(id); return h.cronJobs.delete(id); }),
}));

// Mock createJob so a fired tick records the call instead of queuing a real job.
vi.mock("../agent/jobs.js", () => ({ createJob: h.createJobMock, openScheduleIds: h.openScheduleIds }));

// Mock getConfig for the turn timeout the runner reads.
vi.mock("../config/loader.js", () => ({ getConfig: () => ({ gateway: { turnTimeoutMs: 123456 }, auth: { enabled: h.multiUser } }) }));

import {
  addAndActivateScheduledTask,
  removeScheduledTask,
  rehydrateScheduledTasks,
  activeScheduledTaskCount,
  disableAccountScheduledTasks,
  scheduledRunSettled,
  scheduledTaskCronIds,
  _resetScheduledTaskRuntimeForTests,
} from "../runtime/scheduled-task-runner.js";
import { _setScheduledTasksPathForTests, disableScheduledTask, getScheduledTask, listScheduledTaskRecords } from "../runtime/scheduled-tasks.js";

import { PRODUCT } from "../product/index.js";

let dir = "";
beforeEach(() => {
  h.cronJobs.clear(); h.removed.length = 0; h.createJobMock.mockClear(); h.multiUser = false;
  dir = mkdtempSync(join(tmpdir(), "sched-runner-"));
  _setScheduledTasksPathForTests(join(dir, PRODUCT.stateDirName, "scheduled-tasks.json"));
});
afterEach(() => {
  vi.useRealTimers();
  _resetScheduledTaskRuntimeForTests();
  _setScheduledTasksPathForTests(null);
  if (dir) { rmSync(dir, { recursive: true, force: true }); dir = ""; }
});

describe("scheduled-task-runner", () => {
  it("activates + persists a schedule, and a fired tick runs the task as a real (scene) turn", async () => {
    addAndActivateScheduledTask({ id: "s1", cron: "0 8 * * 1-5", label: "Brief", task: "research X", userId: "admin", createdAt: "x" });
    expect(activeScheduledTaskCount()).toBe(1);
    expect(listScheduledTaskRecords()).toHaveLength(1); // persisted to the store

    // Fire the captured cron tick → it createJob()s the task as a scene turn.
    const cron = [...h.cronJobs.values()][0]!;
    await cron.onTick();
    expect(h.createJobMock).toHaveBeenCalledTimes(1);
    expect(h.createJobMock).toHaveBeenCalledWith(expect.objectContaining({
      definitionType: "scene",
      task: "research X",
      userId: "admin",
      turnTimeoutMs: 123456,
    }));
  });

  it("removes a schedule (stops the cron job AND unpersists it)", () => {
    addAndActivateScheduledTask({ id: "s1", cron: "* * * * *", label: "a", task: "t", createdAt: "x" });
    expect(removeScheduledTask("s1")).toBe(true);
    expect(activeScheduledTaskCount()).toBe(0);
    expect(h.removed).toHaveLength(1);                  // removeCronJob was called
    expect(listScheduledTaskRecords()).toHaveLength(0); // and it was unpersisted
    expect(removeScheduledTask("nope")).toBe(false);
  });

  it("rehydrates persisted schedules on boot (survives restart)", async () => {
    addAndActivateScheduledTask({ id: "s1", cron: "* * * * *", label: "a", task: "t1", createdAt: "x" });
    addAndActivateScheduledTask({ id: "s2", cron: "* * * * *", label: "b", task: "t2", createdAt: "x" });
    // Simulate a restart: clear the in-memory runtime; the store file persists.
    _resetScheduledTaskRuntimeForTests();
    expect(activeScheduledTaskCount()).toBe(0);
    await rehydrateScheduledTasks();
    expect(activeScheduledTaskCount()).toBe(2);
  });

  // Under multi-user auth a run is its owner's whole: the account id travels with the name. A
  // schedule from before account ids names a user and no account; its run would derive storage from
  // the username, which the derivation refuses, so the job would fail every time it fires. It is
  // skipped, and logged once, until the account migration stamps it.
  it("under multi-user auth, runs a schedule as its owner's account, and skips one from before account ids", async () => {
    h.multiUser = true;
    addAndActivateScheduledTask({ id: "acct", cron: "* * * * *", label: "a", task: "t1", userId: "alice", account: "alice-0123456789abcdef", createdAt: "x" });
    addAndActivateScheduledTask({ id: "bot", cron: "* * * * *", label: "b", task: "t2", userId: "job:x", principal: "synthetic", createdAt: "x" });
    addAndActivateScheduledTask({ id: "legacy", cron: "* * * * *", label: "c", task: "t3", userId: "alice", createdAt: "x" });
    for (const cron of h.cronJobs.values()) await cron.onTick();
    expect(h.createJobMock.mock.calls.map(([input]) => input)).toEqual([
      expect.objectContaining({ task: "t1", userId: "alice", account: "alice-0123456789abcdef" }),
      expect.objectContaining({ task: "t2", userId: "job:x", principal: "synthetic" }),
    ]);
    expect(h.createJobMock.mock.calls[0]![0]).not.toHaveProperty("principal");
  });

  it("with one operator, runs a schedule that names only a user, as before", async () => {
    addAndActivateScheduledTask({ id: "legacy", cron: "* * * * *", label: "c", task: "t3", userId: "alice", createdAt: "x" });
    await [...h.cronJobs.values()][0]!.onTick();
    expect(h.createJobMock).toHaveBeenCalledTimes(1);
    expect(h.createJobMock.mock.calls[0]![0]).not.toHaveProperty("account");
  });

  // An account that was deleted or retired: its schedules kept firing and queued a turn as the
  // account every time. They are disabled (kept, with the reason) and their cron jobs stopped; a tick
  // that was already due runs nothing, and a disabled schedule is never registered again.
  it("disables an ended account's schedules: their cron jobs stop, a tick already due runs nothing", async () => {
    h.multiUser = true;
    addAndActivateScheduledTask({ id: "hers", cron: "* * * * *", label: "a", task: "t1", userId: "alice", account: "alice-0123456789abcdef", createdAt: "x" });
    addAndActivateScheduledTask({ id: "his", cron: "* * * * *", label: "b", task: "t2", userId: "bob", account: "bob-0123456789abcdef", createdAt: "x" });
    const [hersCron] = [...h.cronJobs.keys()];
    const [hersTick, hisTick] = [...h.cronJobs.values()].map((job) => job.onTick);

    expect(disableAccountScheduledTasks("ALICE-0123456789abcdef", "account deleted", "2026-10-10T00:00:00Z")).toEqual(["hers"]);
    expect(h.removed).toEqual([hersCron]);
    expect(activeScheduledTaskCount()).toBe(1);
    expect(listScheduledTaskRecords().find((record) => record.id === "hers")?.disabled).toEqual({ at: "2026-10-10T00:00:00Z", reason: "account deleted" });

    await hersTick!();
    await hisTick!();
    expect(h.createJobMock.mock.calls.map(([input]) => input?.["task"])).toEqual(["t2"]);

    // A restart: only his schedule is registered.
    _resetScheduledTaskRuntimeForTests();
    await rehydrateScheduledTasks();
    expect(activeScheduledTaskCount()).toBe(1);
  });

  it("runs nothing for a schedule disabled after its cron job was registered", async () => {
    addAndActivateScheduledTask({ id: "s1", cron: "* * * * *", label: "a", task: "t1", userId: "alice", account: "alice-0123456789abcdef", createdAt: "x" });
    disableScheduledTask("s1", { at: "x", reason: "account deleted" });
    await [...h.cronJobs.values()][0]!.onTick();
    expect(h.createJobMock).not.toHaveBeenCalled();
  });

  it("names its schedule on every run it queues", async () => {
    addAndActivateScheduledTask({ id: "s1", cron: "0 8 * * *", label: "Brief", task: "research X", createdAt: "x" });
    await [...h.cronJobs.values()][0]!.onTick();
    expect(h.createJobMock).toHaveBeenCalledWith(expect.objectContaining({ scheduleId: "s1", task: "research X" }));
  });

  // Two runs of one watch at once would each post the same news.
  it("does not queue a schedule's next run while the one before is still out", async () => {
    addAndActivateScheduledTask({ id: "s1", cron: "* * * * *", label: "Watch", task: "check", createdAt: "x" });
    const tick = [...h.cronJobs.values()][0]!.onTick;
    await tick();
    await tick();
    expect(h.createJobMock).toHaveBeenCalledTimes(1);
    scheduledRunSettled("s1");
    await tick();
    expect(h.createJobMock).toHaveBeenCalledTimes(2);
  });

  it("stops waiting for a run that never reported back, once it is past the turn's time limit", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-12T08:00:00Z") });
    addAndActivateScheduledTask({ id: "s1", cron: "* * * * *", label: "Watch", task: "check", createdAt: "x" });
    const tick = [...h.cronJobs.values()][0]!.onTick;
    await tick();
    vi.setSystemTime(new Date("2026-11-12T08:02:00Z"));
    await tick();
    expect(h.createJobMock).toHaveBeenCalledTimes(1);
    // The mocked turn limit is 123456 ms; the grace after it is two minutes.
    vi.setSystemTime(new Date("2026-11-12T08:05:00Z"));
    await tick();
    expect(h.createJobMock).toHaveBeenCalledTimes(2);
  });

  it("does not queue a run beside one that the gateway before had queued", async () => {
    addAndActivateScheduledTask({ id: "out", cron: "0 * * * *", label: "Watch", task: "look", createdAt: "x" });
    addAndActivateScheduledTask({ id: "over", cron: "0 * * * *", label: "Watch", task: "listen", createdAt: "x" });
    _resetScheduledTaskRuntimeForTests();
    h.openScheduleIds.mockResolvedValueOnce(["out"]);
    await rehydrateScheduledTasks();
    const tickAll = async (): Promise<unknown[]> => {
      h.createJobMock.mockClear();
      for (const { onTick } of h.cronJobs.values()) await onTick();
      return h.createJobMock.mock.calls.map(([input]) => input!["scheduleId"]);
    };
    expect(await tickAll()).toEqual(["over"]);
    scheduledRunSettled("out");
    expect(await tickAll()).toEqual(["out"]);
  });

  it("runs its schedules after a restart also when the job store does not say which runs are out", async () => {
    addAndActivateScheduledTask({ id: "s1", cron: "* * * * *", label: "Watch", task: "check", createdAt: "x" });
    _resetScheduledTaskRuntimeForTests();
    h.openScheduleIds.mockRejectedValueOnce(new Error("store down"));
    await rehydrateScheduledTasks();
    expect(activeScheduledTaskCount()).toBe(1);
  });

  it("a tick runs the schedule as it is stored now: removed, it runs nothing", async () => {
    addAndActivateScheduledTask({ id: "s1", cron: "* * * * *", label: "Watch", task: "check", createdAt: "x" });
    const tick = [...h.cronJobs.values()][0]!.onTick;
    removeScheduledTask("s1");
    await tick();
    expect(h.createJobMock).not.toHaveBeenCalled();
  });

  describe("a schedule that runs once", () => {
    it("runs at its time, once, and is marked as run before the run is queued", async () => {
      vi.useFakeTimers({ now: new Date("2026-11-12T08:00:00Z") });
      addAndActivateScheduledTask({ id: "o1", at: "2026-11-12T09:00:00.000Z", label: "Reminder", task: "remind", createdAt: "x" });
      expect(h.cronJobs.size).toBe(0);
      expect(activeScheduledTaskCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(59 * 60_000);
      expect(h.createJobMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.createJobMock).toHaveBeenCalledTimes(1);
      expect(h.createJobMock).toHaveBeenCalledWith(expect.objectContaining({ scheduleId: "o1", task: "remind" }));
      expect(getScheduledTask("o1")?.firedAt).toBe("2026-11-12T09:00:00.000Z");
      expect(activeScheduledTaskCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(h.createJobMock).toHaveBeenCalledTimes(1);
    });

    it("reaches a time further off than one timer lasts", async () => {
      vi.useFakeTimers({ now: new Date("2026-11-12T08:00:00Z") });
      addAndActivateScheduledTask({ id: "o1", at: "2027-01-01T08:00:00.000Z", label: "New year", task: "remind", createdAt: "x" });
      await vi.advanceTimersByTimeAsync(49 * 24 * 60 * 60_000);
      expect(h.createJobMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(h.createJobMock).toHaveBeenCalledTimes(1);
    });

    it("runs at once after a restart when its time passed while the gateway was down", async () => {
      vi.useFakeTimers({ now: new Date("2026-11-12T08:00:00Z") });
      addAndActivateScheduledTask({ id: "o1", at: "2026-11-12T09:00:00.000Z", label: "Reminder", task: "remind", createdAt: "x" });
      _resetScheduledTaskRuntimeForTests();
      vi.setSystemTime(new Date("2026-11-12T11:00:00Z"));
      await rehydrateScheduledTasks();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.createJobMock).toHaveBeenCalledTimes(1);
    });

    it("is not run again by a restart once its run was queued", async () => {
      vi.useFakeTimers({ now: new Date("2026-11-12T08:00:00Z") });
      addAndActivateScheduledTask({ id: "o1", at: "2026-11-12T08:00:01.000Z", label: "Reminder", task: "remind", createdAt: "x" });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.createJobMock).toHaveBeenCalledTimes(1);
      _resetScheduledTaskRuntimeForTests();
      await rehydrateScheduledTasks();
      // Not armed at all: its run is out, or was lost with the job store.
      expect(activeScheduledTaskCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(h.createJobMock).toHaveBeenCalledTimes(1);
    });

    it("tries again when its run could not be queued", async () => {
      vi.useFakeTimers({ now: new Date("2026-11-12T08:00:00Z") });
      h.createJobMock.mockRejectedValueOnce(new Error("store down"));
      addAndActivateScheduledTask({ id: "o1", at: "2026-11-12T08:00:01.000Z", label: "Reminder", task: "remind", createdAt: "x" });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.createJobMock).toHaveBeenCalledTimes(1);
      expect(getScheduledTask("o1")?.firedAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.createJobMock).toHaveBeenCalledTimes(2);
      expect(getScheduledTask("o1")?.firedAt).toBeDefined();
    });

    it("removed before its time, it never runs", async () => {
      vi.useFakeTimers({ now: new Date("2026-11-12T08:00:00Z") });
      addAndActivateScheduledTask({ id: "o1", at: "2026-11-12T09:00:00.000Z", label: "Reminder", task: "remind", createdAt: "x" });
      expect(removeScheduledTask("o1")).toBe(true);
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
      expect(h.createJobMock).not.toHaveBeenCalled();
    });
  });

  it("runs a repeating schedule on its maker's clock, and on UTC when it names none", () => {
    addAndActivateScheduledTask({ id: "s1", cron: "0 8 * * 1-5", timeZone: "Europe/Berlin", label: "a", task: "t", createdAt: "x" });
    addAndActivateScheduledTask({ id: "s2", cron: "0 8 * * 1-5", label: "b", task: "t", createdAt: "x" });
    expect([...h.cronJobs.values()].map((job) => job.timeZone)).toEqual(["Europe/Berlin", "UTC"]);
  });

  it("says which cron jobs are scheduled tasks, for the trigger listing to leave out", () => {
    addAndActivateScheduledTask({ id: "s1", cron: "* * * * *", label: "a", task: "private task text", createdAt: "x" });
    expect([...scheduledTaskCronIds()]).toEqual([...h.cronJobs.keys()]);
  });
});
