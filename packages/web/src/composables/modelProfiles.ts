/**
 * The Models page's pure parts: the shapes the gateway sends (gateway/model-profile-routes.ts), and
 * how a field's source, a value, a fingerprint change and a probe's progress read on the page.
 */

export type ProfileOrigin = "files" | "runtime" | "files+runtime";
export type ModelUse = "chat" | "vision" | "embedding";

export interface ProfileFieldRow {
  path: string;
  value: unknown;
  /** "builtin:<name>", "config:<name>" or "default". */
  source: string;
}

export interface CatalogModel {
  id: string;
  uses: ModelUse[];
  usedBy: string[];
  provider: string;
  applied: string[];
  mechanism: "none" | "toggle" | "effort";
  fields: ProfileFieldRow[];
}

export type ModelProfileBody = Record<string, unknown>;

export interface BuiltinProfile {
  name: string;
  description?: string;
  match: string[];
  profile: ModelProfileBody;
}

export interface ConfiguredProfile {
  name: string;
  origin: ProfileOrigin;
  editsBuiltin: boolean;
  profile: ModelProfileBody;
}

export interface InstanceFingerprint {
  fingerprint: string;
  modelFile?: string;
  templateHash?: string;
}

export interface FingerprintChange extends InstanceFingerprint {
  key: string;
  instance: string;
  models: string[];
  since: string;
  changed?: { at: string; from: InstanceFingerprint };
}

export type ProbePart = "thinking" | "tools" | "json" | "vision";
export const PROBE_PARTS: readonly ProbePart[] = ["thinking", "tools", "json", "vision"];

export interface ProbeJobSummary {
  id: string;
  modelId: string;
  state: "running" | "done" | "failed" | "cancelled";
  startedAt: string;
  parts: ProbePart[];
  repeats: number;
}

export interface ProbeFieldChange {
  path: string;
  current: unknown;
  suggested: unknown;
}

export interface ProbeJob extends ProbeJobSummary {
  finishedAt?: string;
  startedBy?: string;
  progress: string[];
  error?: string;
  result?: {
    server: ServerInfo;
    suggestion: { name: string; profile: ModelProfileBody; notes: string[] };
    changes: ProbeFieldChange[];
  };
}

export interface ChatTemplateFacts {
  hash: string;
  toolCallSyntax?: string;
  thinkingToggle?: string;
  reasoningEffort?: { accepted?: string[]; default?: string; conflictsWithToggle?: boolean };
  systemRole?: string;
}

export interface ServerInstance {
  id: string;
  nCtx?: number;
  totalSlots?: number;
  modelFile?: string;
  vision?: boolean;
  template?: ChatTemplateFacts;
  error?: string;
}

export interface ServerInfo {
  model: string;
  /** "refused": a model-endpoint policy refuses the server, so it was not contacted. */
  kind: "llama-swap" | "llama-server" | "openai-compatible" | "unreachable" | "refused";
  listed: boolean;
  entryType?: string;
  status?: string;
  targets?: string[];
  listedContextLength?: number;
  instances: ServerInstance[];
  notLoaded: string[];
  fingerprint?: string;
  errors: string[];
}

export interface ModelCatalog {
  models: CatalogModel[];
  builtins: BuiltinProfile[];
  configured: ConfiguredProfile[];
  separateRuntimeLayer: boolean;
  watchFingerprints: boolean;
  fingerprintChanges: FingerprintChange[];
  runningProbe: ProbeJobSummary | null;
  canChange: boolean;
}

export interface PreviewChange {
  path: string;
  before?: unknown;
  after?: unknown;
}

export interface PreviewModel {
  id: string;
  appliedBefore: string[];
  appliedAfter: string[];
  changes: PreviewChange[];
}

export type SourceKind = "builtin" | ProfileOrigin | "default";

export interface SourceBadge {
  label: string;
  kind: SourceKind;
  /** What the badge means, for its tooltip. */
  title: string;
}

const ORIGIN_TITLES: Record<ProfileOrigin, string> = {
  files: "A configured profile, from the config files",
  runtime: "A configured profile saved on this page (the runtime overlay)",
  "files+runtime": "A configured profile from the config files, edited on this page",
};

/** How a source reads: "builtin:qwen" → built-in qwen; "config:house" → house, coloured by where it is written. */
export function sourceBadge(source: string, origins: Readonly<Record<string, ProfileOrigin>>): SourceBadge {
  if (source.startsWith("builtin:")) {
    const name = source.slice("builtin:".length);
    return { label: `built-in ${name}`, kind: "builtin", title: "A built-in profile, part of the code" };
  }
  if (source.startsWith("config:")) {
    const name = source.slice("config:".length);
    const origin = origins[name] ?? "files";
    return { label: name, kind: origin, title: ORIGIN_TITLES[origin] };
  }
  return { label: "default", kind: "default", title: "No profile sets this: the default applies" };
}

/** The origin of every configured profile, by name. */
export function originsByName(configured: readonly ConfiguredProfile[]): Record<string, ProfileOrigin> {
  return Object.fromEntries(configured.map((profile) => [profile.name, profile.origin]));
}

/** A value as one line: strings bare, lists comma-separated, objects as JSON, nothing as a dash. */
export function formatFieldValue(value: unknown): string {
  if (value === undefined) return "—";
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.length === 0 ? "[]" : value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

const GROUP_LABELS: Record<string, string> = {
  thinking: "Thinking",
  sampling: "Sampling",
  messages: "Messages",
  chatTemplateKwargs: "Chat template kwargs",
  toolCalls: "Tool calls",
  promptGuidance: "Prompt guidance",
  vision: "Vision",
  embedding: "Embedding",
};

export interface FieldGroup {
  key: string;
  label: string;
  rows: Array<ProfileFieldRow & { label: string }>;
}

/** The fields under their section ("Thinking", "Sampling", …), each labelled without the section's name. */
export function groupFieldRows(rows: readonly ProfileFieldRow[]): FieldGroup[] {
  const groups = new Map<string, FieldGroup>();
  for (const row of rows) {
    const dot = row.path.indexOf(".");
    const key = dot < 0 ? row.path : row.path.slice(0, dot);
    let group = groups.get(key);
    if (!group) {
      group = { key, label: GROUP_LABELS[key] ?? key, rows: [] };
      groups.set(key, group);
    }
    group.rows.push({ ...row, label: dot < 0 ? key : row.path.slice(dot + 1) });
  }
  return [...groups.values()];
}

export type ParsedProfile = { ok: true; value: ModelProfileBody } | { ok: false; error: string };

/** The editor's text as a profile object, or why it is not one. */
export function parseProfileText(text: string): ParsedProfile {
  if (!text.trim()) return { ok: false, error: "The profile is empty: write a JSON object, {} at least." };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `Not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, error: "The profile must be a JSON object." };
  return { ok: true, value: value as ModelProfileBody };
}

/** The name a new profile for one model starts with: its server id, made a valid profile name. */
export function suggestedProfileName(modelId: string, taken: ReadonlySet<string>): string {
  const bare = modelId.includes("/") ? modelId.slice(modelId.indexOf("/") + 1) : modelId;
  let base = bare.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 56) || "profile";
  base = base.replace(/-+$/, "") || "profile";
  if (!taken.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** What changed behind an instance, in a line: the model file, else the chat template. */
export function fingerprintSummary(change: FingerprintChange): string {
  const from = change.changed?.from;
  const parts: string[] = [];
  if (from?.modelFile !== change.modelFile) parts.push(`${from?.modelFile ?? "unknown file"} → ${change.modelFile ?? "unknown file"}`);
  if (from?.templateHash !== change.templateHash) parts.push(parts.length > 0 ? "and a different chat template" : "a different chat template");
  return parts.length > 0 ? parts.join(", ") : "a different fingerprint";
}

/** The configured model ids a fingerprint change names: the change lists server ids, the config the configured ones. */
export function configuredIdsForChange(change: FingerprintChange, models: readonly CatalogModel[]): string[] {
  const wanted = new Set(change.models.map((id) => id.toLowerCase()));
  return models
    .filter((model) => {
      const bare = model.id.includes("/") ? model.id.slice(model.id.indexOf("/") + 1) : model.id;
      return wanted.has(bare.toLowerCase()) || wanted.has(model.id.toLowerCase());
    })
    .map((model) => model.id);
}

/** Whether the page may offer a probe for a model: a chat or vision model off the Anthropic provider. */
export function probeable(model: CatalogModel): boolean {
  return model.provider !== "anthropic" && (model.uses.includes("chat") || model.uses.includes("vision"));
}

/** Whether the server's model list was read: an unreachable or refused server says nothing about the id. */
export function serverWasRead(info: Pick<ServerInfo, "kind">): boolean {
  return info.kind !== "unreachable" && info.kind !== "refused";
}

/** Requests a probe sends, roughly: nine thinking conditions per repeat, three tool calls, one each for JSON and vision. */
export function probeRequestCount(parts: readonly ProbePart[], repeats: number): number {
  let count = 0;
  if (parts.includes("thinking")) count += 9 * repeats;
  if (parts.includes("tools")) count += 3;
  if (parts.includes("json")) count += 1;
  if (parts.includes("vision")) count += 1;
  return count;
}

/** The config text the export dialog offers as a download. */
export const EXPORT_FILE_NAME = "model-profiles.jsonc";
