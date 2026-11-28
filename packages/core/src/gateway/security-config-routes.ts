/**
 * Site-credential + guardrail configuration routes for the operator dashboard.
 *
 *   GET/POST/DELETE /api/sites[/:hostname]   — per-host login credentials
 *   GET/PUT /api/guardrails, POST /reset      — runtime guardrail policy
 *
 * Extracted verbatim from gateway/index.ts (god-file seam). Closure-free —
 * module-level auth + the credentials/sites + guardrails/store helpers.
 */
import type { Hono } from "hono";
import { verifyToken, extractBearerToken, authenticatedUser, callerIdentity, userHasRole, type AuthenticatedUser } from "./auth.js";
import { listSiteCredentials, saveSiteCredential, deleteSiteCredential, getStoredSiteCredentialRecord, hasConfigSiteCredential } from "../credentials/sites.js";
import { canAccessResource } from "../guardrails/resource-access.js";
import { hasSiteTotp, parseTotpSecret, setSiteTotpSecret } from "../credentials/site-totp.js";
import { getConfig } from "../config/loader.js";
import { getGuardrails, updateGuardrails, resetGuardrails } from "../guardrails/store.js";
import { childLogger } from "../logger.js";

const log = childLogger("gateway:security-config");

/**
 * Whether `user` may see, change or delete a stored login restricted to `allowedUsers`: an admin
 * always, anyone else when the login is theirs to use. Without multi-user auth every caller is
 * the one operator.
 */
function mayManageSite(user: AuthenticatedUser | null, allowedUsers: string[] | undefined): boolean {
  if (!getConfig().auth?.enabled) return true;
  if (userHasRole(user, "admin")) return true;
  return canAccessResource(callerIdentity(user), { allowedUsers });
}

/** `allowedUsers` from a request body: a list of non-empty names, or undefined when the body has none. */
function allowedUsersFrom(body: Record<string, unknown>): string[] | undefined {
  const value = body["allowedUsers"];
  if (!Array.isArray(value)) return undefined;
  return [...new Set(value.map((entry) => String(entry).trim()).filter((entry) => entry.length > 0))];
}

/** Named URLs from a request body: label -> URL, empty entries left out; undefined when there are none. */
function urlsFrom(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([label, url]) => [label.trim(), String(url ?? "").trim()] as const)
    .filter(([label, url]) => label && url);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function registerSecurityConfigRoutes(app: Hono): void {
  // ── Site credentials API ─────────────────────────────────────────────────
  // GET  /api/sites          — list all sites (usernames only, no passwords)
  // POST /api/sites/:host    — create or update a site credential
  // DELETE /api/sites/:host  — remove a site credential

  app.get("/api/sites", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    // Whether a login keeps an authenticator key, never the key.
    const withTotp = (sites: ReturnType<typeof listSiteCredentials>) =>
      sites.map((site) => (site.source === "store" && hasSiteTotp(site.hostname) ? { ...site, hasTotp: true } : site));
    if (!getConfig().auth?.enabled) return c.json(withTotp(listSiteCredentials()));
    const user = await authenticatedUser(c.req.header("Authorization"));
    return c.json(withTotp(listSiteCredentials(callerIdentity(user), { all: userHasRole(user, "admin") })));
  });

  app.post("/api/sites/:hostname", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const hostname = c.req.param("hostname");
    if (hasConfigSiteCredential(hostname)) {
      return c.json({ error: "Sites declared in starlingai.json are read-only in the dashboard" }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = await c.req.json<Record<string, unknown>>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const existing = getStoredSiteCredentialRecord(hostname);
    const user = await authenticatedUser(c.req.header("Authorization"));
    // Another user's restricted login is "not found" here, as in the listing: no hint that it exists.
    if (existing && !mayManageSite(user, existing.allowedUsers)) {
      return c.json({ error: "Site credential not found" }, 404);
    }
    // A field the request leaves out keeps its stored value; one it sends empty is cleared. A save
    // used to drop every field the body lacked: the dashboard form never sent `allowedUsers` or
    // the stored selectors, so editing a restricted login's password shared it with every user and
    // forgot how to fill its page.
    const sent = (key: string) => Object.hasOwn(body, key);
    const text = (key: string, current: string | undefined) =>
      sent(key) ? (String(body[key] ?? "").trim() || undefined) : current;
    const allowedUsers = sent("allowedUsers") ? (allowedUsersFrom(body) ?? []) : existing?.allowedUsers;
    const urls = sent("urls") ? urlsFrom(body["urls"]) : existing?.urls;
    // The authenticator key is write-only, like the password: checked before anything is saved, so
    // a key that does not parse leaves the login as it was. Its message never repeats the key.
    const totp = sent("totpSecret") ? String(body["totpSecret"] ?? "").trim() : undefined;
    if (totp) {
      try {
        parseTotpSecret(totp);
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : "The authenticator key could not be read" }, 400);
      }
    }
    const username = String(body["username"] ?? "").trim() || (existing?.username ?? "");
    const password = String(body["password"] ?? "").trim() || (existing?.password ?? "");
    if (!username || !password) {
      return c.json({ error: "username and password are required" }, 400);
    }

    saveSiteCredential(hostname, {
      username,
      password,
      loginUrl: text("loginUrl", existing?.loginUrl),
      ...(urls ? { urls } : {}),
      usernameSelector: text("usernameSelector", existing?.usernameSelector),
      passwordSelector: text("passwordSelector", existing?.passwordSelector),
      submitSelector: text("submitSelector", existing?.submitSelector),
      notes: text("notes", existing?.notes),
      ...(allowedUsers && allowedUsers.length > 0 ? { allowedUsers } : {}),
    });
    // Sent empty: removed. Left out: kept.
    if (totp !== undefined) setSiteTotpSecret(hostname, totp || undefined);
    return c.json({ ok: true, hostname });
  });

  app.delete("/api/sites/:hostname", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const existing = getStoredSiteCredentialRecord(c.req.param("hostname"));
    if (existing && !mayManageSite(await authenticatedUser(c.req.header("Authorization")), existing.allowedUsers)) {
      return c.json({ error: "Site credential not found" }, 404);
    }
    deleteSiteCredential(c.req.param("hostname"));
    return c.json({ ok: true });
  });

  // ── Guardrails API ────────────────────────────────────────────────────────
  // GET  /api/guardrails         — read current guardrail state
  // PUT  /api/guardrails         — update (partial patch)
  // POST /api/guardrails/reset   — reset to config defaults

  app.get("/api/guardrails", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    return c.json(getGuardrails());
  });

  app.put("/api/guardrails", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    let body: Record<string, unknown>;
    try {
      body = await c.req.json<Record<string, unknown>>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const patch: Parameters<typeof updateGuardrails>[0] = {};
    if (typeof body["promptInjectionBlock"] === "boolean") patch.promptInjectionBlock = body["promptInjectionBlock"];
    if (typeof body["outputSecretScan"] === "boolean") patch.outputSecretScan = body["outputSecretScan"];
    if (typeof body["maxInputLength"] === "number") patch.maxInputLength = body["maxInputLength"];
    const updated = updateGuardrails(patch);
    log.info({ patch }, "Guardrails updated");
    return c.json(updated);
  });

  app.post("/api/guardrails/reset", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);
    const reset = resetGuardrails();
    log.info("Guardrails reset to config defaults");
    return c.json(reset);
  });
}
