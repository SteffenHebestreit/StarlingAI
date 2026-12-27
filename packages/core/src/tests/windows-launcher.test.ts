import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs, no types
import { PRODUCT } from "../../../../scripts/product.mjs";

/**
 * start.bat runs start.ps1 with the PowerShell every Windows has, 5.1, and that one never got through it.
 *
 * It reads a script without a byte order mark in the system's code page. In a western one the last
 * byte of a dash is a closing quote, which PowerShell takes for the end of a string: seven parse
 * errors, and nothing of the script ran. And it turns each line that a program writes to a redirected
 * stderr into an error of the script, which ends it under "Stop": a warning of `docker info` was one.
 */

const root = fileURLToPath(new URL("../../../../", import.meta.url));

/** What a fork built on this repository declares as its own (docs/forking.md): it answers for those itself. */
const forksOwn: string[] = [...(PRODUCT.rootAllowlist?.files ?? []), ...(PRODUCT.rootAllowlist?.directories ?? [])];

function scriptsUnder(dir: string, deep: boolean): string[] {
  return readdirSync(join(root, dir), { recursive: deep, encoding: "utf8" })
    .filter((name) => /\.(?:ps1|bat|cmd)$/i.test(name) && !name.includes("node_modules"))
    .map((name) => join(dir, name))
    .filter((file) => !forksOwn.some((own) => `${file.replace(/\\/g, "/")}/`.startsWith(`${own}/`)));
}

describe("the scripts Windows runs", () => {
  const scripts = [...scriptsUnder(".", false), ...scriptsUnder("scripts", true)];

  it("hold only ASCII characters", () => {
    expect(scripts).toEqual(expect.arrayContaining(["start.bat", "start.ps1", "sai.cmd"]));
    // eslint-disable-next-line no-control-regex
    expect(scripts.filter((file) => /[^\x00-\x7f]/.test(readFileSync(join(root, file), "utf8")))).toEqual([]);
  });
});

describe("start.ps1", () => {
  const lines = readFileSync(join(root, "start.ps1"), "utf8").split(/\r?\n/).filter((line) => !/^\s*#/.test(line));

  it("redirects a program's error output only where the script goes on after a line of it", () => {
    const redirecting = lines.filter((line) => /(?:\*|2)>/.test(line));
    expect(redirecting).toHaveLength(2);
    for (const line of redirecting) expect(line).toMatch(/^function \w+\(\[scriptblock\]\$Command\) \{ \$ErrorActionPreference = "Continue"; /);
  });
});
