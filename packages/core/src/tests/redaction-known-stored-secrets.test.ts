/**
 * KNOWN-VALUE REDACTION COVERS EVERY SECRET THE GATEWAY HOLDS, NOT ONLY ITS ENVIRONMENT.
 *
 * A site password from the encrypted store, a token set kept there as JSON, and an API key typed
 * into the dashboard (kept in the config) reached the model and the audit log whenever a page or
 * a tool echoed them, unless their shape matched a pattern. What is not a secret stays readable:
 * a login's username, a `$VAR` reference, a short value, a setting of a login (OAUTH_ISSUER_URL),
 * what a scene is called and does.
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
        tracker: {
          transport: "stdio", command: "tracker-mcp",
          env: {
            OAUTH_ISSUER_URL: "https://login.example.org", OAUTH_CLOUD_ID: "11223344-aabb-ccdd-eeff-001122334455", AUTH_METHOD: "password",
            OAUTH_PROXY_URL: "https://casey:proxy-made-up-7788@proxy.example.org", AUTH_CALLBACK_URL: "https://tracker.example.org/back?key=callback-made-up-31",
            OAUTH_CLIENT_SECRET_NAME: "secret-name-made-up-5", MCP_AUTH: "auth-made-up-2290", TOKEN_OLD: "old-token-made-up-8",
            AUTH0_DOMAIN: "harbour.eu.auth0.com", AUTHORIZED_USERS: "casey, robin", TOKENIZER: "cl100k_base", AUTH_TYPE: "oauth2_client_credentials",
            TRACKER_TOKEN_USER: "madeUpTokenOfCasey4711", TRACKER_TOKEN_ID: "0a1b2c3d4e5f60718293a4b5",
            // The way mcp-remote is told its header, and users with their passwords.
            AUTH_HEADER: "Bearer tracker-made-up-5519", BASIC_AUTH_USERS: "casey:basic-made-up-61", OAUTH_USERS: '[{"name":"casey","password":"listed-made-up-27"}]',
            AUTH_DB_URL: "sqlserver://casey:made/up-pass-19@db.example.org", AUTH_REDIRECT_URI: "https://tracker.example.org/done#access_token=fragment-made-up-3",
            AUTH_TYPE_HEADER: "Basic dXNlcjpwYXNz", AUTHORITY: "https://authority.example.org", AUTH_BASEURL: "https://base.example.org",
            AUTH_LOGLEVEL: "information", SNOWFLAKE_AUTHENTICATOR: "externalbrowser", AUTH_FLOW: "Token exchange", AUTH_SCHEMES: "Basic authentication",
            GOOGLE_APPLICATION_CREDENTIALS: "/etc/tracker/service.json", TRACKER_CREDENTIALS: "casey:credentials-made-up-8",
            E2E_PASSWORD_USER: "orchid-lantern-47", PASSWORD_POLICY: "twelve-characters", VAULT_TOKEN_ROLE: "hvs.CAESImadeUpToken4711", OLD_TOKEN_ROLE: "harbour-reader",
            TRACKER_TOKEN_HEADER: "ApiKey other-scheme-made-up-9", API_KEY_HEADER: "X-Api-Key-Shop",
            PROXY_AUTH_SERVER: "casey:proxy-login-made-up-2@proxy.example.org:3128", AUTH_PAGE_URL: "https://pages.example.org/@harbour",
          },
        },
        wiki: { transport: "http", url: "http://wiki:8000/mcp", headers: { "X-Auth-User": "operator", "X-Token-Type": "workspace", "X-Auth": "x-auth-made-up-64" } },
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
  const { isForksOwn } = await import("./support/forks-own.js");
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
    // Not an installation's own *.local.jsonc files, nor a fork's shards (60 and up, or in its own folder).
    const shard = /(?:^|[\\/])(\d\d)-[^\\/]*\.jsonc?$/.exec(file);
    if (!shard || Number(shard[1]) >= 60 || /\.local\./.test(file) || isForksOwn(`config/${file}`)) continue;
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
    ["an address with a login in it", "https://casey:proxy-made-up-7788@proxy.example.org"],
    ["an address with a key in its query", "https://tracker.example.org/back?key=callback-made-up-31"],
    ["what stands under a name that says SECRET, however it ends", "secret-name-made-up-5"],
    ["what stands under AUTH alone", "auth-made-up-2290"],
    ["a token under a name with a word behind it", "old-token-made-up-8"],
    ["the value of an X-Auth header", "x-auth-made-up-64"],
    ["what looks like a key under a name that ends like a setting", "madeUpTokenOfCasey4711"],
    ["a key of hex digits under a name that ends like a setting", "0a1b2c3d4e5f60718293a4b5"],
    ["a token with its scheme in front, under a name that ends like a setting", "tracker-made-up-5519"],
    ["a user's name and password, for Basic, under a name that ends like a setting", "dXNlcjpwYXNz"],
    ["a list of users with their passwords", "casey:basic-made-up-61"],
    ["the password in a list of users kept as JSON", "listed-made-up-27"],
    ["an address with a slash in its password", "sqlserver://casey:made/up-pass-19@db.example.org"],
    ["an address with a token behind the #", "https://tracker.example.org/done#access_token=fragment-made-up-3"],
    ["credentials that are no path to a file", "casey:credentials-made-up-8"],
    ["a password under a name that ends in whose it is", "orchid-lantern-47"],
    ["a key with dots in it under a name that ends like a setting", "hvs.CAESImadeUpToken4711"],
    ["a header with a scheme of its own", "ApiKey other-scheme-made-up-9"],
    ["a server with a login in front of it", "casey:proxy-login-made-up-2@proxy.example.org:3128"],
  ])("removes %s that the config holds", (_what, secret) => {
    expect(scanOutput(`the call with ${secret} failed`).redacted).toBe("the call with [REDACTED:secret] failed");
  });

  it("leaves the settings beside them alone: a media type, an environment name, an author, a key's id, a reference", () => {
    const answer = "Casey Lindqvist committed; the server answered application/json in production as starlingcloud, with Bearer $CALC_TOKEN.";
    expect(scanOutput(answer)).toEqual({ safe: true });
  });

  it("leaves a login's settings alone, so a sign-in link keeps its address and an ordinary word stays in the answer", () => {
    // MCP servers with OAUTH_ISSUER_URL, OAUTH_CLOUD_ID, AUTH_METHOD=password, X-Auth-User: operator, X-Token-Type: workspace,
    // AUTH0_DOMAIN, AUTHORIZED_USERS, AUTH_TYPE, and TOKENIZER, which is no token.
    const answer = "Your password needs twelve characters. Sign in at https://login.example.org/authorize?client_id=abc, then an operator opens "
      + "https://api.example.org/ex/11223344-aabb-ccdd-eeff-001122334455 for the whole workspace. The tenant is harbour.eu.auth0.com with "
      + "oauth2_client_credentials for casey, robin and nobody else, counted with cl100k_base.";
    expect(scanOutput(answer)).toEqual({ safe: true });

    // AUTHORITY, AUTH_BASEURL, AUTH_LOGLEVEL, SNOWFLAKE_AUTHENTICATOR, AUTH_FLOW, AUTH_SCHEMES, and where a file with credentials lies.
    const more = "Sign in at https://authority.example.org or https://base.example.org with externalbrowser. /etc/tracker/service.json is missing. "
      + "For further information read the page on authentication and on the exchange of tokens.";
    expect(scanOutput(more)).toEqual({ safe: true });

    // PASSWORD_POLICY, a role, the name of a header, and an address with an @ in its path.
    expect(scanOutput("A password has twelve-characters. The harbour-reader sends X-Api-Key-Shop to https://pages.example.org/@harbour.")).toEqual({ safe: true });
  });

  it("goes by the same names in the gateway's own environment", () => {
    const own = {
      TRACKER_AUTH_URL: "https://signin.example.org/realm", TRACKER_AUTH_TOKEN: "tracker-made-up-1207",
      TRACKER_AUTH_HEADER: "Bearer header-made-up-1208", TRACKER_CREDENTIALS: "/etc/own/service.json",
    };
    Object.assign(process.env, own);
    try {
      refreshSecretValueCache();
      expect(scanOutput("https://signin.example.org/realm refused tracker-made-up-1207 and header-made-up-1208 of /etc/own/service.json").redacted)
        .toBe("https://signin.example.org/realm refused [REDACTED:secret] and [REDACTED:secret] of /etc/own/service.json");
    } finally {
      for (const name of Object.keys(own)) delete process.env[name];
      refreshSecretValueCache();
    }
  });

  it("keeps what a scene made in the dashboard is called and does, and removes its webhook key", () => {
    store.setCredential("scene:newsletter:description", "Newsletter");
    store.setCredential("scene:newsletter:task", "Write the newsletter");
    store.setCredential("scene:newsletter:webhookKey", "newsletter-hook-made-up-9");
    // An entry of another kind that ends in the same word is a secret still.
    store.setCredential("secret:task", "vault-made-up-4471");

    expect(scanOutput("The Newsletter goes out on Friday. I will: Write the newsletter, then call newsletter-hook-made-up-9 with vault-made-up-4471.").redacted)
      .toBe("The Newsletter goes out on Friday. I will: Write the newsletter, then call [REDACTED:secret] with [REDACTED:secret].");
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
