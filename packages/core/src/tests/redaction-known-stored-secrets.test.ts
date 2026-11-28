/**
 * KNOWN-VALUE REDACTION COVERS EVERY SECRET THE GATEWAY HOLDS, NOT ONLY ITS ENVIRONMENT.
 *
 * A site password from the encrypted store, a token set kept there as JSON, and an API key typed
 * into the dashboard (kept in the config) reached the model and the audit log whenever a page or
 * a tool echoed them, unless their shape matched a pattern. What is not a secret stays readable:
 * a login's username, a `$VAR` reference, a short value.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";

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
  } as Record<string, unknown>,
}));

// The real settings, plus a key typed into the dashboard; one object, as getConfig gives one until a reload.
vi.mock("../config/loader.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/loader.js")>();
  let merged: Record<string, unknown> | undefined;
  return { ...actual, getConfig: () => (merged ??= { ...actual.getConfig(), ...config.current }) };
});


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

  it("knows a password stored after the first scan", () => {
    expect(scanOutput("nothing secret here: velvet-harbor-93").safe).toBe(true);

    store.setCredential("site:shop.example.com:password", "velvet-harbor-93");

    expect(scanOutput("nothing secret here: velvet-harbor-93").redacted).toBe("nothing secret here: [REDACTED:secret]");
  });
});
