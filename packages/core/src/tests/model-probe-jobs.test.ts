/**
 * Probes started from the Models page run in the background, one at a time
 * (runtime/model-probe-jobs.ts). The runner here is a fake the test resolves by hand.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProbeJobResult, ModelProbeRunInput, ModelProbeRunner } from "../runtime/model-probe-jobs.js";

const {
  startModelProbeJob,
  getModelProbeJob,
  runningModelProbeJob,
  cancelModelProbeJob,
  _resetModelProbeJobsForTests,
} = await import("../runtime/model-probe-jobs.js");

afterEach(() => _resetModelProbeJobsForTests());

const RESULT = {
  server: { kind: "llama-swap", listed: true, instances: [], notLoaded: [], errors: [] },
  report: { model: "house-7b", toggleKey: "enable_thinking" },
  suggestion: { name: "house-7b-probed", profile: { match: ["house-7b"] }, notes: ["measured"] },
  changes: [],
} as unknown as ModelProbeJobResult;

/** A runner whose outcome the test decides; it records what it was given. */
function controlledRunner(): {
  runner: ModelProbeRunner;
  calls: ModelProbeRunInput[];
  resolve: (result?: ModelProbeJobResult) => void;
  reject: (err: Error) => void;
} {
  const calls: ModelProbeRunInput[] = [];
  let settle: { resolve: (value: ModelProbeJobResult) => void; reject: (err: Error) => void } | undefined;
  const runner: ModelProbeRunner = (input) => {
    calls.push(input);
    return new Promise<ModelProbeJobResult>((resolve, reject) => { settle = { resolve, reject }; });
  };
  return {
    runner,
    calls,
    resolve: (result = RESULT) => settle!.resolve(result),
    reject: (err) => settle!.reject(err),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("model probe jobs", () => {
  it("runs one probe at a time and keeps its result", async () => {
    const control = controlledRunner();
    const started = startModelProbeJob({ modelId: "lmstudio/house-7b", parts: ["thinking"], repeats: 3, startedBy: "ada" }, control.runner);
    expect("job" in started).toBe(true);
    const job = (started as { job: { id: string } }).job;
    expect(getModelProbeJob(job.id)).toMatchObject({ modelId: "lmstudio/house-7b", parts: ["thinking"], repeats: 3, state: "running", startedBy: "ada" });
    expect(control.calls[0]).toMatchObject({ modelId: "lmstudio/house-7b", parts: ["thinking"], repeats: 3 });

    const second = startModelProbeJob({ modelId: "lmstudio/other", parts: ["json"], repeats: 1 }, controlledRunner().runner);
    expect(second).toEqual({ busy: expect.objectContaining({ id: job.id }) });
    expect(runningModelProbeJob()?.id).toBe(job.id);

    control.resolve();
    await flush();
    expect(getModelProbeJob(job.id)).toMatchObject({ state: "done", result: RESULT });
    expect(getModelProbeJob(job.id)!.finishedAt).toBeTruthy();
    expect(runningModelProbeJob()).toBeUndefined();
    expect("job" in startModelProbeJob({ modelId: "lmstudio/other", parts: ["json"], repeats: 1 }, controlledRunner().runner)).toBe(true);
  });

  it("keeps the progress lines without any address in them", async () => {
    const control = controlledRunner();
    const started = startModelProbeJob({ modelId: "lmstudio/house-7b", parts: ["tools"], repeats: 1 }, control.runner) as { job: { id: string } };
    control.calls[0]!.onProgress("tools auto: HTTP 200, 12 ms");
    control.calls[0]!.onProgress("tools required: HTTP 0 — fetch failed for http://10.1.2.3:8080/v1/chat/completions");
    expect(getModelProbeJob(started.job.id)!.progress).toEqual([
      "tools auto: HTTP 200, 12 ms",
      "tools required: HTTP 0 — fetch failed for <url>",
    ]);
    control.resolve();
  });

  it("a probe that throws is marked failed, its message without an address, and the next may start", async () => {
    const control = controlledRunner();
    const started = startModelProbeJob({ modelId: "lmstudio/house-7b", parts: ["json"], repeats: 1 }, control.runner) as { job: { id: string } };
    control.reject(new Error("connect ECONNREFUSED https://models.example.test:9000/v1"));
    await flush();
    expect(getModelProbeJob(started.job.id)).toMatchObject({ state: "failed", error: "connect ECONNREFUSED <url>" });
    expect(getModelProbeJob(started.job.id)!.result).toBeUndefined();
    expect(runningModelProbeJob()).toBeUndefined();
  });

  it("cancelling aborts the runner's requests, frees the slot at once, and a late result does not overwrite it", async () => {
    const control = controlledRunner();
    const started = startModelProbeJob({ modelId: "lmstudio/house-7b", parts: ["thinking"], repeats: 1 }, control.runner) as { job: { id: string } };
    const signal = control.calls[0]!.signal;
    expect(signal.aborted).toBe(false);
    expect(cancelModelProbeJob(started.job.id)).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(getModelProbeJob(started.job.id)!.state).toBe("cancelled");
    expect(runningModelProbeJob()).toBeUndefined();
    const next = startModelProbeJob({ modelId: "lmstudio/other", parts: ["json"], repeats: 1 }, controlledRunner().runner);
    expect("job" in next).toBe(true);

    control.resolve();
    await flush();
    expect(getModelProbeJob(started.job.id)!.state).toBe("cancelled");
    expect(getModelProbeJob(started.job.id)!.result).toBeUndefined();
    // The late finish of the old probe does not free the new probe's slot.
    expect(runningModelProbeJob()?.id).toBe((next as { job: { id: string } }).job.id);
    expect(cancelModelProbeJob(started.job.id)).toBe(false);
    expect(cancelModelProbeJob("no-such-job")).toBe(false);
  });

  it("keeps only the last five finished probes", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 7; index += 1) {
      const control = controlledRunner();
      const started = startModelProbeJob({ modelId: `lmstudio/m${index}`, parts: ["json"], repeats: 1 }, control.runner) as { job: { id: string } };
      ids.push(started.job.id);
      control.resolve();
      await flush();
    }
    expect(ids.slice(0, 2).map((id) => getModelProbeJob(id))).toEqual([undefined, undefined]);
    expect(ids.slice(2).every((id) => getModelProbeJob(id)?.state === "done")).toBe(true);
  });
});
