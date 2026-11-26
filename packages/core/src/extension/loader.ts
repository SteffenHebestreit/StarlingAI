/**
 * Core-extension loader — discovers `src/extensions/<name>/index.{ts,js}`
 * directories at boot, validates their manifests, and registers everything
 * they declare (tools + tiers, audit events, roles, guardrail hooks, routes,
 * route and RPC policies, lifecycle hooks), in every process that runs agents:
 * the gateway, the standalone scene worker and the MCP stdio server.
 *
 * Failure semantics mirror the plugin loader: a broken extension is logged +
 * audited (`extension_load_failed`) and skipped; the gateway keeps booting.
 * Extensions are repo code — a compile-time error surfaces in CI long before
 * this loader runs — so runtime failures here are config/IO problems. A
 * skipped extension's roles go with it: under multi-user auth an account
 * holding one of them cannot sign in until the extension loads again or the
 * account's role is changed (gateway/auth.ts declaredRole; it used to sign in
 * as operator). So a mistake in one of the parts that decide access does not
 * skip the extension, which would lock its accounts out over one entry. It is
 * logged and fails closed instead:
 *   - a malformed route policy refuses every caller on its path;
 *   - a malformed RPC policy refuses its method, or every method, to every
 *     caller;
 *   - a tool whose `refuse` is not a function, or whose approval policy is
 *     malformed, is not registered;
 *   - an `authorizeToolCall` or `authorizeAgentRun` that is not a function
 *     refuses every tool call or agent run;
 *   - a `modelEndpointPolicy` without a `check` function refuses every
 *     model endpoint.
 *
 * Discovery root resolution:
 *   1. `SAI_EXTENSIONS_DIR` env var (tests / unusual layouts)
 *   2. `<this module's dir>/../extensions` — works for both `src/` (tsx,
 *      vitest) and compiled `dist/` because the tree shape is identical.
 * Directory names starting with `_` or `.` are skipped (the shipped
 * `_example` reference extension stays dormant).
 *
 * Every process that runs agents loads them: the gateway, the standalone scene
 * worker and the stdio MCP server (startCoreExtensions). A process without them
 * would run agents without the fork's tools, guardrails and LLM boundary. A
 * product that must not run so names its extensions in product.json
 * (`requiredExtensions`); assertRequiredExtensions() then refuses the start.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { childLogger } from "../logger.js";
import { flushAuditLog, logAudit } from "../audit/logger.js";
import { getConfig } from "../config/loader.js";
import { PRODUCT } from "../product/index.js";
import { registerTool, registerToolCallAuthorizer, type ToolHandler } from "../tools/registry.js";
import { ToolTier, registerExtensionToolTier } from "../guardrails/tool-tiers.js";
import { registerExtensionGroup } from "../tools/groups.js";
import { registerManifestRoutePolicies, routePolicyUnknownRoles } from "../gateway/route-policies.js";
import { registerManifestRpcPolicies } from "../gateway/rpc-policy.js";
import { registerExtensionToolKeywords } from "../providers/embeddings.js";
import { registerLlmBoundaryTransformer } from "../providers/llm-boundary.js";
import { markExtensionRegistered, registerModelEndpointPolicy } from "../providers/endpoint-policy.js";
import {
  EXTENSION_AUDIT_EVENT_PATTERN,
  EXTENSION_NAME_PATTERN,
  _recordLoadedExtension,
  listExtensionRoles,
  type CoreExtension,
  type CoreExtensionContext,
  type ExtensionHost,
  type ExtensionRouteApp,
  type ExtensionToolDef,
} from "./index.js";

const log = childLogger("extension-loader");

interface ActiveExtension {
  ext: CoreExtension;
  ctx: CoreExtensionContext & { config: unknown };
  /** Set when configSchema validation failed — boot is skipped. */
  configError?: string;
  /** Set when the boot hook threw. */
  bootError?: string;
  booted: boolean;
}

const _active: ActiveExtension[] = [];
/** Extensions whose import or manifest failed, by directory name (for the required check). */
const _loadFailures = new Map<string, string>();
let _host: ExtensionHost = "gateway";

/**
 * Default extension importer — native ESM `import()` against a file:// URL so
 * Windows paths work and the module runs in real module context. Tests swap
 * this out via {@link setExtensionImporterForTests} (vitest's vite-node
 * cannot natively import files outside its project root).
 */
type ExtensionImporter = (entryPath: string) => Promise<{ default?: unknown }>;

async function defaultExtensionImporter(entryPath: string): Promise<{ default?: unknown }> {
  const url = pathToFileURL(entryPath).href;
  return (await import(/* @vite-ignore */ url)) as { default?: unknown };
}

let _importer: ExtensionImporter = defaultExtensionImporter;

/** Test hook: replace (or with null, restore) the module importer. */
export function setExtensionImporterForTests(importer: ExtensionImporter | null): void {
  _importer = importer ?? defaultExtensionImporter;
}

export function resolveExtensionsDir(): string {
  const fromEnv = process.env["SAI_EXTENSIONS_DIR"];
  if (fromEnv?.trim()) {
    return isAbsolute(fromEnv) ? fromEnv : resolve(process.cwd(), fromEnv);
  }
  return fileURLToPath(new URL("../extensions", import.meta.url));
}

function discoverEntryFiles(dir: string): Array<{ name: string; entry: string }> {
  if (!existsSync(dir)) return [];
  const out: Array<{ name: string; entry: string }> = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith("_") || name.startsWith(".")) continue;
    const sub = join(dir, name);
    if (!statSync(sub).isDirectory()) continue;
    // Compiled output first (dist), then source (tsx/vitest runs on src).
    const entry = ["index.js", "index.mjs", "index.ts"]
      .map((f) => join(sub, f))
      .find((p) => existsSync(p));
    if (entry) out.push({ name, entry });
    else log.warn({ dir: sub }, "extension directory has no index entry — skipped");
  }
  return out;
}

/** Role names as the manifest's own `roles` must spell them. */
const ROLE_NAME_PATTERN = /^[a-z][a-z0-9_-]{1,32}$/;

/**
 * What is wrong with a tool's approval policy, or null when it has a well-formed one or none. A
 * policy goes only on a tool that asks for approval on every call, and names at least one role. The
 * roles need not be this extension's: built-in ones and another extension's count, and are matched
 * when a call is decided, by which time every extension has loaded.
 */
function approvalPolicyProblem(tool: ExtensionToolDef): string | null {
  const approval: unknown = tool.approval;
  if (approval === undefined) return null;
  if (typeof approval !== "object" || approval === null) return "approval must be an object";
  const { approverRoles, distinctApprover } = approval as { approverRoles?: unknown; distinctApprover?: unknown };
  if (tool.requiresPerCallApproval !== true) return "approval needs requiresPerCallApproval: true";
  if (!Array.isArray(approverRoles) || approverRoles.length === 0) return "approval.approverRoles must list at least one role";
  for (const role of approverRoles) {
    if (typeof role !== "string" || !ROLE_NAME_PATTERN.test(role)) return `invalid approver role ${JSON.stringify(role)}`;
  }
  if (distinctApprover !== undefined && typeof distinctApprover !== "boolean") return "approval.distinctApprover must be a boolean";
  return null;
}

function validateManifest(dirName: string, ext: unknown): asserts ext is CoreExtension {
  if (typeof ext !== "object" || ext === null) throw new Error("default export is not an object");
  const e = ext as Partial<CoreExtension>;
  if (typeof e.name !== "string" || !EXTENSION_NAME_PATTERN.test(e.name)) {
    throw new Error(`invalid extension name ${JSON.stringify(e.name)} (must match ${EXTENSION_NAME_PATTERN})`);
  }
  if (e.name !== dirName) {
    throw new Error(`extension name "${e.name}" must match its directory name "${dirName}"`);
  }
  if (typeof e.version !== "string" || !e.version.trim()) throw new Error("missing version");
  for (const tool of e.tools ?? []) {
    if (typeof tool.name !== "string" || !/^[a-z][a-z0-9_]{1,48}$/.test(tool.name)) {
      throw new Error(`invalid tool name ${JSON.stringify(tool.name)}`);
    }
    if (typeof tool.execute !== "function") throw new Error(`tool ${tool.name}: execute is not a function`);
    if (tool.tier === undefined || tool.tier < ToolTier.ZERO_READ_ONLY || tool.tier >= ToolTier.FOUR_BLOCKED) {
      throw new Error(`tool ${tool.name}: tier must be 0–3`);
    }
  }
  for (const event of e.auditEvents ?? []) {
    if (!EXTENSION_AUDIT_EVENT_PATTERN.test(event)) {
      throw new Error(`invalid audit event name ${JSON.stringify(event)}`);
    }
  }
  for (const role of e.roles ?? []) {
    if (typeof role.name !== "string" || !ROLE_NAME_PATTERN.test(role.name)) {
      throw new Error(`invalid role name ${JSON.stringify(role.name)}`);
    }
    if (typeof role.rank !== "number") throw new Error(`role ${role.name}: rank must be a number`);
  }
}

/**
 * What keeps one of a manifest's tools from being registered, or null. A mistake in a part of the
 * tool that decides whether a call may run fails closed (see the module comment): the tool is left
 * out, so nothing calls it until the mistake is fixed, and the rest of the extension loads.
 */
function toolProblem(tool: ExtensionToolDef): string | null {
  if (tool.refuse !== undefined && typeof tool.refuse !== "function") return "refuse is not a function";
  // Registered without its policy, the tool would ask whoever its callback reaches; with a policy no
  // one can satisfy, every call would wait for an approver who never comes.
  return approvalPolicyProblem(tool);
}

function registerExtension(ext: CoreExtension, source: string): void {
  // Group first so config-driven disabling recognizes the extension's group
  // name without warnings.
  registerExtensionGroup(ext.name);

  // A malformed policy does not fail the load: the extension's roles would go with it, and every
  // account holding one of them would be locked out (a role nobody declares signs nobody in). It is
  // logged, and refuses every caller on its path instead (route-policies.ts
  // registerManifestRoutePolicies).
  for (const problem of registerManifestRoutePolicies(ext.name, ext.routePolicies)) {
    log.error({ extension: ext.name, problem }, "extension route policy is malformed");
  }

  if (ext.toolKeywords?.length) {
    registerExtensionToolKeywords(ext.toolKeywords);
  }

  if (ext.llmBoundary) {
    registerLlmBoundaryTransformer(ext.name, ext.llmBoundary);
  }

  // A policy only restricts, so one left behind by an extension that fails further down still only refuses (as a
  // route policy). One without a check function does not fail the load (module comment): asked, it throws, and a
  // policy that throws refuses the endpoint, so it refuses every one.
  if (ext.modelEndpointPolicy !== undefined) {
    if (typeof (ext.modelEndpointPolicy as { check?: unknown } | null)?.check !== "function") {
      log.error({ extension: ext.name }, "extension modelEndpointPolicy has no check function; it refuses every model endpoint until it is fixed");
    }
    registerModelEndpointPolicy(ext.name, ext.modelEndpointPolicy);
  }

  const toolNames: string[] = [];
  for (const tool of ext.tools ?? []) {
    const problem = toolProblem(tool);
    if (problem) {
      log.error({ extension: ext.name, tool: tool.name, problem }, "extension tool is malformed; it is not registered until it is fixed");
      continue;
    }
    // Tier BEFORE registerTool — unknown names are BLOCKED and would throw.
    registerExtensionToolTier(
      tool.name,
      {
        tier: tool.tier,
        description: tool.description,
        requiresPerCallApproval: tool.requiresPerCallApproval ?? false,
        requiresSandbox: tool.requiresSandbox ?? false,
        ...(tool.approval ? { approval: tool.approval } : {}),
      },
      ext.name,
    );
    const handler: ToolHandler = {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      execute: tool.execute,
      // Checked before the approval prompt, as for a built-in; dropped here, a tool could refuse
      // only from execute, after the person had approved the call.
      ...(tool.refuse ? { refuse: tool.refuse } : {}),
      ...(tool.effect ? { effect: tool.effect } : {}),
      group: tool.group ?? ext.name,
      ...(tool.embeddingDescription ? { embeddingDescription: tool.embeddingDescription } : {}),
      ...(tool.costHint ? { costHint: tool.costHint } : {}),
      ...(tool.latencyHint ? { latencyHint: tool.latencyHint } : {}),
      ...(tool.timeoutMs ? { timeoutMs: tool.timeoutMs } : {}),
    };
    registerTool(handler);
    toolNames.push(tool.name);
  }

  // After the tools, the last step that can throw: an extension that fails to load is skipped, and
  // its veto must not stay behind to refuse every call. One that is not a function cannot say which
  // calls it lets through, so it refuses every call instead of failing the load (module comment).
  if (typeof ext.authorizeToolCall === "function") {
    registerToolCallAuthorizer(ext.name, ext.authorizeToolCall);
  } else if (ext.authorizeToolCall !== undefined) {
    log.error({ extension: ext.name }, "extension authorizeToolCall is not a function; it refuses every tool call until it is fixed");
    registerToolCallAuthorizer(ext.name, ({ name }) => `Tool '${name}' was refused: the ${ext.name} extension's authorizeToolCall is not a function.`);
  }

  const ctx: ActiveExtension["ctx"] = {
    name: ext.name,
    host: _host,
    log: childLogger(`ext:${ext.name}`),
    config: undefined,
  };

  // An authorizeAgentRun that is not a function refuses every agent run instead of failing the load
  // (module comment): called, it would throw on every run, and a hook that throws refuses the run.
  let recorded = ext;
  if (typeof ext.authorizeAgentRun !== "function" && ext.authorizeAgentRun !== undefined) {
    log.error({ extension: ext.name }, "extension authorizeAgentRun is not a function; it refuses every agent run until it is fixed");
    recorded = { ...ext, authorizeAgentRun: ({ agentName }) => `Agent ${agentName} cannot run: the ${ext.name} extension's authorizeAgentRun is not a function` };
  }
  _recordLoadedExtension(
    {
      name: ext.name,
      version: ext.version,
      ...(ext.description ? { description: ext.description } : {}),
      toolNames,
      auditEvents: (ext.auditEvents ?? []).map((e) => `${ext.name}.${e}`),
      roles: ext.roles ?? [],
      loadedAt: new Date().toISOString(),
      source,
    },
    recorded,
  );

  // Last, once nothing above can throw any more: a `roles` policy replaces a method's default
  // minimum role, so one left behind by an extension that failed to load (a tool that shadows a
  // built-in, a second authProvider) opened methods to roles nobody vetted. A route policy only
  // adds a gate, so one left behind only restricts. A malformed RPC policy does not fail the load,
  // as for route policies: it is logged, and refuses its method, or every method, to every caller
  // (rpc-policy.ts registerManifestRpcPolicies).
  for (const problem of registerManifestRpcPolicies(ext.name, ext.rpcPolicies)) {
    log.error({ extension: ext.name, problem }, "extension rpc policy is malformed");
  }

  // Active (booted, its routes mounted, counted by the required check) only once nothing above threw: an extension
  // whose registration failed half way must not pass assertRequiredExtensions as loaded.
  _active.push({ ext, ctx, booted: false });
  // Last: from here on the required-extension gate lets this process call models (providers/endpoint-policy.ts).
  markExtensionRegistered(ext.name);
}

/**
 * Discover + register all extensions. Idempotent per process (a second call
 * skips already-loaded names). Returns load counters for startup logging.
 * `host` names the process (default the gateway); it reaches every extension
 * as `ctx.host`.
 */
export async function loadCoreExtensions(options: { host?: ExtensionHost } = {}): Promise<{ loaded: number; failed: number; dir: string }> {
  if (_active.length === 0) _host = options.host ?? "gateway";
  const dir = resolveExtensionsDir();
  let loaded = 0;
  let failed = 0;
  for (const { name, entry } of discoverEntryFiles(dir)) {
    if (_active.some((a) => a.ext.name === name)) continue;
    try {
      const mod = await _importer(entry);
      validateManifest(name, mod.default);
      registerExtension(mod.default, entry);
      _loadFailures.delete(name);
      loaded++;
      log.info({ extension: name, tools: mod.default.tools?.length ?? 0 }, "core extension loaded");
      logAudit("extension_loaded", { extension: name, source: entry });
    } catch (err) {
      failed++;
      _loadFailures.set(name, String(err));
      log.error({ extension: name, entry, err }, "core extension failed to load — skipped");
      logAudit("extension_load_failed", { extension: name, source: entry, error: String(err) }, { severity: "error" });
    }
  }
  // Once every extension's roles are known: a policy naming a role nobody can hold refuses nobody by
  // it (a deny list) or admits nobody by it (a roles list). A typo, or the role of an extension that
  // did not load.
  for (const { source, method, pattern, unknownRoles } of routePolicyUnknownRoles(listExtensionRoles().map((role) => role.name))) {
    log.error({ extension: source, ...(method ? { method } : {}), pattern, unknownRoles }, "route policy names a role no one holds");
  }
  return { loaded, failed, dir };
}

/**
 * Mount every loaded extension's routes. Called by createGateway() AFTER all
 * core routes so extensions cannot shadow core endpoints.
 */
export function mountExtensionRoutes(app: ExtensionRouteApp): void {
  for (const active of _active) {
    if (!active.ext.registerRoutes) continue;
    try {
      active.ext.registerRoutes(app, active.ctx);
    } catch (err) {
      log.error({ extension: active.ext.name, err }, "extension route registration failed — its routes are unavailable");
    }
  }
}

/**
 * Validate config slices and run boot hooks. Call once during startup, after
 * core subsystems (graph/vector stores, providers) are initialized and before
 * the gateway starts listening.
 */
export async function runExtensionBoot(): Promise<void> {
  for (const active of _active) {
    if (active.booted) continue;
    const { ext, ctx } = active;
    const slice = (getConfig() as { extensions?: Record<string, unknown> }).extensions?.[ext.name];
    try {
      (ctx as { config: unknown }).config = ext.configSchema ? ext.configSchema.parse(slice ?? {}) : slice;
    } catch (err) {
      active.configError = String(err);
      log.error(
        { extension: ext.name, err },
        `extensions.${ext.name} config is invalid — boot hook skipped, extension may misbehave`,
      );
      logAudit("extension_load_failed", { extension: ext.name, phase: "config", error: String(err) }, { severity: "error" });
      continue;
    }
    try {
      await ext.boot?.(ctx);
      active.booted = true;
      delete active.bootError;
    } catch (err) {
      active.bootError = String(err);
      log.error({ extension: ext.name, err }, "extension boot hook failed — continuing startup");
      logAudit("extension_load_failed", { extension: ext.name, phase: "boot", error: String(err) }, { severity: "error" });
    }
  }
}

/**
 * Why each of `required` (default: product.json requiredExtensions) is not available in this process: not
 * found, failed to load, config invalid, boot failed, or not booted yet. Empty when all are loaded and booted.
 */
export function requiredExtensionProblems(required: readonly string[] = PRODUCT.requiredExtensions): string[] {
  const problems: string[] = [];
  for (const name of required) {
    const active = _active.find((a) => a.ext.name === name);
    const failure = _loadFailures.get(name);
    if (failure !== undefined) {
      problems.push(`${name}: failed to load (${failure})`);
    } else if (!active) {
      problems.push(`${name}: not found in ${resolveExtensionsDir()}`);
    } else if (active.configError) {
      problems.push(`${name}: config extensions.${name} is invalid (${active.configError})`);
    } else if (active.bootError) {
      problems.push(`${name}: boot hook failed (${active.bootError})`);
    } else if (!active.booted) {
      problems.push(`${name}: not booted`);
    }
  }
  return problems;
}

/**
 * Refuse the start when a required extension is not available (requiredExtensionProblems). Call after
 * runExtensionBoot() and before the process serves, runs a job, a channel or a tool call. Logged, audited
 * (`extension_load_failed`) and the audit flushed, then thrown: every entry point exits on it at once, and an
 * audit row still queued would be lost.
 */
export async function assertRequiredExtensions(required: readonly string[] = PRODUCT.requiredExtensions): Promise<void> {
  const problems = requiredExtensionProblems(required);
  if (problems.length === 0) return;
  const message =
    `${PRODUCT.name} does not start without its required core extensions (product.json requiredExtensions): ` +
    `${problems.join("; ")}. Agents would run without their tools, guardrails and LLM boundary.`;
  log.fatal({ host: _host, problems }, message);
  logAudit("extension_load_failed", { required: true, host: _host, problems }, { severity: "error" });
  try {
    await flushAuditLog();
  } catch {
    // The refusal stands whether or not the audit row could be written.
  }
  throw new Error(message);
}

/**
 * Load, boot and check the extensions for a process other than the gateway (the gateway runs the same steps in
 * its own order, with route mounting in between). Throws when a required extension is not available.
 */
export async function startCoreExtensions(host: Exclude<ExtensionHost, "gateway">): Promise<{ loaded: number; failed: number; dir: string }> {
  const result = await loadCoreExtensions({ host });
  await runExtensionBoot();
  await assertRequiredExtensions();
  return result;
}

/** Run shutdown hooks in reverse load order. Errors are logged, not thrown. */
export async function runExtensionShutdown(): Promise<void> {
  for (const active of [..._active].reverse()) {
    try {
      await active.ext.shutdown?.();
    } catch (err) {
      log.warn({ extension: active.ext.name, err }, "extension shutdown hook failed");
    }
  }
}

/** Test hook: forget all loaded extensions (does not unregister their tools). */
export function _resetExtensionLoaderForTests(): void {
  _active.length = 0;
  _loadFailures.clear();
  _host = "gateway";
}
