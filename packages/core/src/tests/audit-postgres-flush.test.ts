import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * THE LAST AUDIT ROWS BEFORE AN EXIT REACH POSTGRES. The sink got each event without anyone waiting
 * for its insert, so a shutdown flushed the file and exited while the rows were still on their way.
 * The fake pool here answers an insert when the test says so.
 */
const fake = vi.hoisted(() => ({
  stored: [] as string[],
  /** Inserts wait for release() while set. */
  held: false,
  waiting: [] as Array<() => void>,
  fail: false,
  ended: 0,
}));

vi.mock("pg", () => {
  class Pool {
    async query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> {
      if (!sql.includes("INSERT INTO audit_events")) return { rows: [] };
      if (fake.held) await new Promise<void>((resolve) => fake.waiting.push(resolve));
      if (fake.fail) throw new Error("the table is gone");
      fake.stored.push(String(params?.[0]));
      return { rows: [] };
    }
    on(): this { return this; }
    async end(): Promise<void> { fake.ended += 1; }
  }
  return { default: { Pool } };
});

const { closePostgresAudit, initPostgresAudit } = await import("../audit/postgres.js");
const { auditLogWritten, flushAuditLog, logAudit } = await import("../audit/logger.js");

const saved = { url: process.env["DATABASE_URL"], log: process.env["SAI_AUDIT_LOG"] };
let dir: string;

const release = () => {
  fake.held = false;
  for (const go of fake.waiting.splice(0)) go();
};
const logLines = (count: number) => {
  for (let index = 0; index < count; index += 1) logAudit("tool_call_completed", { tool: "read_file", index });
};
const fileLines = () => readFileSync(join(dir, "audit.jsonl"), "utf8").trim().split("\n").length;

beforeEach(() => {
  Object.assign(fake, { stored: [], held: false, waiting: [], fail: false, ended: 0 });
  dir = mkdtempSync(join(tmpdir(), "sai-audit-flush-"));
  process.env["DATABASE_URL"] = "postgres://audit-flush.invalid:5432/sai";
  process.env["SAI_AUDIT_LOG"] = join(dir, "audit.jsonl");
});

afterEach(async () => {
  release();
  await closePostgresAudit();
  for (const [key, value] of [["DATABASE_URL", saved.url], ["SAI_AUDIT_LOG", saved.log]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("a flush of the audit log", () => {
  it("resolves once the rows on their way are stored", async () => {
    await initPostgresAudit();
    fake.held = true;
    logLines(3);
    let done = false;
    const flushed = flushAuditLog().then(() => { done = true; });
    // The file is written and a reader of it goes on, while the flush waits for the database.
    await auditLogWritten();
    expect(fileLines()).toBe(3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    release();
    await flushed;
    expect(fake.stored).toHaveLength(3);
  });

  it("gives up on a database that does not answer, after its bound", async () => {
    await initPostgresAudit();
    fake.held = true;
    logLines(2);
    const started = Date.now();
    await flushAuditLog({ timeoutMs: 50 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fake.stored).toEqual([]);
  });

  it("does not wait for a row whose insert failed, and never rejects", async () => {
    await initPostgresAudit();
    fake.fail = true;
    logLines(2);
    await flushAuditLog({ timeoutMs: 60_000 });
    expect(fileLines()).toBe(2);
  });
});

describe("the close of the Postgres sink", () => {
  it("stores the rows of the lines logged just before it, then ends the pool", async () => {
    await initPostgresAudit();
    fake.held = true;
    logLines(50);
    const closed = closePostgresAudit();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.ended).toBe(0);
    release();
    await closed;
    expect(fake.stored).toHaveLength(50);
    expect(fake.ended).toBe(1);
    // A line after it is in the file alone.
    logLines(1);
    await flushAuditLog();
    expect(fake.stored).toHaveLength(50);
    expect(fileLines()).toBe(51);
  });

  it("writes the file where there is no database", async () => {
    delete process.env["DATABASE_URL"];
    await initPostgresAudit();
    logLines(1);
    await closePostgresAudit();
    expect(fileLines()).toBe(1);
    expect(fake.ended).toBe(0);
  });

  it("hands an event to a sink started again once", async () => {
    await initPostgresAudit();
    await initPostgresAudit();
    logLines(1);
    await flushAuditLog();
    expect(fake.stored).toHaveLength(1);
  });
});
