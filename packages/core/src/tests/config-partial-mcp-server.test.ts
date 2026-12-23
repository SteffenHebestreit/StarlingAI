/**
 * An entry under mcp.servers that names no transport is a change to a server another file ships, and
 * that file may stop shipping it: an installation that had only switched the server off, or a fork's
 * shard that had only set its arguments, kept the gateway from starting after the update.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SHIPPED = { transport: "stdio", command: "npx", args: ["-y", "some-server"], autoStart: true };
const OTHER = { transport: "http", url: "http://other:8000/mcp" };
const tempDirs: string[] = [];

/** The loader on a config directory with these shards, and with this runtime overlay if one is given. */
async function loaderOn(shards: Record<string, unknown>, overlay?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "starlingai-partial-mcp-"));
  tempDirs.push(dir);
  const configDir = join(dir, "config");
  mkdirSync(configDir);
  for (const [name, shard] of Object.entries(shards)) writeFileSync(join(configDir, name), JSON.stringify(shard), "utf8");
  const overlayPath = join(dir, "runtime.json");
  if (overlay !== undefined) writeFileSync(overlayPath, JSON.stringify(overlay), "utf8");
  process.env["SAI_CONFIG_PATH"] = configDir;
  process.env["SAI_MUTABLE_CONFIG_PATH"] = overlayPath;
  vi.resetModules();
  const loader = await import("../config/loader.js");
  const { logger } = await import("../logger.js");
  const warn = vi.spyOn(logger, "warn");
  const leftOut = () => warn.mock.calls.flatMap(([fields]) => (fields as { servers?: string[] } | undefined)?.servers ?? []);
  return { loader, leftOut, overlayPath };
}

afterEach(async () => {
  (await import("../config/loader.js")).resetConfigForTests();
  delete process.env["SAI_CONFIG_PATH"];
  delete process.env["SAI_MUTABLE_CONFIG_PATH"];
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("an MCP server only a part of which is configured", () => {
  it.each([
    ["switched off in the dashboard", { autoStart: false }],
    ["given other arguments", { args: ["-y", "some-server", "/srv/shared"] }],
    ["changed so that a key of it was removed", { autoStart: false, args: "__sai_deleted__" }],
  ])("is left out of the config when the overlay had it %s and no file ships it any more", async (_what, rest) => {
    const { loader, leftOut, overlayPath } = await loaderOn(
      { "10-tools.json": { mcp: { servers: { other: OTHER } } } },
      { mcp: { servers: { shipped: rest } } },
    );
    const before = readFileSync(overlayPath, "utf8");

    expect(Object.keys(loader.loadConfig().mcp.servers)).toEqual(["other"]);
    expect(leftOut()).toEqual(["shipped"]);
    expect(readFileSync(overlayPath, "utf8")).toBe(before);
  });

  it("is left out when a shard sets a part of a server no other shard holds", async () => {
    const { loader, leftOut } = await loaderOn({
      "10-tools.json": { mcp: { servers: { other: OTHER } } },
      "61-own.json": { mcp: { servers: { shipped: { args: ["-y", "some-server", "/srv/shared"] } } } },
    });
    expect(Object.keys(loader.loadConfig().mcp.servers)).toEqual(["other"]);
    expect(leftOut()).toEqual(["shipped"]);
  });

  it("changes the server while a file ships it, as before", async () => {
    const { loader, leftOut } = await loaderOn(
      { "10-tools.json": { mcp: { servers: { shipped: SHIPPED, other: OTHER } } } },
      { mcp: { servers: { shipped: { autoStart: false } } } },
    );
    expect(loader.loadConfig().mcp.servers["shipped"]).toMatchObject({ transport: "stdio", command: "npx", autoStart: false });
    expect(leftOut()).toEqual([]);
  });

  it("stays in the overlay through a later save, and can be completed", async () => {
    const { loader, overlayPath } = await loaderOn(
      { "10-tools.json": { mcp: { servers: { other: OTHER } } } },
      { mcp: { servers: { shipped: { autoStart: false } } } },
    );
    loader.updateConfig((raw) => { raw["orchestration"] = { planFirst: true }; });
    expect(JSON.parse(readFileSync(overlayPath, "utf8")).mcp.servers).toEqual({ shipped: { autoStart: false } });

    loader.updateConfig((raw) => {
      ((raw["mcp"] as Record<string, Record<string, unknown>>)["servers"]!)["shipped"] = SHIPPED;
    });
    expect(loader.getConfig().mcp.servers["shipped"]).toMatchObject(SHIPPED);
  });
});

describe("a config that cannot be read", () => {
  it("is refused with the place of each problem", async () => {
    const { loader } = await loaderOn({
      "10-tools.json": { mcp: { servers: { odd: { transport: "pigeon" }, other: { transport: "http", url: 7 } } } },
    });
    expect(() => loader.loadConfig()).toThrow(/Invalid configuration: .*mcp\.servers\.odd\.transport: .*mcp\.servers\.other\.url: /);
  });
});
