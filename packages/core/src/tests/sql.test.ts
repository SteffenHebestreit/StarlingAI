import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ToolContext, ToolHandler } from "../tools/registry.js";

// Fake pg Pool: returns a fixed row set, or throws a credential-bearing error
// for a "BOOM" query so we can assert the URL is redacted from the message.
const { query } = vi.hoisted(() => ({
  query: vi.fn(async (q: { text: string }) => {
    if (q.text.includes("BOOM")) {
      throw new Error("connect ECONNREFUSED postgres://user:secret@host:5432/db");
    }
    if (q.text === "UPDATE; UPDATE") return [{ fields: [], rows: [], rowCount: 3 }, { fields: [], rows: [], rowCount: 2 }];
    const read = { fields: [{ name: "id" }], rows: [[7]], rowCount: 1 };
    if (q.text === "UPDATE; SELECT") return [{ fields: [], rows: [], rowCount: 3 }, read];
    if (q.text === "SELECT; UPDATE") return [read, { fields: [], rows: [], rowCount: 3 }];
    if (q.text.startsWith("UPDATE")) return { fields: [], rows: [], rowCount: 3 };
    if (q.text.startsWith("CREATE")) return { fields: [], rows: [], rowCount: null };
    return { fields: [{ name: "id" }, { name: "name" }], rows: [[1, "Ann"]] };
  }),
}));
// mysql2 answers rows and their fields, or for a statement without a result set its header and no fields.
vi.mock("mysql2/promise", () => ({
  createConnection: async () => ({
    execute: async (text: string) => text.startsWith("LOCKED") ? Promise.reject(Object.assign(new Error("set `allowPublicKeyRetrieval` to `true`"), { code: "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED" })) : text.startsWith("CALL") ? [[[{ id: 7 }], { affectedRows: 2 }], [[{ name: "id" }], undefined]] : text.startsWith("SELECT") ? [[{ id: 1, name: "Ann" }], [{ name: "id" }, { name: "name" }]] : [{ affectedRows: 3, insertId: 0 }, undefined],
    end: async () => undefined,
  }),
}));
class FakePool {
  query = query;
  // A real pg Pool is an EventEmitter; the tool listens for errors of its connection.
  on() { return this; }
  async end() {}
}
vi.mock("pg", () => ({ default: { Pool: FakePool } }));

const { getTool } = await import("../tools/registry.js");
await import("../tools/sql.js"); // registers sql_query

const ctx = { sessionId: "sql-test" } as unknown as ToolContext;
const sql = (): ToolHandler => {
  const h = getTool("sql_query");
  if (!h) throw new Error("sql_query not registered");
  return h;
};

beforeAll(() => {
  process.env["SAI_DB_TEST_URL"] = "postgres://user:pw@host:5432/db";
  process.env["SAI_DB_MYTEST_URL"] = "mysql://user:pw@host:3306/db";
  process.env["SAI_DB_BADSCHEME_URL"] = "sqlite://nope";
});
afterAll(() => {
  delete process.env["SAI_DB_TEST_URL"];
  delete process.env["SAI_DB_MYTEST_URL"];
  delete process.env["SAI_DB_BADSCHEME_URL"];
});

describe("sql_query", () => {
  it("validates connection + sql presence", async () => {
    expect((await sql().execute({ sql: "SELECT 1" }, ctx)).success).toBe(false);
    expect((await sql().execute({ connection: "test" }, ctx)).success).toBe(false);
  });

  it("refuses inline connection strings (credential safety)", async () => {
    const r = await sql().execute({ connection: "postgres://u:p@h/db", sql: "SELECT 1" }, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toContain("Inline connection strings are not allowed");
  });

  it("rejects a malformed alias and an unconfigured alias", async () => {
    const bad = await sql().execute({ connection: "1bad", sql: "SELECT 1" }, ctx);
    expect(bad.error).toContain("Invalid alias");
    const unknown = await sql().execute({ connection: "missingalias", sql: "SELECT 1" }, ctx);
    expect(unknown.error).toContain("No connection configured");
  });

  it("rejects an unsupported dialect resolved from env", async () => {
    const r = await sql().execute({ connection: "badscheme", sql: "SELECT 1" }, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toContain("Unsupported dialect");
  });

  it("runs a postgres query and tabulates the rows", async () => {
    const r = await sql().execute({ connection: "test", sql: "SELECT id, name FROM users", params: [] }, ctx);
    expect(r.success).toBe(true);
    expect(r.metadata?.["dialect"]).toBe("postgres");
    expect(r.metadata?.["rowCount"]).toBe(1);
    expect(r.metadata?.["columns"]).toEqual(["id", "name"]);
    expect(r.output).toContain("Ann");
  });

  it.each(["test", "mytest"])("reports a write as carried out, with the rows it changed (%s)", async (connection) => {
    const r = await sql().execute({ connection, sql: "UPDATE t SET a = 1" }, ctx);
    expect(r).toMatchObject({ success: true, output: "Statement executed; 3 row(s) changed.", metadata: { rowsChanged: 3 } });
    const read = await sql().execute({ connection, sql: "SELECT id, name FROM t" }, ctx);
    expect(read.output).toContain("1\tAnn");
    expect(read.metadata).not.toHaveProperty("rowsChanged");
  });

  // Verified against Postgres 16 and MySQL 8.4: both drivers answer with a list then, and the tool said "failed".
  it("reports several statements in one text, and a procedure that also returns rows", async () => {
    const writes = await sql().execute({ connection: "test", sql: "UPDATE; UPDATE" }, ctx);
    expect(writes).toMatchObject({ success: true, output: "Statement executed; 5 row(s) changed." });
    for (const text of ["UPDATE; SELECT", "SELECT; UPDATE"]) {
      const mixed = await sql().execute({ connection: "test", sql: text }, ctx);
      expect(mixed).toMatchObject({ success: true, metadata: { rowsChanged: 3, rowCount: 1, columns: ["id"] } });
      expect(mixed.output).toMatch(/^Statement executed; 3 row\(s\) changed\.\n\nid\n-+\n7$/);
    }
    const called = await sql().execute({ connection: "mytest", sql: "CALL p()" }, ctx);
    expect(called).toMatchObject({ success: true, metadata: { rowsChanged: 2, rowCount: 1, columns: ["id"] } });
    expect(called.output).toMatch(/7$/);
  });

  it("reports a statement that names no count, such as CREATE TABLE in Postgres", async () => {
    const r = await sql().execute({ connection: "test", sql: "CREATE TABLE t(a int)" }, ctx);
    expect(r).toMatchObject({ success: true, output: "Statement executed; 0 row(s) changed." });
  });

  it("says where the setting goes that a MySQL server without TLS needs", async () => {
    const r = await sql().execute({ connection: "mytest", sql: "LOCKED" }, ctx);
    expect(r.error).toMatch(/'mytest' wants its password over TLS.*\?ssl=.*\?allowPublicKeyRetrieval=true/);
  });

  it("redacts credentials from a driver error message", async () => {
    const r = await sql().execute({ connection: "test", sql: "SELECT BOOM" }, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toContain("[redacted]");
    expect(r.error).not.toContain("secret");
  });
});
