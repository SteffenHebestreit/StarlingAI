/**
 * ONE BROWSER CONTEXT PER PERSON on the shared Chrome (config `browser.isolation: "per-user"`).
 *
 * The playwright MCP server attaches to the browser-vnc Chrome over CDP and, started without
 * --isolated, drives Chrome's own default context: one set of cookies, logins and tabs for every
 * caller in the process. A site one person's task signed in to was signed in for the next
 * person's task, and a login site_fill_credentials typed for the one person its allowedUsers names
 * was the browser's from then on, not that person's.
 *
 * In per-user mode the work of each signed-in person — keyed by their user-scope segment, the key
 * every per-user store uses (runtime/user-scope.ts segmentFor) — gets a Playwright MCP server of its
 * own, started with --isolated, which opens a browser context of its own on the same Chrome: its
 * own cookies, storage and tabs (its own windows on the noVNC display). The connection is looked up
 * when each call is made, from the request context the call runs in, so a sub-agent's or a workflow
 * step's browser calls reach the browser of the person the run is for. Work for nobody (one
 * operator with auth off, a system job) keeps the shared connection, as in "shared" mode, and work
 * whose owner cannot be told (an identity with a bare name, AccountNotThreadedError) is refused
 * rather than handed a browser on a guess.
 *
 * A server is started on its person's first browser call, closed after `browser.idleMinutes`
 * without one, and at most `browser.maxContexts` run at once: past the cap the one idle the longest
 * is closed to make room, and when none is idle the call fails. Neither case ever falls back to the
 * shared browser. With `browser.persistLogins` the context's cookies and site storage (Playwright's
 * storage state, IndexedDB included) are read out through the server's own run-code tool a little
 * after the calls stop, before a call that closes the browser and before the server is closed, and
 * written encrypted with the credential store's key to
 * `<user state>/users/<segment>/browser/storage-state.enc`; a context that is opened again, or
 * that lost its browser (a closed last tab, a Chrome restart), gets them back before its next call.
 * The state never reaches a model: it travels between the gateway and its own server only.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { connectMcpServer, type McpClientConnection, type McpTool } from "./client.js";
import type { McpServerConfig } from "../config/schema.js";
import { getConfig } from "../config/loader.js";
import { childLogger } from "../logger.js";
import { segmentFor, userStateBaseDir, USERS_SUBDIR } from "../runtime/user-scope.js";
import { openWithStoreKey, sealWithStoreKey } from "../credentials/store.js";

const log = childLogger("mcp:browser-pool");

const SERVER = "playwright";
/** The page-state key of work that drives the shared connection (web.ts keeps its page lock per key). */
const SHARED_KEY = "shared";
/** The key of work whose owner cannot be told; the lease refuses it, and its page state is kept apart all the same. */
const UNTHREADED_KEY = "unthreaded";
const REAP_INTERVAL_MS = 60_000;
/** A save waits this long after a person's last browser call, so a run of calls ends in one save. */
export const SAVE_DELAY_MS = 15_000;
const STATE_CALL_TIMEOUT_MS = 30_000;
/** A storage state larger than this is not kept; one with IndexedDB over it is tried once without. */
const MAX_STATE_CHARS = 8 * 1024 * 1024;
const RECONNECT_THROTTLE_MS = 10_000;
/** The server's tool that runs Playwright code against the page; it was browser_run_code before 1.61. */
const RUN_CODE_TOOLS = ["browser_run_code_unsafe", "browser_run_code"];
/** Playwright's words for a browser or context that went away under the server (a closed context, a Chrome restart). */
const BROWSER_GONE_RE = /Target page, context or browser has been closed|Target closed|Browser has been closed|browser has disconnected/i;

interface PooledBrowser {
  /** The user-scope segment, as segmentFor gave it: the per-user directory name. */
  readonly segment: string;
  readonly key: string;
  readonly statePath: string;
  /** The server's connection once it has started; a reconnect replaces it. */
  ready: Promise<McpClientConnection>;
  connection?: McpClientConnection;
  /** Calls running on it now; a context with any is never closed for being idle or to make room. */
  inFlight: number;
  /** A person working in its window (request_human_assist); counted like a call. */
  holds: number;
  lastUsedAt: number;
  /** The context may not hold the saved state: it is new, or its browser went away. Restored before the next call, never saved over the file until then. */
  restoreNeeded: boolean;
  restoring?: Promise<void>;
  /** A call ran since the last save. */
  dirty: boolean;
  saving?: Promise<void>;
  saveTimer?: ReturnType<typeof setTimeout>;
  lastSaveProblem?: string;
  closing?: Promise<void>;
  closed: boolean;
  lastReconnectAt: number;
}

const pool = new Map<string, PooledBrowser>();
/** Contexts being closed, by key: a context opened again for the same person waits for the close's save before it restores. */
const closingByKey = new Map<string, Promise<void>>();
let reaper: ReturnType<typeof setInterval> | undefined;

export type BrowserIsolation = "shared" | "per-user";

export function browserIsolation(): BrowserIsolation {
  return getConfig().browser?.isolation === "per-user" ? "per-user" : "shared";
}

/** The segment of the person whose browser the running work drives, or undefined for the shared browser. Throws when the owner cannot be told. */
function callerSegment(): string | undefined {
  if (browserIsolation() !== "per-user") return undefined;
  return segmentFor();
}

function poolKey(segment: string): string {
  // Account ids compare without case (runtime/accounts.ts sameAccountId): one person, one context.
  return segment.toLowerCase();
}

/**
 * Which browser the running work drives, as a key: "shared", or one per person in per-user mode.
 * Per-page bookkeeping is kept under it (tools/web.ts: the page lock and the last page the guard
 * cleared), so one person's page is never ordered behind, or taken for, another's.
 */
export function currentBrowserKey(): string {
  let segment: string | undefined;
  try {
    segment = callerSegment();
  } catch {
    return UNTHREADED_KEY;
  }
  return segment === undefined ? SHARED_KEY : `user:${poolKey(segment)}`;
}

export interface PooledPlaywrightLease {
  readonly connection: McpClientConnection;
  /** A new server for this person after theirs went away (mcp.autoReconnect, throttled), or null. */
  reconnect(): Promise<McpClientConnection | null>;
  /** The call is done; `failure` is its error, which tells whether the browser went away under it. */
  release(failure?: unknown): void;
}

/**
 * The running work's own Playwright connection in per-user mode, ready for `toolName`: started and
 * its logins restored first when it is new. Undefined in shared mode, for work that runs for nobody,
 * and when no playwright server is configured to start: the caller then takes the shared connection,
 * exactly as in shared mode. Throws, and never hands out the shared connection instead, when the
 * work's owner cannot be told, when the configured server cannot be given a context per person, when
 * the server does not start, and when every context the cap allows is busy.
 */
export async function leasePooledPlaywrightConnection(toolName: string, args: Record<string, unknown>): Promise<PooledPlaywrightLease | undefined> {
  const settings = getConfig().browser;
  if (settings?.isolation !== "per-user") return undefined;
  let segment: string | undefined;
  try {
    segment = segmentFor();
  } catch (err) {
    throw new Error(`No browser is opened for this work: whose it is cannot be told (${err instanceof Error ? err.message : String(err)}).`);
  }
  if (!segment) return undefined;
  const server = getConfig().mcp?.servers?.[SERVER];
  if (!server?.autoStart) return undefined;
  const entry = entryFor(segment, server, settings.maxContexts);
  entry.inFlight += 1;
  const closes = closesContext(toolName, args);
  let connection: McpClientConnection;
  try {
    connection = await entry.ready;
    await restoreIfNeeded(entry, connection);
    // Closing the last tab closes an isolated context, and its cookies with it: they are read out
    // first, whether or not a call ran since the last save (a page sets cookies when it likes).
    if (closes) await saveState(entry, { always: true });
  } catch (err) {
    finishCall(entry);
    throw err;
  }
  let released = false;
  return {
    connection,
    reconnect: () => reconnectEntry(entry, connection),
    release(failure) {
      if (released) return;
      released = true;
      if (closes || (failure !== undefined && BROWSER_GONE_RE.test(failure instanceof Error ? failure.message : String(failure)))) {
        entry.restoreNeeded = true;
      }
      finishCall(entry);
    },
  };
}

/** The tools of the running work's own Playwright server when it has one open, else undefined (the shared server's are the same list). */
export function pooledPlaywrightTools(): McpTool[] | undefined {
  let segment: string | undefined;
  try {
    segment = callerSegment();
  } catch {
    return undefined;
  }
  return segment ? pool.get(poolKey(segment))?.connection?.tools : undefined;
}

/**
 * Keeps the running work's own browser context open while a person works in its window
 * (request_human_assist), however long they take: neither the idle close nor the cap closes it.
 * The returned function ends the hold and has the context saved, since the person may have signed
 * in. A no-op in shared mode and for work that has no context of its own.
 */
export function holdCallerBrowserContext(): () => void {
  let segment: string | undefined;
  try {
    segment = callerSegment();
  } catch {
    return () => undefined;
  }
  const entry = segment ? pool.get(poolKey(segment)) : undefined;
  if (!entry) return () => undefined;
  entry.holds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.holds -= 1;
    entry.lastUsedAt = Date.now();
    entry.dirty = true;
    scheduleSave(entry);
  };
}

/**
 * Closes every per-user context idle past `browser.idleMinutes` (each saved first), or every idle
 * one when the mode is back to "shared". Runs once a minute while any is open; exported for tests.
 */
export async function reapIdleBrowserContexts(now = Date.now()): Promise<number> {
  const settings = getConfig().browser;
  const perUser = settings?.isolation === "per-user";
  const idleMs = Math.max(1, settings?.idleMinutes ?? 10) * 60_000;
  const idle = [...pool.values()].filter((entry) =>
    entry.inFlight === 0 && entry.holds === 0 && (!perUser || now - entry.lastUsedAt >= idleMs));
  await Promise.all(idle.map((entry) => closeEntry(entry, perUser ? "idle" : "browser.isolation is shared")));
  stopReaperWhenEmpty();
  return idle.length;
}

/**
 * Closes every per-user context (each saved first). The MCP servers are being shut down, or synced
 * from a config that may have changed the playwright server the contexts were started from.
 */
export async function drainBrowserContextPool(): Promise<void> {
  const closes = [...pool.values()].map((entry) => closeEntry(entry, "MCP servers synced or shut down"));
  await Promise.all([...closes, ...closingByKey.values()]);
  stopReaperWhenEmpty();
}

/** What the pool holds now, for diagnostics and tests. */
export function browserContextPoolStatus(): Array<{ account: string; connected: boolean; inFlight: number; holds: number; lastUsedAt: number }> {
  return [...pool.values()].map((entry) => ({
    account: entry.segment,
    connected: entry.connection !== undefined,
    inFlight: entry.inFlight,
    holds: entry.holds,
    lastUsedAt: entry.lastUsedAt,
  }));
}

// ── Lifecycle ───────────────────────────────────────────────────────────────────────────────────

/**
 * The person's pooled context, created (not yet started: `ready` starts it) when they have none.
 * Synchronous from the lookup to the insert, so two calls at once never start two servers for one
 * person, nor both take the last place under the cap.
 */
function entryFor(segment: string, server: McpServerConfig, maxContexts: number): PooledBrowser {
  const key = poolKey(segment);
  const open = pool.get(key);
  if (open) return open;
  const config = isolatedServerConfig(server);
  const waits: Array<Promise<unknown>> = [];
  const previous = closingByKey.get(key);
  if (previous) waits.push(previous);
  if (pool.size >= maxContexts) {
    const victim = idlest();
    if (!victim) {
      throw new Error(`Every one of the ${maxContexts} browser contexts (browser.maxContexts) is in use by someone's work right now; try again shortly.`);
    }
    waits.push(closeEntry(victim, "to make room under browser.maxContexts"));
  }
  // `ready` is set right below: the start it stands for refers to the entry itself.
  const entry = {
    segment,
    key,
    statePath: resolve(userStateBaseDir(), USERS_SUBDIR, segment, "browser", "storage-state.enc"),
    inFlight: 0,
    holds: 0,
    lastUsedAt: Date.now(),
    restoreNeeded: true,
    dirty: false,
    closed: false,
    lastReconnectAt: 0,
  } as PooledBrowser;
  entry.ready = Promise.all(waits).then(async () => {
    // A close meanwhile waits for this start, then saves and closes what it started (closeEntry).
    const connection = await connectMcpServer(SERVER, config);
    entry.connection = connection;
    log.info({ account: segment, open: pool.size }, "Browser context opened for one person's work");
    return connection;
  });
  entry.ready.catch((err: unknown) => {
    // The next call starts a new one rather than failing on this start for good.
    if (pool.get(key) === entry) pool.delete(key);
    entry.closed = true;
    log.warn({ err, account: segment }, "Could not open a browser context for one person's work");
  });
  pool.set(key, entry);
  startReaper();
  return entry;
}

/**
 * The playwright server's config with --isolated, so it opens a browser context of its own on the
 * browser it reaches instead of taking Chrome's default one. Only a server the gateway starts can
 * be given the flag; one it reaches over http or tcp serves whatever context it was started with,
 * so per-user mode refuses it rather than share it unknowingly.
 */
function isolatedServerConfig(server: McpServerConfig): McpServerConfig {
  if (server.transport === "docker" || server.transport === "stdio" || server.transport === "docker-exec") {
    return server.args.includes("--isolated") ? server : { ...server, args: [...server.args, "--isolated"] };
  }
  throw new Error(`browser.isolation "per-user" needs a playwright MCP server the gateway starts itself (docker, docker-exec or stdio transport); this one is reached over ${server.transport}, and its browser context cannot be kept apart per person.`);
}

/** The open context idle the longest, or undefined when every one is in use. */
function idlest(): PooledBrowser | undefined {
  let pick: PooledBrowser | undefined;
  for (const entry of pool.values()) {
    if (entry.inFlight > 0 || entry.holds > 0) continue;
    if (!pick || entry.lastUsedAt < pick.lastUsedAt) pick = entry;
  }
  return pick;
}

function finishCall(entry: PooledBrowser): void {
  entry.inFlight = Math.max(0, entry.inFlight - 1);
  entry.lastUsedAt = Date.now();
  entry.dirty = true;
  scheduleSave(entry);
}

/** browser_close, or a tab closed through browser_tabs: either can close the context's last tab, and so the context. */
function closesContext(toolName: string, args: Record<string, unknown>): boolean {
  return toolName === "browser_close" || (toolName === "browser_tabs" && args["action"] === "close");
}

function closeEntry(entry: PooledBrowser, why: string): Promise<void> {
  if (pool.get(entry.key) === entry) pool.delete(entry.key);
  if (entry.closing) return entry.closing;
  if (entry.saveTimer) clearTimeout(entry.saveTimer);
  entry.saveTimer = undefined;
  const closing = (async () => {
    const started = await entry.ready.catch(() => undefined);
    // Marked only now: a server still starting is waited for, saved and closed like an open one.
    entry.closed = true;
    if (!started) return;
    await entry.restoring?.catch(() => undefined);
    await saveState(entry, { always: true });
    try {
      await (entry.connection ?? started).disconnect();
    } catch (err) {
      log.warn({ err, account: entry.segment }, "Error closing a browser context's MCP server");
    }
    log.info({ account: entry.segment, why }, "Browser context closed");
  })();
  entry.closing = closing;
  closingByKey.set(entry.key, closing);
  void closing.finally(() => {
    if (closingByKey.get(entry.key) === closing) closingByKey.delete(entry.key);
  });
  return closing;
}

/**
 * A new server for the person after the one `failed` on went away. When another call has already
 * started one (or is starting it), the call goes to that one rather than wait out the throttle.
 */
async function reconnectEntry(entry: PooledBrowser, failed: McpClientConnection): Promise<McpClientConnection | null> {
  if (entry.closed || entry.closing) return null;
  if (entry.connection !== failed) {
    try {
      const current = await entry.ready;
      if (current === failed) return null;
      await restoreIfNeeded(entry, current);
      return current;
    } catch {
      return null;
    }
  }
  if (!getConfig().mcp?.autoReconnect) return null;
  const now = Date.now();
  if (now - entry.lastReconnectAt < RECONNECT_THROTTLE_MS) return null;
  entry.lastReconnectAt = now;
  const server = getConfig().mcp?.servers?.[SERVER];
  if (!server?.autoStart) return null;
  const gone = entry.connection;
  entry.connection = undefined;
  entry.restoreNeeded = true;
  const next = (async () => {
    if (gone) await gone.disconnect().catch(() => undefined);
    const connection = await connectMcpServer(SERVER, isolatedServerConfig(server));
    if (entry.closed || entry.closing) {
      await connection.disconnect().catch(() => undefined);
      throw new Error("The browser context was closed while it was reconnecting.");
    }
    entry.connection = connection;
    return connection;
  })();
  entry.ready = next;
  try {
    const connection = await next;
    await restoreIfNeeded(entry, connection);
    log.info({ account: entry.segment }, "Browser context's MCP server reconnected after a failed call");
    return connection;
  } catch (err) {
    log.warn({ err, account: entry.segment }, "Browser context's MCP server did not reconnect");
    if (pool.get(entry.key) === entry) pool.delete(entry.key);
    entry.closed = true;
    return null;
  }
}

function startReaper(): void {
  if (reaper) return;
  reaper = setInterval(() => {
    void reapIdleBrowserContexts().catch((err: unknown) => log.warn({ err }, "Closing idle browser contexts failed"));
  }, REAP_INTERVAL_MS);
  reaper.unref?.();
}

function stopReaperWhenEmpty(): void {
  if (pool.size > 0 || !reaper) return;
  clearInterval(reaper);
  reaper = undefined;
}

// ── Logins kept between uses ────────────────────────────────────────────────────────────────────

function persistLogins(): boolean {
  return getConfig().browser?.persistLogins !== false;
}

function scheduleSave(entry: PooledBrowser): void {
  if (!persistLogins() || entry.closed || entry.closing) return;
  if (entry.saveTimer) clearTimeout(entry.saveTimer);
  entry.saveTimer = setTimeout(() => {
    entry.saveTimer = undefined;
    // A call still running saves when it is done (finishCall schedules again).
    if (entry.inFlight > 0) return;
    void saveState(entry);
  }, SAVE_DELAY_MS);
  entry.saveTimer.unref?.();
}

/**
 * Reads the context's storage state out and writes it, sealed, to the person's state file. Skipped
 * when no call ran since the last save, unless `always` (the context is about to close), and while
 * the context may not hold the saved state: a context that lost its browser is empty, and saving
 * it would overwrite the logins it is about to get back. Never throws; a save that fails is tried
 * again after the next call.
 */
async function saveState(entry: PooledBrowser, { always = false }: { always?: boolean } = {}): Promise<void> {
  while (entry.saving) await entry.saving;
  const connection = entry.connection;
  if (!persistLogins() || !connection || (!entry.dirty && !always) || entry.restoreNeeded || entry.restoring) return;
  entry.dirty = false;
  const saving = (async () => {
    try {
      writeSealedState(entry.statePath, await readStorageState(connection));
      entry.lastSaveProblem = undefined;
    } catch (err) {
      entry.dirty = true;
      const problem = err instanceof Error ? err.message : String(err);
      // Once per kind of problem, not every few seconds while the person keeps working.
      if (problem !== entry.lastSaveProblem) log.warn({ err, account: entry.segment }, "Could not save a browser context's logins");
      entry.lastSaveProblem = problem;
    }
  })();
  entry.saving = saving;
  try {
    await saving;
  } finally {
    if (entry.saving === saving) entry.saving = undefined;
  }
}

/** Puts the saved logins back into the context when it may not hold them. Never throws: a context that cannot get them back starts empty. */
async function restoreIfNeeded(entry: PooledBrowser, connection: McpClientConnection): Promise<void> {
  if (!entry.restoreNeeded) return;
  if (!entry.restoring) {
    entry.restoring = (async () => {
      try {
        if (!persistLogins()) return;
        const state = readSealedState(entry.statePath, entry.segment);
        if (!state) return;
        const tool = runCodeTool(connection);
        if (!tool) {
          log.warn({ account: entry.segment }, "The playwright server offers no run-code tool; saved logins are not restored");
          return;
        }
        // `state` is JSON that was parsed and written again here, so it is a literal and nothing else.
        await runCode(connection, tool, `async (page) => { await page.context().setStorageState(${state}); return "restored"; }`);
      } catch (err) {
        log.warn({ err, account: entry.segment }, "Could not restore a browser context's logins; it starts without them");
      } finally {
        entry.restoreNeeded = false;
      }
    })().finally(() => {
      entry.restoring = undefined;
    });
  }
  await entry.restoring;
}

async function readStorageState(connection: McpClientConnection): Promise<string> {
  const tool = runCodeTool(connection);
  if (!tool) throw new Error("the playwright server offers no run-code tool to read its storage with");
  let text = await runCode(connection, tool, "async (page) => await page.context().storageState({ indexedDB: true })");
  if (text.length > MAX_STATE_CHARS) {
    text = await runCode(connection, tool, "async (page) => await page.context().storageState()");
  }
  if (text.length > MAX_STATE_CHARS) throw new Error(`the browser's storage state is ${text.length} characters, over the ${MAX_STATE_CHARS} kept`);
  const state: unknown = JSON.parse(text);
  if (!isStorageState(state)) throw new Error("the browser answered with something that is not a storage state");
  return JSON.stringify(state);
}

function runCodeTool(connection: McpClientConnection): string | undefined {
  return RUN_CODE_TOOLS.find((name) => connection.tools.some((tool) => tool.name === name));
}

/** Runs Playwright code in the person's server and returns the value it returned, as JSON text. */
async function runCode(connection: McpClientConnection, tool: string, code: string): Promise<string> {
  const result = await connection.client.callTool({ name: tool, arguments: { code } }, undefined, { timeout: STATE_CALL_TIMEOUT_MS });
  const output = ((result.content as Array<{ type: string; text?: string }> | undefined) ?? [])
    .map((item) => (item.type === "text" ? (item.text ?? "") : ""))
    .join("\n");
  if ((result as { isError?: boolean }).isError) throw new Error(output.slice(0, 300) || `${tool} failed`);
  const start = output.indexOf("### Result\n");
  if (start < 0) throw new Error(`${tool} answered without a result`);
  const body = output.slice(start + "### Result\n".length);
  const end = body.search(/\n#{1,4} /);
  return (end >= 0 ? body.slice(0, end) : body).trim();
}

function isStorageState(value: unknown): value is { cookies: unknown[]; origins: unknown[] } {
  if (!value || typeof value !== "object") return false;
  const state = value as { cookies?: unknown; origins?: unknown };
  return Array.isArray(state.cookies) && Array.isArray(state.origins);
}

function readSealedState(path: string, segment: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const state: unknown = JSON.parse(openWithStoreKey(readFileSync(path)));
    if (!isStorageState(state)) throw new Error("the file holds no storage state");
    return JSON.stringify(state);
  } catch (err) {
    log.warn({ err, account: segment }, "A browser context's saved logins could not be read; it starts without them");
    return undefined;
  }
}

function writeSealedState(path: string, state: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Written beside and renamed into place, so a crash mid-write never leaves half a file to restore from.
  const partial = `${path}.${process.pid}.partial`;
  writeFileSync(partial, sealWithStoreKey(state), { mode: 0o600 });
  renameSync(partial, path);
}
