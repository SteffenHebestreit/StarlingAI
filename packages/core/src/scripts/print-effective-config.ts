// Prints the fully-merged effective configuration as JSON on stdout.
//
// Every string at a credential path is replaced with "<redacted:<length>>", by the core's one
// credential predicate (config/credential-fields.ts: apiKey, jwtSecret, authToken, botToken,
// bearerToken, clientSecret, secretAccessKey, password, webhookKey, every header value and every
// value of an MCP server's environment), so env-injected credentials never reach CI logs or
// registry tooling. Key names and object structure are preserved, so consumers such as
// scripts/audit-config-flags.mjs still see every field. Pass --with-secrets to skip redaction
// (local debugging only).
//
// stdout must stay pure JSON for consumers, so the logger defaults to silent
// here; the env must be set before the loader (and its logger) is imported,
// hence the dynamic import.
if (!process.env["LOG_LEVEL"]) process.env["LOG_LEVEL"] = "silent";
const { loadConfig } = await import("../config/loader.js");
const { isCredentialConfigPath } = await import("../config/credential-fields.js");

function redactSecrets(value: unknown, path: Array<string | number>): unknown {
  if (typeof value === "string" && isCredentialConfigPath(path)) {
    return `<redacted:${String(value).length}>`;
  }
  if (Array.isArray(value)) return value.map((entry, index) => redactSecrets(entry, [...path, index]));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, redactSecrets(nested, [...path, key])]));
  }
  return value;
}

const config = loadConfig({ skipCompiledWrite: true });
const output = process.argv.includes("--with-secrets") ? config : redactSecrets(config, []);
process.stdout.write(JSON.stringify(output));
