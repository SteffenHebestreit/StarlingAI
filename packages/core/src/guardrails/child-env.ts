/**
 * THE ENVIRONMENT A HELPER PROCESS GETS: THE GATEWAY'S, WITHOUT THE GATEWAY'S OWN SECRETS.
 *
 * kubectl, helm and the RDP client need an ordinary environment (PATH, HOME, DISPLAY, a cloud
 * CLI's own settings for kubectl's sign-in plugins), so they inherit the gateway's. They used to
 * inherit all of it: the credential store's master key, the session-signing secret, the model
 * providers' keys and every value the config reads from the environment, none of which they use.
 * A compromised or verbose helper (a kubeconfig exec plugin, a debug dump) then held them all.
 */
import { getConfig } from "../config/loader.js";

/** Model-provider keys the gateway reads by these names (providers/index.ts, config/loader.ts). */
const PROVIDER_KEY_NAMES = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "TOGETHER_API_KEY",
  "HF_TOKEN",
  "DATABASE_URL",
  "REDIS_URL",
]);

/** `$NAME` / `${NAME}` as a whole config value: a variable the gateway's own settings read. */
const CONFIG_REFERENCE = /^\s*\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?\s*$/;

function addConfigReferences(value: unknown, into: Set<string>, depth = 0): void {
  if (depth > 12) return;
  if (typeof value === "string") {
    const match = CONFIG_REFERENCE.exec(value);
    if (match) into.add(match[1]!);
  } else if (Array.isArray(value)) {
    for (const entry of value) addConfigReferences(entry, into, depth + 1);
  } else if (value && typeof value === "object") {
    for (const entry of Object.values(value)) addConfigReferences(entry, into, depth + 1);
  }
}

/** The names of the variables the gateway keeps for itself. */
export function gatewayOwnEnvNames(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const names = new Set<string>();
  for (const name of Object.keys(env)) {
    // SAI_MASTER_KEY, SAI_JWT_SECRET, SAI_SECRET_* (store overrides), SAI_PRIMARY_MODEL_KEY, …
    if (name.toUpperCase().startsWith("SAI_") || PROVIDER_KEY_NAMES.has(name.toUpperCase())) names.add(name);
  }
  try {
    addConfigReferences(getConfig(), names);
  } catch { /* no config yet: the names above still go */ }
  return names;
}

/** A copy of `env` without the gateway's own secrets, with `extra` on top. */
export function envWithoutGatewaySecrets(
  extra: Record<string, string> = {},
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const own = gatewayOwnEnvNames(env);
  const copy: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (!own.has(name)) copy[name] = value;
  }
  return { ...copy, ...extra };
}
