import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import JSON5 from "json5";
import { describe, expect, it } from "vitest";
import { isForksOwn } from "./support/forks-own.js";

/**
 * No MCP server the repository ships is handed the checkout: /workspace itself, or a directory above
 * it, as an argument, as the source of a mount or as an environment value. What a server reaches in
 * another way (a path inside a longer argument, a volume of its image) is not read here.
 *
 * The gateway's own file tools refuse .env, the credential store and .git
 * (tools/filesystem.ts isSensitiveWorkspacePath) and keep each account to its own root. An MCP server
 * knows neither: the shipped configuration started a file server on /workspace, which is the whole
 * checkout, and any agent allowed to call it could read past both. A server that needs a directory
 * gets one of its own (workspace/generated, say), or the files a call names (carryFiles).
 */

// vitest runs from packages/core.
const REPO = resolve(process.cwd(), "../..");

interface ShippedServer {
  /** The file and the server's id in it. */
  at: string;
  config: Record<string, unknown>;
}

function configFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (isForksOwn(relative(REPO, path))) return [];
    if (statSync(path).isDirectory()) return entry === "runtime" ? [] : configFiles(path);
    // *.local.jsonc files are an installation's own and are not shipped; shards from 60 on are a fork's.
    const forks = Number(/^(\d\d)-/.exec(entry)?.[1] ?? 0) >= 60;
    return /\.jsonc?$/.test(entry) && !/\.local\./.test(entry) && !forks ? [path] : [];
  });
}

function shippedServers(): ShippedServer[] {
  return [...configFiles(join(REPO, "config")), join(REPO, "starlingai.example.json")].flatMap((file) => {
    const parsed = JSON5.parse(readFileSync(file, "utf8")) as { mcp?: { servers?: Record<string, Record<string, unknown>> } };
    return Object.entries(parsed.mcp?.servers ?? {}).map(([id, config]) => ({ at: `${relative(REPO, file).replace(/\\/g, "/")}: ${id}`, config }));
  });
}

/** The checkout, the workspace with every account's files in it, or a directory above them. */
const CHECKOUT = new Set(["/", ".", "..", "/workspace", "/workspace/workspace", "$SAI_WORKSPACE_MOUNT_SOURCE", "${SAI_WORKSPACE_MOUNT_SOURCE}"]);

/** Whether a value names the checkout: an argument or an environment value as it is, a mount by its source. */
function namesCheckout(value: string): boolean {
  const source = value.replace(/:\/[^:]*(?::(?:ro|rw))?$/, "").trim();
  return CHECKOUT.has(source.length > 1 ? source.replace(/\/+$/, "") : source);
}

describe("the MCP servers the repository ships", () => {
  const servers = shippedServers();

  it("are found", () => {
    expect(servers.map((server) => server.at)).toContain("config/tooling/10-platform.jsonc: playwright");
    expect(servers.map((server) => server.at)).toContain("starlingai.example.json: playwright");
  });

  it("are not handed the checkout as an argument, the source of a mount or an environment value", () => {
    const handed = servers.filter(({ config }) => {
      const env = Object.values((config["env"] ?? {}) as Record<string, string>);
      const given = [...((config["args"] ?? []) as string[]), ...((config["mounts"] ?? []) as string[]), ...env];
      return given.some(namesCheckout);
    });
    expect(handed.map((server) => server.at)).toEqual([]);
  });

  it("would be caught in these forms, and a directory of their own or an empty value would not", () => {
    for (const value of ["/workspace", "/workspace/", ".", "/", "/workspace/workspace", "/workspace:/data", "/workspace:/data:ro", "$SAI_WORKSPACE_MOUNT_SOURCE:/w"]) {
      expect(namesCheckout(value), value).toBe(true);
    }
    for (const value of ["", "-y", "@modelcontextprotocol/server-memory", "/workspace/workspace/generated", "/srv/shared:/data:ro", "http://browser-vnc:9222"]) {
      expect(namesCheckout(value), value).toBe(false);
    }
  });
});
