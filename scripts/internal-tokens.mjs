/**
 * The bearer tokens of the internal sidecars. The gateway and each sidecar read them from .env, and a
 * sidecar does not start without its own. Setup writes them; a .env from before a sidecar existed gets
 * what is missing here, before any compose command. An existing value is never replaced.
 *
 * `sai.mjs` calls it, and the one-click launchers (start.sh, start.ps1) run it as a program:
 *   node scripts/internal-tokens.mjs
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const INTERNAL_TOKENS = ["SAI_MAIL_SERVICE_TOKEN", "SAI_COMPUTER_REMOTE_TOKEN", "SAI_PDF_MCP_TOKEN", "SAI_CALC_MCP_TOKEN"];

/** The tokens added to `path`, name and value; none when the file does not exist (setup creates it). */
export function backfillInternalTokens(path = ".env") {
  if (!existsSync(path)) return [];
  let env = readFileSync(path, "utf-8");
  const added = [];
  for (const key of INTERNAL_TOKENS) {
    if (new RegExp(`^${key}=[^\\S\\r\\n]*\\S`, "m").test(env)) continue;
    const value = randomBytes(32).toString("base64url");
    const empty = new RegExp(`^${key}=[^\\S\\r\\n]*$`, "m");
    env = empty.test(env) ? env.replace(empty, `${key}=${value}`) : `${env}${env === "" || env.endsWith("\n") ? "" : "\n"}${key}=${value}\n`;
    added.push({ key, value });
  }
  if (added.length > 0) writeFileSync(path, env);
  return added;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const added = backfillInternalTokens();
  if (added.length > 0) console.log(`Generated missing internal service token(s): ${added.map(({ key }) => key).join(", ")}`);
}
