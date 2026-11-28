/**
 * Authenticator codes (TOTP, RFC 6238) for stored site logins.
 *
 * A login whose site asks for a second step keeps its authenticator key in the encrypted
 * credential store under `site:<host>:totp`, and the code is computed here at the moment it is
 * typed (tools/credentials.ts, site_fill_credentials with kind "otp"). The model is told that a
 * code was entered, never the code or the key, exactly as it never sees the password.
 *
 * Accepted input: the key as a service shows it (base32, any case, grouped with spaces or
 * hyphens, padded or not) or the `otpauth://totp/...` URI its QR code holds, whose `digits`,
 * `period` and `algorithm` are kept. Only those four values are stored: the URI's label and
 * issuer name the account, which nothing here needs.
 */
import { createHmac } from "node:crypto";
import { deleteCredential, getCredential, setCredential } from "./store.js";
import { normalizeHost, siteCredentialHost, SITE_TOTP_KEY } from "./sites.js";
import { childLogger } from "../logger.js";

const log = childLogger("credentials:totp");

export type TotpAlgorithm = "SHA1" | "SHA256" | "SHA512";

/** What a code is computed from, as stored. */
export interface TotpParameters {
  /** The key in base32 (RFC 4648), upper case, without padding. */
  secret: string;
  algorithm: TotpAlgorithm;
  digits: number;
  /** Seconds one code is valid for. */
  period: number;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const ALGORITHMS: readonly TotpAlgorithm[] = ["SHA1", "SHA256", "SHA512"];
/**
 * RFC 4226 asks for keys of at least 128 bits, but services hand out 80-bit ones (16 base32
 * characters) and those must work; anything shorter is a truncated paste, which would otherwise
 * be stored and produce codes the site never accepts.
 */
const MIN_KEY_BYTES = 10;
/** Codes shorter than RFC 4226's six digits do not exist, and HOTP's truncation yields at most eight useful ones. */
const MIN_DIGITS = 6;
const MAX_DIGITS = 8;
/** An hour-long or zero period is a mistyped value, not a real authenticator setting. */
const MAX_PERIOD_SECONDS = 300;

/**
 * The authenticator parameters `input` describes, or an Error saying what is wrong with it. The
 * messages name the field at fault and never repeat the key.
 */
export function parseTotpSecret(input: string): TotpParameters {
  const text = input.trim();
  if (/^otpauth:/i.test(text)) return parseOtpauthUri(text);
  return { secret: normalizeBase32Key(text), algorithm: "SHA1", digits: 6, period: 30 };
}

function parseOtpauthUri(text: string): TotpParameters {
  let uri: URL;
  try {
    uri = new URL(text);
  } catch {
    throw new Error("The otpauth URI could not be read.");
  }
  const type = uri.hostname.toLowerCase();
  if (type === "hotp") {
    throw new Error("Counter-based (hotp) authenticator keys are not supported; only time-based (totp) ones are.");
  }
  if (type !== "totp") throw new Error("An otpauth URI must start with otpauth://totp/.");
  const secret = uri.searchParams.get("secret");
  if (!secret) throw new Error("The otpauth URI has no secret parameter.");
  return checkedParameters(secret, uri.searchParams.get("algorithm"), uri.searchParams.get("digits"), uri.searchParams.get("period"));
}

/** The parameters from their written form, checked; an absent or blank value takes the RFC 6238 default. */
function checkedParameters(secret: string, algorithmRaw: string | null, digitsRaw: string | null, periodRaw: string | null): TotpParameters {
  const algorithm = (algorithmRaw?.trim() ? algorithmRaw.trim() : "SHA1").toUpperCase().replace("-", "") as TotpAlgorithm;
  if (!ALGORITHMS.includes(algorithm)) {
    throw new Error(`The authenticator algorithm must be SHA1, SHA256 or SHA512, not ${JSON.stringify(algorithmRaw)}.`);
  }
  const digits = wholeNumber("digits", digitsRaw, 6);
  if (digits < MIN_DIGITS || digits > MAX_DIGITS) {
    throw new Error(`The authenticator code length (digits) must be between ${MIN_DIGITS} and ${MAX_DIGITS}.`);
  }
  const period = wholeNumber("period", periodRaw, 30);
  if (period < 1 || period > MAX_PERIOD_SECONDS) {
    throw new Error(`The authenticator period must be between 1 and ${MAX_PERIOD_SECONDS} seconds.`);
  }
  return { secret: normalizeBase32Key(secret), algorithm, digits, period };
}

function wholeNumber(name: string, raw: string | null, fallback: number): number {
  const text = raw?.trim() ?? "";
  if (text === "") return fallback;
  if (!/^\d+$/.test(text)) throw new Error(`The authenticator ${name} must be a whole number.`);
  return Number(text);
}

/** The key upper case without grouping or padding, checked to be base32 that decodes to a real key. */
function normalizeBase32Key(raw: string): string {
  const key = raw.replace(/[\s-]/g, "").toUpperCase().replace(/=+$/, "");
  if (!key) throw new Error("The authenticator key is empty.");
  if (!/^[A-Z2-7]+$/.test(key)) {
    throw new Error("The authenticator key is not base32: only the letters A-Z and the digits 2-7 may appear.");
  }
  // Base32 packs 5 bytes into 8 characters; a remainder of 1, 3 or 6 characters encodes no whole
  // byte, which only a key cut short while copying ends in.
  if ([1, 3, 6].includes(key.length % 8) || base32Bytes(key).length < MIN_KEY_BYTES) {
    throw new Error("The authenticator key is too short or incomplete; copy the whole key the site shows.");
  }
  return key;
}

function base32Bytes(key: string): Buffer {
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of key) {
    buffer = ((buffer << 5) | BASE32_ALPHABET.indexOf(char)) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

/** The code `parameters` give at `nowMs` (RFC 6238 with T0 = 0, over RFC 4226's dynamic truncation). */
export function totpCodeAt(parameters: TotpParameters, nowMs: number): string {
  const counter = Math.floor(Math.floor(nowMs / 1000) / parameters.period);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(parameters.algorithm.toLowerCase(), base32Bytes(parameters.secret)).update(message).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary = ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(binary % 10 ** parameters.digits).padStart(parameters.digits, "0");
}

// ─── Stored per login ─────────────────────────────────────────────────────────

/**
 * Store the authenticator key of the login for `hostname`, or remove it when `secretOrOtpauthUri`
 * is undefined or blank. Throws when the value is not a usable key (see parseTotpSecret). The key
 * is written under the host exactly as given (normalized like saveSiteCredential's): resolving a
 * look-alike here could attach one site's key to another site's login.
 */
export function setSiteTotpSecret(hostname: string, secretOrOtpauthUri: string | undefined): void {
  const host = normalizeHost(hostname.trim());
  if (!host) throw new Error("hostname is required");
  if (secretOrOtpauthUri === undefined || secretOrOtpauthUri.trim() === "") {
    deleteCredential(SITE_TOTP_KEY(host));
    log.info({ host }, "Site authenticator key removed");
    return;
  }
  const parameters = parseTotpSecret(secretOrOtpauthUri);
  setCredential(SITE_TOTP_KEY(host), JSON.stringify(parameters));
  log.info({ host, algorithm: parameters.algorithm, digits: parameters.digits, period: parameters.period }, "Site authenticator key stored");
}

/** Does the login for `hostname` have a usable authenticator key? */
export function hasSiteTotp(hostname: string): boolean {
  return storedTotpParameters(hostname) !== null;
}

/**
 * The login's current authenticator code, or null when it has no usable key. For the process
 * that types it only: it must never reach a model, a log or a tool's output.
 */
export function currentTotpCode(hostname: string, now: number | Date = Date.now()): string | null {
  const parameters = storedTotpParameters(hostname);
  if (!parameters) return null;
  return totpCodeAt(parameters, typeof now === "number" ? now : now.getTime());
}

/** The key is read under the host of the login `hostname` resolves to, so its code is that login's. */
function storedTotpParameters(hostname: string): TotpParameters | null {
  const host = normalizeHost(siteCredentialHost(hostname) ?? hostname.trim());
  const raw = getCredential(SITE_TOTP_KEY(host));
  if (!raw) return null;
  try {
    const stored = JSON.parse(raw) as Partial<Record<keyof TotpParameters, unknown>>;
    // Checked as on the way in, so a value edited by hand or written by another build cannot
    // produce codes from a malformed key.
    const text = (value: unknown) => (value === undefined || value === null ? null : String(value));
    return checkedParameters(String(stored.secret ?? ""), text(stored.algorithm), text(stored.digits), text(stored.period));
  } catch (err) {
    log.warn({ host, err: err instanceof Error ? err.message : String(err) }, "Stored site authenticator key is unreadable");
    return null;
  }
}
