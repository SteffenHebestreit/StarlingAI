import { createServer, type Server } from "node:http";
import { Buffer } from "node:buffer";
import { Hono } from "hono";
import { childLogger } from "../../logger.js";
import { isForbiddenMethod, refuseConnectRequest, refuseForbiddenMethod } from "../../gateway/request-method.js";
import { refuseRequestTarget, routableRequestUrl } from "../../gateway/request-target.js";
import { RdpComputerAdapter } from "../computer-adapters/remote-rdp.js";
import { SshComputerAdapter } from "../computer-adapters/remote-ssh.js";
import { VncComputerAdapter } from "../computer-adapters/remote-vnc.js";
import type { ComputerAdapter } from "../computer-adapters/base.js";
import type { ComputerSession, ComputerSessionAdapter, DisplayTopology } from "../computer-session.js";
import { errorText, machineNotReached } from "../infra-failure.js";
import type { RemoteAdapterConfig, SshAdapterConfig } from "../../config/computer-use-schema.js";
import type {
  ComputerRemoteActionRequest,
  ComputerRemoteActionResponse,
  ComputerRemoteHealthResponse,
  ComputerRemoteSessionHealthResponse,
  ComputerRemoteSessionStartRequest,
  ComputerRemoteSessionStartResponse,
  ComputerRemoteSessionStopRequest,
  ComputerRemoteSessionStopResponse,
  ComputerRemoteTargetSpec,
  ComputerRemoteTopologyResponse,
  ComputerRemoteWindowsResponse,
} from "./protocol.js";

const log = childLogger("computer-remote");

/** The methods the sidecar serves, as the Allow field of a 405: its routes are GET and POST, and Hono answers HEAD with every GET route. */
const SERVED_METHODS = "GET, HEAD, POST";

interface RemoteComputerServerOptions {
  host: string;
  port: number;
  authToken?: string;
  label?: string;
}

interface RemoteComputerServerHandle {
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface RemoteComputerSessionState {
  sessionId: string;
  adapter: ComputerAdapter;
  topology: DisplayTopology;
  target: ComputerRemoteTargetSpec;
  updatedAt: number;
}

function buildSessionShell(sessionId: string, adapter: ComputerSessionAdapter): ComputerSession {
  const now = Date.now();
  return {
    id: sessionId,
    adapter,
    state: "active",
    leaseOwner: "computer-remote-service",
    displayTopology: null,
    lastSnapshot: null,
    createdAt: now,
    updatedAt: now,
    lastHeartbeatAt: now,
    recordingEnabled: false,
  };
}

function createAdapterForTarget(target: ComputerRemoteTargetSpec): ComputerAdapter {
  switch (target.adapter) {
    case "remote_vnc":
      return new VncComputerAdapter(target.config as RemoteAdapterConfig);
    case "remote_rdp":
      return new RdpComputerAdapter(target.config as RemoteAdapterConfig);
    case "remote_ssh":
      return new SshComputerAdapter(target.config as SshAdapterConfig);
    default:
      throw new Error(`Unsupported remote adapter ${(target as { adapter: string }).adapter}`);
  }
}

export function createRemoteComputerServer(options: RemoteComputerServerOptions): RemoteComputerServerHandle {
  const app = new Hono();
  let server: Server | null = null;
  const sessions = new Map<string, RemoteComputerSessionState>();

  app.onError((error, c) => {
    const message = errorText(error);
    log.error({ error: message, path: c.req.path, method: c.req.method }, "Remote access request failed");
    return c.json({ error: message, unreachable: machineNotReached(error) }, 500);
  });

  async function stopSession(sessionId: string): Promise<void> {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    try {
      await session.adapter.cleanup();
    } catch (error) {
      log.warn({ sessionId, error }, "Remote access session cleanup failed");
    }
  }

  function requireSession(sessionId: string): RemoteComputerSessionState {
    const session = sessions.get(sessionId);
    if (!session) {
      throw new Error(`Remote access session '${sessionId}' was not found`);
    }
    return session;
  }

  app.use("*", async (c, next) => {
    // /health must stay unauthenticated: the container healthcheck (and any
    // orchestration `--wait`) calls it without a bearer token, and a mandatory
    // token would otherwise leave the sidecar permanently "unhealthy".
    if (!options.authToken || c.req.path === "/health") {
      await next();
      return;
    }

    const header = c.req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
    if (token !== options.authToken) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
  });

  app.get("/health", async (c) => {
    const body: ComputerRemoteHealthResponse = {
      ok: true,
      healthy: true,
      label: options.label ?? "Remote access sidecar",
      activeSessions: sessions.size,
    };
    return c.json(body);
  });

  app.post("/sessions/start", async (c) => {
    const { sessionId, target } = await c.req.json<ComputerRemoteSessionStartRequest>();
    const existing = sessions.get(sessionId);
    if (existing) {
      const body: ComputerRemoteSessionStartResponse = { ok: true, sessionId, topology: existing.topology };
      return c.json(body);
    }

    const adapter = createAdapterForTarget(target);
    const session = buildSessionShell(sessionId, target.adapter);
    await adapter.initialize(session);
    const topology = await adapter.getDisplayTopology();
    sessions.set(sessionId, { sessionId, adapter, topology, target, updatedAt: Date.now() });
    log.info({ sessionId, adapter: target.adapter }, "Remote access session started");
    const body: ComputerRemoteSessionStartResponse = { ok: true, sessionId, topology };
    return c.json(body);
  });

  app.post("/sessions/stop", async (c) => {
    const { sessionId } = await c.req.json<ComputerRemoteSessionStopRequest>();
    await stopSession(sessionId);
    const body: ComputerRemoteSessionStopResponse = { ok: true, sessionId };
    return c.json(body);
  });

  app.get("/sessions/:sessionId/health", async (c) => {
    const session = requireSession(c.req.param("sessionId"));
    const body: ComputerRemoteSessionHealthResponse = {
      ok: true,
      healthy: await session.adapter.isHealthy(),
      sessionId: session.sessionId,
    };
    return c.json(body);
  });

  app.get("/sessions/:sessionId/display-topology", async (c) => {
    const session = requireSession(c.req.param("sessionId"));
    session.topology = await session.adapter.getDisplayTopology();
    session.updatedAt = Date.now();
    const body: ComputerRemoteTopologyResponse = { topology: session.topology };
    return c.json(body);
  });

  app.get("/sessions/:sessionId/snapshot", async (c) => {
    const session = requireSession(c.req.param("sessionId"));
    const snapshot = await session.adapter.captureSnapshot();
    session.updatedAt = Date.now();
    return c.json(snapshot);
  });

  app.get("/sessions/:sessionId/windows", async (c) => {
    const session = requireSession(c.req.param("sessionId"));
    const body: ComputerRemoteWindowsResponse = { windows: await session.adapter.listWindows() };
    session.updatedAt = Date.now();
    return c.json(body);
  });

  app.post("/sessions/:sessionId/action", async (c) => {
    const session = requireSession(c.req.param("sessionId"));
    const { action } = await c.req.json<ComputerRemoteActionRequest>();
    const result = await session.adapter.executeAction(action);
    session.updatedAt = Date.now();
    if (result.success) return c.json(result as ComputerRemoteActionResponse);
    // The computer took the action and could not do it.
    return c.json({ ...result, unreachable: false } as ComputerRemoteActionResponse, 400);
  });

  return {
    async start() {
      if (server) return;
      server = createServer((req, res) => {
        // Whatever throws in this listener is an uncaught exception, which ends the process: it has
        // no handler for one (computer-remote-main.ts), and every remote session ends with it.

        // ── A target read differently than it was sent ───────────────────────────
        // Read as the gateway reads it, and checked first, as the gateway checks it
        // (gateway/request-target.ts): one the URL parser cannot read (//x:99999/), one with a user
        // name or password, from which new Request() below builds nothing, one that is no http or
        // https URL, and one whose path the URL parser rewrites (a dot segment, a backslash) get the
        // gateway's plain 400. Read against a fixed base, not the listen address: `http://:::8890`
        // is no URL. The gateway's client sends every path in canonical form
        // (agent/computer-adapters/remote-bridge.ts).
        const requestUrl = routableRequestUrl(req.url);
        if (!requestUrl) {
          refuseRequestTarget(req, res);
          return;
        }

        // ── A method no Request can carry ──────────────────────────────────────
        // The Fetch standard forbids TRACE and TRACK, and new Request() below throws on them. Refused
        // next, as the gateway refuses them, with the methods the sidecar serves. CONNECT goes to the
        // "connect" listener below instead (gateway/request-method.ts).
        if (isForbiddenMethod(req.method)) {
          refuseForbiddenMethod(req, res, SERVED_METHODS);
          return;
        }

        let honoReq: Request;
        try {
          honoReq = new Request(requestUrl, {
            method: req.method,
            headers: req.headers as HeadersInit,
            body: req.method === "GET" || req.method === "HEAD" ? undefined : req,
            duplex: "half",
          } as RequestInit & { duplex: "half" });
        } catch (error) {
          // Nothing the checks above let through is known to make it throw; thrown here, it would end
          // the process.
          log.error({ error, method: req.method }, "Remote access request could not be read");
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
          return;
        }

        void Promise.resolve(app.fetch(honoReq)).then(async (response) => {
          const responseHeaders: Record<string, string> = {};
          response.headers.forEach((value, key) => {
            responseHeaders[key] = value;
          });
          res.writeHead(response.status, responseHeaders);
          const body = Buffer.from(await response.arrayBuffer());
          res.end(body);
        }).catch((error) => {
          log.error({ error }, "Remote access request failed");
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : "Internal server error" }));
        });
      });

      // ── CONNECT ────────────────────────────────────────────────────────────────
      // Node hands a CONNECT request to this event, never to the listener above, and without a
      // listener dropped the connection unanswered. The sidecar is no proxy: a 405 status line, and
      // the socket ends (gateway/request-method.ts).
      server.on("connect", (_req, socket) => refuseConnectRequest(socket, SERVED_METHODS));

      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(options.port, options.host, () => {
          server!.off("error", reject);
          resolve();
        });
      });

      log.info({ host: options.host, port: options.port }, "Remote access server started");
    },
    async stop() {
      const activeSessionIds = [...sessions.keys()];
      for (const sessionId of activeSessionIds) {
        await stopSession(sessionId);
      }
      if (!server) return;
      await new Promise<void>((resolve, reject) => {
        server!.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
      server = null;
    },
  };
}