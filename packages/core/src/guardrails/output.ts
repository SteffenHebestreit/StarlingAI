/**
 * Output Guardian — Layer 3 of the guardrails system.
 * Scans LLM output for accidentally leaked secrets before sending to user.
 */
import { getGuardrails } from "./store.js";
import { credentialStoreRevision, getCredential, listCredentialNames } from "../credentials/store.js";
import { getConfig } from "../config/loader.js";
import { isCredentialConfigPath, isCredentialFieldName, isSecretReference } from "../config/credential-fields.js";
import { getExtensionGuardrailHooks, type OutputCheckContext, type OutputSurface } from "../extension/index.js";

export interface OutputScanResult {
  safe: boolean;
  redacted?: string;
  detectedTypes?: string[];
}

interface SecretPattern {
  name: string;
  pattern: RegExp;
  redact: boolean; // true = replace with [REDACTED], false = block
}

const SECRET_PATTERNS: SecretPattern[] = [
  // API Keys
  { name: "openai_key", pattern: /sk-[A-Za-z0-9]{20,}/g, redact: true },
  { name: "anthropic_key", pattern: /sk-ant-[A-Za-z0-9-_]{20,}/g, redact: true },
  { name: "github_token", pattern: /ghp_[A-Za-z0-9]{36}/g, redact: true },
  { name: "github_app_token", pattern: /ghs_[A-Za-z0-9]{36}/g, redact: true },
  { name: "aws_key", pattern: /AKIA[A-Z0-9]{16}/g, redact: true },
  { name: "google_api", pattern: /AIza[0-9A-Za-z-_]{35}/g, redact: true },
  { name: "telegram_token", pattern: /\d{8,12}:[A-Za-z0-9_-]{35}/g, redact: true },
  { name: "jwt_token", pattern: /eyJ[A-Za-z0-9-_]+\.eyJ[A-Za-z0-9-_]+\.[A-Za-z0-9-_.+/]*/g, redact: true },
  // Passwords in common formats
  { name: "password_kv", pattern: /(password|passwd|pwd|secret|api[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]{8,}["']?/gi, redact: true },
  // Private keys
  { name: "pem_private", pattern: /-----BEGIN (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]+?-----END (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g, redact: true },
  // Connection strings
  // Within one word: over line ends, a log full of redis://host:port held the gateway up for minutes.
  { name: "connection_string", pattern: /(postgres|postgresql|mysql|mariadb|mongodb|rediss?)(?:\+[\w-]+)?:\/\/[^:\s"'<>]*:[^@\s"'<>]+@[^\s"']+/gi, redact: true },
  // Generic high-entropy strings (likely tokens)
  { name: "high_entropy_token", pattern: /\b[A-Za-z0-9+/]{40,}={0,2}\b/g, redact: false }, // Don't auto-redact — too many false positives
];

// ── Known-value redaction ──────────────────────────────────────────────────
// The shape patterns above catch secrets by FORMAT, but many of our own secrets
// have no recognizable format — the JWT signing secret, SAI_MASTER_KEY, an SSH/RDP
// password, a provider key that isn't sk-*, an engram/searxng token. If an agent
// (sandboxed or in-process) ever obtains one — by reading a mounted .env, hitting
// an env-echoing endpoint, or a tool that surfaces config — it must never survive
// into history, the user reply, or logs. So we ALSO redact the literal VALUES of
// the process's own secret env vars. Exact-match against real secret values has
// effectively zero false-positive risk, so this runs unconditionally (even when
// the format scan is config-disabled): leaking our own credentials is never OK.

// Env-var NAMES whose value is a secret worth redacting, and in the config the names of an MCP
// server's variables and of headers (Authorization, X-Api-Key, Cookie). Value must also clear a
// minimum length so short/non-secret config (ports, "true", model ids) is untouched. An author is
// nobody's secret: GIT_AUTHOR_NAME is how a git server is told who commits. Nor is a tokenizer.
const SECRET_ENV_NAME_RE = /(SECRET|TOKEN(?!I[SZ])|PASSWORD|PASSWD|PASSPHRASE|PRIVATE[_-]?KEY|API[_-]?KEY|APIKEY|ACCESS[_-]?KEY|[_-]KEY$|CREDENTIAL|AUTH(?!ORS?(?:[_-]|$))|^COOKIE$)/i;
const MIN_SECRET_VALUE_LEN = 8;
/**
 * Names that LOOK secret to SECRET_ENV_NAME_RE but hold an IDENTIFIER, not a
 * credential — an access-key ID, client ID, key id, tenant id. These are public by
 * design (the paired *secret* is the secret), and they are frequently short,
 * human-chosen words.
 *
 * Treating one as a secret VALUE is actively harmful, because redaction is a blind
 * substring replace over every agent response. Observed here: SAI_S3_ACCESS_KEY_ID
 * is "starlingai", so the guardrail rewrote every occurrence of the product's own
 * name to [REDACTED:secret] — corrupting ordinary prose, file paths under
 * .starlingai/, and any explanation the swarm wrote about itself. It surfaced as an
 * eval fixture failing on `echo hello_starlingai` -> `hello_[REDACTED:secret]`.
 */
const IDENTIFIER_ENV_NAME_RE = /(^|_)(ACCESS_KEY_ID|KEY_ID|CLIENT_ID|TENANT_ID|APP_ID|USER_ID|ACCOUNT_ID)$/i;
/**
 * The last word of a name that speaks of a login and holds a setting of it: where it is
 * (OAUTH_ISSUER_URL), how it works (AUTH_METHOD, X-Token-Type). Taken for secrets, the first cut the
 * address out of the link a person signs in with, and AUTH_METHOD=password cut the word "password" out
 * of every answer.
 */
const SETTING_WORDS = "URL|URI|BASEURL|ENDPOINT|ISSUER|AUTHORITY|AUDIENCE|PROVIDER|AUTHENTICATOR|CALLBACK|REDIRECT|METHOD|MODE|TYPE|SCHEME|FLOW|"
  + "STRATEGY|POLICY|FORMAT|ALGORITHM|ALG|VERSION|SCOPE|NAME|ID|HEADER|PREFIX|PATH|FILE|DIR|TTL|TIMEOUT|EXPIRY|EXPIRATION|ENABLED|REQUIRED|LOGLEVEL";
/** Whose login it is, or of what (X-Auth-User, AUTH0_DOMAIN): a setting too, unless it is a password. E2E_PASSWORD_USER holds that of the user. */
const OWNER_WORDS = "USER|USERNAME|EMAIL|ROLE|GROUP|SERVER|HOST|HOSTNAME|PORT|DOMAIN|REALM|TENANT|REGION|RESOURCE|BACKEND";
const SETTING_NAME_RE = new RegExp(`^(?!.*SECRET)(?:(?:.*[_-])?(?:${SETTING_WORDS})|(?!.*PASS(?:W|PHRASE)).*[_-](?:${OWNER_WORDS}))S?$`, "i");
/** What a header says before its secret: "Bearer <token>". */
const AUTH_SCHEME = /^\s*(?:Bearer|Basic|Token)\s+/i;
/** An address that lets its reader in: a user's name and password before the host, or a query or a fragment, which may hold a key. */
const ADDRESS_WITH_LOGIN_RE = /:\S*[^\s/]@|^[a-z][a-z0-9+.-]*:\/\/(?:[^?#]*\?|\S*#\S*=)/i;
/**
 * A key by its looks, 20 characters or more: hex, or capitals, small letters and digits mixed, or a
 * JWT. GITHUB_TOKEN_USER may hold the token of a user as well as the user's name.
 */
const LOOKS_LIKE_KEY_RE = /^(?:[0-9a-f]{20,}|[0-9A-F]{20,}|(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[\w+/=~.-]{20,}|eyJ[\w-]+\.[\w.-]+)$/;
/** Where a file with credentials lies (GOOGLE_APPLICATION_CREDENTIALS=/etc/cloud.json): no secret itself. */
const CREDENTIALS_NAME_RE = /credentials$/i;
const FILE_PATH_RE = /^(?:~?\.{0,2}\/|[a-z]:[\\/])\S*\.[a-z0-9]{2,8}$/i;
// Values that match a secret-looking env name but are obviously not secrets, and the placeholders the
// shipped configuration holds where a credential goes, which anybody can read there: the key LM Studio
// ignores, and the password of the desktop that listens on localhost only. Taken as a secret, the last
// one would be cut out of the product's own name in every answer.
const NON_SECRET_VALUES = new Set(["true", "false", "none", "null", "undefined", "changeme", "disabled", "enabled", "default", "lm-studio", "starling"]);

/** Whether an environment variable or a header holds a secret, by its name. */
function namesSecret(name: string, value: string): boolean {
  if (!SECRET_ENV_NAME_RE.test(name) || IDENTIFIER_ENV_NAME_RE.test(name)) return false; // an identifier is no credential
  return !SETTING_NAME_RE.test(name) || letsIn(name, value.trim());
}

/** Whether a value lets its holder in, although its name ends like a setting's. */
function letsIn(name: string, value: string): boolean {
  if (ADDRESS_WITH_LOGIN_RE.test(value) || LOOKS_LIKE_KEY_RE.test(value) || /^[{[]/.test(value)) return true;
  // API_KEY_HEADER=X-Api-Key is the name of a header, AUTH_HEADER="Bearer <token>" is one, the way mcp-remote is told.
  if (/HEADERS?$/i.test(name)) return !/^[a-z]+(?:[-_][a-z]+)*$/i.test(value);
  // BASIC_AUTH_USERS=casey:password
  if (/USER(?:NAME)?S?$/i.test(name)) return value.includes(":");
  // A token behind its scheme; AUTH_FLOW="Token exchange" is words.
  const token = value.replace(AUTH_SCHEME, "");
  return token !== value && !/^[A-Z]?[a-z ]+$/.test(token);
}

function namesCredentialsFile(name: string, value: string): boolean {
  return CREDENTIALS_NAME_RE.test(name) && FILE_PATH_RE.test(value.trim());
}

let _secretValuesCache: string[] | null = null;

/** Collect the literal secret values from process.env, longest-first so a
 *  substring secret never partially masks a longer one. Memoized — env is fixed
 *  for the process lifetime; call refreshSecretValueCache() if that changes. */
function collectSecretValues(): string[] {
  if (_secretValuesCache) return _secretValuesCache;
  const values = new Set<string>();
  for (const [name, value] of Object.entries(process.env)) {
    if (!value) continue;
    const v = value.trim().replace(AUTH_SCHEME, "");
    if (v.length < MIN_SECRET_VALUE_LEN) continue;
    if (NON_SECRET_VALUES.has(v.toLowerCase())) continue;
    if (namesSecret(name, value) && !namesCredentialsFile(name, v)) values.add(v);
  }
  _secretValuesCache = [...values].sort((a, b) => b.length - a.length);
  return _secretValuesCache;
}

/** Reset the memoized secret-value list (e.g. after a credential rotation). */
export function refreshSecretValueCache(): void {
  _secretValuesCache = null;
  _knownSecrets = undefined;
}

/**
 * Credential-store entries that hold no secret: what a login is called and how its page is
 * filled, not its password, and what a scene made in the dashboard is called and does, not its
 * webhook key. Everything else in the store is a secret (passwords, channel tokens, OAuth token
 * sets, `secret:` values).
 */
const NON_SECRET_STORE_ENTRY = /:(?:username|loginUrl|urls|selectors|notes|allowedUsers)$|^scene:[^:]+:(?:description|task)$/;
/** Inside a JSON value kept in the store (a token set, a channel's settings): the fields that are secrets, beside the config's credential names. */
const SECRET_JSON_FIELD = /token|secret|password|passwd|passphrase|api_?key|private/i;

/** The secret strings in one stored or configured value: the value itself, or a JSON value's secret fields. */
function addSecretStrings(value: unknown, into: Set<string>, field?: string): void {
  if (typeof value === "string") {
    const text = value.trim();
    if (text.length < MIN_SECRET_VALUE_LEN || NON_SECRET_VALUES.has(text.toLowerCase()) || isSecretReference(text)) return;
    if (field === undefined && (text.startsWith("{") || text.startsWith("["))) {
      try {
        addSecretStrings(JSON.parse(text), into, "");
        return;
      } catch { /* not JSON: the string is the secret */ }
    }
    if (field === undefined || SECRET_JSON_FIELD.test(field) || isCredentialFieldName(field)) into.add(text);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) addSecretStrings(entry, into, field ?? "");
  } else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) addSecretStrings(entry, into, key);
  }
}

/**
 * The config holds keys in plain text, typed into the dashboard or written in a shard. Its credential
 * fields count (config/credential-fields.ts). Of a header map and an MCP server's environment only what
 * is named like a secret does: the rest are settings (Accept: application/json, NODE_ENV=production),
 * and a value taken here is cut out of every answer that holds it.
 */
function addConfigSecrets(value: unknown, into: Set<string>, path: readonly string[] = []): void {
  if (path.length > 12 || !value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value)) {
    const at = [...path, key];
    if (typeof entry !== "string") {
      addConfigSecrets(entry, into, at);
    } else if (namesCredentialsFile(key, entry)) {
      continue;
    } else if (isCredentialFieldName(key) || (namesSecret(key, entry) && isCredentialConfigPath(at))) {
      addSecretStrings(entry.replace(AUTH_SCHEME, ""), into);
    }
  }
}

let _knownSecrets: { revision: number; config: unknown; values: string[] } | undefined;

/**
 * Every secret value this process knows, longest first: the environment's, the credential
 * store's and the config's. Only the environment's used to count, so a site password from the
 * store, a channel token or a key typed into the dashboard reached the model and the audit log
 * whenever a page or a tool echoed it (a login page that repeats the account's password, a tool
 * error that quotes its request), unless its shape happened to match a pattern.
 */
function knownSecretValues(): string[] {
  const revision = credentialStoreRevision();
  let config: unknown;
  try { config = getConfig(); } catch { config = undefined; }
  if (_knownSecrets && _knownSecrets.revision === revision && _knownSecrets.config === config) return _knownSecrets.values;
  const values = new Set(collectSecretValues());
  try {
    for (const name of listCredentialNames()) {
      if (!NON_SECRET_STORE_ENTRY.test(name)) addSecretStrings(getCredential(name), values);
    }
  } catch { /* an unreadable store holds nothing to redact */ }
  addConfigSecrets(config, values);
  _knownSecrets = { revision, config, values: [...values].sort((a, b) => b.length - a.length) };
  return _knownSecrets.values;
}

/**
 * `options.surface`: where the text goes, for the extensions' hooks (ExtensionGuardrailHooks.checkOutput): the
 * model's answer to the person (`response`, the default), a tool's result on its way into a model's context
 * (`tool_output`), or a value of an audit row (`audit`). The built-in stages are the same on every surface.
 */
export function scanOutput(output: string, options: { surface?: OutputSurface } = {}): OutputScanResult {
  if (!output) return { safe: true };
  const context: OutputCheckContext = { surface: options.surface ?? "response" };

  let result = output;
  const detected: string[] = [];

  if (getGuardrails().outputSecretScan) {
    for (const { name, pattern, redact } of SECRET_PATTERNS) {
      if (name === "high_entropy_token") continue; // Too many false positives on base64 data

      const matches = output.match(pattern);
      if (matches && matches.length > 0) {
        detected.push(name);
        if (redact) {
          result = result.replace(pattern, `[REDACTED:${name}]`);
        }
      }
    }
  }

  // Known-value redaction — ALWAYS on (leaking our own secrets is never allowed).
  for (const secret of knownSecretValues()) {
    if (result.includes(secret)) {
      detected.push("env_secret_value");
      result = result.split(secret).join("[REDACTED:secret]");
    }
  }

  // Extension-contributed output guardrails (e.g. a medical fork's PII
  // pseudonymizer) run after the built-in secret scan, each seeing the
  // previous stage's text. They can rewrite via `redacted` and block via
  // `allowed: false`; hook errors fail open. They run even when the built-in
  // secret scan is config-disabled — an extension's compliance redaction must
  // not silently vanish with an unrelated toggle.
  for (const { extension, hooks } of getExtensionGuardrailHooks()) {
    if (!hooks.checkOutput) continue;
    try {
      const hookResult = hooks.checkOutput(result, context);
      if (typeof hookResult.redacted === "string") {
        if (hookResult.redacted !== result) detected.push(`ext:${extension}`);
        result = hookResult.redacted;
      } else if (!hookResult.allowed) {
        detected.push(`ext:${extension}`);
        result = `[BLOCKED by ${extension} guardrail${hookResult.reason ? `: ${hookResult.reason}` : ""}]`;
      }
    } catch {
      // fail open
    }
  }

  if (detected.length > 0) {
    return {
      safe: false, // raw output is NOT safe — caller must use `redacted`
      redacted: result,
      detectedTypes: detected,
    };
  }

  return { safe: true };
}
