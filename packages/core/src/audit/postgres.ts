import pg from "pg";
import type { AuditEvent } from "./schema.js";
import { childLogger } from "../logger.js";
import { flushAuditLog, registerPostgresSink } from "./logger.js";

const log = childLogger("audit:postgres");
const { Pool } = pg;

let _pool: pg.Pool | null = null;

/** How long a close waits for the pool's end once its rows are settled: a connection whose insert never ends holds it. */
const POOL_END_GRACE_MS = 1_000;

/**
 * Closes the Postgres sink (shutdown, tests): the rows of the lines logged so far are stored first,
 * within flushAuditLog's bound, then the pool ends. A line logged after that is in the log file alone.
 * Never throws.
 */
export async function closePostgresAudit(options: { timeoutMs?: number } = {}): Promise<void> {
  await flushAuditLog(options);
  const pool = _pool;
  if (!pool) return;
  _pool = null;
  registerPostgresSink(null);
  const ended = pool.end().catch((err: unknown) => log.warn({ err }, "The Postgres audit pool did not end cleanly"));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([ended, new Promise<void>((resolve) => { timer = setTimeout(resolve, POOL_END_GRACE_MS); })]);
  clearTimeout(timer);
}

export async function initPostgresAudit(): Promise<void> {
  const url = process.env["DATABASE_URL"];
  if (!url) {
    log.warn("DATABASE_URL not set — Postgres audit sink disabled");
    return;
  }

  _pool = new Pool({ connectionString: url, max: 5 });
  // An idle connection that the server ends (a restart, a dropped database) emits an error on the
  // pool; without a listener Node treats it as unhandled and the process ends. The JSONL log is the
  // record; the sink reconnects on its next insert.
  _pool.on("error", (err) => log.warn({ err }, "Postgres audit pool lost an idle connection"));

  try {
    await _pool.query(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id          UUID PRIMARY KEY,
        timestamp   TIMESTAMPTZ NOT NULL,
        type        TEXT NOT NULL,
        session_id  TEXT,
        user_id     TEXT,
        channel     TEXT,
        severity    TEXT NOT NULL DEFAULT 'info',
        data        JSONB NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_audit_session ON audit_events (session_id);
      CREATE INDEX IF NOT EXISTS idx_audit_type ON audit_events (type);
      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events (timestamp DESC);
    `);
    log.info("Postgres audit table ready");

    registerPostgresSink(async (event: AuditEvent) => {
      if (!_pool) return;
      await _pool.query(
        `INSERT INTO audit_events (id, timestamp, type, session_id, user_id, channel, severity, data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO NOTHING`,
        [event.id, event.timestamp, event.type, event.sessionId ?? null,
         event.userId ?? null, event.channel ?? null, event.severity, event.data]
      );
    });
  } catch (err) {
    log.error({ err }, "Failed to initialize Postgres audit — JSONL-only mode");
    _pool = null;
  }
}
