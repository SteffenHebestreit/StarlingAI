/**
 * DOC-504: generated architecture/policy reference.
 *
 * These renderers turn RUNTIME METADATA — the compile-time tool-tier map, the
 * deployment-mode readiness rules, and the config feature registry — into the
 * markdown reference under docs/reference/. CI regenerates the files and fails
 * on drift (`git diff --exit-code docs/reference/`), so the reference tables
 * can never quietly diverge from what the code enforces: hand-editing them is
 * futile by construction, and changing enforcement without the docs is a CI
 * failure, not a review-time hope.
 *
 * Renderers must stay DETERMINISTIC for a given tree: stable sort orders, no
 * timestamps, LF line endings.
 */
import { listToolTierDefs, ToolTier, type ToolTierDef } from "../guardrails/tool-tiers.js";
import { DEPLOYMENT_MODES, evaluateDeploymentReadiness, type DeploymentMode } from "./deployment-mode.js";

const GENERATED_HEADER = (source: string): string =>
  `<!-- GENERATED FILE — do not edit by hand. Regenerate with \`pnpm docs:reference\`.\n     Source of truth: ${source}. CI fails when this file drifts from the code. -->\n\n`;

const TIER_SEMANTICS: Record<number, { title: string; meaning: string }> = {
  [ToolTier.ZERO_READ_ONLY]: { title: "Tier 0 — read-only", meaning: "Always allowed; no side effects." },
  [ToolTier.ONE_WRITE]: { title: "Tier 1 — workspace writes", meaning: "Write operations inside the workspace; session-level consent once." },
  [ToolTier.TWO_EXECUTE]: { title: "Tier 2 — execution", meaning: "Code/command execution; per-invocation approval; always sandboxed." },
  [ToolTier.THREE_PRIVILEGED]: { title: "Tier 3 — privileged", meaning: "Privileged operations; admin approval plus audit entry." },
  [ToolTier.FOUR_BLOCKED]: { title: "Tier 4 — blocked", meaning: "Never executable under any circumstances; cannot be enabled by config." },
};

function approvalCell(def: ToolTierDef): string {
  if (!def.requiresPerCallApproval) return "—";
  if (!def.lookups) return "per-call";
  return `per-call, except ${def.lookups.values.map((value) => `\`${def.lookups!.parameter}: ${value}\``).join(", ")}`;
}

export function renderToolTiersMarkdown(): string {
  const defs = listToolTierDefs();
  const lines: string[] = [
    GENERATED_HEADER("packages/core/src/guardrails/tool-tiers.ts (TOOL_TIER_MAP)"),
    "# Tool permission tiers (enforced in code)",
    "",
    "Tiers are hard-coded and cannot be overridden at runtime; a tool absent from the map is blocked (tier 4). `approval` = per-invocation human approval required by the tier itself (scene `humanInLoopSteps` can additionally force approval for any tool).",
    "",
  ];
  for (const tier of [0, 1, 2, 3, 4]) {
    const rows = defs.filter((d) => d.tier === tier);
    if (rows.length === 0) continue;
    const semantics = TIER_SEMANTICS[tier]!;
    lines.push(`## ${semantics.title}`, "", semantics.meaning, "", "| Tool | Approval | Sandbox | Description |", "| --- | --- | --- | --- |");
    for (const d of rows) {
      lines.push(`| \`${d.name}\` | ${approvalCell(d)} | ${d.requiresSandbox ? "required" : "—"} | ${d.description.replace(/\|/g, "\\|")} |`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderDeploymentModesMarkdown(): string {
  const lines: string[] = [
    GENERATED_HEADER("packages/core/src/runtime/deployment-mode.ts (evaluateDeploymentReadiness)"),
    "# Deployment modes and their readiness guarantees",
    "",
    "`/readyz` fails closed: a REQUIRED dependency that is unavailable makes the gateway not-ready. The reasons below are the exact strings the readiness probe reports.",
    "",
  ];
  for (const mode of DEPLOYMENT_MODES) {
    const readiness = evaluateDeploymentReadiness({
      mode: mode as DeploymentMode,
      redisAvailable: false,
      postgresAvailable: false,
      authEnabled: false,
    });
    lines.push(`## \`${mode}\``, "", "| Dependency | Required | Rationale |", "| --- | --- | --- |");
    for (const dep of readiness.dependencies) {
      lines.push(`| ${dep.name} | ${dep.required ? "**yes**" : "no"} | ${dep.reason.replace(/\|/g, "\\|")} |`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** The subset of the feature-registry JSON (scripts/audit-config-flags.mjs --write) rendered into markdown. */
export interface FeatureRegistryLike {
  fields: Array<{
    name: string;
    declarations: Array<{ schemaFile: string; line: number }>;
    readSites: string[];
    /** The read sites (a subset of readSites) in the fork's own extension code. */
    forkReadSites?: string[];
  }>;
  /** The fork the registry was built in; null or absent under StarlingAI's own identity. */
  fork?: { slug: string } | null;
}

/** Read sites outside the fork's own code: what upstream's reference counts. */
function upstreamReadSiteCount(field: FeatureRegistryLike["fields"][number]): number {
  const forkSites = new Set(field.forkReadSites ?? []);
  return field.readSites.filter((site) => !forkSites.has(site)).length;
}

export function renderConfigFlagsMarkdown(registry: FeatureRegistryLike): string {
  const lines: string[] = [
    GENERATED_HEADER("scripts/audit-config-flags.mjs (schema walk + read-site scan)"),
    "# Config feature registry",
    "",
    "Every public schema field, where it is declared, and how many production files read it. A field with zero read sites fails CI (`config:audit-flags --strict`), so nothing listed here is inert.",
    "",
    "| Field | Declared in | Read sites |",
    "| --- | --- | --- |",
  ];
  const fields = [...registry.fields].sort((a, b) => a.name.localeCompare(b.name));
  for (const field of fields) {
    const decl = field.declarations[0];
    const declText = decl ? `${decl.schemaFile.replace(/\\/g, "/")}:${decl.line}` : "—";
    lines.push(`| \`${field.name}\` | ${declText} | ${upstreamReadSiteCount(field)} |`);
  }
  lines.push("");
  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * The config fields a fork's own code reads (docs/<slug>/reference/config-flags.md), or null when
 * the registry was built under StarlingAI's identity. Upstream's reference leaves these read sites
 * out, so a fork's code never changes that upstream file.
 */
export function renderForkConfigFlagsMarkdown(registry: FeatureRegistryLike): string | null {
  const fork = registry.fork;
  if (!fork) return null;
  const lines: string[] = [
    GENERATED_HEADER("scripts/audit-config-flags.mjs (read sites in the fork's own extension code)"),
    `# Config fields read by ${fork.slug}`,
    "",
    `Every schema field that ${fork.slug}'s own code (packages/{core,web}/src/extensions/<surface name>/) reads, and where. docs/reference/config-flags.md counts upstream's read sites only; \`config:audit-flags --strict\` counts both.`,
    "",
    "| Field | Declared in | Read in |",
    "| --- | --- | --- |",
  ];
  const fields = registry.fields
    .filter((field) => (field.forkReadSites?.length ?? 0) > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const field of fields) {
    const decl = field.declarations[0];
    const declText = decl ? `${decl.schemaFile.replace(/\\/g, "/")}:${decl.line}` : "—";
    const sites = [...(field.forkReadSites ?? [])].map((site) => site.replace(/\\/g, "/")).sort();
    lines.push(`| \`${field.name}\` | ${declText} | ${sites.join("<br>")} |`);
  }
  if (!fields.length) lines.push("| — | — | — |");
  lines.push("");
  return `${lines.join("\n").trimEnd()}\n`;
}
