/** The settings of an .env file, name and value, in its order; none when there is no file. */
import { existsSync, readFileSync } from "node:fs";

export function readEnvFile(path = ".env") {
  const env = {};
  if (!existsSync(path)) return env;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}
