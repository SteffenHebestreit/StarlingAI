/**
 * The computers people have linked with the StarlingAI desktop app, and the codes that link them.
 *
 * A signed-in person asks for a code in the dashboard and types it into the app on the computer
 * (gateway/linked-computer-routes.ts). The app exchanges it once for a key of its own. The key opens
 * one thing only, the computer's connection to this gateway (/ws/computer): it is no login. Only its
 * hash is kept, so the file does not let anybody pose as the computer.
 *
 * A linked computer belongs to whoever asked for the code, by identity (ownsRecord). Nobody else has an
 * agent use it, an admin included; an admin sees that it exists and may remove it.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfig } from "../../config/loader.js";
import { childLogger } from "../../logger.js";
import { PRODUCT } from "../../product/index.js";
import { sameAccountId, type Identity } from "../../runtime/accounts.js";
import { multiUserAuthActive, ownsRecord } from "../../runtime/user-scope.js";

const log = childLogger("agent:linked-computers");

export const COMPUTER_PLATFORMS = ["windows", "linux", "mac"] as const;
export type ComputerPlatform = (typeof COMPUTER_PLATFORMS)[number];

/** What a computer's app says about Stop: whether it holds, and when it was last pressed, by the computer's clock. */
export interface StopState {
  stopped: boolean;
  stoppedAt?: number;
}

/** An installation that was asked for there (linked-computers/updates.ts), and the chat that is to be told how it went. */
export interface AwaitedUpdate {
  id: string;
  sessionId: string;
  /** The list that was approved. */
  plan: string;
  /** When the installation before it began, by the computer's clock. */
  before?: string;
  /** When it began itself. Missing: the computer has not said so yet, or the connection ended before it could. */
  startedAt?: string;
  /** What the chat is to be told, once it is over. Kept until the chat has it. */
  outcome?: { content: string; failed: boolean };
  /** Its owner has had the notice. */
  noticed?: true;
  /** They asked in German. */
  german: boolean;
}

export interface LinkedComputer {
  id: string;
  /** What the person calls it. No two computers of one owner share a name, whatever the case. */
  name: string;
  platform: ComputerPlatform;
  owner: Identity;
  /** SHA-256 of the key's secret. The secret is 256 random bits, so it needs no salt. */
  keyHash: string;
  createdAt: string;
  lastSeenAt?: string;
  /** As the gateway heard it last. Missing until then: a stop from before is none it has to tell. */
  lastStop?: StopState;
  awaitedUpdates?: AwaitedUpdate[];
}

/** How long a code can be typed in. */
export const LINK_CODE_TTL_MS = 10 * 60_000;
/** Wrong codes in LINK_CODE_TTL_MS before no code is taken for a while. A code has 40 random bits. */
export const MAX_WRONG_CODES = 30;
/** The most computers one owner links. */
export const MAX_COMPUTERS_PER_OWNER = 20;

/** 32 characters that are not mistaken for one another: no 0 and O, no 1 and I. */
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;
const KEY_PREFIX = "sai-pc";
const MAX_NAME_CHARS = 60;

interface PendingCode {
  owner: Identity;
  expiresAt: number;
}

let _cache: LinkedComputer[] | null = null;
let _pathOverride: string | null = null;
const _codes = new Map<string, PendingCode>();
let _wrongCodes: number[] = [];

function storePath(): string {
  return _pathOverride ?? join(getConfig().workspacePath, PRODUCT.stateDirName, "linked-computers.json");
}

function isValid(value: unknown): value is LinkedComputer {
  const c = value as LinkedComputer | null;
  return !!c && typeof c.id === "string" && typeof c.name === "string" && typeof c.keyHash === "string"
    && /^[0-9a-f]{64}$/.test(c.keyHash) && typeof c.owner === "object" && c.owner !== null;
}

function load(): LinkedComputer[] {
  if (_cache) return _cache;
  const path = storePath();
  if (!existsSync(path)) return (_cache = []);
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { computers?: unknown[] };
    _cache = Array.isArray(parsed.computers) ? parsed.computers.filter(isValid) : [];
  } catch (err) {
    // Not cached: a file that cannot be read now is not an empty one, and writing over it would
    // unlink every computer.
    log.error({ err }, "The list of linked computers cannot be read");
    throw new Error("The list of linked computers cannot be read. See the gateway's log.");
  }
  return _cache;
}

function persist(computers: LinkedComputer[]): void {
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true });
  // Written beside it and moved into place: a file cut off half-way would unlink every computer.
  const next = `${path}.${process.pid}.tmp`;
  writeFileSync(next, `${JSON.stringify({ computers }, null, 2)}\n`, { mode: 0o600 });
  renameSync(next, path);
  _cache = computers;
}

/** The whole identity of an owner and nothing else that came along with it. */
function ownerOf(identity: Identity | undefined): Identity {
  return {
    ...(identity?.userId !== undefined ? { userId: identity.userId } : {}),
    ...(identity?.account ? { account: identity.account } : identity?.principal ? { principal: identity.principal } : {}),
  };
}

/** Whether the computer is the caller's. With one operator every computer is theirs. */
export function ownsComputer(caller: Identity | undefined, computer: Pick<LinkedComputer, "owner">): boolean {
  return !multiUserAuthActive() || ownsRecord(caller, computer.owner);
}

export function linkedComputersOf(caller: Identity | undefined): LinkedComputer[] {
  return load().filter((computer) => ownsComputer(caller, computer));
}

export function listLinkedComputers(): LinkedComputer[] {
  return [...load()];
}

export function getLinkedComputer(id: string): LinkedComputer | undefined {
  return load().find((computer) => computer.id === id);
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function dropExpiredCodes(now: number): void {
  for (const [code, pending] of _codes) if (pending.expiresAt <= now) _codes.delete(code);
  _wrongCodes = _wrongCodes.filter((at) => now - at < LINK_CODE_TTL_MS);
}

/** A code for the person to type into the app. The one they got before stops working. */
export function issueLinkCode(identity: Identity | undefined): { code: string; expiresAt: string } | { error: string } {
  const owner = ownerOf(identity);
  if (linkedComputersOf(owner).length >= MAX_COMPUTERS_PER_OWNER) {
    return { error: `You have linked ${MAX_COMPUTERS_PER_OWNER} computers, the most there can be. Remove one first.` };
  }
  const now = Date.now();
  dropExpiredCodes(now);
  for (const [code, pending] of _codes) if (JSON.stringify(pending.owner) === JSON.stringify(owner)) _codes.delete(code);
  const code = [...randomBytes(CODE_LENGTH)].map((byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("");
  const expiresAt = now + LINK_CODE_TTL_MS;
  _codes.set(code, { owner, expiresAt });
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt: new Date(expiresAt).toISOString() };
}

/** A name as it is listed to a person and to an agent: one line, without anything that could end a
 *  quotation in a tool's answer. */
export function cleanComputerName(name: unknown): string {
  return String(name ?? "").replace(/[^\p{L}\p{N} ._-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, MAX_NAME_CHARS).trim();
}

function freeName(wanted: string, owner: Identity): string {
  const taken = new Set(linkedComputersOf(owner).map((computer) => computer.name.toLowerCase()));
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? wanted : `${wanted} ${n}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

export type LinkOutcome =
  | { computer: LinkedComputer; key: string }
  | { error: "too_many_attempts" | "wrong_code" | "no_name" | "wrong_platform" };

/** Link the computer whose app sent the code. The key is in the answer and nowhere else. */
export function redeemLinkCode(input: { code: unknown; name: unknown; platform: unknown }): LinkOutcome {
  const now = Date.now();
  dropExpiredCodes(now);
  if (_wrongCodes.length >= MAX_WRONG_CODES) return { error: "too_many_attempts" };
  const name = cleanComputerName(input.name);
  if (!name) return { error: "no_name" };
  const platform = COMPUTER_PLATFORMS.find((each) => each === input.platform);
  if (!platform) return { error: "wrong_platform" };
  const code = String(input.code ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  const pending = _codes.get(code);
  if (!pending) {
    _wrongCodes.push(now);
    return { error: "wrong_code" };
  }
  _codes.delete(code);

  const id = `pc-${randomBytes(6).toString("hex")}`;
  const secret = randomBytes(32).toString("base64url");
  const computer: LinkedComputer = {
    id,
    name: freeName(name, pending.owner),
    platform,
    owner: pending.owner,
    keyHash: sha256(secret),
    createdAt: new Date(now).toISOString(),
  };
  persist([...load(), computer]);
  return { computer, key: `${KEY_PREFIX}.${id}.${secret}` };
}

/** The computer a key belongs to, or nothing. */
export function computerOfKey(key: string | null | undefined): LinkedComputer | undefined {
  const [prefix, id, secret, ...more] = (key ?? "").split(".");
  if (prefix !== KEY_PREFIX || !id || !secret || more.length > 0) return undefined;
  const computer = getLinkedComputer(id);
  if (!computer) return undefined;
  return timingSafeEqual(Buffer.from(sha256(secret), "hex"), Buffer.from(computer.keyHash, "hex")) ? computer : undefined;
}

/** What a computer says of itself counts here also while it cannot be written down: a stop would be told anew each time it is repeated. */
function change(id: string, changed: Partial<LinkedComputer>): void {
  if (!getLinkedComputer(id)) return;
  _cache = load().map((each) => (each.id === id ? { ...each, ...changed } : each));
  persist(_cache);
}

/** Note that the computer was connected. */
export function markComputerSeen(id: string): void {
  change(id, { lastSeenAt: new Date().toISOString() });
}

/** Keep what the computer said last about Stop. */
export function rememberStop(id: string, lastStop: StopState): void {
  const known = getLinkedComputer(id)?.lastStop;
  if (known?.stopped !== lastStop.stopped || known.stoppedAt !== lastStop.stoppedAt) change(id, { lastStop });
}

/** Keep which installations chats wait to hear of. */
export function keepAwaited(id: string, awaitedUpdates: AwaitedUpdate[]): void {
  change(id, { awaitedUpdates });
}

/** Take the computer off the list: its key opens nothing any more. */
export function removeLinkedComputer(id: string): LinkedComputer | undefined {
  const computer = getLinkedComputer(id);
  if (computer) persist(load().filter((each) => each.id !== id));
  return computer;
}

/** The computers of an account that ends, taken off the list with the codes it still had. */
export function removeAccountComputers(account: string): LinkedComputer[] {
  const isTheirs = (owner: Identity) => owner.account !== undefined && sameAccountId(owner.account, account);
  for (const [code, pending] of _codes) if (isTheirs(pending.owner)) _codes.delete(code);
  const theirs = load().filter((computer) => isTheirs(computer.owner));
  if (theirs.length > 0) persist(load().filter((computer) => !isTheirs(computer.owner)));
  return theirs;
}

/** Test hook: another file, and nothing remembered. */
export function _setLinkedComputersPathForTests(path: string | null): void {
  _pathOverride = path;
  _cache = null;
  _codes.clear();
  _wrongCodes = [];
}
