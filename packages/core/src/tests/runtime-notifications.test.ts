import { afterEach, describe, expect, it } from "vitest";
import { createJob, completeJob, failJob, resetJobsForTests } from "../agent/jobs.js";
import {
  listRecentNotifications,
  publishNotification,
  resetNotificationsForTests,
  subscribeToNotifications,
  type RuntimeNotification,
} from "../runtime/notifications.js";

describe("runtime notifications", () => {
  afterEach(async () => {
    resetNotificationsForTests();
    await resetJobsForTests();
  });

  it("publishes notifications to subscribers and keeps recent history", () => {
    const received: RuntimeNotification[] = [];
    const unsubscribe = subscribeToNotifications((notification) => {
      received.push(notification);
    });

    const notification = publishNotification({
      title: "Reminder due",
      message: "Standup starts in five minutes.",
      level: "info",
      category: "reminder",
      targetPath: "/jobs",
    });

    unsubscribe();

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      id: notification.id,
      title: "Reminder due",
      message: "Standup starts in five minutes.",
      level: "info",
      category: "reminder",
      targetPath: "/jobs",
    });
    expect(listRecentNotifications(1)[0]?.id).toBe(notification.id);
  });

  it("hands over first what a subscriber has missed, oldest first, when it says since when", () => {
    const at = (minute: number) => `2026-01-01T08:0${minute}:00.000Z`;
    for (const minute of [1, 2, 3]) publishNotification({ title: `n${minute}`, message: "m", createdAt: at(minute) });
    const missed = (opts?: { since?: string; replayLatest?: number }) => {
      const titles: string[] = [];
      subscribeToNotifications(({ title }) => { titles.push(title); }, opts)();
      return titles;
    };
    expect(missed()).toEqual([]);
    expect(missed({ since: at(1) })).toEqual(["n2", "n3"]);
    expect(missed({ since: at(3) })).toEqual([]);
    expect(missed({ since: "yesterday" })).toEqual([]);
    expect(missed({ replayLatest: 1 })).toEqual(["n3"]);
    expect(missed({ replayLatest: 1, since: at(1) })).toEqual(["n2", "n3"]);
  });

  it("emits a success notification when a job completes", async () => {
    const received: RuntimeNotification[] = [];
    const unsubscribe = subscribeToNotifications((notification) => {
      received.push(notification);
    });

    const job = await createJob({
      sceneName: "daily_digest",
      task: "Summarize the day",
      turnTimeoutMs: 900_000,
    });

    await completeJob(job.id, {
      response: "Done",
      toolCallsExecuted: 1,
      blocked: false,
    });

    unsubscribe();

    expect(received.at(-1)).toMatchObject({
      title: "Job completed",
      message: "daily_digest finished successfully.",
      level: "success",
      category: "job",
      jobId: job.id,
      sessionId: job.sessionId,
      targetPath: "/jobs",
    });
  });

  it("emits an error notification when a job fails", async () => {
    const received: RuntimeNotification[] = [];
    const unsubscribe = subscribeToNotifications((notification) => {
      received.push(notification);
    });

    const job = await createJob({
      sceneName: "broken_job",
      task: "Fail intentionally",
      turnTimeoutMs: 900_000,
    });

    await failJob(job.id, "Upstream service unavailable");

    unsubscribe();

    expect(received.at(-1)).toMatchObject({
      title: "Job failed",
      message: "broken_job failed. Upstream service unavailable",
      level: "error",
      category: "job",
      jobId: job.id,
      sessionId: job.sessionId,
      targetPath: "/jobs",
      sticky: true,
    });
  });
});