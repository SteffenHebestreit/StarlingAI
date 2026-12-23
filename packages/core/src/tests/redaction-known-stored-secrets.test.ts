/**
 * KNOWN-VALUE REDACTION COVERS EVERY SECRET THE GATEWAY HOLDS, NOT ONLY ITS ENVIRONMENT.
 *
 * A site password from the encrypted store, a token set kept there as JSON, and an API key typed
 * into the dashboard (kept in the config) reached the model and the audit log whenever a page or
 * a tool echoed them, unless their shape matched a pattern. What is not a secret stays readable:
 * a login's username, a `$VAR` reference, a short value.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

// The credential store fixes its file path when it loads, so the temp store is set up before any import.
const storeDir = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const { join } = process.getBuiltinModule("node:path");
  const dir = mkdtempSync(join(tmpdir(), "sai-known-secrets-"));
  process.env["SAI_MASTER_KEY"] = "q".repeat(32);
  process.env["SAI_CRED_STORE"] = join(dir, "credentials.enc");
  return dir;
});

const config = vi.hoisted(() => ({
  current: {
    models: { endpoints: [{ id: "remote", baseUrl: "https://models.example.test/v1", apiKey: "typed-into-dashboard-7f3a91" }] },
    scenes: { nightly: { task: "Report.", webhookKey: "scene-hook-51c0de" } },
    jobs: { weekly: { steps: [], triggers: [{ type: "api", webhookKey: "job-hook-88d2ee" }] } },
    a2a: { inboundBearerToken: "inbound-made-up-4410", peers: [{ id: "peer", bearerToken: "peer-made-up-9921" }] },
    mcp: {
      servers: {
        search: { transport: "http", url: "http://search:8000/mcp", headers: { Authorization: "Bearer header-made-up-3307", "Ocp-Apim-Subscription-Key": "subscription-made-up-12", Accept: "application/json" } },
        calc: { transport: "http", url: "http://calc:8000/mcp", headers: { Authorization: "Bearer $CALC_TOKEN" } },
        git: { transport: "stdio", command: "git-mcp", env: { GITHUB_TOKEN: "env-made-up-6620", CLOUD_ACCESS_KEY_ID: "starlingcloud", GIT_AUTHOR_NAME: "Casey Lindqvist", NODE_ENV: "production" } },
      },
    },
  } as Record<string, unknown>,
}));

/** Each literal value the shipped shards hold where a credential goes, with its place. */
const shipped = vi.hoisted(() => ({ placeholders: [] as Array<{ at: string; value: string }> }));

// The real settings, plus a key typed into the dashboard; one object, as getConfig gives one until a reload.
vi.mock("../config/loader.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/loader.js")>();
  shipped.placeholders.push(...await shippedPlaceholders());
  let merged: Record<string, unknown> | undefined;
  return {
    ...actual,
    getConfig: () => (merged ??= {
      ...actual.getConfig(),
      ...config.current,
      shipped: shipped.placeholders.map(({ value }) => ({ apiKey: value })),
    }),
  };
});

async function shippedPlaceholders(): Promise<Array<{ at: string; value: string }>> {
  const { default: JSON5 } = await import("json5");
  const { isCredentialConfigPath, isSecretReference } = await import("../config/credential-fields.js");
  const root = resolve(process.cwd(), "../../config"); // vitest runs from packages/core
  const found: Array<{ at: string; value: string }> = [];
  const walk = (value: unknown, path: string[], file: string): void => {
    if (typeof value === "string") {
      const secret = value.replace(/^Bearer /, "");
      if (isCredentialConfigPath(path) && !isSecretReference(secret)) found.push({ at: `${file}: ${path.join(".")}`, value: secret });
    } else if (value && typeof value === "object") {
      for (const [key, entry] of Object.entries(value)) walk(entry, [...path, key], file);
    }
  };
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    // Not an installation's own *.local.jsonc files, nor a fork's shards (60 and up).
    const shard = /(?:^|[\\/])(\d\d)-[^\\/]*\.jsonc?$/.exec(file);
    if (!shard || Number(shard[1]) >= 60 || /\.local\./.test(file)) continue;
    walk(JSON5.parse(readFileSync(join(root, file), "utf8")), [], file.replace(/\\/g, "/"));
  }
  return found;
}


afterAll(() => {
  delete process.env["SAI_MASTER_KEY"];
  delete process.env["SAI_CRED_STORE"];
  rmSync(storeDir, { recursive: true, force: true });
});

const store = await import("../credentials/store.js");
const { scanOutput, refreshSecretValueCache } = await import("../guardrails/output.js");

beforeEach(() => {
  for (const name of store.listCredentialNames()) store.deleteCredential(name);
  refreshSecretValueCache();
});

describe("known-value redaction of stored and configured secrets", () => {
  it("removes a stored site password a page echoes back, and keeps the username", () => {
    store.setCredential("site:reports.example.com:username", "casey.lindqvist@example.com");
    store.setCredential("site:reports.example.com:password", "orchid-lantern-58");

    const page = "Signed in as casey.lindqvist@example.com. Your password orchid-lantern-58 expires soon.";
    const result = scanOutput(page);

    expect(result.redacted).toBe("Signed in as casey.lindqvist@example.com. Your password [REDACTED:secret] expires soon.");
  });

  it("removes the secret fields of a token set kept as JSON, not its other fields", () => {
    store.setCredential("oauth:mail", JSON.stringify({ access_token: "ya29-made-up-access-1234", refresh_token: "made-up-refresh-5678", scope: "mail.read calendar" }));

    const result = scanOutput("token=ya29-made-up-access-1234 refresh=made-up-refresh-5678 scope=mail.read calendar");

    expect(result.redacted).not.toContain("ya29-made-up-access-1234");
    expect(result.redacted).not.toContain("made-up-refresh-5678");
    expect(result.redacted).toContain("mail.read calendar");
  });

  it("removes a key typed into the dashboard, but never a reference or a short value", () => {
    store.setCredential("site:wiki.example.com:password", "$WIKI_PASSWORD");
    store.setCredential("site:pin.example.com:password", "4711");

    const result = scanOutput("Request to https://models.example.test/v1 with key typed-into-dashboard-7f3a91 failed; wiki uses $WIKI_PASSWORD, pin 4711.");

    expect(result.redacted).toBe("Request to https://models.example.test/v1 with key [REDACTED:secret] failed; wiki uses $WIKI_PASSWORD, pin 4711.");
  });

  it.each([
    ["a scene's webhook key", "scene-hook-51c0de"],
    ["a job trigger's webhook key", "job-hook-88d2ee"],
    ["the bearer token other instances call with", "inbound-made-up-4410"],
    ["a peer's bearer token", "peer-made-up-9921"],
    ["an Authorization header's token, without its scheme", "header-made-up-3307"],
    ["a header's key", "subscription-made-up-12"],
    ["a token in an MCP server's environment", "env-made-up-6620"],
  ])("removes %s that the config holds", (_what, secret) => {
    expect(scanOutput(`the call with ${secret} failed`).redacted).toBe("the call with [REDACTED:secret] failed");
  });

  it("leaves the settings beside them alone: a media type, an environment name, an author, a key's id, a reference", () => {
    const answer = "Casey Lindqvist committed; the server answered application/json in production as starlingcloud, with Bearer $CALC_TOKEN.";
    expect(scanOutput(answer)).toEqual({ safe: true });
  });

  // Anybody can read them in the repository, and they are ordinary words: the desktop's password would
  // be cut out of the product's own name.
  it("leaves the words alone that the shipped configuration holds where a credential goes", () => {
    expect(scanOutput("A starling wrote .starlingai/notes.md; the model runs at http://lm-studio:1234.")).toEqual({ safe: true });
    expect(shipped.placeholders.map(({ value }) => value)).toEqual(expect.arrayContaining(["starling", "lm-studio"]));
    const cut = shipped.placeholders.filter(({ value }) => !scanOutput(`about ${value} here`).safe);
    expect(cut.map(({ at }) => at)).toEqual([]);
  });

  it("knows a password stored after the first scan", () => {
    expect(scanOutput("nothing secret here: velvet-harbor-93").safe).toBe(true);

    store.setCredential("site:shop.example.com:password", "velvet-harbor-93");

    expect(scanOutput("nothing secret here: velvet-harbor-93").redacted).toBe("nothing secret here: [REDACTED:secret]");
  });
});
