/**
 * MCP server registry.
 * - Connects to all configured MCP servers at startup
 * - Registers each MCP tool as a native StarlingAI tool (name: mcp__<server>__<tool>)
 * - Routes tool calls to the right MCP server
 * - Handles graceful shutdown
 */
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { Jimp } from "jimp";
import { cleanupConfiguredDockerMcpContainers, connectMcpServer, type McpClientConnection, type McpTool } from "./client.js";
import { drainBrowserContextPool, leasePooledPlaywrightConnection, type PooledPlaywrightLease } from "./browser-pool.js";
import { BLENDER_NOT_DRAWING, BLENDER_PIXEL_TOOLS, blenderWindowDraws } from "./blender-window.js";
import { FILES_META, TIME_ZONE_META, fileArguments, keepCarriedOutputs, prepareCarriedCall, type CarriedCall } from "./carry-files.js";
import { personalMetaFor } from "./personal-meta.js";
import { mayCallAgain, mayHaveRun } from "./repeat-call.js";
import { registerTool, unregisterTool, warmToolEmbeddings, type ToolContext, type ToolResult } from "../tools/registry.js";
import { resolveWorkspaceWritePath } from "../tools/workspace-path.js";
import { requiresSandbox } from "../guardrails/tool-tiers.js";
import { decodesWithinDeclaredSize, readImageHeaderSize } from "../multimodal/image-generation.js";
import { getConfig } from "../config/loader.js";
import { currentRequestContext } from "../runtime/request-context.js";
import { validTimeZone } from "../runtime/user-time.js";
import { childLogger } from "../logger.js";
import { logAudit } from "../audit/logger.js";
import { markRuntimeComponentAttempt, markRuntimeComponentFailure, markRuntimeComponentSuccess } from "../runtime/status.js";
import { withSpan, traceContextCarrier, genAi } from "../observability/tracing.js";
import { SpanKind } from "@opentelemetry/api";

const log = childLogger("mcp:registry");

const _connections = new Map<string, McpClientConnection>();
const _serverToolNames = new Map<string, string[]>();
/**
 * Moves on each time a server is torn down or bridged. Connecting a server takes a while (a
 * docker server starts a container first), and a sync, a shutdown or another reconnect can
 * change the server in that time; a reconnect reads this when its connection comes back, so it
 * can tell its connection is no longer wanted.
 */
const _serverEpoch = new Map<string, number>();

export async function initMcpServers(): Promise<void> {
  await syncMcpServers();
}

export async function syncMcpServers(): Promise<void> {
  cancelFailedServerRetry();
  _connectedAlone = undefined;
  markRuntimeComponentAttempt("mcp");
  try {
    const config = getConfig();
    const servers = config.mcp?.servers ?? {};
    const desiredEntries = Object.entries(servers).filter(([, cfg]) => cfg.autoStart);
    const desiredNames = new Set(desiredEntries.map(([name]) => name));

    // The per-person browser contexts were started from the playwright server's config as it was;
    // they are closed (their logins saved) with the servers a sync restarts, and open again from
    // the new config on their person's next call. Before the cleanup below, which would remove
    // their containers from under them.
    await drainBrowserContextPool();

    if (_connections.size === 0) {
      await cleanupConfiguredDockerMcpContainers(desiredEntries.map(([, cfg]) => cfg));
    }

    for (const name of [..._connections.keys()]) {
      if (!desiredNames.has(name)) {
        await teardownServer(name);
      }
    }

    if (desiredEntries.length === 0) {
      log.debug("No MCP servers configured");
      markRuntimeComponentSuccess("mcp", { connected: 0, failed: 0, servers: [] });
      return;
    }

    const results = await Promise.allSettled(
      desiredEntries.map(async ([name, cfg]) => {
          await teardownServer(name);
          const conn = await connectMcpServer(name, cfg);
          await _bridgeServer(name, conn);
          return { name, toolCount: conn.tools.length };
        })
    );

    let ok = 0;
    let failed = 0;
    for (const r of results) {
      if (r.status === "fulfilled") {
        ok++;
        log.info({ server: r.value.name, tools: r.value.toolCount }, "MCP server ready");
      } else {
        failed++;
        log.error({ err: r.reason }, "MCP server failed to connect");
      }
    }

    log.info({ ok, failed }, "MCP servers initialized");
    if (failed > 0) {
      markRuntimeComponentSuccess("mcp", { connected: ok, failed, servers: [..._connections.keys()] }, { healthy: false, error: `${failed} MCP server(s) failed to connect` });
      scheduleFailedServerRetry();
    } else {
      markRuntimeComponentSuccess("mcp", { connected: ok, failed, servers: [..._connections.keys()] });
    }

    // Incrementally warm embeddings for the freshly-bridged tools so the
    // reranker can route to them on the very next turn.  A no-op when the
    // embedding provider is unavailable.
    const newToolNames: string[] = [];
    for (const r of results) {
      if (r.status === "fulfilled") {
        const names = _serverToolNames.get(r.value.name);
        if (names) newToolNames.push(...names);
      }
    }
    if (newToolNames.length > 0) {
      void warmToolEmbeddings(newToolNames).then((warm) => {
        if (warm.warmed > 0) {
          logAudit("tool_embeddings_warmed", {
            warmed: warm.warmed,
            skipped: warm.skipped,
            durationMs: warm.durationMs,
            source: "mcp_sync",
          });
        }
      }).catch(() => undefined);
    }
  } catch (err) {
    markRuntimeComponentFailure("mcp", err, { connected: _connections.size, servers: [..._connections.keys()] });
    throw err;
  }
}

export async function shutdownMcpServers(): Promise<void> {
  cancelFailedServerRetry();
  _connectedAlone = new Set();
  // The per-person browser contexts first: each saves its logins as it closes, the part a
  // shutdown cut short would lose.
  await drainBrowserContextPool();
  // A server that a reconnect is still connecting is not in _connections, so it is torn down
  // by name as well: that moves its epoch, and the reconnect closes what it opened instead of
  // bridging it after the shutdown.
  for (const name of new Set([..._connections.keys(), ..._serverEpoch.keys()])) {
    await teardownServer(name);
  }
}

export function getMcpConnections(): ReadonlyMap<string, McpClientConnection> {
  return _connections;
}

// ─── Pictures in an answer ──────────────────────────────────────────────────

interface McpContentPart { type: string; text?: string; data?: string; mimeType?: string }

const PICTURE_EXTENSIONS: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp" };
/** A screenshot of an 8K screen; a picture that declares more is kept, not decoded. */
const MAX_CHECKED_PIXELS = 40_000_000;

/**
 * Whether a picture is one flat colour. Blender's window screenshot of a minimized window is: the
 * agent read it as an empty scene. Undefined when the picture is not decoded (too large, a format
 * Jimp does not read, or a header the decode guard refuses).
 */
export async function isFlatPicture(bytes: Buffer): Promise<boolean | undefined> {
  const size = readImageHeaderSize(bytes);
  if (!size || size.width * size.height > MAX_CHECKED_PIXELS || !decodesWithinDeclaredSize(bytes)) return undefined;
  const image = await Jimp.read(bytes).catch(() => undefined);
  if (!image) return undefined;
  const { data } = image.bitmap;
  // Every 97th pixel: a prime stride lands on other columns in each row.
  for (let i = 4 * 97; i + 3 < data.length; i += 4 * 97) {
    for (let c = 0; c < 4; c++) if (Math.abs(data[i + c]! - data[c]!) > 2) return false;
  }
  return true;
}

/**
 * An MCP answer as the agent reads it. A picture in it was JSON text with the base64 inside, which
 * the tool-result cap cut into noise: no agent ever saw Blender's window. Each picture is kept as a
 * workspace file now, and the answer names it, for analyze_image to look at and the chat to show.
 */
export async function readMcpAnswer(
  parts: McpContentPart[],
  serverName: string,
  toolName: string,
  ctx: ToolContext | undefined,
): Promise<{ output: string; artifacts: Array<Record<string, unknown>> }> {
  const lines: string[] = [];
  const artifacts: Array<Record<string, unknown>> = [];
  const pictures = parts.filter((part) => part.type === "image");
  const base = `mcp/${serverName}_${toolName}_${Date.now()}`.replace(/[^a-z0-9_/]/gi, "_");
  for (const part of parts) {
    if (part.type === "text") { lines.push(part.text ?? ""); continue; }
    const extension = part.type === "image" && typeof part.data === "string" ? PICTURE_EXTENSIONS[part.mimeType ?? ""] : undefined;
    if (!extension) { lines.push(JSON.stringify(part)); continue; }
    if (!ctx?.workspacePath) { lines.push("(A picture came back; with no workspace it is not kept.)"); continue; }
    const index = pictures.indexOf(part);
    try {
      const bytes = Buffer.from(part.data!, "base64");
      const { resolved, relativePath } = resolveWorkspaceWritePath(`${base}${pictures.length > 1 ? `_${index + 1}` : ""}${extension}`, ctx.workspacePath);
      await mkdir(dirname(resolved), { recursive: true });
      await writeFile(resolved, bytes);
      const size = readImageHeaderSize(bytes);
      const flat = await isFlatPicture(bytes);
      lines.push(
        `Picture saved as ${relativePath}${size ? ` (${size.width}x${size.height})` : ""}. Pass it to analyze_image to see what it shows.`
        + (flat ? " It is one flat colour, so it shows nothing: a screenshot of a minimized window looks like this. Ask the user to bring the window up, then take it again." : ""),
      );
      artifacts.push({
        outputPath: relativePath,
        filename: basename(relativePath),
        contentType: part.mimeType,
        bytes: bytes.byteLength,
        ...(size ? { width: size.width, height: size.height } : {}),
        ...(flat ? { flat: true } : {}),
      });
    } catch (err) {
      lines.push(`(A picture came back but could not be kept: ${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return { output: lines.join("\n"), artifacts };
}

/** Fixed code in the desktop Blender, through its server's own code tool; the answer's text. */
async function runBlenderCode(connection: McpClientConnection, code: string): Promise<string> {
  const result = await connection.client.callTool({ name: "execute_blender_code", arguments: { code } });
  return ((result.content ?? []) as McpContentPart[]).map((part) => part.text ?? "").join("");
}

/** A screenshot of the desktop Blender, taken only once its window has drawn (mcp/blender-window.ts). */
async function screenshotOfDrawnWindow(
  take: () => Promise<ToolResult>,
  runCode: (code: string) => Promise<string>,
): Promise<ToolResult> {
  if (await blenderWindowDraws(runCode) === false) {
    return { success: false, output: "", error: BLENDER_NOT_DRAWING, rejectedBeforeEffect: true };
  }
  return take();
}

// ─── Tool bridge ─────────────────────────────────────────────────────────────

/**
 * What a tool that runs a program reports about the run, as the built-in ones do (tools/shell.ts):
 * the answer of a server whose tool is marked `requiresSandbox` means the program ran, and a run
 * that answered with an error produced nothing. Empty for every other tool.
 */
function ranProgram(toolName: string, outputChars: number): { programOutputChars?: number } {
  return requiresSandbox(toolName) ? { programOutputChars: outputChars } : {};
}

/**
 * Registers a bridged MCP tool as a native StarlingAI tool.
 * Tool name format: mcp__<serverName>__<toolName>
 * e.g.  mcp__playwright__browser_navigate, mcp__docker_gateway__node_code_sandbox
 */
function _registerBridgedTool(
  serverName: string,
  mcpToolName: string,
  description: string,
  inputSchema: Record<string, unknown>,
  conn: McpClientConnection
): string {
  // Sanitize: only allow alphanumeric + underscore in the compound name
  const safeName = `mcp__${serverName.replace(/[^a-z0-9_]/gi, "_")}__${mcpToolName.replace(/[^a-z0-9_]/gi, "_")}`;
  const fileRoles = fileArguments(inputSchema);

  try {
    const bridged = {
      async execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
        // A server that does not see the workspace gets the files the call names with it, and
        // sends back the files it writes (mcp/carry-files.ts); one that is given a person's
        // credentials gets that person's own (mcp/personal-meta.ts).
        const cfg = getConfig().mcp?.servers?.[serverName];
        const sentMeta: Record<string, unknown> = {};
        let carried: CarriedCall | undefined;
        if (cfg?.carryFiles) {
          const prepared = await prepareCarriedCall(args, fileRoles, ctx, typeof cfg.carryFiles === "object" ? cfg.carryFiles.maxBytes : undefined);
          if (!prepared.ok) return { success: false, output: "", error: prepared.error, rejectedBeforeEffect: true };
          carried = prepared.value;
          sentMeta[FILES_META] = carried.files;
          const timeZone = validTimeZone(currentRequestContext()?.userTimeZone);
          if (timeZone) sentMeta[TIME_ZONE_META] = timeZone;
        }
        try {
          Object.assign(sentMeta, personalMetaFor(cfg?.personalMeta, serverName, mcpToolName));
        } catch (err) {
          return { success: false, output: "", error: `The caller's credentials for ${serverName} could not be read: ${err instanceof Error ? err.message : String(err)}`, rejectedBeforeEffect: true };
        }
        const callArgs = carried?.args ?? args;
        const callOptions = cfg?.callTimeoutMs ? { timeout: cfg.callTimeoutMs } : undefined;
        const runCall = async (connection: McpClientConnection) =>
          // Wrap the remote call in its own span so an external MCP server's
          // latency is visible in the trace even if it ignores `_meta`, and
          // propagate W3C trace context via `params._meta` (the same mechanism
          // MCP itself uses for progress tokens) so a trace-aware MCP server can
          // stitch its spans into ours. `traceContextCarrier()` returns undefined
          // when tracing is off, so nothing is added on the default path.
          withSpan(
            "mcp.tools/call",
            {
              "mcp.server.name": serverName,
              "mcp.tool.name": mcpToolName,
              ...genAi.toolAttributes(mcpToolName),
            },
            async () => {
              const meta = { ...traceContextCarrier(), ...sentMeta };
              const result = await connection.client.callTool({
                name: mcpToolName,
                arguments: callArgs,
                ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
              }, undefined, callOptions);
              const parts = (result.content ?? []) as McpContentPart[];
              // Playwright's pictures stay in the answer: its guard reads the page a screenshot
              // shows only after the call, and a file kept before that check would hold an
              // internal page the guard then refuses (guardBrowserCall).
              if (serverName === "playwright") {
                const output = parts.map(c => (c.type === "text" ? (c.text ?? "") : JSON.stringify(c))).join("\n");
                return { success: true as const, output, metadata: { mcpServer: serverName, mcpTool: mcpToolName } };
              }
              // The server said the call failed: the agent reads its reason as a failure, not as an
              // answer to work from.
              if (result.isError) {
                const reason = parts.map((part) => (part.type === "text" ? part.text ?? "" : "")).join("\n").trim();
                return { success: false as const, output: "", error: reason || `${mcpToolName} failed without saying why.`, metadata: { mcpServer: serverName, mcpTool: mcpToolName, ...ranProgram(safeName, 0) } };
              }
              let rest = parts;
              const notes: string[] = [];
              const kept: Array<Record<string, unknown>> = [];
              if (carried) {
                const outputs = await keepCarriedOutputs(parts, carried, ctx);
                if (!outputs.ok) return { success: false as const, output: "", error: outputs.error, metadata: { mcpServer: serverName, mcpTool: mcpToolName } };
                rest = outputs.value.rest;
                notes.push(...outputs.value.notes);
                kept.push(...outputs.value.artifacts);
              }
              const { output, artifacts } = await readMcpAnswer(rest, serverName, mcpToolName, ctx);
              const all = [...kept, ...artifacts];
              return {
                success: true as const,
                output: [output, ...notes].filter(Boolean).join("\n"),
                metadata: { mcpServer: serverName, mcpTool: mcpToolName, ...ranProgram(safeName, output.trim().length), ...(all.length > 0 ? { artifacts: all } : {}) },
              };
            },
            SpanKind.CLIENT,
          );
        const failedCall = (what: string, err: unknown, tool: McpTool | undefined): ToolResult => (mayCallAgain(err, tool)
          ? { success: false, output: "", error: `${what}: ${String(err)}` }
          : { success: false, output: "", error: `${what}: ${String(err)}. ${mayHaveRun(mcpToolName, err)}.`, dispatchUncertain: true });
        const callWithOneReconnect = async (
          live: McpClientConnection,
          reconnect: () => Promise<McpClientConnection | null>,
        ): Promise<ToolResult> => {
          try {
            return await runCall(live);
          } catch (err) {
            // One lazy reconnect when the server dropped (config-gated, throttled), so a restarted MCP
            // server self-heals instead of every call staying dead.
            const reconnected = await reconnect();
            // The server came back with the tools it lists now, which need not include this one;
            // its tool is unregistered then, and the call is not retried on a server that no
            // longer offers it.
            if (reconnected && !reconnected.tools.some((tool) => tool.name === mcpToolName)) {
              return { success: false, output: "", error: `MCP call failed: ${String(err)}. After reconnecting, ${serverName} no longer offers ${mcpToolName}.` };
            }
            const listed = (reconnected ?? live).tools.find((tool) => tool.name === mcpToolName);
            if (!reconnected || !mayCallAgain(err, listed)) return failedCall("MCP call failed", err, listed);
            try { return await runCall(reconnected); }
            catch (retryErr) { return failedCall("MCP call failed after reconnect", retryErr, listed); }
          }
        };
        // With browser.isolation "per-user" a playwright call goes to the browser context of the
        // person the work is for, looked up now from the context this call runs in: the tool is
        // registered once for everyone, and a sub-agent's call must not reach whoever's browser
        // the registration saw (mcp/browser-pool.ts). Undefined in shared mode and for work that
        // runs for nobody, which keep the shared connection below.
        if (serverName === "playwright") {
          let pooled: PooledPlaywrightLease | undefined;
          try {
            pooled = await leasePooledPlaywrightConnection(mcpToolName, args);
          } catch (err) {
            return { success: false, output: "", error: `MCP call failed: ${err instanceof Error ? err.message : String(err)}` };
          }
          if (pooled) {
            let result: ToolResult | undefined;
            try {
              result = await callWithOneReconnect(pooled.connection, pooled.reconnect);
              return result;
            } finally {
              // The server reports a browser that went away as an answer under "### Error".
              const failure = !result ? "the call threw" : !result.success ? result.error : result.output.startsWith("### Error") ? result.output : undefined;
              pooled.release(failure);
            }
          }
        }
        // Re-fetch connection in case of reconnect
        const live = _connections.get(serverName) ?? conn;
        return callWithOneReconnect(live, () => reconnectAfterFailedCall(serverName));
      },
    };
    registerTool({
      name: safeName,
      description: `[MCP:${serverName}] ${description}`,
      parameters: inputSchema,
      execute: (args, ctx) => serverName === "playwright"
        ? guardBrowserCall(mcpToolName, args, () => bridged.execute(args, ctx))
        : serverName === "blender" && BLENDER_PIXEL_TOOLS.test(mcpToolName)
          ? screenshotOfDrawnWindow(() => bridged.execute(args, ctx), (code) => runBlenderCode(_connections.get(serverName) ?? conn, code))
          : bridged.execute(args, ctx),
    });
    log.debug({ safeName, serverName, mcpToolName }, "Bridged MCP tool registered");
  } catch (err) {
    log.warn({ err, safeName }, "Could not register bridged MCP tool — check tool-tiers");
  }

  return safeName;
}

/**
 * The playwright server drives the gateway's shared browser, and its bridged tools reached it
 * unchecked: mcp__playwright__browser_navigate opened http://10.0.0.5/ as asked, and a page a
 * redirect or script had moved there came back in the answer. They now take the checks the
 * gateway's own browser tools take: the URL before a navigation, and the page an answer reports
 * (or, for an answer of the page that reports none, such as a screenshot, the tab's address read
 * now), which ends the call and sends the tab to about:blank when the guard refuses it.
 */
async function guardBrowserCall(mcpToolName: string, args: Record<string, unknown>, call: () => Promise<ToolResult>): Promise<ToolResult> {
  const { checkUrlSsrf, leaveRefusedPage, refusedBrowserAnswer } = await import("../tools/web.js");
  const url = args["url"];
  if (mcpToolName === "browser_navigate" && typeof url === "string" && url.trim()) {
    const blocked = await checkUrlSsrf(url);
    if (blocked) return { success: false, output: "", error: `Refusing to navigate the browser: ${blocked}.` };
  }
  const result = await call();
  if (!result.success) return result;
  const refused = await refusedBrowserAnswer([result.output]);
  if (!refused) return result;
  await leaveRefusedPage();
  return { success: false, output: "", error: `Refusing to show the page the browser is on: ${refused}. The browser was sent to about:blank.` };
}

// Per-server reconnect throttle so a flapping server can't trigger a reconnect storm.
const _reconnectThrottle = new Map<string, number>();
const MCP_RECONNECT_THROTTLE_MS = 10_000;

/**
 * The server connected again after a call to it failed: when mcp.autoReconnect is on, once per
 * MCP_RECONNECT_THROTTLE_MS per server. Null when it was not tried or did not connect. Every
 * caller of a server goes through here, the bridged mcp__<server>__* tools and the gateway's own
 * browser tools alike (tools/multimodal.ts callPlaywrightTool). A person's own browser context
 * (browser.isolation "per-user") is reconnected by its pool instead (mcp/browser-pool.ts).
 *
 * A server that does not answer now is torn down with its tools, so no later call can bring it back:
 * it goes to the retry a server gets that was missing at boot. One call that met the calculation
 * service during its restart would have left every calculation without it until the next gateway start.
 */
export async function reconnectAfterFailedCall(serverName: string): Promise<McpClientConnection | null> {
  if (!getConfig().mcp?.autoReconnect) return null;
  const last = _reconnectThrottle.get(serverName) ?? 0;
  if (Date.now() - last < MCP_RECONNECT_THROTTLE_MS) return null;
  _reconnectThrottle.set(serverName, Date.now());
  const conn = await reconnectServer(serverName);
  if (!conn && unconnectedServers().includes(serverName)) {
    markRuntimeComponentSuccess(
      "mcp",
      { connected: _connections.size, failed: unconnectedServers().length, servers: [..._connections.keys()] },
      { healthy: false, error: `${serverName} did not reconnect after a failed tool call` },
    );
    // From the start, also when the retry for another server is pending: that one may have been waiting
    // for hours and be at five minutes, and a service that restarts is back within seconds.
    _retryRound = 0;
    scheduleFailedServerRetry();
  }
  return conn;
}

/**
 * Connect one configured server and leave the others alone, for a process that runs turns without the
 * gateway's fleet (the harness lab): a sync there would first remove the live gateway's own browser
 * container (cleanupConfiguredDockerMcpContainers). Whether it is connected afterwards. Tried and
 * failed is recorded as such, so an agent that works only with its tools is not offered.
 */
export async function connectConfiguredMcpServer(name: string, why: string): Promise<boolean> {
  _connectedAlone?.add(name);
  markRuntimeComponentAttempt("mcp");
  const connected = await reconnectServer(name, why) !== null;
  const state = { connected: _connections.size, failed: connected ? 0 : 1, servers: [..._connections.keys()] };
  markRuntimeComponentSuccess("mcp", state, connected ? undefined : { healthy: false, error: `${name} did not connect` });
  return connected;
}

/**
 * Reconnect a SINGLE bridged server (not the whole fleet) after a failed call.
 *
 * The teardown unregisters the server's mcp__<server>__* tools, and the reconnect used to set only
 * the new connection: agents lost those tools until the next sync or a gateway restart. A
 * reconnect that succeeds now bridges the server again as a sync does, with the tools the server
 * lists now and the browser guard on the playwright ones. One that does not succeed leaves the
 * server torn down, with none of its tools registered: the connect failed, the config no longer
 * starts the server, or a sync, a shutdown or another reconnect changed the server while this
 * one was connecting, in which case the new connection is closed. When this reconnect's connection
 * comes back first and a sync that tore the server down is still connecting, the sync's bridge
 * replaces and closes it when the sync's own connection comes back.
 */
async function reconnectServer(name: string, why = "after a failed tool call"): Promise<McpClientConnection | null> {
  await teardownServer(name);
  const epoch = _serverEpoch.get(name);
  const cfg = getConfig().mcp?.servers?.[name];
  if (!cfg?.autoStart) return null;
  let conn: McpClientConnection;
  try {
    conn = await connectMcpServer(name, cfg);
  } catch (err) {
    log.warn({ err, server: name }, "MCP server reconnect failed");
    return null;
  }
  if (_serverEpoch.get(name) !== epoch || !getConfig().mcp?.servers?.[name]?.autoStart) {
    try {
      await conn.disconnect();
    } catch (err) {
      log.warn({ err, server: name }, "Error disconnecting MCP server");
    }
    log.info({ server: name }, "MCP server changed while it was reconnecting; the new connection was closed");
    return null;
  }
  await _bridgeServer(name, conn);
  log.info({ server: name, tools: conn.tools.length }, `MCP server reconnected ${why}`);
  return conn;
}

/**
 * A server that failed to connect is tried again, alone, after 30 s, then twice as long each time up to
 * 5 min, until it connects or a sync or a shutdown takes over. The gateway used to connect its servers
 * at boot and on an mcp config reload only, so a server whose host came up after the gateway — a
 * companion stack started next to a running gateway (2026-10-12) — stayed failed, its tools missing,
 * until the gateway was recreated. Each attempt is reconnectServer's, so a sync that changes the
 * server meanwhile wins, and the servers already connected are not touched.
 */
const MCP_RETRY_BASE_MS = 30_000;
const MCP_RETRY_MAX_MS = 300_000;
let _retryTimer: ReturnType<typeof setTimeout> | undefined;
let _retryRound = 0;

function cancelFailedServerRetry(): void {
  if (_retryTimer) clearTimeout(_retryTimer);
  _retryTimer = undefined;
  _retryRound = 0;
}

function scheduleFailedServerRetry(): void {
  if (_retryTimer) clearTimeout(_retryTimer);
  const delay = Math.min(MCP_RETRY_MAX_MS, MCP_RETRY_BASE_MS * 2 ** _retryRound);
  _retryRound += 1;
  _retryTimer = setTimeout(() => {
    _retryTimer = undefined;
    void retryFailedServers().catch((err) => log.warn({ err }, "MCP retry of failed servers failed"));
  }, delay);
  _retryTimer.unref?.();
}

/**
 * The servers connected one by one (connectConfiguredMcpServer) in a process that has not synced the
 * fleet; undefined once it has. The retry keeps to them: without it, one call of the harness lab that
 * met the calculation service during its restart had the lab start every server of the gateway, the
 * browser containers among them.
 */
let _connectedAlone: Set<string> | undefined = new Set();

/** The configured autoStart servers this process is to have and has no connection to. */
function unconnectedServers(): string[] {
  return Object.entries(getConfig().mcp?.servers ?? {})
    .filter(([name, cfg]) => cfg.autoStart && !_connections.has(name) && (_connectedAlone?.has(name) ?? true))
    .map(([name]) => name);
}

async function retryFailedServers(): Promise<void> {
  const missing = unconnectedServers();
  if (missing.length === 0) {
    _retryRound = 0;
    return;
  }
  const toolNames: string[] = [];
  for (const name of missing) {
    const conn = await reconnectServer(name, "on retry after it failed to connect");
    if (conn) toolNames.push(...(_serverToolNames.get(name) ?? []));
  }
  const failed = unconnectedServers().length;
  const state = { connected: _connections.size, failed, servers: [..._connections.keys()] };
  if (failed > 0) {
    markRuntimeComponentSuccess("mcp", state, { healthy: false, error: `${failed} MCP server(s) failed to connect` });
    scheduleFailedServerRetry();
  } else {
    markRuntimeComponentSuccess("mcp", state);
    _retryRound = 0;
  }
  if (toolNames.length > 0) {
    void warmToolEmbeddings(toolNames).then((warm) => {
      if (warm.warmed > 0) {
        logAudit("tool_embeddings_warmed", { warmed: warm.warmed, skipped: warm.skipped, durationMs: warm.durationMs, source: "mcp_retry" });
      }
    }).catch(() => undefined);
  }
}

/**
 * Makes `conn` the server's connection and registers the tools it lists as mcp__<server>__*.
 *
 * A sync bridges the server as soon as its connect comes back, and in that time a reconnect, or
 * another sync, may have bridged the server already. That connection used to be overwritten and
 * never closed, so a docker server's container kept running, and a tool that only it listed stayed
 * registered. Now the connection already there is replaced in one step: its tools are unregistered
 * before this connection's are registered, and it is closed afterwards.
 */
/**
 * Browser tools that hand out a context's session state: its cookies, local and session storage,
 * the whole storage state. @playwright/mcp offers them with `--caps storage`; bridged, any agent,
 * or a page that talks one round, could read and copy every signed-in session. They are never
 * bridged, whatever the server's args say. The browser pool saves and restores logins itself,
 * without them (mcp/browser-pool.ts).
 */
const SESSION_STATE_TOOL_RE = /^browser_(?:cookie_|localstorage_|sessionstorage_|storage_state$|set_storage_state$)/;

async function _bridgeServer(name: string, conn: McpClientConnection): Promise<void> {
  const replaced = _connections.get(name);
  for (const toolName of _serverToolNames.get(name) ?? []) {
    unregisterTool(toolName);
  }
  _connections.set(name, conn);
  const toolNames: string[] = [];
  const excluded = new Set(getConfig().mcp?.servers?.[name]?.excludeTools ?? []);
  for (const tool of conn.tools) {
    if (SESSION_STATE_TOOL_RE.test(tool.name)) {
      log.info({ server: name, tool: tool.name }, "Not bridged: it hands out the browser's session state");
      continue;
    }
    if (excluded.has(tool.name)) {
      log.info({ server: name, tool: tool.name }, "Not bridged: the server's config excludes it");
      continue;
    }
    toolNames.push(_registerBridgedTool(name, tool.name, tool.description, tool.inputSchema, conn));
  }
  _serverToolNames.set(name, toolNames);
  _serverEpoch.set(name, (_serverEpoch.get(name) ?? 0) + 1);
  if (replaced && replaced !== conn) {
    try {
      await replaced.disconnect();
      log.info({ server: name }, "MCP server's earlier connection closed; a newer one replaced it");
    } catch (err) {
      log.warn({ err, server: name }, "Error disconnecting MCP server");
    }
  }
}

async function teardownServer(name: string): Promise<void> {
  _serverEpoch.set(name, (_serverEpoch.get(name) ?? 0) + 1);
  const conn = _connections.get(name);
  if (conn) {
    try {
      await conn.disconnect();
      log.info({ server: name }, "MCP server disconnected");
    } catch (err) {
      log.warn({ err, server: name }, "Error disconnecting MCP server");
    }
    // Closing takes a while (a docker server's container is removed), and a sync can bridge the
    // server in that time. This teardown then removed that newer connection and its tools, leaving
    // the connection open with nothing holding it. The bridge has already replaced this connection
    // and unregistered its tools, and another teardown that took it out has done the same, so
    // what the server has now is left alone.
    if (_connections.get(name) !== conn) return;
    _connections.delete(name);
  }

  const toolNames = _serverToolNames.get(name) ?? [];
  for (const toolName of toolNames) {
    unregisterTool(toolName);
  }
  _serverToolNames.delete(name);
}
