/**
 * Workspace config validator — the "did my self-edit break the swarm?" check.
 *
 * Self-improvement agents (swarm_maintainer) author scenes, jobs, and sub-agent
 * definitions by editing the JSONC shards under config/ + workspace/. Those edits
 * are invisible to the running gateway (which loads the compiled starlingai.json)
 * until a human runs `config build` and reloads — so a malformed edit silently
 * sits broken until boot. This module re-reads the shards straight from disk,
 * merges them exactly like scripts/config-layout.mjs, validates the result against
 * the same Zod schema the loader uses, and then runs cross-reference integrity
 * checks the schema cannot express (scene→agent, job→scene, agent→tool).
 *
 * It is the config-side parallel to tool_dev_test: a gate the agent runs against
 * its own work before declaring success. It never writes anything.
 *
 * Mount-layout aware: in the gateway the repo root holds sibling config/ +
 * workspace/ zones, but a spawned sub-agent container mounts ONLY the workspace
 * directory (see agent/container-runner.ts). The directory resolver handles both,
 * and an empty-inventory guard turns a path miss into a loud failure rather than
 * a misleading empty pass.
 */

import { readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import JSON5 from "json5";
import { ConfigSchema } from "./schema.js";
import { holdsRedactionMark } from "./credential-fields.js";
import { validateComputerUseConfig } from "./computer-use-schema.js";
import { DEFAULT_RUNTIME_DIRECTORY_NAME } from "./loader.js";
import { compareShardPaths, isNonConfigShardDirectory, NON_CONFIG_BASE_ZONES, NON_CONFIG_WORKSPACE_ZONES } from "../tools/workspace-path.js";
import { sweepEntryKind } from "../tools/workspace-zones.js";
import { isWorkspaceContainmentError, withContainedWorkspaceFile } from "../tools/workspace-containment.js";
import { childLogger } from "../logger.js";

const log = childLogger("config:validate-workspace");

export interface WorkspaceValidationResult {
  ok: boolean;
  /** Per-file JSON5 parse failures (shard path → message). */
  parseErrors: string[];
  /** Zod schema violations against ConfigSchema. */
  schemaErrors: string[];
  /** Reference integrity failures (unknown agent/scene/tool wiring). */
  referenceErrors: string[];
  /** Non-fatal advisories (e.g. a tool name that may be dynamic/profile-gated). */
  warnings: string[];
  /** Inventory counts for the success summary. */
  summary: { subAgents: number; scenes: number; jobs: number };
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A directory "looks like" the workspace zone when it holds agent/scene/job shards. */
function looksLikeWorkspaceZone(dir: string): boolean {
  return isDir(join(dir, "agents")) || isDir(join(dir, "scenes")) || isDir(join(dir, "jobs"));
}

/**
 * Resolve the repo root that holds the `config/` and `workspace/` zones from a
 * sub-agent's workspacePath. Agents run with workspacePath pointing at the
 * `workspace/` directory, so the repo root is usually its parent; fall back to
 * the path itself for single-dir / container layouts.
 */
export function resolveConfigRoot(workspacePath: string): string {
  const candidates = [
    basename(workspacePath) === "workspace" ? dirname(workspacePath) : null,
    workspacePath,
    dirname(workspacePath),
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    if (isDir(join(candidate, "config")) || isDir(join(candidate, "workspace"))) {
      return candidate;
    }
  }
  return candidates[0] ?? workspacePath;
}

/**
 * Decide which directories to read shards from, covering both deployment shapes:
 *  - gateway in-process: <repoRoot>/config + <repoRoot>/workspace
 *  - sub-agent container: only the workspace dir is mounted, with agents/scenes/
 *    jobs sitting directly under workspacePath
 */
export function resolveShardDirs(workspacePath: string): { repoRoot: string; dirs: string[] } {
  const repoRoot = resolveConfigRoot(workspacePath);
  const dirs: string[] = [];

  const configDir = join(repoRoot, "config");
  if (isDir(configDir)) dirs.push(configDir);

  // The workspace zone is whichever of these actually holds the shards.
  for (const candidate of [join(repoRoot, "workspace"), workspacePath]) {
    if (!dirs.includes(candidate) && looksLikeWorkspaceZone(candidate)) dirs.push(candidate);
  }
  // Last resort: a literal workspace/ dir even if it doesn't hold shards yet.
  const wsDir = join(repoRoot, "workspace");
  if (dirs.length === 0 && isDir(wsDir)) dirs.push(wsDir);

  return { repoRoot, dirs };
}

/** Sorted .json/.jsonc shard paths under a directory (recursive), like config-layout. `zones` are
 *  the tree's top-level non-config directories (NON_CONFIG_BASE_ZONES for config/). A link is never
 *  followed, as the loader follows none (sweepEntryKind): each one skipped is added to `links`. */
function collectShardPaths(directory: string, zones: ReadonlySet<string>, links: string[]): string[] {
  const paths: string[] = [];
  const visit = (current: string, depth: number) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const next = resolve(current, entry.name);
      const kind = sweepEntryKind(next);
      if (kind === "link") {
        if (!isNonConfigShardDirectory(entry.name, depth, zones)) links.push(next);
        continue;
      }
      if (kind === "directory") {
        // Mirror the loader: working zones (generated/, uploads/, tools/, users/; config/mail/ in
        // the config tree) and hidden state dirs hold data, never config shards.
        if (isNonConfigShardDirectory(entry.name, depth, zones)) continue;
        // The runtime overlay (runtime/runtime.overrides.json) is NOT a base shard:
        // the loader excludes it from the base sweep and applies it LAST on top.
        // Sweeping it here as an ordinary shard would merge it at the wrong
        // precedence, so the validator's merged view would diverge from what runs.
        if (depth === 0 && entry.name === DEFAULT_RUNTIME_DIRECTORY_NAME) continue;
        visit(next, depth + 1);
        continue;
      }
      const ext = extname(entry.name).toLowerCase();
      if (kind !== "file" || (ext !== ".json" && ext !== ".jsonc")) continue;
      paths.push(next);
    }
  };
  visit(directory, 0);
  return paths.sort(compareShardPaths(directory));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge(base: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const baseValue = merged[key];
    merged[key] = isPlainObject(baseValue) && isPlainObject(value) ? deepMerge(baseValue, value) : value;
  }
  return merged;
}

/**
 * Read + merge shards from the given directories, collecting per-file parse
 * errors instead of throwing. Paths in error messages are relative to repoRoot
 * (so they read like "workspace/scenes/10-scenes.jsonc"). A link in the tree is
 * skipped with a warning, and each shard is read held to its zone, as the loader
 * reads it (config/loader.ts readSweptShardText).
 */
function mergeShards(repoRoot: string, dirs: string[], parseErrors: string[], warnings: string[]): Record<string, unknown> {
  let merged: Record<string, unknown> = {};
  const shown = (path: string) => {
    const rel = relative(repoRoot, path).replace(/\\/g, "/");
    return rel.startsWith("..") ? path.replace(/\\/g, "/") : rel;
  };
  for (const dir of dirs) {
    const zones = dir === join(repoRoot, "config") ? NON_CONFIG_BASE_ZONES : NON_CONFIG_WORKSPACE_ZONES;
    const links: string[] = [];
    const shardPaths = collectShardPaths(dir, zones, links);
    for (const link of links) {
      log.warn({ path: link }, "Skipped a link in the config tree: a shard is read only from a regular file, and no link is followed");
      warnings.push(`${shown(link)}: a link, skipped — the loader reads shards only from regular files and follows no link`);
    }
    for (const shardPath of shardPaths) {
      let parsed: unknown;
      try {
        const text = withContainedWorkspaceFile(shardPath, dir, { mode: "read" }, (file) => file.read().toString("utf8"));
        parsed = JSON5.parse(text);
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") continue;
        if (isWorkspaceContainmentError(err)) {
          warnings.push(`${shown(shardPath)}: no longer a regular file in its place in the tree, skipped`);
          continue;
        }
        parseErrors.push(`${shown(shardPath)}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (isPlainObject(parsed)) merged = deepMerge(merged, parsed);
    }
  }
  return merged;
}

/**
 * Mirror of the loader's `configRemovals` handling (config/loader.ts). Kept as a
 * local copy because this validator deliberately never calls `loadConfig` — it
 * works on its own raw merge so a broken section still yields useful diagnostics.
 * An unknown path is surfaced as a warning here rather than only logged, since
 * this is the tool a fork runs to check its own overlays.
 */
function applyRemovals(merged: Record<string, unknown>, warnings: string[]): void {
  const removals = merged["configRemovals"];
  if (!Array.isArray(removals)) return;

  for (const entry of removals) {
    if (typeof entry !== "string" || entry.length === 0) continue;
    const segments = entry.split(".");
    let cursor: Record<string, unknown> = merged;
    let removable = true;

    for (const segment of segments.slice(0, -1)) {
      const next = cursor[segment];
      if (!isPlainObject(next)) {
        removable = false;
        break;
      }
      cursor = next;
    }

    const leaf = segments[segments.length - 1]!;
    if (removable && leaf in cursor) delete cursor[leaf];
    else warnings.push(`configRemovals: "${entry}" matches nothing — stale entry?`);
  }
}

/** The `{{name}}` / `{{name|default}}` placeholders of a template: names, and whether each has an inline default. */
function placeholders(template: string): Array<{ name: string; inlineDefault: boolean }> {
  return [...template.matchAll(/\{\{(\w+)(\|[^}]*)?\}\}/g)].map((match) => ({ name: match[1]!, inlineDefault: match[2] !== undefined }));
}

/** The names a params record (scene or job `params`: name → {default?}) gives a default. */
function namesWithDefault(raw: unknown): Set<string> {
  if (!isPlainObject(raw)) return new Set();
  return new Set(Object.entries(raw).filter(([, def]) => isPlainObject(def) && def["default"] !== undefined).map(([name]) => name));
}

/**
 * Approval gates and workflow wiring that the schema cannot see. All of it is warnings: an error here
 * would refuse every save of any other entry (tools/swarm-authoring-tools.ts), and a gated tool may
 * only be missing for now, because its MCP server is down or its profile is off.
 *
 * - A scene's `humanInLoopSteps` entry has to name a registered tool: the gate is matched by tool
 *   name, so any other name never fires, and nothing said so.
 * - A scene's `approvalChannel` has to name an entry of `approvalChannels`, or every call it gates
 *   is refused at run time. Only checked when the config/ tree was merged (a container mount sees
 *   the workspace alone).
 * - A cron trigger without `timeZone` runs on UTC, which may not be meant.
 * - A placeholder no job run can fill stays in the step's task as literal `{{name}}`: the scene's
 *   task is filled from the scene's param defaults and the step's params, and a step param's value
 *   from the job's params. A job param without a default is one the run is to bring, so it counts.
 *   In a scene's task only a declared param is meant: a task that is about templates may write
 *   `{{params}}` as an example.
 */
function checkWorkflowGates(
  merged: Record<string, unknown>,
  scenes: Record<string, unknown>,
  jobs: Record<string, unknown>,
  knownToolNames: Set<string>,
  sawConfigTree: boolean,
  warnings: string[],
): void {
  const tools = isPlainObject(merged["tools"]) ? merged["tools"] : {};
  const disabled = new Set(Array.isArray(tools["disabledTools"]) ? tools["disabledTools"].map(String) : []);
  const channels = isPlainObject(merged["approvalChannels"]) ? merged["approvalChannels"] : {};

  for (const [sceneName, rawScene] of Object.entries(scenes)) {
    if (!isPlainObject(rawScene)) continue;
    const gated = Array.isArray(rawScene["humanInLoopSteps"]) ? rawScene["humanInLoopSteps"].map(String) : [];
    for (const toolName of gated) {
      if (knownToolNames.has(toolName)) continue;
      if (disabled.has(toolName)) {
        warnings.push(`scene "${sceneName}".humanInLoopSteps names "${toolName}", which config disables: the gate is moot while the tool is off`);
      } else {
        warnings.push(`scene "${sceneName}".humanInLoopSteps names "${toolName}", which is no registered tool: unless a tool of that name is added later, this approval gate never fires`);
      }
    }
    const channel = rawScene["approvalChannel"];
    if (sawConfigTree && typeof channel === "string" && channel && !Object.hasOwn(channels, channel)) {
      warnings.push(`scene "${sceneName}".approvalChannel names "${channel}", which approvalChannels does not define: the calls it gates are refused`);
    }
  }

  for (const [jobName, rawJob] of Object.entries(jobs)) {
    if (!isPlainObject(rawJob)) continue;
    const triggers = Array.isArray(rawJob["triggers"]) ? rawJob["triggers"].filter(isPlainObject) : [];
    for (const trigger of triggers) {
      if (trigger["type"] === "cron" && trigger["enabled"] !== false && !trigger["timeZone"]) {
        warnings.push(`job "${jobName}": cron trigger "${String(trigger["expression"] ?? "")}" has no timeZone, so it runs on UTC`);
      }
    }
    const jobFilled = new Set(isPlainObject(rawJob["params"]) ? Object.keys(rawJob["params"]) : []);
    for (const trigger of triggers) {
      if (isPlainObject(trigger["params"])) for (const name of Object.keys(trigger["params"])) jobFilled.add(name);
      if (trigger["type"] !== "channel") continue;
      // What a message brings (channels/job-triggers.ts).
      for (const name of ["channel", "senderId", "sender_id", "message", trigger["captureMessageAs"], trigger["captureRemainderAs"]]) {
        if (typeof name === "string") jobFilled.add(name);
      }
    }
    // Unless a channel trigger says no, its sender fills any name with `name=value`: which ones, no file says.
    const senderFillsAny = triggers.some((trigger) => trigger["type"] === "channel" && trigger["parseParams"] !== false);
    const steps = Array.isArray(rawJob["steps"]) ? rawJob["steps"] : [];
    steps.forEach((step, index) => {
      if (!isPlainObject(step)) return;
      const scene = scenes[String(step["scene"] ?? "")];
      if (!isPlainObject(scene)) return;
      const stepParams = isPlainObject(step["params"]) ? step["params"] : {};
      for (const [param, value] of Object.entries(stepParams)) {
        for (const placeholder of placeholders(String(value))) {
          if (!placeholder.inlineDefault && !senderFillsAny && !jobFilled.has(placeholder.name)) {
            warnings.push(`job "${jobName}".steps[${index}].params.${param} uses {{${placeholder.name}}}, which the job neither declares as a param nor gets from a trigger: it stays literal`);
          }
        }
      }
      const sceneParams = isPlainObject(scene["params"]) ? scene["params"] : {};
      const sceneFilled = namesWithDefault(sceneParams);
      for (const name of Object.keys(stepParams)) sceneFilled.add(name);
      for (const placeholder of placeholders(String(scene["task"] ?? ""))) {
        if (!placeholder.inlineDefault && Object.hasOwn(sceneParams, placeholder.name) && !sceneFilled.has(placeholder.name)) {
          warnings.push(`job "${jobName}".steps[${index}] runs scene "${String(step["scene"])}", whose task uses {{${placeholder.name}}}, which neither the scene's param defaults nor the step's params fill: it stays literal`);
        }
      }
    });
  }
}

/**
 * Validate the on-disk workspace config: JSON5 parse → Zod schema → cross-refs.
 * `knownToolNames` is the set of currently registered tool names; unknown tool
 * grants become warnings (they may be dynamic, self-developed, or profile-gated)
 * rather than hard errors so validation never blocks on a deferred capability.
 */
export function validateWorkspaceConfig(workspacePath: string, knownToolNames: Set<string>): WorkspaceValidationResult {
  const { repoRoot, dirs } = resolveShardDirs(workspacePath);
  const parseErrors: string[] = [];
  const schemaErrors: string[] = [];
  const referenceErrors: string[] = [];
  const warnings: string[] = [];

  const merged = dirs.length > 0 ? mergeShards(repoRoot, dirs, parseErrors, warnings) : {};

  // The loader deletes `configRemovals` paths after folding the shards, so this
  // validator must too — otherwise it validates a roster the runtime never sees
  // and reports a scene referencing a removed agent as a hard reference error.
  applyRemovals(merged, warnings);

  // Schema pass — same gate the loader applies, but collected rather than thrown.
  const result = ConfigSchema.safeParse(merged);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      schemaErrors.push(`${path}: ${issue.message}`);
    }
  }

  // Second stage, mirroring the loader: computerUse is a Zod pass-through, so its
  // real structural checks live in the Joi schema the loader runs at boot. Without
  // this an invalid computerUse block validates "ok" here but crashes the gateway.
  if (merged["computerUse"] !== undefined) {
    try {
      validateComputerUseConfig(merged["computerUse"]);
    } catch (err) {
      schemaErrors.push(err instanceof Error ? err.message : String(err));
    }
  }

  // Cross-reference integrity — runs on the raw merge so it still reports useful
  // wiring problems even when an unrelated section fails the schema.
  const subAgents = isPlainObject(merged["subAgents"]) ? merged["subAgents"] : {};
  const scenes = isPlainObject(merged["scenes"]) ? merged["scenes"] : {};
  const jobs = isPlainObject(merged["jobs"]) ? merged["jobs"] : {};

  const knownAgents = new Set(Object.keys(subAgents));
  const knownScenes = new Set(Object.keys(scenes));

  // An agent that wrote a shard back wrote the mark it had read where the key was. The gateway takes
  // the mark for no key (gateway/webhook-keys.ts); this is where the agent hears of it.
  const noteLostKey = (where: string, key: unknown) => {
    if (typeof key !== "string" || !holdsRedactionMark(key)) return;
    warnings.push(`${where}.webhookKey holds the mark of a secret that was cut out, not a key: no webhook call can start it until the operator enters the key again`);
  };

  for (const [sceneName, rawScene] of Object.entries(scenes)) {
    if (!isPlainObject(rawScene)) continue;
    noteLostKey(`scene "${sceneName}"`, rawScene["webhookKey"]);
    const allowed = Array.isArray(rawScene["allowedAgents"]) ? rawScene["allowedAgents"] : [];
    for (const agent of allowed) {
      const agentName = String(agent);
      if (!knownAgents.has(agentName)) {
        referenceErrors.push(`scene "${sceneName}".allowedAgents references unknown agent "${agentName}"`);
      }
    }
  }

  for (const [jobName, rawJob] of Object.entries(jobs)) {
    if (!isPlainObject(rawJob)) continue;
    const triggers = Array.isArray(rawJob["triggers"]) ? rawJob["triggers"] : [];
    triggers.forEach((trigger, index) => {
      if (isPlainObject(trigger)) noteLostKey(`job "${jobName}".triggers[${index}]`, trigger["webhookKey"]);
    });
    const steps = Array.isArray(rawJob["steps"]) ? rawJob["steps"] : [];
    steps.forEach((step, index) => {
      if (!isPlainObject(step)) return;
      const sceneRef = step["scene"] != null ? String(step["scene"]) : "";
      if (sceneRef && !knownScenes.has(sceneRef)) {
        referenceErrors.push(`job "${jobName}".steps[${index}] references unknown scene "${sceneRef}"`);
      }
    });
  }

  checkWorkflowGates(merged, scenes, jobs, knownToolNames, dirs.includes(join(repoRoot, "config")), warnings);

  for (const [agentName, rawAgent] of Object.entries(subAgents)) {
    if (!isPlainObject(rawAgent)) continue;
    const tools = Array.isArray(rawAgent["tools"]) ? rawAgent["tools"] : [];
    for (const tool of tools) {
      const toolName = String(tool);
      if (!knownToolNames.has(toolName)) {
        warnings.push(`agent "${agentName}" grants tool "${toolName}" that is not currently registered (dynamic, self-developed, or profile-gated?)`);
      }
    }
  }

  // Empty-inventory guard: a deployment always has agents. Zero of everything
  // means we read the wrong directory, not that the config is valid — fail loud
  // so a path miss never masquerades as a clean pass.
  if (knownAgents.size === 0 && knownScenes.size === 0 && Object.keys(jobs).length === 0) {
    const searched = dirs.length > 0 ? dirs.map((d) => d.replace(/\\/g, "/")).join(", ") : `(none found under ${repoRoot.replace(/\\/g, "/")})`;
    referenceErrors.push(`No agent, scene, or job definitions were found. Searched: ${searched}. The workspace path may be wrong, or the shards are missing.`);
  }

  const ok = parseErrors.length === 0 && schemaErrors.length === 0 && referenceErrors.length === 0;
  return {
    ok,
    parseErrors,
    schemaErrors,
    referenceErrors,
    warnings,
    summary: { subAgents: knownAgents.size, scenes: knownScenes.size, jobs: Object.keys(jobs).length },
  };
}
