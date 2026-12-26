/**
 * Which config fields hold a credential: one predicate for the core.
 *
 * The config assistant refuses a change that sets one and leaves them out of its snapshot
 * (agent/config-assistant-proposals.ts, agent/config-assistant.ts), the effective-config printout
 * redacts them (scripts/print-effective-config.ts), the gateway's lists mask them
 * (gateway/config-secrets.ts maskCredentialValues), the output scanner cuts their values out of
 * answers and tool results (guardrails/output.ts), and the audit log withholds a text under such a
 * name (audit/logger.ts). Each kept a list of names of its own, and each missed fields another had.
 *
 * - A field holds a credential when its name ENDS in a credential word: apiKey, embeddingApiKey,
 *   botToken, inboundBearerToken, clientSecret, imapPassword, privateKey, credentials, X-Api-Key.
 *   Matched anywhere in the name, "token" caught maxTokens and "password" passwordHash. The singular
 *   `credential` is not one: mcp.servers.<id>.personalMeta.<key>.credential names an entry of the
 *   credential store.
 * - webhookKey (a scene's and a job trigger's) is one by its own name.
 * - Every value of a header map (`headers`, `otlpHeaders`) is one, whatever the header is called
 *   (Authorization, x-api-key), and so is every value of an MCP server's environment
 *   (mcp.servers.<id>.env), which is how an MCP server is handed its keys. A name somebody chose is
 *   no header map: a scene called check_security_headers has a description, not header values.
 *
 * Tests walk the schema. They fail for a field named like a credential that the predicate neither
 * matches nor lists as none, with the reason, and for a record of objects missing in NAMED_RECORDS.
 *
 * In config/, not gateway/: it says something about the config's schema, and the agents and scripts
 * that ask it do not need the gateway.
 */

/** A field path in the config: object keys, and an array entry by its index. */
export type ConfigPath = readonly (string | number)[];

const CREDENTIAL_NAME = /(?:secret|password|token|api[_-]?key|private[_-]?key|access[_-]?key|credentials)$/i;

/** Credential fields whose names end in no credential word. */
const CREDENTIAL_NAMES = new Set(["webhookkey"]);

/** A map each of whose values is a credential: `headers`, `otlpHeaders`. */
const HEADER_MAP = /headers$/i;

/** Records of objects whose keys are names somebody chose; "*" stands for any one key. */
const NAMED_RECORDS: readonly (readonly string[])[] = [
  "agents.defaults.modelPresets", "agents.mainAssistant.customInstructionSections", "approvalChannels",
  "dataFeeds.providers", "decisions.points", "effort.profiles", "enforcementHooks", "extensions",
  "infrastructure.automation.profiles", "infrastructure.virtualization.profiles", "jobs", "jobs.*.params",
  "mcp.servers", "mcp.servers.*.personalMeta", "models.profiles", "monitoring.alertmanager",
  "monitoring.grafana", "monitoring.prometheus", "pentest.profiles", "providers.openaiCompatible", "scenes",
  "scenes.*.params", "sites", "sourceForge.github", "subAgents", "webhooks",
].map((record) => record.split("."));

/** A field named as a credential: apiKey, botToken, clientSecret, imapPassword, webhookKey; not maxTokens, passwordHash or credential. */
export function isCredentialFieldName(name: string): boolean {
  return CREDENTIAL_NAME.test(name) || CREDENTIAL_NAMES.has(name.toLowerCase());
}

/** Whether the map at `path` is a header map: named as one, by the schema and not by whoever named the entry. */
function isHeaderMap(path: ConfigPath): boolean {
  const name = path[path.length - 1];
  if (typeof name !== "string" || !HEADER_MAP.test(name)) return false;
  return !NAMED_RECORDS.some((record) => record.length === path.length - 1
    && record.every((segment, index) => segment === "*" || segment === path[index]));
}

/**
 * Whether the value at `path` (from the root of the config) is a credential: a field named as one, a
 * header's value, or a value of an MCP server's environment.
 */
export function isCredentialConfigPath(path: ConfigPath): boolean {
  const leaf = path[path.length - 1];
  if (typeof leaf !== "string") return false;
  if (isCredentialFieldName(leaf) || isHeaderMap(path.slice(0, -1))) return true;
  return path.length === 5 && path[0] === "mcp" && path[1] === "servers" && path[3] === "env";
}

/** Field names the dashboard's settings routes mask: apiKey, visionApiKey, embeddingApiKey, *Secret, *Password… */
const SECRET_KEY_PATTERN = /(?:apikey|secret|password|authtoken|accesstoken)$/i;

/**
 * Whether the settings routes mask a field of this name (gateway/config-secrets.ts). Narrower than
 * isCredentialFieldName on purpose: widening it changes what every settings GET shows the dashboard.
 */
export function isSecretConfigKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

/**
 * A value the runtime reads as a pointer to a secret kept elsewhere, not as a key: `$NAME`, an
 * environment variable (providers/index.ts, channels/base.ts, tools/infrastructure-shared.ts), or
 * `secret:name`, the credential store (tools/infrastructure-shared.ts, credentials/sites.ts). Every
 * `$` counts, `$$` included: the providers resolve that too.
 */
export function isSecretReference(value: unknown): boolean {
  return typeof value === "string" && /^\s*(?:\$|secret:)/i.test(value);
}

/** What guardrails/output.ts and audit/logger.ts leave where they cut a secret out: [REDACTED:secret], [REDACTED:openai_key]. */
const REDACTION_MARK = /\[REDACTED:[\w-]+\]/;

/**
 * Whether `text` holds the mark that stands where a secret was cut out. An agent that reads a file
 * reads the mark in the key's place, and writes back what it read. The mark is the same on every
 * installation and stands in this repository: it is no key, and it may not take the place of one. A
 * plain [REDACTED] is a word somebody chose, as in a letter made anonymous.
 */
export function holdsRedactionMark(text: string): boolean {
  return REDACTION_MARK.test(text);
}
