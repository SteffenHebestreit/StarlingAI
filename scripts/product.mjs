/**
 * Product identity for repo scripts — the .mjs twin of
 * packages/core/src/product (which serves the TypeScript runtime). Reads the
 * fork-owned product.json at the repo root, falling back to StarlingAI
 * defaults, so scripts stay identity-clean in forks
 * (docs/fork-boilerplate-plan.md WS1).
 *
 * `SAI_PRODUCT_FILE` names another file, as it does for the runtime
 * (resolveProductFile): a gateway and a script started from it — the setup
 * wizard that writes the dashboard token into the state directory — otherwise
 * disagreed on that directory's name whenever the variable was set.
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const DEFAULTS = {
  name: "StarlingAI",
  slug: "starlingai",
  tagline: "Guarded Agent Swarm",
  stateDirName: ".starlingai",
  configFileName: "starlingai.json",
  exampleConfigFileName: "starlingai.example.json",
  envPrefix: "STARLINGAI",
  legacyStateDirNames: [],
  legacyEnvPrefixes: [],
};

export const PRODUCT = (() => {
  try {
    const fromEnv = process.env["SAI_PRODUCT_FILE"]?.trim();
    if (fromEnv) {
      const explicit = isAbsolute(fromEnv) ? fromEnv : resolve(process.cwd(), fromEnv);
      if (existsSync(explicit)) return { ...DEFAULTS, ...JSON.parse(readFileSync(explicit, "utf8")) };
      // As the runtime does: a configured file that is missing is a setup error worth a line,
      // and the answer is the defaults, not the repo's own product.json.
      console.warn(`[product] SAI_PRODUCT_FILE points at missing file: ${explicit} — using defaults`);
      return { ...DEFAULTS };
    }
    const file = join(repoRoot, "product.json");
    if (existsSync(file)) return { ...DEFAULTS, ...JSON.parse(readFileSync(file, "utf8")) };
  } catch (err) {
    console.warn(`[product] failed to read product.json: ${err} — using defaults`);
  }
  return { ...DEFAULTS };
})();
