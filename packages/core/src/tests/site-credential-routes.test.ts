/**
 * THE DASHBOARD'S SITE-CREDENTIAL ROUTES KEEP WHO MAY USE A LOGIN.
 *
 * A save used to drop every field its body lacked. The dashboard form never sent `allowedUsers`
 * or the stored selectors, so editing a restricted login's password shared it with every user and
 * forgot how to fill its page. And the listing showed every stored login (host and username) to
 * every signed-in user, viewers included.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { Hono } from "hono";

// The credential store fixes its file path when it loads, so the temp store is set up before any import.
const storeDir = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const { join } = process.getBuiltinModule("node:path");
  const dir = mkdtempSync(join(tmpdir(), "sai-site-routes-"));
  process.env["SAI_MASTER_KEY"] = "k".repeat(32);
  process.env["SAI_CRED_STORE"] = join(dir, "credentials.enc");
  return dir;
});

const config = vi.hoisted(() => ({ auth: { enabled: true }, sites: {} as Record<string, unknown> }));

vi.mock("../config/loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/loader.js")>()),
  getConfig: () => config,
}));

/** Bearer token -> who holds it. */
const callers: Record<string, { username: string; role: string; account: string }> = {
  "tok-alex": { username: "alex", role: "operator", account: "acc-alex" },
  "tok-sam": { username: "sam", role: "operator", account: "acc-sam" },
  "tok-root": { username: "root", role: "admin", account: "acc-root" },
};

vi.mock("../gateway/auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gateway/auth.js")>();
  return {
    ...actual,
    verifyToken: async (token: string) => (callers[token] ? { sub: callers[token]!.username } : null),
    authenticatedUser: async (header: string | null | undefined) => {
      const token = actual.extractBearerToken(header);
      return token ? callers[token] ?? null : null;
    },
  };
});

const { registerSecurityConfigRoutes } = await import("../gateway/security-config-routes.js");
const sites = await import("../credentials/sites.js");

const app = new Hono();
registerSecurityConfigRoutes(app);

const call = (token: string, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

afterAll(() => {
  delete process.env["SAI_MASTER_KEY"];
  delete process.env["SAI_CRED_STORE"];
  rmSync(storeDir, { recursive: true, force: true });
});

beforeEach(() => {
  sites.deleteSiteCredential("reports.example.com");
  sites.saveSiteCredential("reports.example.com", {
    username: "alex@example.com",
    password: "first-password",
    loginUrl: "https://reports.example.com/login",
    usernameSelector: "#email",
    passwordSelector: "#pass",
    submitSelector: "button[type=submit]",
    allowedUsers: ["alex"],
  });
});

describe("POST /api/sites/:hostname", () => {
  it("keeps the login restricted, and its selectors, when an edit sends neither", async () => {
    // What the dashboard sent before the form knew either field: a new password and the visible fields.
    const response = await call("tok-alex", "POST", "/api/sites/reports.example.com", {
      username: "alex@example.com",
      password: "second-password",
      loginUrl: "https://reports.example.com/login",
    });

    expect(response.status).toBe(200);
    expect(sites.getStoredSiteCredentialRecord("reports.example.com")).toMatchObject({
      password: "second-password",
      allowedUsers: ["alex"],
      usernameSelector: "#email",
      passwordSelector: "#pass",
      submitSelector: "button[type=submit]",
    });
  });

  it("clears a field sent empty and shares the login when the list is sent empty", async () => {
    await call("tok-alex", "POST", "/api/sites/reports.example.com", {
      username: "alex@example.com",
      loginUrl: "",
      allowedUsers: [],
    });

    const stored = sites.getStoredSiteCredentialRecord("reports.example.com");
    expect(stored?.loginUrl).toBeUndefined();
    expect(stored?.allowedUsers).toBeUndefined();
    expect(stored?.password).toBe("first-password");
  });

  it("does not let another user change or delete a login that is not theirs, nor learn it exists", async () => {
    const edit = await call("tok-sam", "POST", "/api/sites/reports.example.com", {
      username: "sam@example.com",
      password: "taken-over",
      allowedUsers: [],
    });
    const removal = await call("tok-sam", "DELETE", "/api/sites/reports.example.com");

    expect(edit.status).toBe(404);
    expect(removal.status).toBe(404);
    expect(sites.getStoredSiteCredentialRecord("reports.example.com")).toMatchObject({
      username: "alex@example.com",
      password: "first-password",
      allowedUsers: ["alex"],
    });
  });

  it("lets an admin manage any login", async () => {
    const response = await call("tok-root", "POST", "/api/sites/reports.example.com", { username: "alex@example.com", notes: "rotated" });

    expect(response.status).toBe(200);
    expect(sites.getStoredSiteCredentialRecord("reports.example.com")).toMatchObject({ notes: "rotated", allowedUsers: ["alex"] });
  });
});

describe("the login's authenticator key", () => {
  // The RFC 6238 test seed, as base32: an invented key, not anyone's.
  const KEY = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  it("is stored when sent, listed only as present, and kept by an edit that leaves it out", async () => {
    expect((await call("tok-alex", "POST", "/api/sites/reports.example.com", { username: "alex@example.com", totpSecret: KEY })).status).toBe(200);
    await call("tok-alex", "POST", "/api/sites/reports.example.com", { username: "alex@example.com", notes: "edited" });

    const listed = await (await call("tok-alex", "GET", "/api/sites")).json() as Array<Record<string, unknown>>;
    expect(listed[0]).toMatchObject({ hasTotp: true, notes: "edited" });
    expect(JSON.stringify(listed)).not.toContain(KEY);
  });

  it("refuses a key that does not parse without saving anything, and removes one sent empty", async () => {
    const refused = await call("tok-alex", "POST", "/api/sites/reports.example.com", { username: "alex@example.com", password: "changed", totpSecret: "not a key!" });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(await refused.json())).not.toContain("not a key!");
    expect(sites.getStoredSiteCredentialRecord("reports.example.com")?.password).toBe("first-password");

    await call("tok-alex", "POST", "/api/sites/reports.example.com", { username: "alex@example.com", totpSecret: KEY });
    await call("tok-alex", "POST", "/api/sites/reports.example.com", { username: "alex@example.com", totpSecret: "" });
    const listed = await (await call("tok-alex", "GET", "/api/sites")).json() as Array<Record<string, unknown>>;
    expect(listed[0]).not.toHaveProperty("hasTotp");
  });
});

describe("GET /api/sites", () => {
  it("lists a restricted login to its users and admins only, with the fields the form edits", async () => {
    const forAlex = await (await call("tok-alex", "GET", "/api/sites")).json() as Array<Record<string, unknown>>;
    const forSam = await (await call("tok-sam", "GET", "/api/sites")).json() as Array<Record<string, unknown>>;
    const forRoot = await (await call("tok-root", "GET", "/api/sites")).json() as Array<Record<string, unknown>>;

    expect(forAlex.map((site) => site["hostname"])).toEqual(["reports.example.com"]);
    expect(forAlex[0]).toMatchObject({ allowedUsers: ["alex"], usernameSelector: "#email", submitSelector: "button[type=submit]" });
    expect(forAlex[0]).not.toHaveProperty("password");
    expect(forSam).toEqual([]);
    expect(forRoot.map((site) => site["hostname"])).toEqual(["reports.example.com"]);
  });
});
