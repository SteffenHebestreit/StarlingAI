/**
 * Computers linked with the StarlingAI desktop app: the page that manages them, and the connection
 * each of them opens to this gateway.
 *
 *   GET    /api/computers        the caller's computers, and whether each is connected
 *   POST   /api/computers/codes  a code to type into the app (10 minutes, once)
 *   POST   /api/computers/link   the app's: a code for its key. No sign-in, the code is the permission
 *   DELETE /api/computers/:id    remove one: its key stops working and its connection ends
 *   DELETE /api/computers/self   the app's, with its key: the computer removes itself
 *   GET    /ws/computer          the app's connection, with its key as the bearer token
 *
 * A computer is its owner's alone (agent/linked-computers/store.ts). An admin sees the others' too,
 * with whose they are, and may remove them; no agent of theirs can use them.
 */
import type { IncomingMessage } from "node:http";
import type { Context, Hono } from "hono";
import { linkedComputerIdOf, linkedNodeId } from "../agent/computer-adapters/linked-computer.js";
import { computerSessionManager, type SessionControlActor } from "../agent/computer-session.js";
import { linkedComputerHub, type AppSocket } from "../agent/linked-computers/hub.js";
import {
  computerOfKey,
  getLinkedComputer,
  issueLinkCode,
  listLinkedComputers,
  ownsComputer,
  redeemLinkCode,
  removeAccountComputers,
  removeLinkedComputer,
  type LinkedComputer,
} from "../agent/linked-computers/store.js";
import { tellOfUpdates } from "../agent/linked-computers/updates.js";
import { logAudit } from "../audit/logger.js";
import { getConfig } from "../config/loader.js";
import type { Identity } from "../runtime/accounts.js";
import { multiUserAuthActive } from "../runtime/user-scope.js";
import { registerAccountBindingTeardown } from "./account-connections.js";
import { authenticatedUser, callerIdentity, extractBearerToken, userHasRole, verifyToken } from "./auth.js";

interface Caller {
  identity?: Identity;
  /** Under multi-user auth: may see and remove everybody's. */
  admin: boolean;
}

async function callerOf(c: Context): Promise<Caller | null> {
  const header = c.req.header("Authorization");
  const token = extractBearerToken(header);
  const payload = token ? await verifyToken(token) : null;
  if (!payload) return null;
  if (getConfig().auth?.enabled !== true) {
    return { admin: true, ...(typeof payload.sub === "string" ? { identity: { userId: payload.sub } } : {}) };
  }
  const user = await authenticatedUser(header);
  const identity = callerIdentity(user);
  return identity ? { identity, admin: userHasRole(user, "admin") } : null;
}

function present(computer: LinkedComputer, caller: Caller): Record<string, unknown> {
  const mine = ownsComputer(caller.identity, computer);
  const nodeId = linkedNodeId(computer.id);
  return {
    id: computer.id,
    name: computer.name,
    platform: computer.platform,
    createdAt: computer.createdAt,
    ...(computer.lastSeenAt ? { lastSeenAt: computer.lastSeenAt } : {}),
    ...linkedComputerHub.status(computer.id),
    inUse: computerSessionManager.listActiveSessions().some((session) => session.nodeId === nodeId),
    mine,
    ...(!mine && computer.owner.userId ? { owner: computer.owner.userId } : {}),
  };
}

function stopSessionsOn(computerId: string, actor: SessionControlActor, reason: string): void {
  for (const session of computerSessionManager.listActiveSessions()) {
    if (linkedComputerIdOf(session.nodeId) === computerId) computerSessionManager.emergencyStop(session.id, actor, reason);
  }
}

function unlink(computer: LinkedComputer, by: SessionControlActor, reason: string): void {
  removeLinkedComputer(computer.id);
  stopSessionsOn(computer.id, by, reason);
  linkedComputerHub.unlink(computer.id);
  logAudit("computer_unlinked", { computerId: computer.id, name: computer.name, reason }, by.identity?.userId ? { userId: by.identity.userId } : undefined);
}

linkedComputerHub.on("stopped", (computerId: string) => {
  logAudit("computer_stopped_locally", { computerId });
  stopSessionsOn(computerId, { via: "system" }, "stopped at the computer");
});

// Both: the computer may have been off, or this gateway, when they were through.
for (const event of ["online", "updated"]) linkedComputerHub.on(event, (computerId: string) => { void tellOfUpdates(computerId); });

registerAccountBindingTeardown("linkedComputers", (account, reason) => {
  const theirs = removeAccountComputers(account);
  for (const computer of theirs) {
    stopSessionsOn(computer.id, { via: "system" }, reason);
    linkedComputerHub.unlink(computer.id);
  }
  return theirs.length;
});

const LINK_REFUSALS = {
  too_many_attempts: [429, "Too many wrong codes. Wait ten minutes and get a new code."],
  wrong_code: [404, "This code is not valid. It works once and for ten minutes; get a new one in the web interface."],
  no_name: [400, "The computer needs a name."],
  wrong_platform: [400, "This system is not supported."],
} as const;

export function registerLinkedComputerRoutes(app: Hono): void {
  app.get("/api/computers", async (c) => {
    const caller = await callerOf(c);
    if (!caller) return c.json({ error: "Unauthorized" }, 401);
    const computers = listLinkedComputers()
      .filter((computer) => caller.admin || ownsComputer(caller.identity, computer))
      .map((computer) => present(computer, caller));
    return c.json({ computers, enabled: computerUseEnabled() });
  });

  app.post("/api/computers/codes", async (c) => {
    const caller = await callerOf(c);
    if (!caller) return c.json({ error: "Unauthorized" }, 401);
    if (!computerUseEnabled()) return c.json({ error: "Computer use is switched off in this installation (computerUse.enabled)." }, 409);
    const issued = issueLinkCode(caller.identity);
    return "error" in issued ? c.json(issued, 409) : c.json(issued);
  });

  app.post("/api/computers/link", async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    const outcome = redeemLinkCode({ code: body?.["code"], name: body?.["name"], platform: body?.["platform"] });
    if ("error" in outcome) {
      const [status, error] = LINK_REFUSALS[outcome.error];
      return c.json({ error }, status);
    }
    const { computer, key } = outcome;
    logAudit("computer_linked", { computerId: computer.id, name: computer.name, platform: computer.platform }, computer.owner.userId ? { userId: computer.owner.userId } : undefined);
    // Whose it is from now on, said on the computer: a code can come from somebody else than the person who types it in.
    return c.json({ id: computer.id, name: computer.name, key, ...(multiUserAuthActive() && computer.owner.userId ? { owner: computer.owner.userId } : {}) });
  });

  app.delete("/api/computers/self", async (c) => {
    const computer = computerOfKey(extractBearerToken(c.req.header("Authorization")));
    if (!computer) return c.json({ error: "Unauthorized" }, 401);
    unlink(computer, { via: "rest", identity: computer.owner }, "removed at the computer");
    return c.json({ ok: true });
  });

  app.delete("/api/computers/:id", async (c) => {
    const caller = await callerOf(c);
    if (!caller) return c.json({ error: "Unauthorized" }, 401);
    const computer = getLinkedComputer(c.req.param("id"));
    if (!computer || !(caller.admin || ownsComputer(caller.identity, computer))) return c.json({ error: "No such computer" }, 404);
    unlink(computer, { via: "rest", ...(caller.identity ? { identity: caller.identity } : {}) }, "removed in the web interface");
    return c.json({ ok: true });
  });
}

function computerUseEnabled(): boolean {
  return (getConfig() as { computerUse?: { enabled?: boolean } }).computerUse?.enabled === true;
}

/** The largest message an app sends: a screenshot as PNG, in base64. */
export const MAX_APP_MESSAGE_BYTES = 40 * 1024 * 1024;

/** The computer an upgrade to /ws/computer is for, by its key; undefined is a 401. A key has 256
 *  random bits, and all apps behind one proxy share an address: wrong ones are not counted. */
export function linkedComputerOfUpgrade(req: IncomingMessage): LinkedComputer | undefined {
  return computerOfKey(extractBearerToken(req.headers["authorization"]));
}

export function acceptLinkedComputer(computer: LinkedComputer, socket: AppSocket, received?: () => number): void {
  // Removed while the handshake ran.
  if (!getLinkedComputer(computer.id)) socket.close(4401, "This computer is no longer linked");
  else linkedComputerHub.accept(computer.id, socket, received);
}
