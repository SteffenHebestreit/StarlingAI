import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "../tools/registry.js";

// The credential store fixes its file from SAI_CRED_STORE when it loads, so the store, the master
// key and the config are pointed at a temp directory before anything imports it: this file writes
// authenticator keys, and they must never land in a real .starlingai store.
const fixture = vi.hoisted(() => {
  const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
  const os = process.getBuiltinModule("node:os") as typeof import("node:os");
  const path = process.getBuiltinModule("node:path") as typeof import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sai-site-totp-"));
  const configPath = path.join(dir, "starlingai.json");
  fs.writeFileSync(configPath, JSON.stringify({
    sites: {
      "mfa.example.com": { username: "agent@example.com", password: "pw-for-mfa", loginUrl: "https://mfa.example.com/login" },
      "team.example.org": { username: "agent@example.org", password: "pw-for-team", allowedUsers: ["owner-user"] },
      "nokey.example.net": { username: "agent", password: "pw-for-nokey" },
    },
  }), "utf8");
  process.env["SAI_CRED_STORE"] = path.join(dir, "store", "credentials.enc");
  process.env["SAI_MASTER_KEY"] = "t".repeat(32);
  process.env["SAI_CONFIG_PATH"] = configPath;
  return { dir };
});

const mcpConnections = new Map<string, unknown>();
vi.mock("../mcp/registry.js", () => ({
  getMcpConnections: () => mcpConnections,
}));

import { currentTotpCode, hasSiteTotp, parseTotpSecret, setSiteTotpSecret, totpCodeAt } from "../credentials/site-totp.js";
import { deleteSiteCredential, saveSiteCredential } from "../credentials/sites.js";
import { getCredential, listCredentialNames, setCredential } from "../credentials/store.js";
import { _resetUnknownEffectsForTests, getTool } from "../tools/registry.js";
import "../tools/credentials.js";

afterAll(async () => {
  delete process.env["SAI_CRED_STORE"];
  delete process.env["SAI_MASTER_KEY"];
  delete process.env["SAI_CONFIG_PATH"];
  const { resetConfigForTests } = await import("../config/loader.js");
  resetConfigForTests();
  const fs = await import("node:fs");
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});

// RFC 6238 Appendix B: the seeds are the ASCII strings "1234567890" repeated to 20, 32 and 64
// bytes (base32 below, as an authenticator setup screen would show them), codes of 8 digits.
const SEED_SHA1 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const SEED_SHA256 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA====";
const SEED_SHA512 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA=";
const RFC6238_VECTORS: Array<[seconds: number, sha1: string, sha256: string, sha512: string]> = [
  [59, "94287082", "46119246", "90693936"],
  [1111111109, "07081804", "68084774", "25091201"],
  [1111111111, "14050471", "67062674", "99943326"],
  [1234567890, "89005924", "91819424", "93441116"],
  [2000000000, "69279037", "90698825", "38618901"],
  [20000000000, "65353130", "77737706", "47863826"],
];

describe("authenticator codes (RFC 6238)", () => {
  it.each(RFC6238_VECTORS)("gives the published codes at %i s", (seconds, sha1, sha256, sha512) => {
    const at = seconds * 1000;
    expect(totpCodeAt(parseTotpSecret(`otpauth://totp/?secret=${SEED_SHA1}&digits=8`), at)).toBe(sha1);
    expect(totpCodeAt(parseTotpSecret(`otpauth://totp/?secret=${SEED_SHA256}&digits=8&algorithm=SHA256`), at)).toBe(sha256);
    expect(totpCodeAt(parseTotpSecret(`otpauth://totp/?secret=${SEED_SHA512}&digits=8&algorithm=SHA512`), at)).toBe(sha512);
  });

  it("stores a login's key and computes its codes from the store", () => {
    setSiteTotpSecret("vectors-sha256.example.com", `otpauth://totp/Example:agent@example.com?secret=${SEED_SHA256}&issuer=Example&algorithm=SHA256&digits=8&period=30`);
    setSiteTotpSecret("vectors-sha512.example.com", `otpauth://totp/Example:agent@example.com?secret=${SEED_SHA512}&algorithm=sha512&digits=8`);
    for (const [seconds, , sha256, sha512] of RFC6238_VECTORS) {
      expect(currentTotpCode("vectors-sha256.example.com", seconds * 1000)).toBe(sha256);
      expect(currentTotpCode("vectors-sha512.example.com", new Date(seconds * 1000))).toBe(sha512);
    }
  });

  it("takes a bare key as shown on a setup screen, with the usual defaults (SHA1, 6 digits, 30 s)", () => {
    setSiteTotpSecret("www.grouped.example.com", "gezd gnbv gy3t qojq gezd-gnbv-gy3t-qojq");
    // Six digits are the last six of the eight-digit vector.
    expect(currentTotpCode("grouped.example.com", 59_000)).toBe("287082");
    expect(currentTotpCode("grouped.example.com", 1111111109_000)).toBe("081804");
    expect(currentTotpCode("grouped.example.com", 1111111111_000)).toBe("050471");
  });

  it("stores only what the code needs, normalized: no label, issuer or account name", () => {
    setSiteTotpSecret("normalized.example.com", `otpauth://totp/Example%20Shop:jane.roe@example.com?secret=${SEED_SHA1.toLowerCase()}&issuer=Example%20Shop&period=60`);
    const stored = getCredential("site:normalized.example.com:totp")!;
    expect(JSON.parse(stored)).toEqual({ secret: SEED_SHA1, algorithm: "SHA1", digits: 6, period: 60 });
    expect(stored).not.toContain("jane.roe");
    expect(stored).not.toContain("Example Shop");
  });

  it.each([
    ["a key with letters outside base32", "JBSWY3DPEHPK3PX1"],
    ["a key too short to be one", "JBSWY3DPEHPK"],
    ["a key cut off mid-byte", `${SEED_SHA1}G`],
    ["a counter-based key", `otpauth://hotp/Example?secret=${SEED_SHA1}&counter=1`],
    ["another otpauth type", `otpauth://steam/Example?secret=${SEED_SHA1}`],
    ["a URI without a secret", "otpauth://totp/Example?issuer=Example"],
    ["an unknown algorithm", `otpauth://totp/Example?secret=${SEED_SHA1}&algorithm=MD5`],
    ["too few digits", `otpauth://totp/Example?secret=${SEED_SHA1}&digits=5`],
    ["too many digits", `otpauth://totp/Example?secret=${SEED_SHA1}&digits=9`],
    ["a zero period", `otpauth://totp/Example?secret=${SEED_SHA1}&period=0`],
    ["a period that is not a number", `otpauth://totp/Example?secret=${SEED_SHA1}&period=30s`],
  ])("refuses %s without storing anything or repeating the key", (_label, value) => {
    let message = "";
    try {
      setSiteTotpSecret("refused.example.com", value);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(SEED_SHA1);
    expect(hasSiteTotp("refused.example.com")).toBe(false);
  });

  it("removes the key when given nothing or a blank value", () => {
    setSiteTotpSecret("removed.example.com", SEED_SHA1);
    expect(hasSiteTotp("removed.example.com")).toBe(true);
    setSiteTotpSecret("removed.example.com", undefined);
    expect(hasSiteTotp("removed.example.com")).toBe(false);

    setSiteTotpSecret("removed.example.com", SEED_SHA1);
    setSiteTotpSecret("removed.example.com", "   ");
    expect(hasSiteTotp("removed.example.com")).toBe(false);
    expect(listCredentialNames()).not.toContain("site:removed.example.com:totp");
  });

  it("treats a stored value that no longer reads as a key as none", () => {
    setCredential("site:damaged.example.com:totp", "{not json");
    expect(hasSiteTotp("damaged.example.com")).toBe(false);
    setCredential("site:damaged.example.com:totp", JSON.stringify({ secret: "SHORT", algorithm: "SHA1", digits: 6, period: 30 }));
    expect(currentTotpCode("damaged.example.com", 59_000)).toBeNull();
  });

  it("reads the key of the login a name resolves to, and only that login's", () => {
    saveSiteCredential("portal.example.org", { username: "agent", password: "pw-for-portal" });
    setSiteTotpSecret("portal.example.org", SEED_SHA1);
    // The short name and the www. host find the same login, so its key.
    expect(hasSiteTotp("portal")).toBe(true);
    expect(currentTotpCode("www.portal.example.org", 59_000)).toBe("287082");

    // A key stored under a look-alike TLD belongs to no login of this name: a login without a key
    // of its own gets none, rather than the one a fuzzy match on the key's host would find.
    saveSiteCredential("solo.example.org", { username: "agent", password: "pw-for-solo" });
    setSiteTotpSecret("solo.example.net", SEED_SHA256);
    expect(hasSiteTotp("solo.example.org")).toBe(false);
    expect(currentTotpCode("solo.example.org", 59_000)).toBeNull();
  });

  it("goes with its login when the stored login is deleted", () => {
    saveSiteCredential("leaving.example.org", { username: "agent", password: "pw-for-leaving" });
    setSiteTotpSecret("leaving.example.org", SEED_SHA1);
    deleteSiteCredential("leaving.example.org");
    expect(listCredentialNames().filter((name) => name.startsWith("site:leaving.example.org:"))).toEqual([]);
    expect(hasSiteTotp("leaving.example.org")).toBe(false);
  });
});

/**
 * kind "otp": a site that asks for an authenticator code after the password gets one computed in
 * the gateway from the login's stored key and typed like the password. The model never sees the
 * code or the key, and the code goes only to the login's own site, for a user it is shared with.
 */
describe("site_fill_credentials with kind otp", () => {
  const ctx: ToolContext = { sessionId: "session-totp-fill", workspacePath: "/workspace" };

  afterEach(() => {
    mcpConnections.clear();
    _resetUnknownEffectsForTests();
    vi.useRealTimers();
  });

  /** The browser on a two-step code prompt at `url`; a click answers `clickError` when given. */
  function codePrompt(url: string, clickError?: string) {
    const snapshot = [
      "### Page",
      `- Page URL: ${url}`,
      "- Page Title: Two-step verification",
      "### Snapshot",
      "```yaml",
      "- heading \"Two-step verification\" [level=1]",
      "- textbox \"Authentication code\" [ref=e5]",
      "- link \"Use a recovery code\" [ref=e6]",
      "- button \"Verify\" [ref=e7]",
      "```",
    ].join("\n");
    const callTool = vi.fn(async (input: { name: string; arguments: Record<string, unknown> }) => (
      input.name === "browser_click" && clickError
        ? { content: [{ type: "text", text: clickError }], isError: true }
        : { content: [{ type: "text", text: input.name === "browser_snapshot" ? snapshot : "done" }], isError: false }
    ));
    mcpConnections.set("playwright", { client: { callTool } });
    return callTool;
  }

  const pageCalls = (callTool: ReturnType<typeof codePrompt>) => callTool.mock.calls
    .map(([input]) => input)
    .filter((input) => input.name === "browser_type" || input.name === "browser_click");

  const fillCode = (args: Record<string, unknown>, context: ToolContext = ctx) =>
    getTool("site_fill_credentials")!.execute({ kind: "otp", ...args }, context);

  it("types the current code into the code field and submits, showing neither code nor key", async () => {
    setSiteTotpSecret("mfa.example.com", SEED_SHA1);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(59_000);
    const callTool = codePrompt("https://mfa.example.com/two-factor");

    const r = await fillCode({ hostname: "mfa.example.com" });
    expect(r.success).toBe(true);
    expect(pageCalls(callTool).map((input) => [input.name, input.arguments["ref"]])).toEqual([["browser_type", "e5"], ["browser_click", "e7"]]);
    expect(pageCalls(callTool)[0]!.arguments["text"]).toBe("287082");
    const shown = JSON.stringify(r);
    expect(shown).not.toContain("287082");
    expect(shown).not.toContain(SEED_SHA1);
    expect(r.output).toContain("Authenticator code for mfa.example.com typed into the code field (code not shown).");
  });

  it("only types when asked not to submit", async () => {
    setSiteTotpSecret("mfa.example.com", SEED_SHA1);
    const callTool = codePrompt("https://mfa.example.com/two-factor");

    const r = await fillCode({ hostname: "mfa.example.com", submit: false });
    expect(r.success).toBe(true);
    expect(pageCalls(callTool).map((input) => input.name)).toEqual(["browser_type"]);
  });

  it("refuses a code prompt on another site, typing nothing", async () => {
    setSiteTotpSecret("mfa.example.com", SEED_SHA1);
    const callTool = codePrompt("https://login.example.com/two-factor");

    const r = await fillCode({ hostname: "mfa.example.com" });
    expect(r.success).toBe(false);
    expect(r.error).toContain("the browser is on login.example.com, which is not mfa.example.com");
    expect(pageCalls(callTool)).toEqual([]);
  });

  it("gives a user the login is not shared with no code", async () => {
    setSiteTotpSecret("team.example.org", SEED_SHA1);
    const callTool = codePrompt("https://team.example.org/two-factor");

    const denied = await fillCode({ hostname: "team.example.org" }, { ...ctx, userId: "someone-else" });
    expect(denied.success).toBe(false);
    expect(denied.metadata).toMatchObject({ credentialLookupStatus: "denied" });
    expect(callTool).not.toHaveBeenCalled();

    expect((await fillCode({ hostname: "team.example.org" }, { ...ctx, userId: "owner-user" })).success).toBe(true);
  });

  it("says no key is stored, before touching the browser", async () => {
    const callTool = codePrompt("https://nokey.example.net/two-factor");

    const r = await fillCode({ hostname: "nokey.example.net" });
    expect(r.success).toBe(false);
    expect(r.error).toContain("No authenticator key is stored with the login for nokey.example.net");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("holds a code whose submit did not confirm like a password", async () => {
    setSiteTotpSecret("mfa.example.com", SEED_SHA1);
    const callTool = codePrompt("https://mfa.example.com/two-factor", "### Result\nError: Timeout 5000ms exceeded.");

    const first = await fillCode({ hostname: "mfa.example.com" });
    expect(first.dispatchUncertain).toBe(true);
    const again = await fillCode({ hostname: "mfa.example.com" });
    expect(again.error).toMatch(/^Not signing in to mfa\.example\.com again yet/);
    expect(pageCalls(callTool).map((input) => input.name)).toEqual(["browser_type", "browser_click"]);
  });

  it("turns away a kind it does not know", async () => {
    const r = await getTool("site_fill_credentials")!.execute({ hostname: "mfa.example.com", kind: "sms" }, ctx);
    expect(r.success).toBe(false);
    expect(r.rejectedBeforeEffect).toBe(true);
  });

  it("tells get_site_credentials callers a key is stored, without the key", async () => {
    setSiteTotpSecret("mfa.example.com", SEED_SHA1);
    const r = await getTool("get_site_credentials")!.execute({ hostname: "mfa.example.com" }, ctx);
    expect(r.output).toContain("**Authenticator code:** ✓ stored");
    expect(r.metadata).toMatchObject({ hasTotp: true });
    expect(JSON.stringify(r)).not.toContain(SEED_SHA1);
  });
});
