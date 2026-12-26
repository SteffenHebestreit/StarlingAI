import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { isDatabaseUnreachable } from "../agent/jobs.js";

/**
 * Which errors of a job store's statement mean that Postgres is away, and which are its answer.
 *
 * The scene worker repeats the write of a job's end for as long as the database cannot be reached, and
 * never one the database refuses. The errors come from node-postgres itself here, against a server on
 * loopback that speaks as much of the protocol as it takes to fail: for a broken connection it raises
 * an error without a code, which is known by its text alone.
 */
const servers: Server[] = [];
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.splice(0).map((server) => new Promise((closed) => { server.close(closed); })));
});

const message = (type: string, body: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const READY = message("Z", Buffer.from("I"));
const AUTHENTICATED = Buffer.concat([message("R", Buffer.alloc(4)), READY]);
const answered = (severity: "ERROR" | "FATAL", code: string, text: string): Buffer => message("E", Buffer.from(`S${severity}\0V${severity}\0C${code}\0M${text}\0\0`));

type Reply = (socket: Socket) => void;
const breaksOff: Reply = (socket) => { socket.destroy(); };
/** Postgres ends the connection with this error. */
const ends = (code: string, text: string): Reply => (socket) => { socket.end(answered("FATAL", code, text)); };
/** Postgres refuses the statement with this error, and goes on serving. */
const refuses = (code: string, text: string): Reply => (socket) => { socket.write(Buffer.concat([answered("ERROR", code, text), READY])); };
const welcomes: Reply = (socket) => { socket.write(AUTHENTICATED); };

/** The error of a statement sent to a server that replies so to the connection and to the statement. */
async function errorFrom(toConnection: Reply, toStatement: Reply): Promise<unknown> {
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => { sockets.delete(socket); });
    socket.once("data", () => {
      toConnection(socket);
      socket.on("data", () => { toStatement(socket); });
    });
  });
  servers.push(server);
  await new Promise<void>((listening) => { server.listen(0, "127.0.0.1", listening); });
  return errorAt(`postgres://user:pw@127.0.0.1:${(server.address() as AddressInfo).port}/jobs`);
}

async function errorAt(connectionString: string): Promise<unknown> {
  const pool = new pg.Pool({ connectionString });
  pool.on("error", () => {});
  try {
    return await pool.query("UPDATE scene_jobs SET status = 'completed'").then(() => "it was carried out", (err: unknown) => err);
  } finally {
    await pool.end();
  }
}

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((listening) => { server.listen(0, "127.0.0.1", listening); });
  const { port } = server.address() as AddressInfo;
  await new Promise((closed) => { server.close(closed); });
  return port;
}

describe("the database cannot be reached", () => {
  it.each<[string, Reply, Reply]>([
    ["the connection breaks before it is set up", breaksOff, breaksOff],
    ["the server is starting up", ends("57P03", "the database system is starting up"), breaksOff],
    ["the server is shutting down", ends("57P03", "the database system is shutting down"), breaksOff],
    ["the server has no connection left", ends("53300", "sorry, too many clients already"), breaksOff],
    ["the connection breaks while the statement runs", welcomes, breaksOff],
    ["the server is stopped while the statement runs", welcomes, ends("57P01", "terminating connection due to administrator command")],
    ["the server recovers from a crash", welcomes, ends("57P02", "terminating connection because of crash of another server process")],
    ["a standby answers where the primary was", welcomes, refuses("25006", "cannot execute UPDATE in a read-only transaction")],
  ])("when %s", async (_what, toConnection, toStatement) => {
    const error = await errorFrom(toConnection, toStatement);
    expect(error).toBeInstanceOf(Error);
    expect(isDatabaseUnreachable(error)).toBe(true);
  });

  it("when nobody listens, by address, by a name with two addresses, or on a socket file", async () => {
    const port = await closedPort();
    for (const url of [
      `postgres://user:pw@127.0.0.1:${port}/jobs`,
      `postgres://user:pw@localhost:${port}/jobs`,
      "postgres://user:pw@/jobs?host=/no/such/directory",
    ]) {
      const error = await errorAt(url);
      expect(error, url).toBeInstanceOf(Error);
      expect(isDatabaseUnreachable(error), url).toBe(true);
    }
  });

  it("when the network or the name service says so", () => {
    for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "08006"]) {
      expect(isDatabaseUnreachable(Object.assign(new Error("the statement failed"), { code })), code).toBe(true);
    }
  });
});

describe("the database answered, and would answer the same again", () => {
  it.each<[string, Reply, Reply]>([
    ["a value it does not take", welcomes, refuses("22021", 'invalid byte sequence for encoding "UTF8": 0x00')],
    ["a table that is not there", welcomes, refuses("42P01", 'relation "scene_jobs" does not exist')],
    ["a disk that is full", welcomes, refuses("53100", 'could not extend file "base/5/16385": No space left on device')],
    ["a statement it cancelled", welcomes, refuses("57014", "canceling statement due to statement timeout")],
    ["a wrong password", ends("28P01", 'password authentication failed for user "user"'), breaksOff],
    ["a database that is not there", ends("3D000", 'database "jobs" does not exist'), breaksOff],
  ])("with %s", async (_what, toConnection, toStatement) => {
    const error = await errorFrom(toConnection, toStatement);
    expect(error).toBeInstanceOf(Error);
    expect(isDatabaseUnreachable(error)).toBe(false);
  });

  it("or the error is none of the database's", () => {
    for (const error of [new TypeError("Cannot read properties of undefined (reading 'status')"), new Error("The connection to the lab was terminated"), "Connection terminated", null, undefined]) {
      expect(isDatabaseUnreachable(error)).toBe(false);
    }
  });
});
