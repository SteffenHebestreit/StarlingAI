import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isForksOwn } from "./support/forks-own.js";

/**
 * Every node-postgres Pool in production code listens for "error". A pool emits it when the server
 * ends an idle connection (a Postgres restart, a failover, a dropped database); without a listener
 * Node treats the event as an unhandled error and the gateway process ends. With one, the error is
 * logged and the next query opens a new connection. The pool does not listen to a connection it has
 * handed out with `connect()`, so a file that takes one gives each its own listener. This guard reads
 * the source: each `new Pool(` or `new pg.Pool(` must be followed by an `.on("error"` within a few
 * lines, and in a file that calls `pool.connect()` also by an `.on("connect"` that adds one.
 */

// vitest runs from packages/core.
const SRC = resolve(process.cwd(), "src");

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry === "tests" || entry === "e2e" || entry === "node_modules" || isForksOwn(`packages/core/src/${relative(SRC, path)}`)) continue;
      out.push(...sources(path));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      out.push(path);
    }
  }
  return out;
}

describe("node-postgres pools", () => {
  it("each listen for errors of their idle connections", () => {
    const missing: string[] = [];
    let pools = 0;
    for (const file of sources(SRC)) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, index) => {
        if (/^\s*(\/\/|\*)/.test(line) || !/\bnew (?:\w+\.)*Pool\(/.test(line)) return;
        pools += 1;
        const window = lines.slice(index, index + 12).join("\n");
        if (!/\.on\(\s*["']error["']/.test(window)) missing.push(`${relative(SRC, file).replace(/\\/g, "/")}:${index + 1}`);
      });
    }
    expect(pools).toBeGreaterThanOrEqual(8);
    expect(missing).toEqual([]);
  });

  it("give each connection a file takes out of them a listener of its own", () => {
    const taking = sources(SRC)
      .map((file) => ({ at: relative(SRC, file).replace(/\\/g, "/"), text: readFileSync(file, "utf8") }))
      .filter(({ text }) => /\bpool\.connect\(/i.test(text));
    expect(taking.map(({ at }) => at)).toContain("swarm/mission-store.ts");
    const missing = taking.filter(({ text }) => !/\.on\(\s*["']connect["'],\s*\((\w+)\)\s*=>\s*\1\.on\(\s*["']error["']/.test(text));
    expect(missing.map(({ at }) => at)).toEqual([]);
  });
});
