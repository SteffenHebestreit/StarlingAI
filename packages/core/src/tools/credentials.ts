/**
 * Credential tools — site lookup and secure form-filling.
 *
 * get_site_credentials  — returns metadata (login URL, selectors, notes) but
 *                         NEVER exposes the actual username or password to the
 *                         LLM.  Tells the LLM to use site_fill_credentials.
 *
 * site_fill_credentials — securely fills browser login forms via Playwright
 *                         MCP.  The LLM provides element refs from a
 *                         browser_snapshot; this tool fills username + password
 *                         from the credential store without the LLM ever seeing
 *                         the values.  With kind "otp" it types the login's
 *                         current authenticator code instead, computed here
 *                         from the stored key (credentials/site-totp.ts).
 */
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import {
  clearUnknownOutcome,
  noteUnknownOutcome,
  registerTool,
  resourceGuardIdentity,
  unknownOutcomeRecordedAt,
  type ToolContext,
  type ToolResult,
} from "./registry.js";
import { lookupSiteCredential, siteCredentialMissMessage, type ResolvedSiteCredential } from "../credentials/sites.js";
import { currentTotpCode, hasSiteTotp } from "../credentials/site-totp.js";
import { owningChatSessionId } from "../agent/session-ids.js";
import { callPlaywrightTool } from "./multimodal.js";
import { childLogger } from "../logger.js";
import { logAudit } from "../audit/logger.js";

const log = childLogger("tool:credentials");

/** Playwright's answer for a ref the page does not have: nothing was clicked. */
// "Ref e12 not found in the current page snapshot", '"#submit" does not match any elements' (@playwright/mcp).
const UNRESOLVED_REF_RE = /\bref\b[^\n]{0,80}\bnot found\b|not found in the (?:current )?(?:page )?snapshot|does not match any elements/i;

function refNeverResolved(error: unknown): boolean {
  return UNRESOLVED_REF_RE.test(error instanceof Error ? error.message : String(error));
}

// ── The page a credential may be typed into ───────────────────────────────────
// The fill typed the stored username and password into whatever page the browser was on, and a
// redirect, a page's own script or a look-alike link can put a foreign site there. Accepting any
// subdomain of the credential's site, as it then did, still handed example.com's password to
// login.example.com or to a subdomain a platform gives its users. A login is now entered only on
// a host it names exactly: its own; the www. pair of its own when that is a registrable domain;
// and the hosts of the URLs recorded with it. Over https, unless a recorded URL reaches that very
// host over http or the host is this machine.

/** A host as URL parsing writes it (lower case, IDN as punycode, IPv6 without brackets), without a trailing dot. */
function siteHost(host: string): string {
  const trimmed = host.trim();
  let parsed: string;
  try {
    parsed = new URL(`http://${isIP(trimmed) === 6 ? `[${trimmed}]` : trimmed}`).hostname;
  } catch {
    parsed = trimmed.toLowerCase();
  }
  return parsed.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
}

/** Second-level labels under which a country's registry hands out names (example.co.uk, example.com.au). */
const COUNTRY_SECOND_LEVEL = new Set(["ac", "co", "com", "edu", "go", "gob", "gov", "ltd", "mil", "ne", "net", "nic", "or", "org", "plc", "sch"]);

/**
 * Is `host` a name someone registers, whose www. host its owner runs too? Two labels
 * (example.com), or three under a country's second level (example.co.uk). Without the public
 * suffix list a few registrable names are missed (one under a platform's own suffix), which only
 * costs them the www. pair; what is never paired is a subdomain such as app.example.com, whose
 * www. host can be a name the platform behind it gave a user.
 */
function isRegistrableDomain(host: string): boolean {
  if (isIP(host) !== 0) return false;
  const labels = host.split(".");
  if (labels.some((label) => label === "") || labels[labels.length - 1] === "localhost") return false;
  if (labels.length === 2) return true;
  return labels.length === 3 && labels[2]!.length === 2 && COUNTRY_SECOND_LEVEL.has(labels[1]!);
}

/** This machine: a credential for a local service may go to it over plain http, as nothing leaves it. */
function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isIP(host) === 4) return host.startsWith("127.");
  return host === "::1";
}

/**
 * The hosts a credential is entered on: its own, the www. pair of its own (registrable domains
 * only), and the host of every URL recorded on it, the login URL and the named URLs. The operator
 * records those (no model-facing tool writes credentials), and a login page on another domain, a
 * single sign-on provider's, is one of them. `http` marks a host one of those URLs reaches over
 * plain http.
 */
function credentialSites(cred: Pick<ResolvedSiteCredential, "hostname" | "loginUrl" | "urls">): Array<{ host: string; http: boolean }> {
  const sites: Array<{ host: string; http: boolean }> = [];
  const add = (host: string, http: boolean) => {
    const known = sites.find((site) => site.host === host);
    if (known) known.http ||= http;
    else sites.push({ host, http });
  };
  const own = siteHost(cred.hostname);
  add(own, false);
  const root = own.replace(/^www\./, "");
  if (isRegistrableDomain(root)) {
    add(root, false);
    add(`www.${root}`, false);
  }
  for (const recorded of [cred.loginUrl, ...Object.values(cred.urls ?? {})]) {
    let url: URL;
    try {
      url = new URL(recorded ?? "");
    } catch {
      continue;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    add(siteHost(url.hostname), url.protocol === "http:");
  }
  return sites;
}

/** "a", "a or b", "a, b or c". */
function orList(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/**
 * Why the credential may not be typed into the page at `pageUrl`, or null when it may. The page's
 * host must equal one of the credential's hosts, so evil-example.com, example.com.attacker.test
 * and login.example.com are other sites, and a look-alike in another script is compared as the
 * punycode URL parsing makes. Over plain http it must be a host a recorded http URL reaches, or
 * this machine.
 */
export function credentialPageRefusal(cred: Pick<ResolvedSiteCredential, "hostname" | "loginUrl" | "urls">, pageUrl: string | undefined): string | null {
  const sites = credentialSites(cred);
  const site = sites[0]!.host;
  let page: URL | undefined;
  try {
    page = pageUrl ? new URL(pageUrl) : undefined;
  } catch {
    page = undefined;
  }
  if (!page || (page.protocol !== "https:" && page.protocol !== "http:")) {
    return `Refusing to fill the credential for ${site}: the browser's current page could not be read, so its host is unknown. Take a browser_snapshot and try again. Nothing was typed.`;
  }
  const pageHost = siteHost(page.hostname);
  const match = sites.find(({ host }) => host === pageHost);
  if (!match) {
    return `Refusing to fill the credential for ${site}: the browser is on ${pageHost}, which is not ${orList(sites.map(({ host }) => host))}. If it is the site's own sign-in page, the user can add its URL to the saved login. Nothing was typed.`;
  }
  if (page.protocol === "http:" && !match.http && !isLoopbackHost(pageHost)) {
    return `Refusing to fill the credential for ${site} into a plain http page on ${pageHost}: a login goes over http only to a host it records an http URL for, or to this machine. Nothing was typed.`;
  }
  return null;
}

// ── Login-form auto-location ──────────────────────────────────────────────────
// LLM-supplied element refs go stale or are guessed wrong (especially by smaller
// models), which made site_fill_credentials fail with "fields failed to fill" on
// real login pages. We parse a fresh browser_snapshot to locate the username,
// password, and submit elements ourselves, and use the LLM-supplied refs only as
// a hint/fallback.

interface SnapshotElement { role: string; name: string; ref: string; isPassword: boolean; line: number; }

const INPUT_ROLES = new Set(["textbox", "searchbox", "combobox", "textfield", "input"]);
const BUTTON_ROLES = new Set(["button", "link"]);
const USERNAME_NAME_RE = /e-?mail|user|benutzer|login|anmeldename|username|konto|account/i;
const PASSWORD_NAME_RE = /pass(word|wort)/i;
const SUBMIT_NAME_RE = /sign\s*in|log\s*in|login|anmelden|einloggen|weiter|continue|submit|absenden|next/i;
const OTP_NAME_RE = /code|otp|one[-\s]?time|einmal|verif|authenticat|2fa|mfa|two[-\s]?(?:factor|step)|token/i;
const OTP_SUBMIT_NAME_RE = new RegExp(`${SUBMIT_NAME_RE.source}|verif|confirm|bestätig`, "i");

/** Parse a Playwright accessibility snapshot into {role, name, ref} elements. */
export function parseSnapshotElements(snapshot: string): SnapshotElement[] {
  const elements: SnapshotElement[] = [];
  snapshot.split("\n").forEach((raw, idx) => {
    const refMatch = raw.match(/\[ref=([A-Za-z0-9_]+)\]/);
    if (!refMatch) return;
    const role = (raw.match(/^\s*-\s*([A-Za-z]+)/)?.[1] ?? "").toLowerCase();
    const name = raw.match(/"([^"]*)"/)?.[1] ?? "";
    const isPassword = PASSWORD_NAME_RE.test(name) || /\btype\s*=\s*["']?password\b/i.test(raw);
    elements.push({ role, name, ref: refMatch[1]!, isPassword, line: idx });
  });
  return elements;
}

/** Heuristically pick the username, password, and submit refs from snapshot elements. */
export function pickLoginRefs(elements: SnapshotElement[]): { usernameRef?: string; passwordRef?: string; submitRef?: string } {
  const inputs = elements.filter((el) => INPUT_ROLES.has(el.role));
  const password = inputs.find((el) => el.isPassword) ?? inputs.find((el) => PASSWORD_NAME_RE.test(el.name));

  let username = inputs.find((el) => !el.isPassword && USERNAME_NAME_RE.test(el.name));
  if (!username && password) {
    // The visible input directly before the password field is almost always the username.
    const before = inputs.filter((el) => el.line < password.line && !el.isPassword);
    username = before[before.length - 1];
  }
  if (!username) username = inputs.find((el) => !el.isPassword);

  const submit = elements.find((el) => BUTTON_ROLES.has(el.role) && SUBMIT_NAME_RE.test(el.name));
  return { usernameRef: username?.ref, passwordRef: password?.ref, submitRef: submit?.ref };
}

/**
 * Pick the code input and its submit button on a two-step prompt: the input named like a code,
 * else the page's only input (a code prompt rarely shows more). A button is preferred over a link
 * for submitting, as the links beside a code field mostly offer another way to get one.
 */
export function pickOtpRefs(elements: SnapshotElement[]): { codeRef?: string; submitRef?: string } {
  const inputs = elements.filter((el) => INPUT_ROLES.has(el.role));
  const code = inputs.find((el) => OTP_NAME_RE.test(el.name)) ?? (inputs.length === 1 ? inputs[0] : undefined);
  const submit = elements.find((el) => el.role === "button" && OTP_SUBMIT_NAME_RE.test(el.name))
    ?? elements.find((el) => el.role === "link" && OTP_SUBMIT_NAME_RE.test(el.name));
  return { codeRef: code?.ref, submitRef: submit?.ref };
}

// ── A sign-in whose outcome is unknown ────────────────────────────────────────
// When the fields were typed but the submit click failed or timed out, the sign-in may have gone
// through: a click that times out waiting for the page has often sent the form already. Filling
// and submitting again on the same page, as an agent does after a failed call, can sign in twice,
// count as another failed attempt toward a lockout, or spend a one-time code the site already
// took. Such a sign-in is marked in the registry's unknown-outcome ledger (tools/registry.ts) under
// the chat it belongs to, the site, the kind of fill and the page it acted on, and the same fill
// on the same, unchanged page is refused for a short while. The registry's own check keys a call
// by its arguments, which stay the same when the page has moved on, so the page is part of this
// key instead: once the page shows something else (the next step, an error) the agent has
// something new to act on and may fill again.

const FILL_TOOL = "site_fill_credentials";
const UNCERTAIN_SIGN_IN_WINDOW_MS = 2 * 60_000;

const PAGE_URL_LINE = /^[ \t]*-[ \t]+Page URL:[ \t]*(\S+)/m;
/** Element refs, the focused element and pointer hints: what changes between two looks at one page. */
const VOLATILE_SNAPSHOT_MARKS = /\s*\[(?:ref|cursor)=[^\]\n]*\]|\s*\[active\]/g;
/** An input's line up to its value: `- textbox "E-Mail": typed text` keeps `- textbox "E-Mail"`. */
const INPUT_VALUE = new RegExp(`^(\\s*-\\s*(?:${[...INPUT_ROLES].join("|")})\\b(?:\\s+"(?:[^"\\\\]|\\\\.)*")?(?:\\s*\\[[^\\]\\n]*\\])*)\\s*:.*$`, "i");

/**
 * The page a fill acts on, told apart from another page or a later state of the same one: its URL
 * and its content, without what typing and focus change on the form itself (a field's value, the
 * focused element) or what a new snapshot renumbers (element refs). The form a fill left behind
 * is still the page it was typed into.
 */
function signInPageState(snapshot: string): string {
  const url = PAGE_URL_LINE.exec(snapshot)?.[1] ?? "";
  const body = /```[^\n]*\n([\s\S]*?)```/.exec(snapshot)?.[1] ?? snapshot;
  const content = body.split("\n")
    .map((line) => line.replace(VOLATILE_SNAPSHOT_MARKS, "").replace(INPUT_VALUE, "$1").trimEnd())
    .filter(Boolean)
    .join("\n");
  return createHash("sha256").update(`${url}\n${content}`).digest("hex").slice(0, 16);
}

// ── get_site_credentials (redacted — never leaks secrets) ─────────────────────

registerTool({
  name: "get_site_credentials",
  description: [
    "Check whether stored login credentials exist for a website and retrieve non-secret metadata (login URL, CSS selectors, notes).",
    "Actual username and password are NEVER returned — use site_fill_credentials to fill login forms securely.",
    "When saved loginUrl or named URLs are present, use those saved URLs before guessing a path or opening the homepage.",
    "The hostname is matched against configured sites (e.g. 'github.com', 'jira.company.com').",
  ].join(" "),
  embeddingDescription: "Look up, retrieve stored site credentials, login URL, saved bookmarks for a website. Zugangsdaten suchen, gespeicherte Logins prüfen, hinterlegte URLs abrufen.",
  parameters: {
    type: "object",
    properties: {
      hostname: {
        type: "string",
        description: "The site hostname, e.g. 'github.com' or a full URL — the hostname is extracted automatically",
      },
    },
    required: ["hostname"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const hostname = String(args["hostname"] ?? "").trim();
    if (!hostname) {
      return { success: false, output: "", error: "hostname is required" };
    }

    const lookup = lookupSiteCredential(hostname, ctx.sessionId, resourceGuardIdentity(ctx));
    if (lookup.status !== "resolved") {
      return {
        success: false,
        output: "",
        error: siteCredentialMissMessage(lookup, hostname),
        metadata: { credentialLookupStatus: lookup.status },
      };
    }
    const cred = lookup.credential;
    const hasTotp = hasSiteTotp(cred.hostname);

    // SECURITY: Never expose username or password to the LLM
    const lines = [
      `**Site:** ${cred.hostname}`,
      `**Credentials:** ✓ configured (use **site_fill_credentials** to fill login forms)`,
    ];
    if (cred.loginUrl)          lines.push(`**Login URL:** ${cred.loginUrl}`);
    if (cred.urls && Object.keys(cred.urls).length) {
      lines.push(`**Named URLs:**`);
      for (const [label, url] of Object.entries(cred.urls)) {
        lines.push(`  - ${label}: ${url}`);
      }
    }
    if (cred.usernameSelector)  lines.push(`**Username selector:** \`${cred.usernameSelector}\``);
    if (cred.passwordSelector)  lines.push(`**Password selector:** \`${cred.passwordSelector}\``);
    if (cred.submitSelector)    lines.push(`**Submit selector:** \`${cred.submitSelector}\``);
    if (cred.notes)             lines.push(`**Notes:** ${cred.notes}`);
    if (hasTotp)                lines.push(`**Authenticator code:** ✓ stored (on the site's code prompt, use **site_fill_credentials** with kind "otp")`);
    lines.push("");
    lines.push("If the saved login URL or a named URL matches the task, navigate to that saved URL immediately instead of the homepage or a guessed path.");
    lines.push("To log in: navigate to the login URL, take a browser_snapshot, then call site_fill_credentials with the element refs for the username, password, and submit fields.");

    return {
      success: true,
      output: lines.join("\n"),
      metadata: {
        hostname: cred.hostname,
        source: cred.source,
        hasLoginUrl: !!cred.loginUrl,
        namedUrls: Object.keys(cred.urls ?? {}),
        hasSelectors: !!(cred.usernameSelector || cred.passwordSelector),
        hasTotp,
      },
    };
  },
});

// ── site_fill_credentials (secure form fill via Playwright) ───────────────────

/** A field the fill types into: the ref to try first, the auto-located one to fall back to, and what goes in. */
interface FillField { label: string; ref: string; fallbackRef?: string; text: string }

/**
 * A failed Playwright call's error as the agent may see it: its result, without what was typed.
 * Playwright MCP answers with the code it ran (`fill('<the text>')`) and the page as it then was
 * (a filled field shows its value), and a failed call's whole answer becomes the error, so the
 * sections after the result are dropped and every typed value is masked in what remains.
 */
function playwrightFailure(err: unknown, typedTexts: readonly string[]): string {
  const kept: string[] = [];
  for (const line of (err instanceof Error ? err.message : String(err)).split("\n")) {
    if (/^#{1,4}\s/.test(line) && !/^#{1,4}\s*(?:Result|Error)\b/i.test(line)) break;
    kept.push(line);
  }
  let message = kept.join("\n").trim();
  for (const text of typedTexts) {
    for (const form of new Set([text, JSON.stringify(text).slice(1, -1), text.replace(/['\\]/g, "\\$&")])) {
      if (form) message = message.split(form).join("[typed value]");
    }
  }
  return message.slice(0, 300) || "the browser reported an error";
}

registerTool({
  name: "site_fill_credentials",
  description: [
    "Securely fill login form fields in the browser with stored site credentials.",
    "The actual username and password are NEVER exposed to the LLM.",
    "First navigate to the login page and take a browser_snapshot to identify form field refs,",
    "then call this tool with the element refs for the username and password fields.",
    "On a two-step code prompt, call it with kind 'otp' to type the login's current authenticator code (generated from the stored key, never shown).",
    "Credentials are resolved from the site config (matched by hostname).",
  ].join(" "),
  parameters: {
    type: "object",
    properties: {
      hostname: {
        type: "string",
        description: "The site hostname to resolve credentials for, e.g. 'github.com'",
      },
      kind: {
        type: "string",
        enum: ["password", "otp"],
        description: "'password' (default) types the username and password; 'otp' types the current authenticator code into a two-step code prompt.",
      },
      usernameRef: {
        type: "string",
        description: "Optional hint: element reference from browser_snapshot for the username / email input. If omitted or wrong, the tool auto-locates the field from a fresh snapshot.",
      },
      passwordRef: {
        type: "string",
        description: "Optional hint: element reference for the password input. If omitted or wrong, the tool auto-locates it from a fresh snapshot.",
      },
      codeRef: {
        type: "string",
        description: "Optional hint for kind 'otp': element reference for the code input. If omitted or wrong, the tool auto-locates it from a fresh snapshot.",
      },
      submitRef: {
        type: "string",
        description: "Optional hint: element reference for the submit / login button. If omitted, the tool auto-locates and clicks it after filling.",
      },
      submit: {
        type: "boolean",
        description: "Click the submit button after typing (default true); false only types.",
      },
    },
    required: ["hostname"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const hostname = String(args["hostname"] ?? "").trim();
    if (!hostname) {
      return { success: false, output: "", error: "hostname is required" };
    }
    const kindArg = args["kind"] === undefined || args["kind"] === null || args["kind"] === "" ? "password" : String(args["kind"]).trim().toLowerCase();
    if (kindArg !== "password" && kindArg !== "otp") {
      return { success: false, output: "", error: `kind must be "password" or "otp", not ${JSON.stringify(args["kind"])}.`, rejectedBeforeEffect: true };
    }
    const kind: "password" | "otp" = kindArg;

    // The same access check for the code as for the password: the code is the login's, and a
    // user the login is not shared with gets neither.
    const lookup = lookupSiteCredential(hostname, ctx.sessionId, resourceGuardIdentity(ctx));
    if (lookup.status !== "resolved") {
      return {
        success: false,
        output: "",
        error: siteCredentialMissMessage(lookup, hostname),
        metadata: { credentialLookupStatus: lookup.status },
      };
    }
    const cred = lookup.credential;

    if (kind === "otp" && !hasSiteTotp(cred.hostname)) {
      return {
        success: false,
        output: "",
        error: `No authenticator key is stored with the login for ${cred.hostname}, so no code can be generated here. Ask the user for the current code, or have them add the authenticator key to the saved login.`,
        metadata: { hostname: cred.hostname, kind, hasTotp: false },
      };
    }

    const hint = (name: string) => (args[name] ? String(args[name]).trim() || undefined : undefined);
    const submitWanted = args["submit"] !== false;

    // Auto-locate the login fields from a FRESH snapshot so we don't depend on
    // (frequently stale or mis-guessed) LLM-supplied refs. The hints, when given,
    // are tried first and the located refs are the fallback.
    let elements: SnapshotElement[] = [];
    // The page the credential goes into is the one this snapshot shows, read in this call: an
    // earlier answer, or a page the guard cleared before, may show a page the browser has left.
    let snapshot = "";
    let pageUrl: string | undefined;
    try {
      snapshot = await callPlaywrightTool("browser_snapshot", {});
      pageUrl = PAGE_URL_LINE.exec(snapshot)?.[1];
      elements = parseSnapshotElements(snapshot);
    } catch (err) {
      log.debug({ err, hostname: cred.hostname }, "site_fill_credentials: snapshot for auto-location failed; relying on supplied refs");
    }

    const refusal = credentialPageRefusal(cred, pageUrl);
    if (refusal) {
      logAudit("guardrail_flagged", { type: "credential_fill_refused", hostname: cred.hostname, reason: refusal }, { sessionId: ctx.sessionId, userId: ctx.userId, severity: "warn" });
      return { success: false, output: "", error: refusal, metadata: { hostname: cred.hostname, refused: true } };
    }

    // A re-delegated browser agent runs under a new sub-session id, so the mark is the chat's.
    const chat = owningChatSessionId(ctx.sessionId);
    const signIn = `sign-in\0${kind}\0${cred.hostname}\0${signInPageState(snapshot)}`;
    const uncertainAt = unknownOutcomeRecordedAt(chat, FILL_TOOL, signIn);
    const sinceUncertain = uncertainAt === undefined ? undefined : Date.now() - uncertainAt;
    if (sinceUncertain !== undefined && sinceUncertain < UNCERTAIN_SIGN_IN_WINDOW_MS) {
      const waitSeconds = Math.ceil((UNCERTAIN_SIGN_IN_WINDOW_MS - sinceUncertain) / 1000);
      logAudit("guardrail_flagged", { type: "credential_refill_refused", hostname: cred.hostname, kind }, { sessionId: ctx.sessionId, userId: ctx.userId, severity: "warn" });
      return {
        success: false,
        output: "",
        error: `Not signing in to ${cred.hostname} again yet: the last attempt on this same page may already have gone through (its submit did not confirm), and the page has not changed since. Repeating it blindly can sign in twice, count toward a lockout or spend a one-time code. Look at the page with browser_snapshot and continue from there if it has moved on; otherwise ask the user, or try again in ${waitSeconds} s. Nothing was typed.`,
        metadata: { hostname: cred.hostname, kind, refused: true, outcomeUnknown: true },
      };
    }

    let fields: FillField[];
    let submitRef: string | undefined;
    let locatedSubmitRef: string | undefined;
    if (kind === "otp") {
      const located = pickOtpRefs(elements);
      const codeRef = hint("codeRef") ?? located.codeRef;
      if (!codeRef) {
        return {
          success: false,
          output: "",
          error: "Could not locate the code field. Take a browser_snapshot of the code prompt and pass codeRef explicitly.",
        };
      }
      // Computed now, as late as possible, so the code typed is the one valid at this moment.
      const code = currentTotpCode(cred.hostname);
      if (!code) {
        return { success: false, output: "", error: `The authenticator key for ${cred.hostname} could not be read. Ask the user for the current code.` };
      }
      fields = [{ label: "Authenticator code field", ref: codeRef, fallbackRef: located.codeRef, text: code }];
      submitRef = hint("submitRef") ?? located.submitRef;
      locatedSubmitRef = located.submitRef;
    } else {
      const located = pickLoginRefs(elements);
      const usernameRef = hint("usernameRef") ?? located.usernameRef;
      const passwordRef = hint("passwordRef") ?? located.passwordRef;
      if (!usernameRef || !passwordRef) {
        return {
          success: false,
          output: "",
          error: "Could not locate the username and/or password field. Take a browser_snapshot of the login form and pass usernameRef/passwordRef explicitly.",
        };
      }
      fields = [
        { label: "Username / email field", ref: usernameRef, fallbackRef: located.usernameRef, text: cred.username },
        { label: "Password field", ref: passwordRef, fallbackRef: located.passwordRef, text: cred.password },
      ];
      submitRef = hint("submitRef") ?? located.submitRef;
      locatedSubmitRef = located.submitRef;
    }

    logAudit("credential_fill", { hostname: cred.hostname, source: cred.source, target: "browser", kind }, { sessionId: ctx.sessionId, userId: ctx.userId });

    const results: string[] = [];
    const typedTexts = fields.map((field) => field.text);

    // Fill a field by ref, retrying with the auto-located ref if the primary fails.
    const fillField = async ({ label, ref, fallbackRef, text }: FillField): Promise<boolean> => {
      try {
        await callPlaywrightTool("browser_type", { element: label, ref, text });
        results.push(`${label} (ref ${ref}): filled ✓`);
        return true;
      } catch (primaryErr) {
        if (fallbackRef && fallbackRef !== ref) {
          try {
            await callPlaywrightTool("browser_type", { element: label, ref: fallbackRef, text });
            results.push(`${label} (ref ${fallbackRef}, auto-located after hint failed): filled ✓`);
            return true;
          } catch (fallbackErr) {
            results.push(`${label}: FAILED — ${playwrightFailure(fallbackErr, typedTexts)}`);
            return false;
          }
        }
        results.push(`${label} (ref ${ref}): FAILED — ${playwrightFailure(primaryErr, typedTexts)}`);
        return false;
      }
    };

    // 1. Username, 2. Password, or the code (hint first, located ref as fallback)
    const typed: boolean[] = [];
    for (const field of fields) typed.push(await fillField(field));
    const allTyped = typed.every(Boolean);
    // The last field is the secret (the password, the code). Submitting without it can only be
    // a failed attempt, which counts toward a lockout; a username field that refuses typing may
    // be a read-only one showing the account on a password step, so it does not hold the submit.
    const secretTyped = typed[typed.length - 1] === true;

    // 3. Click submit (hint first, located ref as fallback)
    let submit: "clicked" | "failed" | "withheld" | "not_wanted" | "none" = "none";
    if (!submitWanted) {
      submit = "not_wanted";
    } else if (submitRef && !secretTyped) {
      submit = "withheld";
      results.push("Submit button: not clicked, the secret field was not filled");
    } else if (submitRef) {
      try {
        await callPlaywrightTool("browser_click", { element: "submit / login button", ref: submitRef });
        results.push(`Submit button (ref ${submitRef}): clicked ✓`);
        submit = "clicked";
      } catch (primaryErr) {
        // The located button is tried only when the hinted one was never there to click (a stale or
        // unknown ref). After any other failure — a timeout, a navigation during the click — the
        // form may already have gone, and a second click on another button would send it twice.
        if (locatedSubmitRef && locatedSubmitRef !== submitRef && refNeverResolved(primaryErr)) {
          try {
            await callPlaywrightTool("browser_click", { element: "submit / login button", ref: locatedSubmitRef });
            results.push(`Submit button (ref ${locatedSubmitRef}, auto-located): clicked ✓`);
            submit = "clicked";
          } catch (fallbackErr) {
            submit = "failed";
            results.push(`Submit button: FAILED — ${playwrightFailure(fallbackErr, typedTexts)}`);
          }
        } else {
          submit = "failed";
          results.push(`Submit button (ref ${submitRef}): FAILED — ${playwrightFailure(primaryErr, typedTexts)}`);
        }
      }
    }

    log.info({ hostname: cred.hostname, kind, allTyped, submit, autoLocated: kind === "otp" ? !hint("codeRef") : !hint("usernameRef") || !hint("passwordRef") }, "site_fill_credentials completed");

    const filledLine = kind === "otp"
      ? `Authenticator code for ${cred.hostname} typed into the code field (code not shown).`
      : `Credentials for ${cred.hostname} filled into form fields (values not shown).`;

    // A click that failed may still have sent the form: say so, and keep the same fill on this
    // page from running again until the page shows what happened.
    if (submit === "failed") {
      noteUnknownOutcome(chat, FILL_TOOL, signIn);
      logAudit("guardrail_flagged", { type: "credential_fill_uncertain", hostname: cred.hostname, kind }, { sessionId: ctx.sessionId, userId: ctx.userId, severity: "warn" });
      return {
        success: false,
        output: [
          filledLine,
          ...results.map(r => `• ${r}`),
        ].join("\n"),
        error: `The click on the submit button did not confirm, so whether the sign-in to ${cred.hostname} went through is unknown. Take a browser_snapshot and check the page before anything else; do not fill or submit again unless it shows the form still waiting for input.`,
        dispatchUncertain: true,
        metadata: { hostname: cred.hostname, source: cred.source, kind, outcomeUnknown: true },
      };
    }
    clearUnknownOutcome(chat, FILL_TOOL, signIn);

    const nextSteps = submit === "clicked"
      ? [
        "If the workflow already has a known post-login destination, navigate there directly now instead of re-checking the login form.",
        "Otherwise take a fresh browser_snapshot to verify the new page state before any further clicks.",
        "Do not re-click the submit button or wait for login-form text such as Sign in, Email, or Password unless a fresh snapshot shows the form is still awaiting submission.",
      ]
      : secretTyped
        ? ["The form was not submitted: click its submit button when it is ready."]
        : [];

    return {
      success: allTyped,
      output: [
        filledLine,
        ...results.map(r => `• ${r}`),
        "",
        ...nextSteps,
      ].join("\n"),
      error: allTyped
        ? undefined
        : `One or more fields failed to fill even after auto-locating from a fresh snapshot${submit === "withheld" ? " and the form was not submitted" : ""} — the login form may be inside an iframe or behind a cookie/consent overlay. Take a browser_snapshot and inspect the form, dismiss any overlay, then retry.`,
      metadata: { hostname: cred.hostname, source: cred.source, kind, submitted: submit === "clicked" },
    };
  },
});
