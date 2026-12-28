import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * scripts/audit-config-flags.mjs counts, for each schema field, the production files that read it.
 * docs/reference/config-flags.md is rendered from those counts, and it is upstream's file: when a
 * fork's own code (packages/{core,web}/src/extensions/<surface name>/) was counted there, every
 * fork commit that touched its extension changed an upstream file, and every upstream sync
 * conflicted on it. The audit now marks those read sites (`forkReadSites`); --strict still counts
 * them, and pnpm docs:reference lists them in docs/<slug>/reference/config-flags.md instead.
 */

// vitest runs from packages/core; the script lives at the repo root.
const SCRIPT = resolve(process.cwd(), "..", "..", "scripts", "audit-config-flags.mjs");

interface RegistryField { name: string; readSites: string[]; forkReadSites: string[] }
interface Registry { fork: { slug: string; surfaceNames: string[] } | null; fields: RegistryField[] }

describe("audit-config-flags: a fork's own read sites", () => {
  let tree: string;

  function put(rel: string, text: string): void {
    const file = join(tree, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, "utf8");
  }

  function audit(product: Record<string, unknown>): Registry {
    const productFile = join(tree, `product-${String(product["slug"] ?? "default")}.json`);
    writeFileSync(productFile, JSON.stringify(product), "utf8");
    // --strict: exits 1 (and execFileSync throws) if any field had no read site at all.
    const out = execFileSync(process.execPath, [SCRIPT, "--json", "--strict"], {
      cwd: tree,
      env: { ...process.env, SAI_PRODUCT_FILE: productFile, LOG_LEVEL: "silent" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(out) as Registry;
  }

  const field = (registry: Registry, name: string) => {
    const found = registry.fields.find((entry) => entry.name === name);
    if (!found) throw new Error(`no field ${name}`);
    return { readSites: [...found.readSites].sort(), forkReadSites: [...found.forkReadSites].sort() };
  };

  beforeAll(() => {
    tree = mkdtempSync(join(tmpdir(), "sai-flags-audit-"));
    put("packages/core/src/config/schema.ts", [
      "export const Schema = z.object({",
      "  alphaFlag: z.boolean(),",
      "  betaFlag: z.string().default(\"x\"),",
      "  gammaFlag: z.number(),",
      "});",
      "",
    ].join("\n"));
    put("packages/core/src/feature.ts", "export const a = (cfg: any) => cfg.alphaFlag;\n");
    put("packages/core/src/extensions/acme-desk/index.ts", "export const b = (cfg: any) => [cfg.alphaFlag, cfg.betaFlag];\n");
    // A surface name product.json declares besides the slug.
    put("packages/web/src/extensions/acme/Panel.vue", "<template>{{ cfg.gammaFlag }}</template>\n");
    // The underscore template ships with upstream: its read sites are upstream's.
    put("packages/core/src/extensions/_example/index.ts", "export const c = (cfg: any) => cfg.betaFlag;\n");
    // Tests are not read sites, nor is what they share: a helper beside them, a double of the server.
    put("packages/core/src/extensions/acme-desk/tests/x.test.ts", "cfg.gammaFlag;\n");
    put("packages/core/src/tests/support/fixture.ts", "// alphaFlag, in a word of a comment\nexport const d = { betaFlag: \"x\" };\n");
    put("packages/core/src/extensions/acme-desk/tests/support/desk.ts", "cfg.alphaFlag;\n");
    put("packages/web/src/testing/double.ts", "cfg.gammaFlag;\n");
    // A name that only begins like one is production code.
    put("packages/core/src/tests-runner/run.ts", "cfg.betaFlag;\n");
  });

  afterAll(() => {
    rmSync(tree, { recursive: true, force: true, maxRetries: 5 });
  });

  it("marks read sites in the fork's extension directories, and --strict still counts them", () => {
    const registry = audit({ name: "Acme Desk", slug: "acme-desk", surfaceNames: ["acme"] });
    expect(registry.fork).toEqual({ slug: "acme-desk", surfaceNames: ["acme-desk", "acme"] });
    expect(field(registry, "alphaFlag")).toEqual({
      readSites: ["packages/core/src/extensions/acme-desk/index.ts", "packages/core/src/feature.ts"],
      forkReadSites: ["packages/core/src/extensions/acme-desk/index.ts"],
    });
    expect(field(registry, "betaFlag")).toEqual({
      readSites: ["packages/core/src/extensions/_example/index.ts", "packages/core/src/extensions/acme-desk/index.ts", "packages/core/src/tests-runner/run.ts"],
      forkReadSites: ["packages/core/src/extensions/acme-desk/index.ts"],
    });
    // Read only by the fork: not dead (--strict passed), and all of it the fork's.
    expect(field(registry, "gammaFlag")).toEqual({
      readSites: ["packages/web/src/extensions/acme/Panel.vue"],
      forkReadSites: ["packages/web/src/extensions/acme/Panel.vue"],
    });
  }, 60_000);

  it("marks none under StarlingAI's own identity", () => {
    const registry = audit({});
    expect(registry.fork).toBeNull();
    for (const entry of registry.fields) expect(entry.forkReadSites).toEqual([]);
    expect(field(registry, "alphaFlag").readSites).toHaveLength(2);
  }, 60_000);
});
