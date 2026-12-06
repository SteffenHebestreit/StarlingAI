import { beforeEach, describe, expect, it, vi } from "vitest";
import { CronJobTriggerSchema, JobConfigSchema } from "../config/schema.js";
import type { JobSummary } from "../credentials/jobs.js";

// A configured job's cron trigger ran on UTC whatever the deployment's clock: createCronJob takes a
// zone and syncConfiguredJobTriggers passed none, so "0 7 * * 1-5" — a 07:00 briefing — fired at
// 08:00 or 09:00 in Berlin, by the season. A scheduled task has always carried its own zone.

const created = vi.hoisted(() => [] as Array<{ expression: string; label: string; timeZone: string | undefined }>);
vi.mock("../runtime/scheduler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime/scheduler.js")>()),
  createCronJob: (expression: string, label: string, _action: string, _onTick: () => void, timeZone?: string) => {
    created.push({ expression, label, timeZone });
    return { id: `cron_${created.length}` };
  },
  removeCronJob: () => true,
}));

const configured = vi.hoisted(() => ({ jobs: [] as unknown[] }));
vi.mock("../credentials/jobs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../credentials/jobs.js")>()),
  listAllJobs: () => configured.jobs,
}));

function job(name: string, triggers: unknown[]): JobSummary {
  const parsed = JobConfigSchema.parse({ description: name, steps: [{ scene: "any_scene" }], triggers });
  return { name, source: "config", ...parsed };
}

beforeEach(() => {
  created.length = 0;
  configured.jobs = [];
});

describe("a cron trigger's time zone", () => {
  it("is an IANA zone the runtime knows, or absent", () => {
    expect(CronJobTriggerSchema.parse({ type: "cron", expression: "0 7 * * 1-5", timeZone: "Europe/Berlin" }).timeZone).toBe("Europe/Berlin");
    expect(CronJobTriggerSchema.parse({ type: "cron", expression: "0 7 * * 1-5" }).timeZone).toBeUndefined();
    const refused = CronJobTriggerSchema.safeParse({ type: "cron", expression: "0 7 * * 1-5", timeZone: "Mars/Olympus_Mons" });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]?.path).toEqual(["timeZone"]);
  });

  it("reaches the schedule; a trigger without one stays on UTC", async () => {
    const { getCronTriggers } = await import("../credentials/jobs.js");
    const { syncConfiguredJobTriggers } = await import("../runtime/job-triggers.js");
    const berlin = job("morning_briefing", [{ type: "cron", expression: "0 7 * * 1-5", timeZone: "Europe/Berlin" }]);
    const utc = job("nightly_refresh", [{ type: "cron", expression: "0 3 * * *" }, { type: "cron", expression: "0 4 * * *", enabled: false }]);
    configured.jobs = [berlin, utc];

    expect(getCronTriggers(berlin)).toEqual([{ key: "morning_briefing:0", expression: "0 7 * * 1-5", timeZone: "Europe/Berlin", params: undefined }]);
    expect(getCronTriggers(utc)).toEqual([{ key: "nightly_refresh:0", expression: "0 3 * * *", params: undefined }]);

    syncConfiguredJobTriggers(30_000);
    expect(created).toEqual([
      { expression: "0 7 * * 1-5", label: "job:morning_briefing", timeZone: "Europe/Berlin" },
      { expression: "0 3 * * *", label: "job:nightly_refresh", timeZone: "UTC" },
    ]);
  });
});
