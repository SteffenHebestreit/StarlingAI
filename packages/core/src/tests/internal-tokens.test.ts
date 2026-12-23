import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs, no types
import * as internalTokensModule from "../../../../scripts/internal-tokens.mjs";

const { INTERNAL_TOKENS, backfillInternalTokens } = internalTokensModule as {
  INTERNAL_TOKENS: string[];
  backfillInternalTokens: (path: string) => Array<{ key: string; value: string }>;
};

/**
 * A sidecar does not start without its bearer token, and setup writes the tokens once. A deployment
 * set up before the calculation service existed had none for it: started with start.sh or start.ps1,
 * which skip the setup when .env is there, the service restarted without end.
 */

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const read = (file: string): string => readFileSync(join(root, file), "utf8").replace(/\r\n/g, "\n");

describe("the tokens a .env from before a sidecar lacks (scripts/internal-tokens.mjs)", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sai-tokens-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("fills the missing and the empty ones, keeps every value that is there, and adds nothing twice", () => {
    const path = join(dir, ".env");
    const [first, second, ...rest] = INTERNAL_TOKENS as [string, string, ...string[]];
    writeFileSync(path, `OTHER=1\r\n${first}=set-by-hand\r\n${second}=\r\nLAST=2`);

    const added = backfillInternalTokens(path);
    expect(added.map(({ key }) => key)).toEqual([second, ...rest]);
    const env = readFileSync(path, "utf8");
    expect(env.startsWith(`OTHER=1\r\n${first}=set-by-hand\r\n${second}=${added[0]!.value}\r\nLAST=2\n`)).toBe(true);
    for (const { key, value } of added) {
      expect(value.length).toBeGreaterThan(40);
      expect(env.match(new RegExp(`^${key}=(.*)$`, "gm"))?.map((line) => line.trim())).toEqual([`${key}=${value}`]);
    }

    expect(backfillInternalTokens(path)).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(env);
    expect(backfillInternalTokens(join(dir, "none"))).toEqual([]);
  });

  it("covers every token setup writes and compose hands to a service", () => {
    expect(INTERNAL_TOKENS).toContain("SAI_CALC_MCP_TOKEN");
    for (const key of INTERNAL_TOKENS) {
      expect(read("scripts/setup-wizard.mjs"), key).toContain(key);
      expect(read("docker-compose.yml"), key).toContain(key);
    }
  });

  it.each(["start.sh", "start.ps1"])("%s runs it on a deployment that is already set up, before it starts the stack", (file) => {
    const launcher = read(file);
    const backfill = launcher.indexOf("node scripts/internal-tokens.mjs");
    expect(backfill).toBeGreaterThan(launcher.indexOf("skipping setup"));
    expect(backfill).toBeLessThan(launcher.lastIndexOf(" up -d"));
  });

  it("`sai start` runs it too", () => {
    expect(read("scripts/sai.mjs")).toContain('backfillInternalTokens(".env")');
  });
});
