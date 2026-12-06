#!/usr/bin/env node
/**
 * `sai models` — the model profiles from the host.
 *
 *   sai models list                       every configured chat model, the profiles that apply, its thinking family
 *   sai models info <id> [--json]         what the server says about it (context per slot, template, file) + its profile
 *   sai models probe <id> [--parts thinking,tools,json,vision] [--repeats N] [--json]
 *                                         measure it and print a suggested profile with the diff against the one in force
 *
 * <id> is a configured model id (`lmstudio/qwen4-35b-a3b`) or the bare server id (`qwen4-35b-a3b`, read as lmstudio).
 * Nothing is written: a suggestion is adopted by putting it under `models.profiles` in workspace config.
 * Base URLs and keys are never printed.
 */
import { getConfig } from "../config/loader.js";
import type { Config } from "../config/schema.js";
import { detectThinkingFamily } from "../providers/lmstudio.js";
import { resolveProviderEndpointForModel } from "../providers/index.js";
import { resolveModelProfile } from "../providers/model-profiles.js";
import { readModelServerInfo, type ModelServerInfo } from "../providers/model-server-info.js";
import { ALL_PROBE_PARTS, diffSuggestion, httpProbeTransport, probeModel, suggestProfileFromProbe, type ProbePart } from "../providers/model-probe.js";

const args = process.argv.slice(2);
const sub = args[0];
const flag = (name: string): string | undefined => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const has = (name: string): boolean => args.includes(`--${name}`);
const VALUE_FLAGS = new Set(["--parts", "--repeats"]);
const positional: string[] = [];
for (let index = 1; index < args.length; index += 1) {
  const arg = args[index]!;
  if (VALUE_FLAGS.has(arg)) { index += 1; continue; }
  if (!arg.startsWith("--")) positional.push(arg);
}

function providerIds(config: Config): Set<string> {
  return new Set(["lmstudio", "anthropic", "ollama", ...Object.keys(config.providers.openaiCompatible ?? {})]);
}

/** The configured id for what the operator typed: a known provider prefix is kept, anything else is lmstudio's. */
function configuredId(raw: string, config: Config): string {
  const first = raw.split("/")[0] ?? "";
  return raw.includes("/") && providerIds(config).has(first) ? raw : `lmstudio/${raw}`;
}

function serverId(configured: string): string {
  return configured.split("/").slice(1).join("/");
}

function configuredModels(config: Config): Array<{ id: string; usedBy: string[] }> {
  const uses = new Map<string, Set<string>>();
  const note = (id: string | undefined, by: string) => {
    if (!id) return;
    if (!uses.has(id)) uses.set(id, new Set());
    uses.get(id)!.add(by);
  };
  const defaults = config.agents.defaults.model;
  note(defaults.primary, "default");
  note(defaults.fallback, "fallback");
  note(defaults.cloudFallback, "cloudFallback");
  for (const [tier, id] of Object.entries(defaults.tiers ?? {})) note(typeof id === "string" ? id : undefined, `tier:${tier}`);
  for (const [name, preset] of Object.entries(config.agents.defaults.modelPresets ?? {})) note(preset.primary, `preset:${name}`);
  for (const [name, agent] of Object.entries(config.subAgents ?? {})) {
    const model = (agent as { model?: { primary?: string; fallback?: string } }).model;
    note(model?.primary, name);
    note(model?.fallback, `${name} (fallback)`);
  }
  return [...uses.entries()].map(([id, by]) => ({ id, usedBy: [...by] })).sort((a, b) => a.id.localeCompare(b.id));
}

function printInfo(info: ModelServerInfo): void {
  console.log(`  server: ${info.kind}${info.listed ? "" : " — the model list does NOT name this id"}${info.entryType ? `, ${info.entryType}` : ""}${info.status ? ` (${info.status})` : ""}`);
  if (info.targets) console.log(`  routes to: ${info.targets.join(", ")}`);
  if (info.listedContextLength) console.log(`  listed context: ${info.listedContextLength}`);
  for (const instance of info.instances) {
    const t = instance.template;
    console.log(`  instance ${instance.id}: ${instance.nCtx ?? "?"} ctx/slot × ${instance.totalSlots ?? "?"} slots, ${instance.modelFile ?? "file ?"}, vision ${instance.vision ?? "?"}${instance.error ? ` — ${instance.error}` : ""}`);
    if (t) {
      const effort = t.reasoningEffort;
      console.log(`    template ${t.hash}: tool calls ${t.toolCallSyntax ?? "?"}, toggle ${t.thinkingToggle ?? "none"}, reasoning_effort ${effort ? `${effort.accepted?.join("|") ?? "read"}${effort.default ? ` (default ${effort.default})` : ""}${effort.conflictsWithToggle ? ", refuses toggle + level" : ""}` : "not read"}, system role ${t.systemRole}`);
    }
  }
  if (info.notLoaded.length > 0) console.log(`  not loaded (props not read, reading would start them): ${info.notLoaded.join(", ")}`);
  if (info.fingerprint) console.log(`  fingerprint: ${info.fingerprint}`);
  for (const error of info.errors) console.log(`  ! ${error}`);
}

function printProfile(id: string): void {
  const profile = resolveModelProfile(serverId(id));
  console.log(`  profile: ${profile.applied.length > 0 ? profile.applied.join(" + ") : "(none — no control sent, default sampling)"}; family ${detectThinkingFamily(serverId(id))}`);
  console.log(`  thinking: ${JSON.stringify(profile.thinking)}`);
  if (profile.sampling) console.log(`  sampling: ${JSON.stringify(profile.sampling)}`);
}

async function main(): Promise<void> {
  const config = getConfig();
  if (sub === "list") {
    for (const { id, usedBy } of configuredModels(config)) {
      const profile = resolveModelProfile(serverId(id));
      console.log(`${id}  [${detectThinkingFamily(serverId(id))}]  ${profile.applied.join(" + ") || "-"}  used by: ${usedBy.slice(0, 6).join(", ")}${usedBy.length > 6 ? ` +${usedBy.length - 6}` : ""}`);
    }
    return;
  }

  const raw = positional[0];
  if ((sub !== "info" && sub !== "probe") || !raw) {
    console.log("usage: sai models list | info <id> [--json] | probe <id> [--parts thinking,tools,json,vision] [--repeats N] [--json]");
    process.exitCode = sub ? 1 : 0;
    return;
  }
  const id = configuredId(raw, config);
  const endpoint = resolveProviderEndpointForModel(id, {}, config);
  if (endpoint.providerId === "anthropic") {
    console.log(`${id}: the Anthropic provider has no model server to read or probe.`);
    return;
  }
  const info = await readModelServerInfo({ baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey, model: serverId(id) });

  if (sub === "info") {
    if (has("json")) {
      console.log(JSON.stringify({ id, server: info, profile: resolveModelProfile(serverId(id)) }, null, 2));
      return;
    }
    console.log(id);
    printInfo(info);
    printProfile(id);
    return;
  }

  const parts = (flag("parts")?.split(",").map((part) => part.trim()).filter(Boolean) ?? [...ALL_PROBE_PARTS]) as ProbePart[];
  const unknown = parts.filter((part) => !ALL_PROBE_PARTS.includes(part));
  if (unknown.length > 0) {
    console.log(`unknown part(s): ${unknown.join(", ")} — known: ${ALL_PROBE_PARTS.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  const repeats = Number(flag("repeats") ?? "1");
  if (!has("json")) {
    console.log(id);
    printInfo(info);
    console.log(`probing ${parts.join(", ")} (${repeats} run${repeats === 1 ? "" : "s"} per thinking condition)…`);
  }
  const report = await probeModel({
    model: serverId(id),
    transport: httpProbeTransport(endpoint.baseUrl, endpoint.apiKey),
    parts,
    repeats: Number.isFinite(repeats) ? repeats : 1,
    serverInfo: info,
    onProgress: has("json") ? undefined : (line) => console.log(`  ${line}`),
  });
  const suggestion = suggestProfileFromProbe(report, info);
  const changes = diffSuggestion(resolveModelProfile(serverId(id)), suggestion.profile);
  if (has("json")) {
    console.log(JSON.stringify({ id, server: info, report, suggestion, changes }, null, 2));
    return;
  }
  console.log("\nfindings:");
  for (const line of suggestion.notes) console.log(`  - ${line}`);
  console.log(`\nsuggested profile (workspace config, models.profiles):\n${JSON.stringify({ models: { profiles: { [suggestion.name]: suggestion.profile } } }, null, 2)}`);
  console.log(changes.length === 0
    ? "\nadopting it changes nothing in the profile in force."
    : `\nadopting it would change:\n${changes.map((change) => `  ${change.path}: ${JSON.stringify(change.current)} -> ${JSON.stringify(change.suggested)}`).join("\n")}`);
}

main().catch((err: unknown) => {
  console.error((err instanceof Error ? err.message : String(err)).replace(/https?:\/\/\S+/g, "<url>"));
  process.exitCode = 1;
});
