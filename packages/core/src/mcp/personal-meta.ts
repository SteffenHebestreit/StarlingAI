/**
 * Credentials an MCP server gets with a call, in the request's `_meta` (`personalMeta` in its
 * config): the calling person's own, never anyone else's. A person's value is stored as
 * `<credential>:<their segment>`; with nobody to tell apart (auth off, one user) as `<credential>`.
 * With none stored for the person, nothing is sent and the server answers as it does without one.
 * A stored value that is JSON is sent as the object it holds.
 */
import { getCredential } from "../credentials/store.js";
import { multiUserAuthActive, segmentFor } from "../runtime/user-scope.js";
import { currentIdentity } from "../runtime/request-context.js";
import { logAudit } from "../audit/logger.js";

export type PersonalMetaConfig = Record<string, { credential: string; tools: string[] }>;

/**
 * The credential-store name of the calling person's value of `credential`. Undefined with several
 * users and no person to name (an unattended run): the one-user value is nobody's then.
 */
export function personalCredentialName(credential: string): string | undefined {
  const segment = segmentFor();
  if (segment) return `${credential}:${segment}`;
  return multiUserAuthActive() ? undefined : credential;
}

/** What `_meta` gets for a call of `toolName` on `serverName`; empty when nothing applies. */
export function personalMetaFor(config: PersonalMetaConfig | undefined, serverName: string, toolName: string): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(config ?? {})) {
    if (!entry.tools.includes(toolName)) continue;
    const name = personalCredentialName(entry.credential);
    const raw = name ? getCredential(name) : undefined;
    if (raw === undefined) continue;
    let value: unknown = raw;
    try { value = JSON.parse(raw); } catch { /* a plain string is sent as it is */ }
    meta[key] = value;
    logAudit("credential_accessed", { credential: entry.credential, server: serverName, tool: toolName, source: "mcp_meta" }, { userId: currentIdentity()?.userId });
  }
  return meta;
}
