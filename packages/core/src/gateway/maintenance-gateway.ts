/**
 * The gateway of a maintenance boot (SAI_MAINTENANCE=account-migration): HTTP only, and only
 *
 *   GET  /healthz, /health             — liveness, naming the maintenance
 *   GET  /api/auth/mode                — what the login screen asks, with `maintenance` set
 *   POST /api/admin/account-migration  — the account migration (gateway/account-migration-routes.ts)
 *
 * Everything else answers 503, but a target the full gateway would refuse, which gets its 400
 * (./request-target.ts), and a method no Request can carry (TRACE, CONNECT), which gets its 405
 * (./request-method.ts). No WebSocket, channel, schedule, job worker, swarm, sweep, MCP, A2A,
 * plugin or dynamic tool starts in this boot (src/index.ts), so nothing but the migration writes
 * the stores it rewrites. This is a list of what is served, not of what is turned off: a route or
 * writer added later is off here until it is added to it.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Hono } from "hono";
import { getConfig } from "../config/loader.js";
import { childLogger } from "../logger.js";
import { runWithRequestContext } from "../runtime/request-context.js";
import { ACCOUNT_MIGRATION_MAINTENANCE, type AccountMigrationBackends } from "../runtime/account-migration.js";
import { authenticatedUser, callerIdentity } from "./auth.js";
import { decideRoutePolicyChain, routePolicyChain, routePolicyForbiddenMessage } from "./route-policies.js";
import { registerAccountMigrationRoutes } from "./account-migration-routes.js";
import { gatewayListenHost } from "./listen-address.js";
import { isForbiddenMethod, refuseConnectRequest, refuseForbiddenMethod } from "./request-method.js";
import { refuseRequestTarget, refuseUpgradeTarget, routableRequestUrl } from "./request-target.js";

const log = childLogger("gateway:maintenance");

/** The request bodies served here are a few flags. */
const MAX_BODY_BYTES = 64 * 1024;

/** The methods served here, as the Allow field of a 405: the routes above are GET and POST, and Hono answers HEAD with every GET route. */
const SERVED_METHODS = "GET, HEAD, POST";

export function createMaintenanceApp(backends?: () => Promise<AccountMigrationBackends>): Hono {
  const app = new Hono();
  // The same gates as the full gateway's /api routes: the route policy, then the caller's identity.
  app.use("/api/*", async (c, next) => {
    const chain = routePolicyChain(c.req.method, c.req.path);
    if (chain.length === 0) return next();
    const user = await authenticatedUser(c.req.header("Authorization"));
    const { verdict, policy } = decideRoutePolicyChain(chain, () => (user ? [user] : []));
    if (verdict === "unauthorized") return c.json({ error: "Unauthorized" }, 401);
    if (verdict === "forbidden" && policy && user) return c.json({ error: routePolicyForbiddenMessage(policy, user.role) }, 403);
    return next();
  });
  app.use("/api/*", async (c, next) => {
    if (!getConfig().auth?.enabled) return next();
    const user = await authenticatedUser(c.req.header("Authorization"));
    return runWithRequestContext({ identity: callerIdentity(user) }, () => next());
  });

  const health = { status: "ok", maintenance: ACCOUNT_MIGRATION_MAINTENANCE };
  app.get("/healthz", (c) => c.json(health));
  app.get("/health", (c) => c.json(health));
  app.get("/api/auth/mode", (c) => {
    const auth = getConfig().auth;
    return c.json({ authEnabled: auth.enabled === true, provider: auth.enabled ? auth.provider : "builtin", maintenance: ACCOUNT_MIGRATION_MAINTENANCE });
  });
  registerAccountMigrationRoutes(app, backends);
  app.notFound((c) => c.json({
    error: `The gateway is in a maintenance boot (${ACCOUNT_MIGRATION_MAINTENANCE}): only the account migration is served. Remove SAI_MAINTENANCE and restart it when the migration is done`,
  }, 503));
  return app;
}

/** Reads a request body up to the cap; null when it is larger. */
function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(tooLarge ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function createMaintenanceGateway(): { app: Hono; start(): Promise<void>; stop(): Promise<void> } {
  const app = createMaintenanceApp();
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // A target read differently than it was sent, or one no Request can be built from (//x:99999/,
    // one with a user name or password), which was answered with a bare 500: the full gateway's
    // plain 400, checked first, as the full gateway checks it, on the same port behind the same
    // proxy (./request-target.ts).
    const requestUrl = routableRequestUrl(req.url);
    if (!requestUrl) {
      refuseRequestTarget(req, res);
      return;
    }
    // A method no Request can carry: the Fetch standard forbids TRACE and TRACK, and new Request()
    // below throws on them, which was answered with a bare 500, or 413 for a body over the cap.
    // Refused before the body is read, as the full gateway refuses them, with the methods served
    // here. CONNECT goes to the "connect" listener below instead (./request-method.ts).
    if (isForbiddenMethod(req.method)) {
      refuseForbiddenMethod(req, res, SERVED_METHODS);
      return;
    }
    try {
      const method = req.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
      if (body === null) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Request body too large" }));
        return;
      }
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers[key] = value;
        else if (Array.isArray(value)) headers[key] = value.join(", ");
      }
      const response = await app.fetch(new Request(requestUrl, { method, headers, ...(body ? { body: body.toString("utf8") } : {}) }));
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => { responseHeaders[key] = value; });
      res.writeHead(response.status, responseHeaders);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (err) {
      log.error({ err }, "Maintenance gateway request failed");
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  // Node hands a CONNECT request to this event, never to the handler above, and without a listener
  // dropped the connection unanswered: a 405 status line, and the socket ends, as at the full
  // gateway (./request-method.ts).
  server.on("connect", (_req, socket) => refuseConnectRequest(socket, SERVED_METHODS));
  // Upgrades (the dashboard socket, the browser view) are not served in maintenance. A handshake with
  // a target the full gateway refuses, or with a method no Request can carry, gets the 400 the full
  // gateway gives it (./request-target.ts).
  server.on("upgrade", (req, socket) => {
    if (!routableRequestUrl(req.url) || isForbiddenMethod(req.method)) refuseUpgradeTarget(socket);
    else socket.destroy();
  });
  return {
    app,
    start: () => new Promise<void>((resolveStart, reject) => {
      const { gateway } = getConfig();
      const port = gateway.port;
      const host = gatewayListenHost(gateway);
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        log.warn({ host, port }, `Maintenance boot (${ACCOUNT_MIGRATION_MAINTENANCE}): only the account migration is served`);
        resolveStart();
      });
    }),
    stop: () => new Promise<void>((resolveStop) => server.close(() => resolveStop())),
  };
}
