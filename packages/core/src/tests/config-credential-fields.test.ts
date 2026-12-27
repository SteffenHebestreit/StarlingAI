/**
 * Which config fields hold a credential (config/credential-fields.ts): one predicate in the core,
 * for the config assistant's refusal and snapshot, the effective-config printout, the lists the
 * gateway masks, the output scanner and the audit log.
 *
 * - A field holds one when its name ends in a credential word (apiKey, botToken, clientSecret,
 *   imapPassword, credentials), or is webhookKey; never for a name that only contains one
 *   (maxTokens, passwordHash, tokenId), nor for the singular `credential`, the name of a stored one.
 * - Every value of a header map and of an MCP server's environment is one, whatever its name. A
 *   scene, a server or a parameter that somebody named "headers" is no header map.
 * - A walk over the schema finds every field named like a credential (key, secret, password,
 *   token, credential): each is matched, or listed here with the reason it is none. The next
 *   credential field the core adds fails this test until it is one or the other.
 */
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../config/schema.js";
import { isCredentialConfigPath, isCredentialFieldName } from "../config/credential-fields.js";
import { configChangeRefusal, isProtectedConfigChange } from "../agent/config-assistant-proposals.js";

const CREDENTIAL_NAMES = [
  "apiKey", "embeddingApiKey", "visionApiKey", "clientSecret", "sharedSecret", "imapPassword", "authToken",
  "accessToken", "bearerToken", "inboundBearerToken", "botToken", "appToken", "verifyToken", "token",
  "webhookKey", "secretAccessKey", "credentials", "privateKey", "api_key", "X-Api-Key",
];

/** Field names that look like a credential and are none, each with the reason. */
const NOT_A_CREDENTIAL: Record<string, string> = {
  passwordHash: "a bcrypt hash that sign-in compares, never sent anywhere",
  passwordSelector: "a CSS selector of a login form",
  tokenId: "the id of a virtualization API token; its secret is tokenSecret",
  accessKeyId: "the id that goes with secretAccessKey",
  maxTokens: "a number of model tokens",
  maxTokensPerTask: "a number of model tokens",
  maxTotalTokens: "a number of model tokens",
  childReserveTokens: "a number of model tokens",
  subAgentMaxTokens: "a number of model tokens",
  firstTokenSloMs: "a latency objective",
  keywords: "wake words",
  outputSecretScan: "a switch of the output scanner",
  hideAccessSecrets: "a switch of the mail service: withhold messages that carry a sign-in code",
  toggleKey: "the name of the request field that turns a model's thinking on or off",
  credential: "the name of a credential-store entry (an MCP server's personalMeta)",
};

describe("credential field names", () => {
  it("counts a name that ends in a credential word, and webhookKey", () => {
    for (const name of CREDENTIAL_NAMES) expect(isCredentialFieldName(name), name).toBe(true);
  });

  it("counts no name that only contains one, nor the singular credential", () => {
    for (const name of Object.keys(NOT_A_CREDENTIAL)) expect(isCredentialFieldName(name), name).toBe(false);
  });
});

describe("credential config paths", () => {
  it("counts a field by its name, wherever it sits, array entries included", () => {
    expect(isCredentialConfigPath(["agents", "defaults", "model", "apiKey"])).toBe(true);
    expect(isCredentialConfigPath(["a2a", "peers", 0, "bearerToken"])).toBe(true);
    expect(isCredentialConfigPath(["scenes", "nightly", "webhookKey"])).toBe(true);
    expect(isCredentialConfigPath(["auth", "users", 2, "passwordHash"])).toBe(false);
    expect(isCredentialConfigPath(["mcp", "servers", "files", "personalMeta", "account", "credential"])).toBe(false);
    expect(isCredentialConfigPath(["agents", "defaults", "model", "maxTokens"])).toBe(false);
    expect(isCredentialConfigPath([])).toBe(false);
  });

  it("counts every value of a header map and of an MCP server's environment", () => {
    expect(isCredentialConfigPath(["mcp", "servers", "github", "headers", "Authorization"])).toBe(true);
    expect(isCredentialConfigPath(["mcp", "servers", "github", "headers", "X-Trace"])).toBe(true);
    expect(isCredentialConfigPath(["webhooks", 0, "headers", "X-Api"])).toBe(true);
    expect(isCredentialConfigPath(["tracing", "otlpHeaders", "x-honeycomb-team"])).toBe(true);
    expect(isCredentialConfigPath(["mcp", "servers", "files", "env", "GITHUB_PAT"])).toBe(true);
    expect(isCredentialConfigPath(["mcp", "servers", "files", "env", "LOG_LEVEL"])).toBe(true);
    // The maps themselves are no credential, and neither is an env map elsewhere.
    expect(isCredentialConfigPath(["mcp", "servers", "github", "headers"])).toBe(false);
    expect(isCredentialConfigPath(["mcp", "servers", "files", "env"])).toBe(false);
    expect(isCredentialConfigPath(["mcp", "servers", "files", "args", 0])).toBe(false);
    expect(isCredentialConfigPath(["sandbox", "env", "PATH"])).toBe(false);
  });

  it("takes no entry somebody named after headers for a header map, and still finds the headers inside it", () => {
    expect(isCredentialConfigPath(["scenes", "check_security_headers", "description"])).toBe(false);
    expect(isCredentialConfigPath(["scenes", "headers", "task"])).toBe(false);
    expect(isCredentialConfigPath(["scenes", "nightly", "params", "headers", "default"])).toBe(false);
    expect(isCredentialConfigPath(["jobs", "http-headers", "description"])).toBe(false);
    expect(isCredentialConfigPath(["mcp", "servers", "headers", "command"])).toBe(false);
    expect(isCredentialConfigPath(["mcp", "servers", "headers", "headers", "X-Trace"])).toBe(true);
    // A server called "servers" is not the record of that name.
    expect(isCredentialConfigPath(["mcp", "servers", "servers", "headers", "X-Trace"])).toBe(true);
    expect(isCredentialConfigPath(["scenes", "headers", "webhookKey"])).toBe(true);
    // Where the schema says nothing (an extension's own settings), a map named like one still counts.
    expect(isCredentialConfigPath(["extensions", "crm", "requestHeaders", "X-Tenant"])).toBe(true);
  });
});

/** Every field of the schema, by its path (an array entry as 0, a record's key as "<key>"), and every record. */
function schemaFields(records: Array<Array<string | number>> = []): Array<{ name: string; path: Array<string | number> }> {
  const out: Array<{ name: string; path: Array<string | number> }> = [];
  const onPath = new Set<unknown>();
  const isSchema = (value: unknown): value is { _zod: { def: Record<string, unknown> } } =>
    typeof value === "object" && value !== null && "_zod" in value;
  const walk = (schema: unknown, path: Array<string | number>): void => {
    if (!isSchema(schema) || onPath.has(schema) || path.length > 40) return;
    onPath.add(schema);
    const def = schema._zod.def;
    if (def["type"] === "object") {
      for (const [name, field] of Object.entries((def["shape"] ?? {}) as Record<string, unknown>)) {
        out.push({ name, path: [...path, name] });
        walk(field, [...path, name]);
      }
    } else if (def["type"] === "array") {
      walk(def["element"], [...path, 0]);
    } else if (def["type"] === "record") {
      if (isSchema(def["valueType"]) && OBJECT_VALUES.has(String(def["valueType"]._zod.def["type"]))) records.push(path);
      walk(def["valueType"], [...path, "<key>"]);
    } else if (def["type"] === "lazy" && typeof def["getter"] === "function") {
      walk((def["getter"] as () => unknown)(), path);
    } else {
      for (const value of Object.values(def)) {
        if (Array.isArray(value)) for (const entry of value) walk(entry, path);
        else walk(value, path);
      }
    }
    onPath.delete(schema);
  };
  walk(ConfigSchema, []);
  return out;
}

/** Types of a record's values that make it a record of named entries: an object, or one of several. */
const OBJECT_VALUES = new Set(["object", "union", "lazy", "pipe", "intersection"]);

describe("the schema's records of named entries", () => {
  it("are all known, so an entry named after headers is not masked whole", () => {
    const records: Array<Array<string | number>> = [];
    schemaFields(records);
    expect(records.length).toBeGreaterThan(20);
    const taken = records.filter((path) => isCredentialConfigPath([...path, "security-headers", "description"]));
    expect(taken.map((path) => path.join("."))).toEqual([]);
  });
});

describe("the schema's credential fields", () => {
  it("are each matched by the predicate, or listed with the reason they are none", () => {
    const fields = schemaFields();
    expect(fields.length).toBeGreaterThan(500);
    const unexplained = new Set<string>();
    for (const field of fields) {
      if (!/key|secret|password|token|credential/i.test(field.name)) continue;
      if (isCredentialConfigPath(field.path)) continue;
      if (NOT_A_CREDENTIAL[field.name] === undefined) unexplained.add(`${field.path.join(".")}`);
    }
    expect([...unexplained]).toEqual([]);
  });

  it("include the ones the masking pattern misses, which the runtime writes or the peers send", () => {
    const names = new Set(schemaFields().filter((field) => isCredentialConfigPath(field.path)).map((field) => field.name));
    for (const name of ["bearerToken", "inboundBearerToken", "botToken", "webhookKey", "secretAccessKey", "token", "sharedSecret"]) {
      expect(names.has(name), name).toBe(true);
    }
  });
});

describe("the config assistant", () => {
  it("refuses a change that sets a webhook key, by its path or in its value", () => {
    expect(configChangeRefusal({ path: "scenes.nightly.webhookKey", value: "k".repeat(24) })).toBe("'scenes.nightly.webhookKey' is a protected path or sets a credential.");
    expect(isProtectedConfigChange({ path: "scenes.nightly", value: { description: "Nightly.", webhookKey: "k".repeat(24) } })).toBe(true);
    expect(isProtectedConfigChange({ path: "jobs.digest.triggers", value: [{ type: "webhook", webhookKey: "k".repeat(24) }] })).toBe(true);
  });

  it("still refuses a change named after the singular credential", () => {
    expect(isProtectedConfigChange({ path: "scenes.nightly.credential", value: "x" })).toBe(true);
    expect(isProtectedConfigChange({ path: "scenes.nightly.description", value: "Nightly." })).toBe(false);
  });
});
