/**
 * Site credential management.
 *
 * Two sources, merged at lookup time (config file takes precedence):
 *   1. `config.sites` — declared in starlingai.json; password is a ref, not literal
 *   2. Encrypted credential store — managed via REST API / dashboard at runtime
 *
 * Password ref formats (in config):
 *   "$ENV_VAR"       → process.env["ENV_VAR"]
 *   "secret:key"     → encrypted store lookup for "key"
 *   "literal"        → used as-is; a warning is logged (dev use only)
 */
import { getCredential, setCredential, deleteCredential, listCredentialNames } from "./store.js";
import { getConfig } from "../config/loader.js";
import { logAudit } from "../audit/logger.js";
import { childLogger } from "../logger.js";
import { canAccessResource } from "../guardrails/resource-access.js";
import type { Identity } from "../runtime/accounts.js";

const log = childLogger("credentials:sites");

// Credential store key prefixes for API-managed site entries
const SITE_USERNAME_KEY  = (host: string) => `site:${host}:username`;
const SITE_PASSWORD_KEY  = (host: string) => `site:${host}:password`;
const SITE_LOGIN_URL_KEY = (host: string) => `site:${host}:loginUrl`;
const SITE_SELECTORS_KEY = (host: string) => `site:${host}:selectors`;
const SITE_NOTES_KEY     = (host: string) => `site:${host}:notes`;
const SITE_URLS_KEY      = (host: string) => `site:${host}:urls`;
const SITE_ALLOWED_USERS_KEY = (host: string) => `site:${host}:allowedUsers`;
/** The login's authenticator key (credentials/site-totp.ts), kept beside it for config and stored logins alike. */
export const SITE_TOTP_KEY = (host: string) => `site:${host}:totp`;

export interface ResolvedSiteCredential {
  hostname: string;
  username: string;
  password: string;
  loginUrl?: string;
  urls?: Record<string, string>;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  notes?: string;
  source: "config" | "store";
}

export interface StoredSiteCredentialRecord {
  hostname: string;
  username: string;
  password: string;
  loginUrl?: string;
  urls?: Record<string, string>;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  notes?: string;
  /** Usernames permitted to use this credential. Empty/unset = shared. */
  allowedUsers?: string[];
}

// ─── Resolve credentials for a hostname ──────────────────────────────────────

/**
 * Why a lookup produced no usable credential. `resolveSiteCredential` collapses all
 * three misses to `null`; tools that talk to the user should use `lookupSiteCredential`
 * and report the true reason. Session 8815a45e: a stored freelancermap.de credential
 * was RBAC-denied for the calling user, but the tool reported "No credentials found —
 * add them via the dashboard", contradicting the user (who HAD stored it) and sending
 * the whole turn chain hunting a phantom missing entry. `unresolved` is the env-var /
 * secret-ref drift class ("$VAR" not set in the gateway env) — also NOT "not found".
 */
export type SiteCredentialLookup =
  | { status: "resolved"; credential: ResolvedSiteCredential }
  | { status: "denied"; hostname: string }
  | { status: "unresolved"; hostname: string }
  | { status: "not_found" };

export function lookupSiteCredential(
  hostname: string,
  sessionId?: string,
  who?: Identity,
): SiteCredentialLookup {
  const host = normalizeHost(hostname);

  // 1. Check config file (higher precedence)
  const config = getConfig();
  const configMatch = findConfiguredSite(hostname, config.sites);
  if (configMatch) {
    const [matchedHost, configEntry] = configMatch;
    if (!canAccessResource(who, { allowedUsers: (configEntry as { allowedUsers?: string[] }).allowedUsers })) {
      logAudit("guardrail_flagged", { type: "credential_access_denied", hostname: matchedHost, source: "config" }, { sessionId, userId: who?.userId, severity: "warn" });
      return { status: "denied", hostname: matchedHost };
    }
    const password = resolvePasswordRef(configEntry.password, matchedHost);
    if (!password) {
      log.warn({ host: matchedHost }, "Site credential in config but password could not be resolved");
      return { status: "unresolved", hostname: matchedHost };
    }
    logAudit("credential_accessed", { hostname: matchedHost, source: "config" }, { sessionId, userId: who?.userId });
    return {
      status: "resolved",
      credential: {
        hostname: matchedHost,
        username: configEntry.username,
        password,
        loginUrl: configEntry.loginUrl,
        urls: configEntry.urls,
        usernameSelector: configEntry.usernameSelector,
        passwordSelector: configEntry.passwordSelector,
        submitSelector: configEntry.submitSelector,
        notes: configEntry.notes,
        source: "config",
      },
    };
  }

  // 2. Check runtime credential store (API-managed)
  const stored = getStoredSiteCredentialRecord(host);
  if (stored) {
    if (!canAccessResource(who, { allowedUsers: stored.allowedUsers })) {
      logAudit("guardrail_flagged", { type: "credential_access_denied", hostname: stored.hostname, source: "store" }, { sessionId, userId: who?.userId, severity: "warn" });
      return { status: "denied", hostname: stored.hostname };
    }
    const resolvedUsername = resolveStoredCredentialRef(stored.username, stored.hostname, "username");
    const resolvedPassword = resolveStoredCredentialRef(stored.password, stored.hostname, "password");
    if (!resolvedUsername || !resolvedPassword) {
      log.warn({ host: stored.hostname }, "Stored site credential could not be fully resolved");
      return { status: "unresolved", hostname: stored.hostname };
    }

    logAudit("credential_accessed", { hostname: stored.hostname, source: "store" }, { sessionId, userId: who?.userId });
    return {
      status: "resolved",
      credential: {
        ...stored,
        username: resolvedUsername,
        password: resolvedPassword,
        source: "store",
      },
    };
  }

  return { status: "not_found" };
}

export function resolveSiteCredential(
  hostname: string,
  sessionId?: string,
  who?: Identity,
): ResolvedSiteCredential | null {
  const result = lookupSiteCredential(hostname, sessionId, who);
  return result.status === "resolved" ? result.credential : null;
}

/**
 * Honest, user-facing error for a credential lookup miss. Distinguishes "exists but
 * this user may not use it" and "exists but its secret reference is broken" from a
 * genuine "not stored" — only the last should tell the user to add credentials.
 */
export function siteCredentialMissMessage(result: SiteCredentialLookup, requestedHostname: string): string {
  switch (result.status) {
    case "denied":
      return `A credential for '${result.hostname}' exists but is restricted to specific users and is not available to the current user. Ask the owner to add your user to its allowedUsers (Settings → Site Credentials) — do NOT re-add the credential.`;
    case "unresolved":
      return `A credential for '${result.hostname}' is configured but its secret reference could not be resolved (missing environment variable or secret-store entry — run 'sai env-check'). The entry exists; fix the reference instead of re-adding it.`;
    default:
      return `No credentials found for '${requestedHostname}'. Add them via the dashboard (Settings → Site Credentials) or in the config file.`;
  }
}

export function hasConfigSiteCredential(hostname: string): boolean {
  return findConfiguredSite(hostname, getConfig().sites) !== null;
}

/**
 * The host of the login a lookup of `hostname` uses (the configured one first, then the stored
 * one, matched as lookupSiteCredential matches), without resolving its secrets or checking who
 * may use it; null when there is none. What a login keeps beside its password, its authenticator
 * key, is found through this, so it always belongs to the login the same name resolves to.
 */
export function siteCredentialHost(hostname: string): string | null {
  const configMatch = findConfiguredSite(hostname, getConfig().sites);
  if (configMatch) return configMatch[0];
  return getStoredSiteCredentialRecord(normalizeHost(hostname))?.hostname ?? null;
}

// ─── CRUD for API-managed site credentials ────────────────────────────────────

export interface SiteCredentialInput {
  username: string;
  password: string;
  loginUrl?: string;
  urls?: Record<string, string>;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  notes?: string;
  allowedUsers?: string[];
}

export function saveSiteCredential(hostname: string, input: SiteCredentialInput): void {
  const host = normalizeHost(hostname);
  setCredential(SITE_USERNAME_KEY(host), input.username);
  setCredential(SITE_PASSWORD_KEY(host), input.password);
  if (input.loginUrl) {
    setCredential(SITE_LOGIN_URL_KEY(host), input.loginUrl);
  } else {
    deleteCredential(SITE_LOGIN_URL_KEY(host));
  }
  if (input.urls && Object.keys(input.urls).length > 0) {
    setCredential(SITE_URLS_KEY(host), JSON.stringify(input.urls));
  } else {
    deleteCredential(SITE_URLS_KEY(host));
  }
  if (input.usernameSelector || input.passwordSelector || input.submitSelector) {
    setCredential(SITE_SELECTORS_KEY(host), JSON.stringify({
      username: input.usernameSelector,
      password: input.passwordSelector,
      submit: input.submitSelector,
    }));
  } else {
    deleteCredential(SITE_SELECTORS_KEY(host));
  }
  if (input.notes) {
    setCredential(SITE_NOTES_KEY(host), input.notes);
  } else {
    deleteCredential(SITE_NOTES_KEY(host));
  }
  if (input.allowedUsers && input.allowedUsers.length > 0) {
    setCredential(SITE_ALLOWED_USERS_KEY(host), JSON.stringify(input.allowedUsers));
  } else {
    deleteCredential(SITE_ALLOWED_USERS_KEY(host));
  }
  log.info({ host }, "Site credential saved to store");
}

export function deleteSiteCredential(hostname: string): void {
  const host = normalizeHost(hostname);
  deleteCredential(SITE_USERNAME_KEY(host));
  deleteCredential(SITE_PASSWORD_KEY(host));
  deleteCredential(SITE_LOGIN_URL_KEY(host));
  deleteCredential(SITE_URLS_KEY(host));
  deleteCredential(SITE_SELECTORS_KEY(host));
  deleteCredential(SITE_NOTES_KEY(host));
  deleteCredential(SITE_ALLOWED_USERS_KEY(host));
  // The authenticator key goes with its login: left behind it is a secret no list shows, and a
  // login added again under the host later would silently take it over.
  deleteCredential(SITE_TOTP_KEY(host));
  log.info({ host }, "Site credential deleted from store");
}

export function getStoredSiteCredentialRecord(hostname: string): StoredSiteCredentialRecord | null {
  const host = normalizeHost(hostname);
  const storedHost = findStoredSiteHost(host);
  const lookupHost = storedHost ?? host;
  const username = getCredential(SITE_USERNAME_KEY(lookupHost));
  const password = getCredential(SITE_PASSWORD_KEY(lookupHost));
  if (!username || !password) return null;

  const selectors = parseJsonRecord(getCredential(SITE_SELECTORS_KEY(lookupHost)));
  const urls = parseJsonRecord(getCredential(SITE_URLS_KEY(lookupHost)));
  const allowedUsers = storedAllowedUsers(lookupHost);
  return {
    hostname: lookupHost,
    username,
    password,
    loginUrl: getCredential(SITE_LOGIN_URL_KEY(lookupHost)) ?? undefined,
    urls: Object.keys(urls).length > 0 ? urls : undefined,
    usernameSelector: selectors["username"],
    passwordSelector: selectors["password"],
    submitSelector: selectors["submit"],
    notes: getCredential(SITE_NOTES_KEY(lookupHost)) ?? undefined,
    allowedUsers,
  };
}

/** The users a stored login is restricted to; undefined when it is shared. */
function storedAllowedUsers(host: string): string[] | undefined {
  const raw = getCredential(SITE_ALLOWED_USERS_KEY(host));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    // Malformed is not "shared": an unreadable restriction keeps the login restricted to nobody.
    return Array.isArray(parsed) ? parsed.map((u) => String(u)) : [""];
  } catch {
    return [""];
  }
}

export interface SiteCredentialSummary {
  hostname: string;
  username: string;
  loginUrl?: string;
  urls?: Record<string, string>;
  notes?: string;
  /** How the agent finds the page's fields (stored logins; not secret). */
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  /** Who may use it; unset = shared. */
  allowedUsers?: string[];
  source: "config" | "store";
}

/** A stored login's field selectors, for the dashboard form that edits them. */
function selectorsOf(host: string): Pick<SiteCredentialSummary, "usernameSelector" | "passwordSelector" | "submitSelector"> {
  const selectors = parseJsonRecord(getCredential(SITE_SELECTORS_KEY(host)));
  return {
    ...(selectors["username"] ? { usernameSelector: selectors["username"] } : {}),
    ...(selectors["password"] ? { passwordSelector: selectors["password"] } : {}),
    ...(selectors["submit"] ? { submitSelector: selectors["submit"] } : {}),
  };
}

/**
 * The site credentials a caller may see: those it may use. Without `who` (single operator, a
 * script) every entry. A restricted login is nobody else's business, its host and username
 * included: listing them all told every signed-in user, viewers too, which sites another user
 * keeps a login for and under which name.
 */
export function listSiteCredentials(who?: Identity, options: { all?: boolean } = {}): SiteCredentialSummary[] {
  const visible = (allowedUsers: string[] | undefined) =>
    options.all === true || who === undefined || canAccessResource(who, { allowedUsers });
  const results: SiteCredentialSummary[] = [];
  const seen = new Set<string>();

  // From config file
  const config = getConfig();
  for (const [host, entry] of Object.entries(config.sites)) {
    seen.add(normalizeHost(host));
    const allowedUsers = (entry as { allowedUsers?: string[] }).allowedUsers;
    if (!visible(allowedUsers)) continue;
    results.push({
      hostname: normalizeHost(host), username: entry.username, loginUrl: entry.loginUrl, urls: entry.urls, notes: entry.notes,
      ...(allowedUsers && allowedUsers.length > 0 ? { allowedUsers } : {}),
      source: "config",
    });
  }

  // From encrypted store
  for (const key of listCredentialNames()) {
    if (!key.startsWith("site:") || !key.endsWith(":username")) continue;
    const host = key.slice("site:".length, -":username".length);
    if (seen.has(host)) continue;
    const allowedUsers = storedAllowedUsers(host);
    if (!visible(allowedUsers)) continue;
    const username = getCredential(SITE_USERNAME_KEY(host)) ?? "";
    const urls = parseJsonRecord(getCredential(SITE_URLS_KEY(host)));
    results.push({
      hostname: host,
      username,
      loginUrl: getCredential(SITE_LOGIN_URL_KEY(host)) ?? undefined,
      urls: Object.keys(urls).length > 0 ? urls : undefined,
      notes: getCredential(SITE_NOTES_KEY(host)) ?? undefined,
      ...selectorsOf(host),
      ...(allowedUsers && allowedUsers.length > 0 ? { allowedUsers } : {}),
      source: "store",
    });
  }

  return results;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** A host as logins are keyed under: lower case, without a leading "www." (a full URL gives its hostname). */
export function normalizeHost(raw: string): string {
  try {
    // Handle full URLs gracefully
    if (raw.includes("://")) return new URL(raw).hostname.toLowerCase();
  } catch { /* fall through */ }
  return raw.toLowerCase().replace(/^www\./, "");
}

function findConfiguredSite(
  hostname: string,
  sites: Record<string, ReturnType<typeof getConfig>["sites"][string]>
): [string, ReturnType<typeof getConfig>["sites"][string]] | null {
  const host = normalizeHost(hostname);
  const exact = sites[host] ?? sites[hostname];
  if (exact) return [normalizeHost(host), exact];

  const alias = findHostAlias(host, Object.keys(sites));
  if (!alias) return null;

  return [alias, sites[alias]!];
}

function findStoredSiteHost(hostname: string): string | null {
  const usernameHosts = listCredentialNames()
    .filter((key) => key.startsWith("site:") && key.endsWith(":username"))
    .map((key) => key.slice("site:".length, -":username".length));

  return findHostAlias(hostname, usernameHosts);
}

function findHostAlias(hostname: string, candidates: string[]): string | null {
  const host = normalizeHost(hostname);
  if (candidates.includes(host)) return host;

  // Handle stored keys that still carry a www. prefix (saved by older code).
  const wwwMatch = candidates.find(c => normalizeHost(c) === host);
  if (wwwMatch) return wwwMatch;

  // Allow short aliases like "app" to match configured hosts such as "app.internal".
  if (!host.includes(".")) {
    const prefixMatches = candidates
      .map((candidate) => normalizeHost(candidate))
      .filter((candidate) => candidate.startsWith(`${host}.`))
      .sort((left, right) => left.length - right.length);
    if (prefixMatches.length === 1) return prefixMatches[0]!;
  }

  const hostWithoutTld = stripTopLevelDomain(host);
  if (hostWithoutTld) {
    const tldMatches = candidates
      .map((candidate) => ({ raw: candidate, normalized: normalizeHost(candidate) }))
      .filter(({ normalized }) => stripTopLevelDomain(normalized) === hostWithoutTld);

    const uniqueMatches = [...new Map(tldMatches.map(({ normalized, raw }) => [normalized, raw])).values()]
      .sort((left, right) => normalizeHost(left).length - normalizeHost(right).length);

    if (uniqueMatches.length === 1) return uniqueMatches[0]!;
  }

  return null;
}

function stripTopLevelDomain(hostname: string): string | null {
  const labels = normalizeHost(hostname).split(".").filter(Boolean);
  if (labels.length < 2) return null;
  return labels.slice(0, -1).join(".");
}

function resolveStoredCredentialRef(
  value: string,
  host: string,
  field: "username" | "password",
): string | undefined {
  if (value.startsWith("$")) {
    const envKey = value.slice(1);
    const envValue = process.env[envKey];
    if (!envValue) {
      log.warn({ host, field, envKey }, "Env var for stored site credential is not set");
    }
    return envValue;
  }

  if (value.startsWith("secret:")) {
    const key = value.slice("secret:".length);
    const secretValue = getCredential(key);
    if (!secretValue) {
      log.warn({ host, field, key }, "Named secret for stored site credential not found in credential store");
    }
    return secretValue;
  }

  return value;
}

function resolvePasswordRef(ref: string, host: string): string | undefined {
  // $ENV_VAR
  if (ref.startsWith("$")) {
    const envKey = ref.slice(1);
    const val = process.env[envKey];
    if (!val) log.warn({ host, envKey }, "Env var for site password is not set");
    return val;
  }
  // secret:key
  if (ref.startsWith("secret:")) {
    const key = ref.slice("secret:".length);
    const val = getCredential(key);
    if (!val) log.warn({ host, key }, "Named secret for site password not found in credential store");
    return val;
  }
  // Literal (dev use only)
  if (process.env["NODE_ENV"] !== "production") return ref;
  log.warn({ host }, "Plain-text password in config is not allowed in production — use $ENV or secret: prefix");
  return ref; // still return it, but warn loudly
}

function parseJsonRecord(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(parsed)
        .filter(([, value]) => typeof value === "string" && value.length > 0)
        .map(([key, value]) => [key, value as string])
    );
  } catch (err) {
    log.warn({ err }, "Invalid JSON stored for site credential metadata");
    return {};
  }
}
