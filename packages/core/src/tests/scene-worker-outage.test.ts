import { AsyncResource } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreateSceneJobInput, SceneJob } from "../agent/jobs.js";
import type { RunTurnOptions } from "../agent/turn-types.js";
import { testAccount } from "./support/test-account.js";
import { SceneJobsDatabase, connectionRefused, connectionTerminated, startingUp } from "./support/scene-jobs-database.js";

/**
 * The scene job worker while Postgres is away: a restart, a failover, a network that drops packets.
 *
 * A lost connection used to end the gateway, and since then it lives through the outage with its jobs
 * running. The first check after two minutes without the database took the worker's own running job for
 * abandoned, since its last sign of life was as old as the outage, and started it a second time beside
 * the first run. A job that ended in the outage lost its result: the write was tried once, and the job
 * stayed "running" for good. A gateway that alone was cut off for so long wrote what its run had done, and
 * how it had ended, over the run of the worker that had taken the job over, or over a person's cancel, and
 * the job was reported twice. And the standalone worker, which has no handler for rejected promises, ended
 * with the first poll of the queue that failed. A job that took its gateway down itself, each time it ran, was
 * started again two minutes after each restart, without end and without a word to anybody.
 *
 * The real worker and the real job store run here against a stand-in for the table, on a clock the test
 * moves. Each worker has its own copy of the modules and its own connections, as two gateways on one
 * database do.
 */
/** What the runs do, by their task: how long they take, how they end, whether they hear that they are to stop,
 *  whether their answer stands by then, so that they come back with it all the same, whether a guardrail
 *  blocks them, and whether they give up for another reason. */
const WORK: Record<string, { lasts: number; ends: string | Error; deaf?: true; answered?: true; refused?: true; givesUp?: true }> = {
  "Write the report and mail it.": { lasts: 60_000, ends: "The report is written and mailed." },
  "Ask the lab for the values.": { lasts: 60_000, ends: new Error("The lab server answered 503") },
  "Read the scanned page.": { lasts: 60_000, ends: "The page says \u0000." },
  "Read the damaged page.": { lasts: 60_000, ends: new Error("The reader stopped at \u0000") },
  "Book the room.": { lasts: 60_000, ends: "The room is booked." },
  "Invite the guests.": { lasts: 60_000, ends: "The guests are invited." },
  "Watch the kiln all day.": { lasts: 3_600_000, ends: "The kiln has cooled down." },
  "Tidy the archive.": { lasts: 3_600_000, ends: "The archive is tidy." },
  "Copy the old tapes.": { lasts: 900_000, ends: "The tapes are copied.", deaf: true },
  "Count the visitors.": { lasts: 95_000, ends: "412 people came.", deaf: true, answered: true },
  "Read out the door codes.": { lasts: 60_000, ends: "I can't read those out.", refused: true },
  "Sum up the news.": { lasts: 60_000, ends: "LLM error: Error: fetch failed", givesUp: true },
};
/** A run that is told to stop needs a moment for it: its tool returns, and it ends as a blocked one, without
 *  its result. */
const STOPS_AFTER_MS = 2_000;
/** A workflow whose steps have these tasks. */
const workflow = (...tasks: string[]): Partial<CreateSceneJobInput> => ({
  definitionType: "job", steps: tasks.map((task, i) => ({ sceneName: `step-${i + 1}`, label: `Step ${i + 1}`, task })),
});

/** The tasks of the runs that were started, in all workers. */
const started: string[] = [];
/** Raises, from within the latest run of a task, an error that nobody catches: Node announces it. */
const raiseIn = new Map<string, () => void>();
const announceUncaught = (): void => { process.emit("uncaughtExceptionMonitor", new Error("Nobody catches this")); };
const runTurn = vi.hoisted(() => ({ now: undefined as unknown as (opts: RunTurnOptions) => Promise<unknown> }));
vi.mock("../agent/runtime.js", () => ({ runTurn: (opts: RunTurnOptions) => runTurn.now(opts) }));

/** The reports of scheduled tasks. */
const reports = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("../runtime/follow-up.js", () => ({
  settleScheduledRun: async (job: { scheduleId?: string }, end: Record<string, unknown>) => { if (job.scheduleId) reports.push(end); },
}));

/** What the worker logs; the other modules log nothing here. */
const logged = vi.hoisted(() => [] as Array<[level: string, message: string]>);
vi.mock("../logger.js", async (importOriginal) => {
  const logger = (name: string) => Object.fromEntries(["trace", "debug", "info", "warn", "error", "fatal"].map((level) => [
    level, (_fields: unknown, message: string) => { if (name === "agent:scene-worker") logged.push([level, message]); },
  ]));
  return { ...(await importOriginal<typeof import("../logger.js")>()), logger: logger("root"), childLogger: logger };
});

const strayRejections: unknown[] = [];
const onStrayRejection = (reason: unknown): void => { strayRejections.push(reason); };

let database: SceneJobsDatabase;
let dir = "";
const open: Gateway[] = [];

beforeEach(() => {
  database = new SceneJobsDatabase();
  runTurn.now = async ({ userMessage, signal, onToolResult }) => {
    started.push(userMessage);
    raiseIn.set(userMessage, AsyncResource.bind(announceUncaught));
    const { lasts, ends, deaf, answered, refused, givesUp } = WORK[userMessage]!;
    await new Promise<void>((over) => {
      const stop = (): void => {
        clearTimeout(done);
        onToolResult?.("call", "web_search", "stopped");
        setTimeout(over, STOPS_AFTER_MS);
      };
      const done = setTimeout(() => { signal?.removeEventListener("abort", stop); over(); }, lasts);
      if (!deaf) signal?.addEventListener("abort", stop, { once: true });
    });
    if (ends instanceof Error) throw ends;
    const stopped = !answered && (signal?.aborted ?? false);
    return {
      response: stopped ? "Request cancelled or timed out" : ends, blocked: stopped || refused === true || givesUp === true,
      ...(refused && !stopped ? { blockedByGuardrail: true } : {}),
      // What a turn that gave up says is there as well (agent/turn-prepare.ts, blocked).
      toolCallsExecuted: 1, guardrailEvents: givesUp ? [{ type: "blocked", details: ends }] : [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  };
  // Not removed after the test: the session store may still write into it. It goes with the run's temp folder.
  dir = mkdtempSync(join(tmpdir(), "scene-worker-outage-"));
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    gateway: { jwtSecret: "o".repeat(40), turnTimeoutMs: 30_000 },
    workspacePath: dir,
    auth: { enabled: true, provider: "builtin", users: [testAccount("mira").record] },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  process.env["DATABASE_URL"] = "postgres://user:pw@127.0.0.1:5432/jobs";
  process.on("unhandledRejection", onStrayRejection);
});

afterEach(async () => {
  database.back();
  const stopped = Promise.all(open.splice(0).map(({ worker }) => worker.stopSceneJobWorker()));
  // Until the last run is over: one that does not hear the stop takes all of its time.
  await pass(Math.max(STOPS_AFTER_MS, ...started.map((task) => WORK[task]!).map(({ lasts, deaf }) => (deaf ? lasts : 0))));
  await stopped;
  vi.useRealTimers();
  vi.resetModules();
  process.off("unhandledRejection", onStrayRejection);
  for (const list of [started, reports, logged, strayRejections]) list.length = 0;
  raiseIn.clear();
  for (const name of ["SAI_CONFIG_PATH", "SAI_SESSION_STORE", "DATABASE_URL", "SAI_SCENE_WORKER_CONCURRENCY"]) delete process.env[name];
});

type Gateway = Awaited<ReturnType<typeof openGateway>>;

/** A gateway's worker and job store, not started yet, with the notifications it sends. */
async function openGateway() {
  const name: string = `gateway-${open.length}`;
  vi.resetModules();
  vi.doMock("pg", () => {
    class Pool {
      on() { return this; }
      query(sql: string, values?: unknown[]) { return database.query(name, sql, values); }
      async end() {}
    }
    return { default: { Pool } };
  });
  // Read when the session store loads: each gateway keeps its own sessions.
  process.env["SAI_SESSION_STORE"] = join(dir, `sessions-${name}.json`);
  const jobs = await import("../agent/jobs.js");
  const worker = await import("../agent/scene-worker.js");
  const sessions = await import("../agent/session.js");
  const { subscribeToNotifications } = await import("../runtime/notifications.js");
  const notifications: string[] = [];
  subscribeToNotifications(({ title, message }) => { notifications.push(`${title}: ${message}`); });
  return {
    jobs, worker, sessions, notifications,
    start: () => worker.startSceneJobWorker(),
    queue: (input: Partial<CreateSceneJobInput>): Promise<SceneJob> => {
      const mira = testAccount("mira");
      return jobs.createJob({ sceneName: "daily-report", userId: "mira", account: mira.id, turnTimeoutMs: 86_400_000, ...input });
    },
    active: () => worker.getSceneJobWorkerStatus().activeJobs,
    workerId: worker.getSceneJobWorkerStatus().workerId,
    /** This gateway alone loses the database. */
    cutOff: (): void => { database.cutOff(name); },
    /** Its process is killed: nothing it sends reaches the database any more, and its runs are over. */
    die: async (): Promise<void> => {
      database.cutOff(name);
      void worker.stopSceneJobWorker();
      await pass(STOPS_AFTER_MS);
    },
    /** It is stopped on purpose, as by an update: told to stop, told again, and killed after ten seconds. */
    makeWay: async (): Promise<void> => {
      void worker.stopSceneJobWorker();
      await pass(5_000);
      void worker.stopSceneJobWorker();
      await pass(5_000);
      database.cutOff(name);
    },
    /** An error that nobody catches stops it (src/index.ts), raised by the run of `task` or by no run: Node
     *  announces the error, the worker is told to stop, as by an update, and the process ends ten seconds later,
     *  whatever still runs. */
    breakDown: async (task?: string): Promise<void> => {
      (task ? raiseIn.get(task)! : announceUncaught)();
      void worker.stopSceneJobWorker();
      await pass(10_000);
      database.cutOff(name);
    },
  };
}

/** `count` gateways on the same database. From here on time passes only when the test says so. */
async function gateways(count: number): Promise<Gateway[]> {
  for (let i = 0; i < count; i += 1) open.push(await openGateway());
  vi.useFakeTimers({ now: new Date("2026-03-02T08:00:00.000Z") });
  return [...open];
}

const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const rowOf = (job: SceneJob) => database.table.get(job.id)!;
/** The results of the steps that a worker leaves out when it takes up the workflow. */
const stepsNoted = (job: SceneJob) => (rowOf(job)["payload"] as { completedStepResults?: Array<{ response: string }> }).completedStepResults?.map(({ response }) => response);
const secondsOld = (at: unknown): number => (Date.now() - new Date(at as string | Date).getTime()) / 1000;
/** The seconds after `since` at which a statement like `statement` was refused. */
const refusedAt = (statement: RegExp, since: number): number[] => database.refused.filter(({ sql }) => statement.test(sql)).map(({ at }) => (at - since) / 1000);

describe("a scene job that runs on while the database is away", () => {
  it("is not started a second time by its own worker after an outage longer than two minutes", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Watch the kiln all day." });
    await pass(10_000);
    database.refuse();
    await pass(150_000);
    expect(secondsOld(rowOf(job)["heartbeat_at"])).toBeGreaterThan(120);
    database.back();

    // Until well after the time from which jobs are taken back again.
    await pass(300_000);
    expect(started).toEqual(["Watch the kiln all day."]);
    expect(rowOf(job)).toMatchObject({ status: "running" });
    expect(secondsOld(rowOf(job)["heartbeat_at"])).toBeLessThanOrEqual(5);

    await pass(3_600_000);
    expect(rowOf(job)).toMatchObject({ status: "completed", response: "The kiln has cooled down." });
    expect(started).toHaveLength(1);
  });

  it.each([
    ["refuses every connection", () => database.refuse()],
    ["answers nothing until it is back", () => database.swallow()],
    ["has no room for a change of a row", () => database.fillDisk()],
  ])("is left to its worker by the others, busy or idle, that have the same outage: the database %s", async (_how, goesAway) => {
    const [idle, first, second] = await gateways(3);
    // The idle one is the first at every turn, before the others have renewed a sign of life.
    await idle!.start();
    await first!.start();
    await first!.queue({ task: "Tidy the archive." });
    await second!.start();
    await second!.queue({ task: "Watch the kiln all day." });
    // Long enough for each to take back what a dead worker leaves.
    await pass(150_000);
    goesAway();
    await pass(150_000);
    database.back();
    await pass(300_000);
    expect(started).toEqual(["Tidy the archive.", "Watch the kiln all day."]);
    expect([...database.table.values()].map((row) => row["status"])).toEqual(["running", "running"]);
  });

  it("is left to its worker by a gateway that starts with the database's return", async () => {
    const [living, starting] = await gateways(2);
    await living!.start();
    await living!.queue({ task: "Watch the kiln all day." });
    await pass(11_000);
    database.refuse();
    await pass(150_000);
    database.back();
    await starting!.start();
    await pass(300_000);
    expect(started).toEqual(["Watch the kiln all day."]);
  });

  it("has a fresh sign of life when it is claimed by a statement that waited out the outage", async () => {
    const [gateway, elsewhere] = await gateways(2);
    await gateway!.start();
    await pass(10_000);
    // Queued by a gateway that has the database, while this one's poll is on its way there and stuck.
    const job = await elsewhere!.queue({ task: "Watch the kiln all day." });
    rowOf(job)["status"] = "not queued yet";
    database.swallow();
    await pass(150_000);
    rowOf(job)["status"] = "queued";
    database.back();
    await pass(1);
    expect(started).toEqual(["Watch the kiln all day."]);
    // As old as the statement, it would look abandoned to others until the worker renews it.
    expect(secondsOld(rowOf(job)["heartbeat_at"])).toBeLessThan(1);
  });

  it("is not started again by the worker that runs it when another one has put it back into the queue", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Watch the kiln all day." });
    await pass(10_000);
    Object.assign(rowOf(job), { status: "queued", claimed_by: null, claimed_at: null, heartbeat_at: null });
    await pass(10_000);
    expect(started).toHaveLength(1);
    // Claimed again by the same worker: its signs of life count again, and its end is the job's end.
    expect(rowOf(job)).toMatchObject({ status: "running" });
    expect(secondsOld(rowOf(job)["heartbeat_at"])).toBeLessThanOrEqual(5);
    await pass(3_600_000);
    expect(rowOf(job)).toMatchObject({ status: "completed", response: "The kiln has cooled down." });
  });
});

describe("a scene job whose gateway died", () => {
  it.each([["10 seconds", 10_000], ["10 minutes", 600_000]])(
    "is taken back by the next gateway, up after %s and without a job of its own, once two minutes have shown that no other worker has it",
    async (_downFor, downForMs) => {
      const [next] = await gateways(1);
      const job = await next!.queue({ task: "Write the report and mail it." });
      Object.assign(rowOf(job), { status: "running", claimed_by: "scene-worker-of-the-dead-gateway", heartbeat_at: new Date() });
      await pass(downForMs);

      await next!.start();
      await pass(115_000);
      expect(started).toEqual([]);
      expect(rowOf(job)).toMatchObject({ status: "running", claimed_by: "scene-worker-of-the-dead-gateway" });

      await pass(15_000);
      expect(started).toEqual(["Write the report and mail it."]);
      await pass(60_000);
      expect(rowOf(job)).toMatchObject({ status: "completed", response: "The report is written and mailed." });
    },
  );

  it("is left alone by a process that only opens the job store", async () => {
    const [other] = await gateways(1);
    const job = await other!.queue({ task: "Write the report and mail it." });
    const running = { status: "running", claimed_by: "scene-worker-elsewhere", heartbeat_at: new Date(Date.now() - 150_000) };
    Object.assign(rowOf(job), running);
    await other!.jobs.shutdownSceneJobStore();
    await other!.jobs.initSceneJobStore();
    expect(rowOf(job)).toMatchObject(running);
  });

  it("is taken back by a worker that has a job of its own, and keeps that one", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const own = await gateway!.queue({ task: "Watch the kiln all day." });
    await pass(200_000);
    const { claimed_at } = rowOf(own);
    const left = await gateway!.queue({ task: "Write the report and mail it." });
    Object.assign(rowOf(left), { status: "running", claimed_by: "scene-worker-of-the-dead-gateway", heartbeat_at: new Date(Date.now() - 119_000) });
    started.length = 0;
    // The statement that takes it back waits out an outage: once it arrives, both jobs look abandoned.
    database.onNext(/^SELECT 1 /, () => { database.swallow(); });
    await pass(150_000);
    database.back();
    await pass(15_000);
    expect(started).toEqual(["Write the report and mail it."]);
    expect(rowOf(own)).toMatchObject({ status: "running", claimed_at });
  });
});

describe("a scene job whose gateway alone is cut off from the database for more than two minutes", () => {
  /** By the time the gateway has the database again. */
  const FIRST_RUN = [
    ["has ended", "Write the report and mail it."],
    ["still goes on", "Watch the kiln all day."],
  ];

  it.each(FIRST_RUN)("is run again by the next worker, and stored and reported by that one alone: the first run %s", async (_how, task) => {
    const [first, second] = await gateways(2);
    await first!.start();
    await second!.start();
    const job = await first!.queue({ task, scheduleId: "schedule-of-mira" });
    await pass(11_000);
    first!.cutOff();
    await pass(130_000);
    expect(started).toEqual([task, task]);

    database.back();
    await pass(20_000);
    expect(rowOf(job)).toMatchObject({ status: "running", claimed_by: second!.workerId, progress: { message: "Scene job running" } });
    expect([first!.active(), second!.active()]).toEqual([0, 1]);
    expect([first!.notifications, second!.notifications, reports]).toEqual([[], [], []]);
    expect(logged).toContainEqual(["warn", expect.stringContaining("another worker has taken it over")]);
    // What the first run had to store was not stored.
    expect(logged).not.toContainEqual(["info", expect.stringContaining("has reached the database now")]);

    await pass(3_600_000);
    expect(rowOf(job)).toMatchObject({ status: "completed", claimed_by: second!.workerId });
    expect(first!.notifications).toEqual([]);
    expect(second!.notifications).toEqual(["Job completed: daily-report finished successfully."]);
    expect(reports).toHaveLength(1);
    expect(started).toHaveLength(2);
  });

  it("stays with its gateway while it is back in the queue and no other worker has claimed it", async () => {
    const [first, second] = await gateways(2);
    await first!.start();
    // They take both places of the gateway, so it does not look into the queue itself.
    const ended = await first!.queue({ task: "Write the report and mail it.", scheduleId: "schedule-of-mira" });
    const goesOn = await first!.queue(workflow("Book the room.", "Watch the kiln all day."));
    await pass(11_000);
    first!.cutOff();
    await pass(130_000);
    // What a worker does that has no room for one more job: it puts both back, and leaves them there.
    await second!.jobs.recoverStaleSceneJobs([]);
    expect([rowOf(ended)["status"], rowOf(goesOn)["status"]]).toEqual(["queued", "queued"]);

    database.back();
    await pass(20_000);
    expect(rowOf(ended)).toMatchObject({ status: "completed", response: "The report is written and mailed." });
    expect(rowOf(goesOn)).toMatchObject({ status: "running", claimed_by: first!.workerId });
    expect(stepsNoted(goesOn)).toEqual(["The room is booked."]);
    expect(first!.notifications).toEqual(["Job completed: daily-report finished successfully."]);
    expect(reports).toHaveLength(1);
    expect(started).toEqual(["Write the report and mail it.", "Book the room.", "Watch the kiln all day."]);
  });

  it("is taken back by its gateway that has no other place free, and by no other worker, however often that happens", async () => {
    // With one job at a time, a gateway does not look into the queue while it has its run.
    process.env["SAI_SCENE_WORKER_CONCURRENCY"] = "1";
    const [first, second] = await gateways(2);
    await first!.start();
    const job = await first!.queue({ task: "Watch the kiln all day.", scheduleId: "schedule-of-mira" });
    await second!.start();
    const other = await second!.queue({ task: "Tidy the archive." });
    for (let cut = 0; cut < 4; cut += 1) {
      first!.cutOff();
      await pass(150_000);
      expect(rowOf(job)).toMatchObject({ status: "queued", claimed_by: null });
      database.back();
      await pass(6_000);
      expect(rowOf(job)).toMatchObject({ status: "running", claimed_by: first!.workerId, progress: { stage: "running", message: "Scene job running" } });
    }

    // From here on the other one has a place.
    await second!.jobs.cancelJob(other.id);
    await pass(60_000);
    expect([first!.active(), second!.active()]).toEqual([1, 0]);
    expect(started).toEqual(["Watch the kiln all day.", "Tidy the archive."]);
    await pass(3_600_000);
    expect(rowOf(job)).toMatchObject({ status: "completed", claimed_by: first!.workerId, response: "The kiln has cooled down." });
    expect(first!.notifications).toEqual(["Job completed: daily-report finished successfully."]);
    expect(reports).toHaveLength(1);
    expect(started).toHaveLength(2);
  });

  it.each(FIRST_RUN)("stays cancelled when a person cancels it before a worker takes it from the queue: the first run %s", async (_how, task) => {
    const [first, second] = await gateways(2);
    await first!.start();
    const job = await first!.queue({ task, scheduleId: "schedule-of-mira" });
    await pass(11_000);
    first!.cutOff();
    await pass(130_000);
    await second!.jobs.recoverStaleSceneJobs([]);
    await second!.jobs.cancelJob(job.id);
    expect(rowOf(job)).toMatchObject({ status: "cancelled" });

    database.back();
    await pass(20_000);
    expect(first!.active()).toBe(0);
    await pass(3_600_000);
    expect(rowOf(job)).toMatchObject({ status: "cancelled" });
    // Told by the one it was cancelled at, and not once more by the one that had its run.
    expect([first!.notifications, second!.notifications]).toEqual([[], ["Job cancelled: daily-report was cancelled."]]);
    expect(reports).toEqual([{ kind: "cancelled" }]);
    expect(started).toHaveLength(1);
  });

  it.each([
    ["has ended", { task: "Write the report and mail it." }],
    ["still goes on", { task: "Watch the kiln all day." }],
    ["has a step to note", workflow("Book the room.", "Invite the guests.")],
  ])("is over when a person has cancelled it in the queue and deleted it: the first run %s", async (_how, input) => {
    const [first, second] = await gateways(2);
    await first!.start();
    await pass(3_000);
    const job = await first!.queue({ ...input, scheduleId: "schedule-of-mira" });
    await pass(11_000);
    first!.cutOff();
    // Until just before the next try to note the step: it comes before the next look at how the job stands.
    await pass(132_000);
    await second!.jobs.recoverStaleSceneJobs([]);
    await second!.jobs.cancelJob(job.id);
    expect(await second!.jobs.deleteSceneJob(job.id)).toBe(true);

    database.back();
    await pass(20_000);
    expect(first!.active()).toBe(0);
    await pass(3_600_000);
    expect(started).toHaveLength(1);
    expect([first!.notifications, reports]).toEqual([[], [{ kind: "cancelled" }]]);
  });

  it.each([
    ["before it learns of the claim", 246_000],
    ["when it learns of the claim", 248_000],
  ])("has the steps noted that the next worker has done, and no further one started by the first run, which gets to note its own %s", async (_when, backAfterMs) => {
    const [first, second] = await gateways(2);
    await first!.start();
    await second!.start();
    await pass(3_000);
    const job = await first!.queue(workflow("Book the room.", "Invite the guests.", "Watch the kiln all day."));
    await pass(8_000);
    first!.cutOff();
    // The first run has done its first step after a minute, and tries every ten seconds to note it.
    await pass(backAfterMs);
    const noted = ["The room is booked.", "The guests are invited."];
    expect(stepsNoted(job)).toEqual(noted);

    database.back();
    await pass(15_000);
    expect(stepsNoted(job)).toEqual(noted);
    expect(started).toEqual(["Book the room.", "Book the room.", "Invite the guests.", "Watch the kiln all day."]);
    expect([first!.active(), second!.active()]).toEqual([0, 1]);
    expect(rowOf(job)).toMatchObject({ status: "running", claimed_by: second!.workerId, progress: { currentStep: "Step 3" } });
    // With one step of three done, the first run does not even try to end the job.
    expect(database.received.filter((sql) => /SET status = \$2/.test(sql))).toEqual([]);
    expect(logged).not.toContainEqual(["info", expect.stringContaining("has reached the database now")]);
  });

  it.each([
    ["a scene", { task: "Watch the kiln all day." }],
    ["a workflow, in the middle of a step", workflow("Watch the kiln all day.")],
  ])("is run again, and not cancelled, when the next worker has lost it as well before the first run has stopped: %s", async (_what, input) => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ ...input, scheduleId: "schedule-of-mira" });
    await pass(11_000);
    gateway!.cutOff();
    await pass(130_000);
    Object.assign(rowOf(job), { claimed_by: "scene-worker-elsewhere", heartbeat_at: new Date() });
    database.back();
    // The gateway has learned of it a second ago, and its run needs another second to stop.
    await pass(5_000);
    expect(gateway!.active()).toBe(1);
    Object.assign(rowOf(job), { status: "queued", claimed_by: null, claimed_at: null, heartbeat_at: null });
    await pass(10_000);
    expect(started).toEqual(["Watch the kiln all day.", "Watch the kiln all day."]);
    expect(rowOf(job)).toMatchObject({ status: "running", claimed_by: gateway!.workerId });
    expect([gateway!.notifications, reports]).toEqual([[], []]);
  });

  it("is run again by a worker that is free when the next one has lost it as well and the first run does not stop", async () => {
    const [first, free] = await gateways(2);
    await first!.start();
    const job = await first!.queue({ task: "Copy the old tapes." });
    await pass(11_000);
    first!.cutOff();
    await pass(130_000);
    Object.assign(rowOf(job), { claimed_by: "scene-worker-elsewhere", heartbeat_at: new Date() });
    database.back();
    await pass(6_000);
    Object.assign(rowOf(job), { status: "queued", claimed_by: null, claimed_at: null, heartbeat_at: null });
    // How the first run ends no longer counts: taken back for it, the job would stand as running and never end.
    await pass(20_000);
    expect(first!.active()).toBe(1);
    expect(rowOf(job)).toMatchObject({ status: "queued" });

    await free!.start();
    await pass(1_000);
    expect(started).toEqual(["Copy the old tapes.", "Copy the old tapes."]);
    await pass(900_000);
    expect(rowOf(job)).toMatchObject({ status: "completed", claimed_by: free!.workerId, response: "The tapes are copied." });
    expect(first!.notifications).toEqual([]);
    expect(free!.notifications).toEqual(["Job completed: daily-report finished successfully."]);
  });

  it.each([
    ["completed", "Write the report and mail it."],
    ["failed", "Ask the lab for the values."],
    ["cancelled", "Write the report and mail it."],
  ])("is %s once when two gateways come back with a run of it and no worker has claimed it", async (end, task) => {
    // With one job at a time, a gateway does not look into the queue while it has its run.
    process.env["SAI_SCENE_WORKER_CONCURRENCY"] = "1";
    const [first, second, other] = await gateways(3);
    await first!.start();
    await second!.start();
    const job = await first!.queue({ task, scheduleId: "schedule-of-mira" });
    await pass(11_000);
    first!.cutOff();
    await pass(130_000);
    second!.cutOff();
    await pass(130_000);
    expect(started).toEqual([task, task]);
    await other!.jobs.recoverStaleSceneJobs([]);
    if (end === "cancelled") await other!.jobs.cancelJob(job.id);

    database.back();
    await pass(20_000);
    expect(rowOf(job)).toMatchObject({ status: end });
    expect([first!.active(), second!.active()]).toEqual([0, 0]);
    expect([first!, second!, other!].flatMap(({ notifications }) => notifications)).toHaveLength(1);
    expect(reports).toHaveLength(1);
  });

  it("is failed once when neither worker can start it", async () => {
    const [first, second] = await gateways(2);
    await first!.start();
    database.onNext(/^WITH next_job/, () => { first!.cutOff(); });
    const job = await first!.queue({ task: "Write the report and mail it.", account: "not an id", scheduleId: "schedule-of-mira" });
    await second!.start();
    await pass(150_000);
    expect(rowOf(job)).toMatchObject({ status: "failed", claimed_by: second!.workerId });

    database.back();
    await pass(20_000);
    expect(first!.active()).toBe(0);
    expect(first!.notifications).toEqual([]);
    expect(second!.notifications).toEqual([expect.stringContaining("Job failed: daily-report failed. The job's session could not be opened")]);
    expect(reports).toHaveLength(1);
    expect(started).toEqual([]);
  });

  it.each([
    ["completed", "Write the report and mail it."],
    ["failed", "Ask the lab for the values."],
    ["cancelled", "Watch the kiln all day."],
  ])("belongs to the next worker even if that one claims it between the last look at it and the write that it is %s", async (end, task) => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    await pass(3_000);
    const job = await gateway!.queue({ task, scheduleId: "schedule-of-mira" });
    // The runs end 60 seconds after they began, the third because a person cancels it just before that.
    await pass(54_000);
    if (end === "cancelled") await gateway!.jobs.cancelJob(job.id);
    await pass(4_000);
    gateway!.notifications.length = 0;
    let claimed: unknown;
    database.onNext(/^SELECT \* /, () => {
      Object.assign(rowOf(job), { claimed_by: "scene-worker-elsewhere" });
      claimed = structuredClone(rowOf(job));
    });
    await pass(3_000);
    expect(gateway!.active()).toBe(0);
    expect(claimed).toMatchObject({ status: end === "cancelled" ? "cancelling" : "running" });
    expect(rowOf(job)).toEqual(claimed);
    expect([gateway!.notifications, reports]).toEqual([[], []]);
  });
});

describe("a scene job whose gateway dies each time it runs", () => {
  const GIVEN_UP = "This job was started at least 3 times and got no further, because the gateway or worker that ran it stopped or fell silent each time. It is not started again. The job itself may be the reason, for example by needing more memory than there is, or another job that ran beside it, or a restart. Each start may have repeated what the job does first: look at that before you queue it again.";

  /** The gateway comes up, starts at once what is queued, and after two minutes what a dead one has left, and
   *  dies. */
  async function runsAndDies(gateway: Gateway, livesForMs = 130_000): Promise<void> {
    await gateway.start();
    await pass(livesForMs);
    await gateway.die();
  }

  it("is given up after three starts, as is what ran beside it, and both are reported", async () => {
    const [first, second, third, last] = await gateways(4);
    const job = await first!.queue({ task: "Watch the kiln all day.", scheduleId: "schedule-of-mira" });
    const beside = await first!.queue({ task: "Tidy the archive.", sceneName: "archive" });
    // A gateway has two places: this one waits for the next gateway.
    const waited = await first!.queue({ task: "Write the report and mail it.", sceneName: "monthly-report" });
    for (const gateway of [first!, second!, third!]) await runsAndDies(gateway);
    const round = ["Watch the kiln all day.", "Tidy the archive."];
    expect(started).toEqual([...round, "Write the report and mail it.", ...round, ...round]);
    expect(rowOf(waited)).toMatchObject({ status: "completed", claimed_by: second!.workerId });

    // This one lives on, and does its work. It has the session that the last run left open.
    last!.sessions.createSession({ sessionId: job.sessionId, channel: "scene", userId: "mira", account: testAccount("mira").id });
    await last!.start();
    await pass(300_000);
    for (const left of [job, beside]) expect(rowOf(left)).toMatchObject({ status: "failed", error: GIVEN_UP });
    expect(last!.sessions.getSession(job.sessionId)).toBeUndefined();
    expect([first!, third!].flatMap(({ notifications }) => notifications)).toEqual([]);
    expect(last!.notifications).toEqual([
      `Job failed: daily-report failed. ${GIVEN_UP}`,
      `Job failed: archive failed. ${GIVEN_UP}`,
    ]);
    expect(reports).toEqual([{ kind: "failed", error: GIVEN_UP }]);
    const next = await last!.queue({ task: "Book the room." });
    await pass(61_000);
    expect(rowOf(next)).toMatchObject({ status: "completed" });
    expect(started).toHaveLength(8);
  });

  it("starts from zero with every step it has done", async () => {
    const [first, second, third, fourth, fifth, last] = await gateways(6);
    const job = await first!.queue(workflow("Book the room.", "Watch the kiln all day."));
    await runsAndDies(first!, 30_000);
    await runsAndDies(second!);
    // This one has done the first step when it dies in the second.
    await runsAndDies(third!, 200_000);
    expect(stepsNoted(job)).toEqual(["The room is booked."]);
    await runsAndDies(fourth!);
    await runsAndDies(fifth!);
    const starts = [...Array<string>(3).fill("Book the room."), ...Array<string>(3).fill("Watch the kiln all day.")];
    expect(started).toEqual(starts);

    await last!.start();
    await pass(300_000);
    expect(started).toEqual(starts);
    expect(rowOf(job)).toMatchObject({ status: "failed", error: GIVEN_UP });
  });

  it("is not given up for the times it was put back while its run went on", async () => {
    const [first, second, third, last] = await gateways(4);
    await first!.start();
    const job = await first!.queue({ task: "Watch the kiln all day." });
    for (let cut = 0; cut < 4; cut += 1) {
      first!.cutOff();
      await pass(130_000);
      await last!.jobs.recoverStaleSceneJobs([]);
      expect(rowOf(job)).toMatchObject({ status: "queued" });
      database.back();
      await pass(10_000);
    }
    await first!.die();
    await runsAndDies(second!);
    await runsAndDies(third!);
    expect(started).toHaveLength(3);

    await last!.start();
    await pass(300_000);
    expect(started).toHaveLength(3);
    expect(rowOf(job)).toMatchObject({ status: "failed", error: GIVEN_UP });
  });

  it("is still started after eight stops on purpose in a row, and given up after the ninth", async () => {
    const all = await gateways(10);
    const job = await all[0]!.queue({ task: "Copy the old tapes." });
    for (const gateway of all.slice(0, 9)) {
      await gateway.start();
      await pass(130_000);
      await gateway.makeWay();
    }
    expect(started).toHaveLength(9);
    expect(rowOf(job)).toMatchObject({ status: "running" });

    await all[9]!.start();
    await pass(130_000);
    expect(started).toHaveLength(9);
    expect(rowOf(job)).toMatchObject({ status: "failed", error: GIVEN_UP });
  });

  it("is given up after three starts when an error that nobody catches stops its gateway each time", async () => {
    const listening = process.listenerCount("uncaughtExceptionMonitor");
    const [first, second, third, last] = await gateways(4);
    const job = await first!.queue({ task: "Copy the old tapes." });
    for (const gateway of [first!, second!, third!]) {
      await gateway.start();
      await pass(130_000);
      await gateway.breakDown();
    }
    expect(started).toHaveLength(3);
    expect(rowOf(job)).toMatchObject({ status: "running" });
    // A stopped worker leaves nothing behind in the process.
    expect(process.listenerCount("uncaughtExceptionMonitor")).toBe(listening);

    await last!.start();
    await pass(130_000);
    expect(started).toHaveLength(3);
    expect(rowOf(job)).toMatchObject({ status: "failed", error: GIVEN_UP });
    expect(last!.notifications).toEqual([`Job failed: daily-report failed. ${GIVEN_UP}`]);
  });

  it("is given up after three starts when two workers pass it back and forth, and reported once", async () => {
    const [first, second] = await gateways(2);
    await first!.start();
    await second!.start();
    await pass(3_000);
    const job = await first!.queue({ task: "Watch the kiln all day.", scheduleId: "schedule-of-mira" });
    // The run keeps its gateway from giving a sign of life, until the other one has the job.
    for (const silent of [first!, second!, first!, second!]) {
      database.back();
      silent.cutOff();
      await pass(150_000);
    }
    expect(started).toHaveLength(3);
    expect(rowOf(job)).toMatchObject({ status: "failed", error: GIVEN_UP });
    expect([...first!.notifications, ...second!.notifications]).toEqual([`Job failed: daily-report failed. ${GIVEN_UP}`]);
    expect(reports).toEqual([{ kind: "failed", error: GIVEN_UP }]);
  });
});

describe("a scene job whose gateway is stopped on purpose, as by an update", () => {
  const startsOf = (job: SceneJob) => (rowOf(job)["payload"] as { starts?: number }).starts;

  it("goes back into the queue and is run again by the next gateway at once, which keeps on with its session", async () => {
    const [gateway, next] = await gateways(2);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Watch the kiln all day.", scheduleId: "schedule-of-mira" });
    await pass(600_000);
    await gateway!.makeWay();
    expect(rowOf(job)).toMatchObject({
      status: "queued", claimed_by: null, heartbeat_at: null,
      progress: { stage: "queued", message: "Stopped together with the gateway. It goes on as soon as a worker is back", lastEventType: "job_released" },
    });
    expect(startsOf(job)).toBe(0.25);
    // Nobody has cancelled it, and it has not ended: a schedule that runs once would have been removed for that.
    expect([gateway!.notifications, reports]).toEqual([[], []]);
    expect(logged).toContainEqual(["info", "The scene job was stopped together with its worker and is back in the queue"]);
    // What the first run has done stands there.
    expect(gateway!.sessions.getSession(job.sessionId)?.isArchived()).toBe(false);

    // The next gateway's scheduler asks for that: its tick would start another run beside this one.
    expect(await next!.jobs.openScheduleIds()).toEqual(["schedule-of-mira"]);
    await next!.start();
    await pass(1_000);
    expect(started).toEqual(["Watch the kiln all day.", "Watch the kiln all day."]);
    expect(await next!.jobs.openScheduleIds()).toEqual(["schedule-of-mira"]);
    await pass(3_600_000);
    expect(await next!.jobs.openScheduleIds()).toEqual([]);
    expect(rowOf(job)).toMatchObject({ status: "completed", response: "The kiln has cooled down.", claimed_by: next!.workerId });
    expect(next!.notifications).toEqual(["Job completed: daily-report finished successfully."]);
    expect(reports).toEqual([{ kind: "completed", response: "The kiln has cooled down.", blocked: false }]);
  });

  it("goes on with the step of a workflow that was cut off, and repeats none that was done, not even the one that ended with the gateway", async () => {
    const [gateway, second, last] = await gateways(3);
    await gateway!.start();
    const job = await gateway!.queue(workflow("Book the room.", "Count the visitors.", "Invite the guests."));
    // The second step hears nothing of the stop, and comes to its end five seconds after it.
    await pass(150_000);
    await gateway!.makeWay();
    expect(stepsNoted(job)).toEqual(["The room is booked.", "412 people came."]);
    expect(rowOf(job)).toMatchObject({ status: "queued" });
    expect(startsOf(job)).toBe(0);

    await second!.start();
    await pass(30_000);
    await second!.makeWay();
    expect(startsOf(job)).toBe(0.25);
    await last!.start();
    await pass(61_000);
    expect(started).toEqual(["Book the room.", "Count the visitors.", "Invite the guests.", "Invite the guests."]);
    expect(rowOf(job)).toMatchObject({ status: "completed", response: expect.stringContaining("The guests are invited.") });
  });

  it("is over when its answer stood by then", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const scene = await gateway!.queue({ task: "Count the visitors." });
    const steps = await gateway!.queue({ ...workflow("Count the visitors."), sceneName: "visitors" });
    await pass(90_000);
    await gateway!.makeWay();
    expect(rowOf(scene)).toMatchObject({ status: "completed", response: "412 people came." });
    expect(rowOf(steps)).toMatchObject({ status: "completed", response: "## Step 1\n\n412 people came." });
  });

  it.each([
    ["before its worker has heard of that", 0],
    ["and its run is about to stop", 5_000],
  ])("is cancelled and not run again when a person had cancelled it: the stop comes %s", async (_when, laterMs) => {
    const [gateway, next] = await gateways(2);
    await gateway!.start();
    await pass(1_000);
    const job = await gateway!.queue({ task: "Watch the kiln all day.", scheduleId: "schedule-of-mira" });
    await pass(60_000);
    await gateway!.jobs.cancelJob(job.id);
    await pass(laterMs);
    await gateway!.makeWay();
    expect(rowOf(job)).toMatchObject({ status: "cancelled", error: "Scene job cancelled by operator" });
    expect(reports).toEqual([{ kind: "cancelled" }]);
    await next!.start();
    await pass(300_000);
    expect(started).toHaveLength(1);
  });

  it("counts as stopped on purpose also when the note of that is slower than the end of its run", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Watch the kiln all day." });
    await pass(60_000);
    database.delayNext(/jsonb_build_object\('starts'/, STOPS_AFTER_MS + 1_000);
    await gateway!.makeWay();
    expect(rowOf(job)).toMatchObject({ status: "queued" });
    expect(startsOf(job)).toBe(0.25);
  });

  it("stays in the queue when a sign of life arrives that was sent before", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Watch the kiln all day." });
    await pass(60_000);
    database.delayNext(/SET heartbeat_at = NOW\(\) WHERE/, 5_000 + STOPS_AFTER_MS + 1_000);
    await pass(5_000);
    await gateway!.makeWay();
    expect(rowOf(job)).toMatchObject({ status: "queued", claimed_by: null });
  });

  it("is over, with its session and for its schedule, when a person cancels it before it goes on", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Watch the kiln all day.", scheduleId: "schedule-of-mira" });
    await pass(60_000);
    void gateway!.worker.stopSceneJobWorker();
    await pass(5_000);
    expect(gateway!.sessions.getSession(job.sessionId)).toBeDefined();
    expect(await gateway!.jobs.cancelJob(job.id)).toMatchObject({ status: "cancelled" });
    expect(reports).toEqual([{ kind: "cancelled" }]);
    expect(gateway!.sessions.getSession(job.sessionId)).toBeUndefined();
    expect(await gateway!.jobs.openScheduleIds()).toEqual([]);
  });

  it("keeps its session when another worker has put it back into the queue already", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Watch the kiln all day." });
    await pass(60_000);
    database.onNext(/jsonb_build_object\('starts'/, () => { Object.assign(rowOf(job), { status: "queued", claimed_by: null }); });
    await gateway!.makeWay();
    expect(rowOf(job)).toMatchObject({ status: "queued", claimed_by: null });
    expect(gateway!.sessions.getSession(job.sessionId)).toBeDefined();
    expect(logged).toContainEqual(["info", "The scene job was stopped together with its worker and is back in the queue"]);
  });

  it("keeps its session when the database is stopped before it, and goes on two minutes later", async () => {
    const [gateway, next] = await gateways(2);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Watch the kiln all day." });
    await pass(60_000);
    gateway!.cutOff();
    await gateway!.makeWay();
    expect(rowOf(job)).toMatchObject({ status: "running" });
    expect(gateway!.sessions.getSession(job.sessionId)).toBeDefined();
    await next!.start();
    await pass(200_000);
    expect(started).toHaveLength(2);
  });

  it("does not end as timed out because it is slow to stop", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Watch the kiln all day.", turnTimeoutMs: 61_000 });
    await pass(60_000);
    await gateway!.makeWay();
    expect(rowOf(job)).toMatchObject({ status: "queued" });
  });

  it("is left alone when another worker has it by then", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Watch the kiln all day." });
    await pass(61_000);
    Object.assign(rowOf(job), { claimed_by: "scene-worker-elsewhere" });
    const elsewhere = structuredClone(rowOf(job));
    await gateway!.makeWay();
    expect(rowOf(job)).toMatchObject({ status: "running", claimed_by: "scene-worker-elsewhere", payload: elsewhere["payload"] });
    expect(gateway!.notifications).toEqual([]);
  });

  it("counts as started in full only when its own run raised the error that stopped the gateway", async () => {
    const [first, second, third, last] = await gateways(4);
    const culprit = await first!.queue({ task: "Watch the kiln all day." });
    const beside = await first!.queue({ task: "Tidy the archive.", sceneName: "archive" });
    for (const [round, gateway] of [first!, second!, third!].entries()) {
      await gateway.start();
      await pass(30_000);
      await gateway.breakDown("Watch the kiln all day.");
      expect([startsOf(culprit), startsOf(beside)]).toEqual([round + 1, (round + 1) / 4]);
    }
    await last!.start();
    await pass(3_600_000);
    expect(rowOf(culprit)).toMatchObject({ status: "failed", error: expect.stringContaining("started at least 3 times") });
    expect(rowOf(beside)).toMatchObject({ status: "completed", response: "The archive is tidy." });
  });
});

describe("a scene job that a person cancels", () => {
  it.each([
    ["has just ended", { status: "completed", response: "The kiln has cooled down." }, "completed"],
    ["was just claimed", { status: "running", claimed_by: "scene-worker-elsewhere" }, "cancelling"],
    ["was just put back into the queue", { status: "queued", claimed_by: null }, "cancelled"],
  ])("is not written over when it %s", async (_what, meanwhile, status) => {
    const [gateway] = await gateways(1);
    const job = await gateway!.queue({ task: "Watch the kiln all day." });
    if (meanwhile.status !== "running") Object.assign(rowOf(job), { status: "running", claimed_by: "scene-worker-elsewhere" });
    database.onNext(/^SELECT \* /, () => { Object.assign(rowOf(job), meanwhile); });
    expect(await gateway!.jobs.cancelJob(job.id)).toMatchObject({ status });
    expect(rowOf(job)).toMatchObject({ ...meanwhile, status });
    expect(gateway!.notifications).toHaveLength(status === "completed" ? 0 : 1);
  });

  it("is told of that once, however often they press the button", async () => {
    const [gateway] = await gateways(1);
    const job = await gateway!.queue({ task: "Watch the kiln all day." });
    await gateway!.jobs.cancelJob(job.id);
    expect(await gateway!.jobs.cancelJob(job.id)).toMatchObject({ status: "cancelled" });
    expect(gateway!.notifications).toEqual(["Job cancelled: daily-report was cancelled."]);
  });
});

describe("a scene job whose run gives up", () => {
  it.each([
    ["a scene", { task: "Sum up the news." }],
    ["a workflow", workflow("Book the room.", "Sum up the news.", "Invite the guests.")],
  ])("says why, and names the guardrails only for what they blocked: %s", async (_what, input) => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ ...input, scheduleId: "schedule-of-mira" });
    const refused = await gateway!.queue({ ...workflow("Read out the door codes."), sceneName: "door-codes" });
    await pass(125_000);
    const why = "LLM error: Error: fetch failed";
    expect(rowOf(job)).toMatchObject({ status: "failed", blocked: true, error: why, progress: { message: why } });
    expect(rowOf(refused)).toMatchObject({ status: "failed", blocked: true, error: "Scene job was blocked by guardrails" });
    expect(gateway!.notifications.sort()).toEqual([
      "Job blocked: door-codes was blocked by guardrails.",
      `Job failed: daily-report failed. ${why}`,
    ]);
    expect(reports).toEqual([expect.objectContaining({ kind: "completed", blocked: true, gaveUpBecause: why })]);
  });
});

describe("a scene job that ends while the database is away", () => {
  it("keeps its result until the database takes it, and is reported once, then", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    // The run has ten seconds left when it ends: that its end then waits for longer is not a timeout.
    const job = await gateway!.queue({ task: "Write the report and mail it.", scheduleId: "schedule-of-mira", turnTimeoutMs: 70_000 });
    await pass(55_000);
    database.refuse();
    await pass(5_000);
    const ended = Date.now();

    await pass(40_000);
    // Tried again after growing pauses, and nothing told that is not true yet.
    expect(refusedAt(/^SELECT \* FROM scene_jobs/, ended)).toEqual([0, 1, 3, 7, 15, 25, 35]);
    expect(gateway!.notifications).toEqual([]);
    expect(reports).toEqual([]);
    expect(gateway!.sessions.getSession(job.sessionId)).toBeDefined();
    // It counts as active all the while, so its signs of life go on.
    expect(gateway!.active()).toBe(1);
    expect(refusedAt(/SET heartbeat_at/, ended).filter((at) => at > 0)).toHaveLength(8);

    database.back();
    await pass(10_000);
    expect(rowOf(job)).toMatchObject({ status: "completed", response: "The report is written and mailed." });
    expect(logged).toContainEqual(["info", "How the scene job ended has reached the database now"]);
    expect(gateway!.notifications).toEqual(["Job completed: daily-report finished successfully."]);
    expect(reports).toEqual([{ kind: "completed", response: "The report is written and mailed.", blocked: false }]);
    expect(gateway!.sessions.getSession(job.sessionId)).toBeUndefined();
    expect(gateway!.active()).toBe(0);

    await pass(300_000);
    expect(started).toHaveLength(1);
    expect(gateway!.notifications).toHaveLength(1);
    expect(reports).toHaveLength(1);
  });

  it("keeps the error of a run that failed", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Ask the lab for the values.", scheduleId: "schedule-of-mira" });
    await pass(55_000);
    database.refuse();
    await pass(20_000);
    database.back();
    await pass(10_000);
    expect(rowOf(job)).toMatchObject({ status: "failed", error: "The lab server answered 503" });
    expect(gateway!.notifications).toEqual(["Job failed: daily-report failed. The lab server answered 503"]);
    expect(reports).toEqual([{ kind: "failed", error: "The lab server answered 503" }]);
  });

  it.each([
    ["was told to stop just before", "Watch the kiln all day.", 6_000, 86_400_000],
    ["was told to stop just before, and its time ran out while it did", "Watch the kiln all day.", 6_000, 11_000],
    ["was stopped by its time limit before its worker learned of the cancel", "Watch the kiln all day.", 6_000, 9_000],
    ["had done its work before its worker learned of the cancel", "Write the report and mail it.", 60_000, 86_400_000],
  ])("is cancelled when a person had asked for it: the run %s", async (_how, task, cancelledAfterMs, turnTimeoutMs) => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task, scheduleId: "schedule-of-mira", turnTimeoutMs });
    // The worker looks for a cancel every five seconds. The first run is stopped by that look and ends
    // two seconds later; the second ends by itself before it.
    await pass(cancelledAfterMs - 1_000);
    await gateway!.jobs.cancelJob(job.id);
    if (cancelledAfterMs < 60_000) await pass(5_500);
    database.refuse();
    await pass(30_000);
    expect(rowOf(job)).toMatchObject({ status: "cancelling" });
    expect(gateway!.active()).toBe(1);

    database.back();
    await pass(10_000);
    expect(rowOf(job)).toMatchObject({ status: "cancelled", error: "Scene job cancelled by operator" });
    expect(gateway!.notifications).toEqual([
      "Job cancellation requested: daily-report is being cancelled.",
      "Job cancelled: daily-report was cancelled. Scene job cancelled by operator",
    ]);
    expect(reports).toEqual([{ kind: "cancelled" }]);
  });

  it("is reported once when the connection breaks after its result was stored", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Write the report and mail it.", scheduleId: "schedule-of-mira" });
    await pass(55_000);
    database.onNext(/SET status = \$2/, () => { throw connectionTerminated(); });
    await pass(5_000);
    expect(rowOf(job)).toMatchObject({ status: "completed" });
    expect(gateway!.notifications).toEqual([]);
    await pass(5_000);
    expect(rowOf(job)).toMatchObject({ status: "completed", response: "The report is written and mailed." });
    expect(gateway!.notifications).toEqual(["Job completed: daily-report finished successfully."]);
    expect(reports).toHaveLength(1);
  });

  it("stays cancelled, and is reported once, when the connection breaks after its cancel was stored", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    await pass(3_000);
    const job = await gateway!.queue({ task: "Write the report and mail it.", scheduleId: "schedule-of-mira" });
    // Its run does its work to the end: it ends before the worker's next look for a cancel.
    await pass(59_000);
    await gateway!.jobs.cancelJob(job.id);
    database.onNext(/SET status = 'cancelled'/, () => { throw connectionTerminated(); });
    await pass(1_500);
    expect(rowOf(job)).toMatchObject({ status: "cancelled" });
    expect(reports).toEqual([]);
    await pass(5_000);
    expect(rowOf(job)).toMatchObject({ status: "cancelled", error: "Scene job cancelled by operator" });
    expect(gateway!.notifications).toEqual([
      "Job cancellation requested: daily-report is being cancelled.",
      "Job cancelled: daily-report was cancelled. Scene job cancelled by operator",
    ]);
    expect(reports).toEqual([{ kind: "cancelled" }]);
  });

  it("goes on with the next step of a workflow, and does not repeat the one it could not note", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({
      sceneName: "party", definitionType: "job", steps: [
        { sceneName: "room", label: "Room", task: "Book the room." },
        { sceneName: "guests", label: "Guests", task: "Invite the guests." },
      ],
    });
    await pass(55_000);
    database.refuse();
    await pass(30_000);
    expect(started).toEqual(["Book the room."]);
    database.back();
    await pass(90_000);
    expect(started).toEqual(["Book the room.", "Invite the guests."]);
    expect(rowOf(job)).toMatchObject({ status: "completed", response: "## Room\n\nThe room is booked.\n\n## Guests\n\nThe guests are invited." });
    expect(gateway!.notifications).toEqual(["Job completed: party finished successfully."]);
  });

  it.each([
    ["a scene", { task: "Watch the kiln all day." }, { task: "Count the visitors." }],
    ["a workflow in the middle of a step, with one left", workflow("Book the room.", "Invite the guests.", "Tidy the archive."), workflow("Count the visitors.")],
    ["a workflow in the middle of its last step", workflow("Book the room.", "Invite the guests."), workflow("Count the visitors.")],
  ])("is failed, and taken neither for completed nor for blocked by guardrails, when its time runs out: %s", async (_what, input, answered) => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const limits = { turnTimeoutMs: 90_000, scheduleId: "schedule-of-mira" };
    const cutShort = await gateway!.queue({ ...input, ...limits });
    // The answer of this one stands when its time runs out, and it comes back with it five seconds later.
    const whole = await gateway!.queue({ ...answered, ...limits, sceneName: "visitors" });
    await pass(80_000);
    database.refuse();
    await pass(20_000);
    database.back();
    await pass(10_000);

    expect(started).not.toContain("Tidy the archive.");
    const error = "Scene timed out after 2 minutes";
    expect(rowOf(cutShort)).toMatchObject({ status: "failed", error, progress: { message: error } });
    expect(rowOf(whole)).toMatchObject({ status: "completed", response: expect.stringContaining("412 people came.") });
    expect(gateway!.notifications.sort()).toEqual([
      "Job completed: visitors finished successfully.",
      `Job failed: daily-report failed. ${error}`,
    ]);
    expect(reports).toHaveLength(2);
    expect(reports).toContainEqual({ kind: "failed", error });
  });

  it.each([
    ["seven seconds before its time runs out", () => database.refuse(), 88_000],
    ["half a second before its time runs out", () => database.refuse(), 94_500],
    ["with what it was sent, long after its time ran out", () => database.swallow(), 160_000],
  ])("is failed, and not reported as finished with steps that never ran, when its time runs out before it goes on: the database is back %s", async (_when, goesAway, backAtMs) => {
    process.env["SAI_SCENE_WORKER_CONCURRENCY"] = "3";
    const [gateway] = await gateways(1);
    await gateway!.start();
    const limits = { turnTimeoutMs: 95_000, scheduleId: "schedule-of-mira" };
    const cutShort = await gateway!.queue({ ...workflow("Book the room.", "Invite the guests."), ...limits });
    // All this one had left to do was to note its last step.
    const whole = await gateway!.queue({ ...workflow("Write the report and mail it."), ...limits, sceneName: "monthly-report" });
    // And this one was over, whatever its time: a guardrail had blocked its first step.
    const refused = await gateway!.queue({ ...workflow("Read out the door codes.", "Invite the guests."), ...limits, sceneName: "door-codes" });
    await pass(55_000);
    goesAway();
    // The first steps end after a minute. The next tries to note them come after 85 and after 95 seconds.
    await pass(backAtMs - 55_000);
    database.back();
    await pass(10_000);

    expect(started).toEqual(["Book the room.", "Write the report and mail it.", "Read out the door codes."]);
    expect(stepsNoted(cutShort)).toEqual(["The room is booked."]);
    const error = "Scene timed out after 2 minutes";
    expect(rowOf(cutShort)).toMatchObject({ status: "failed", error });
    expect(rowOf(whole)).toMatchObject({ status: "completed", response: "## Step 1\n\nThe report is written and mailed." });
    expect(rowOf(refused)).toMatchObject({ status: "failed", error: "Scene job was blocked by guardrails" });
    expect(gateway!.notifications.sort()).toEqual([
      "Job blocked: door-codes was blocked by guardrails.",
      "Job completed: monthly-report finished successfully.",
      `Job failed: daily-report failed. ${error}`,
    ]);
    expect(reports).toHaveLength(3);
    expect(reports).toContainEqual({ kind: "failed", error });
  });

  it("is failed when the database is back if it could not start", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    database.onNext(/^WITH next_job/, () => { database.refuse(); });
    const job = await gateway!.queue({ task: "Write the report and mail it.", account: "not an id" });
    await pass(20_000);
    expect(rowOf(job)).toMatchObject({ status: "running" });
    database.back();
    await pass(10_000);
    expect(rowOf(job)).toMatchObject({ status: "failed", error: expect.stringContaining("The job's session could not be opened") });
    expect(gateway!.notifications).toEqual([expect.stringContaining("Job failed: daily-report failed. The job's session could not be opened")]);
    expect(started).toEqual([]);
  });

  it.each([
    ["runs it again", false],
    ["ends it as cancelled when a person had asked for that", true],
  ])("does not hold up the stop of the gateway, whose log says what becomes of it, and the next gateway %s", async (_what, cancelled) => {
    const [gateway, next] = await gateways(2);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Write the report and mail it.", scheduleId: "schedule-of-mira" });
    await pass(57_000);
    if (cancelled) await gateway!.jobs.cancelJob(job.id);
    gateway!.notifications.length = 0;
    database.refuse();
    await pass(20_000);

    await gateway!.worker.stopSceneJobWorker();
    expect(logged.at(-1)).toEqual(["error", "How the scene job ended is not stored, so it still counts as active. A worker takes it back after two minutes without a sign of life: it runs the job again, or ends it as cancelled if a person had asked for that"]);
    expect(gateway!.notifications).toEqual([]);
    expect(reports).toEqual([]);
    // The next run sees in its session that the work is done.
    expect(gateway!.sessions.getSession(job.sessionId)).toBeDefined();

    database.back();
    expect(rowOf(job)).toMatchObject({ status: cancelled ? "cancelling" : "running" });
    await next!.start();
    await pass(200_000);
    expect(started).toHaveLength(cancelled ? 1 : 2);
    expect(rowOf(job)).toMatchObject({ status: cancelled ? "cancelled" : "completed" });
  });

  it("is run again from the step on that was stopped with the gateway", async () => {
    const [gateway, next] = await gateways(2);
    await gateway!.start();
    const job = await gateway!.queue(workflow("Book the room.", "Invite the guests."));
    await pass(90_000);
    const stopped = gateway!.worker.stopSceneJobWorker();
    await pass(STOPS_AFTER_MS - 500);
    // The run is about to end, and does not get back into the queue.
    database.refuse();
    await pass(500);
    await stopped;
    expect(rowOf(job)).toMatchObject({ status: "running" });

    database.back();
    await next!.start();
    await pass(200_000);
    expect(started).toEqual(["Book the room.", "Invite the guests.", "Invite the guests."]);
    expect(rowOf(job)).toMatchObject({ status: "completed", response: "## Step 1\n\nThe room is booked.\n\n## Step 2\n\nThe guests are invited." });
  });

  it("has its result stored by a last try when the gateway stops before the next one is due", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Write the report and mail it." });
    await pass(55_000);
    database.refuse();
    await pass(30_000);
    database.back();
    await gateway!.worker.stopSceneJobWorker();
    expect(rowOf(job)).toMatchObject({ status: "completed", response: "The report is written and mailed." });
    expect(gateway!.notifications).toEqual(["Job completed: daily-report finished successfully."]);
  });
});

describe("a result the database does not take", () => {
  it("is not sent again: the job ends as failed and says that its work is done, and its schedule gets the answer", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Read the scanned page.", scheduleId: "schedule-of-mira" });
    await pass(200_000);
    const error = 'The job did its work, but its result could not be stored: invalid byte sequence for encoding "UTF8": 0x00. Running it again does the work a second time.';
    expect(rowOf(job)).toMatchObject({ status: "failed", error });
    expect(database.received.filter((sql) => /SET status = \$2/.test(sql))).toHaveLength(1);
    expect(gateway!.notifications).toEqual([`Job failed: daily-report failed. ${error}`]);
    expect(reports).toEqual([{ kind: "completed", response: "The page says \u0000.", blocked: false }]);
    expect(gateway!.active()).toBe(0);
    expect(started).toHaveLength(1);
  });

  it("is told to its schedule all the same when it is an error", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    const job = await gateway!.queue({ task: "Read the damaged page.", scheduleId: "schedule-of-mira" });
    await pass(200_000);
    expect(rowOf(job)).toMatchObject({ status: "failed", error: 'The job ended, but how it ended could not be stored: invalid byte sequence for encoding "UTF8": 0x00' });
    expect(reports).toEqual([{ kind: "failed", error: "The reader stopped at \u0000" }]);
    expect(started).toHaveLength(1);
  });
});

describe("the timers of the scene job worker", () => {
  it("outlive an outage, log it once, and take the next job after it", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    await gateway!.queue({ task: "Watch the kiln all day." });
    await pass(10_000);
    logged.length = 0;
    // As a restart of Postgres goes: the connections break, then nobody listens, then it is starting up.
    for (const error of [connectionTerminated, connectionRefused, startingUp]) {
      database.refuse(error);
      await pass(20_000);
    }
    expect(strayRejections).toEqual([]);
    expect(logged).toEqual([["warn", "The scene job database cannot be reached: no job is started until it answers. The worker keeps trying"]]);

    database.back();
    await pass(15_000);
    expect(logged.slice(1)).toEqual([["info", "The scene job worker can use its database again"]]);
    await gateway!.queue({ task: "Write the report and mail it." });
    await pass(1_000);
    expect(started).toEqual(["Watch the kiln all day.", "Write the report and mail it."]);
  });

  it("log once what only one of them fails with, while the other one works", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    await gateway!.queue({ task: "Watch the kiln all day." });
    await pass(10_000);
    logged.length = 0;
    // The queue is empty, so the poll changes nothing and succeeds; the signs of life are refused.
    database.fillDisk();
    await pass(60_000);
    expect(strayRejections).toEqual([]);
    expect(logged).toEqual([["error", "A check of the scene job queue failed. The worker keeps trying"]]);
  });

  it("start a job later whose wake-up call found the database gone", async () => {
    const [gateway] = await gateways(1);
    await gateway!.start();
    database.onNext(/^INSERT/, () => { database.refuse(); });
    await gateway!.queue({ task: "Write the report and mail it." });
    await pass(5_000);
    expect(strayRejections).toEqual([]);
    expect(started).toEqual([]);
    database.back();
    await pass(1_000);
    expect(started).toEqual(["Write the report and mail it."]);
  });
});
