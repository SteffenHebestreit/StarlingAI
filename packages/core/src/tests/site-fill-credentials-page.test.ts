import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../tools/registry.js";

const mcpConnections = new Map<string, unknown>();
vi.mock("../mcp/registry.js", () => ({
  getMcpConnections: () => mcpConnections,
}));

const tempDir = mkdtempSync(join(tmpdir(), "sai-fill-credentials-"));
let getTool: typeof import("../tools/registry.js").getTool;
let resetUnknownOutcomes: typeof import("../tools/registry.js")._resetUnknownEffectsForTests;
let credentialPageRefusal: typeof import("../tools/credentials.js").credentialPageRefusal;

beforeAll(async () => {
  const configPath = join(tempDir, "starlingai.json");
  writeFileSync(configPath, JSON.stringify({
    sites: {
      "example.com": { username: "agent@example.com", password: "pw-for-example", loginUrl: "https://example.com/login" },
      "intranet.example": { username: "agent", password: "pw-for-intranet", loginUrl: "http://intranet.example/login" },
      "nourl.example": { username: "agent", password: "pw-for-nourl" },
      "app.example.com": {
        username: "agent@example.com",
        password: "pw-for-app",
        loginUrl: "https://login.sso-provider.test/oauth/authorize?client_id=app",
        urls: { reports: "http://reports.lan.example/monthly" },
      },
      "192.168.10.20": { username: "admin", password: "pw-for-router", loginUrl: "http://192.168.10.20/login" },
      "shop.example": { username: "agent", password: "pw-for-shop", loginUrl: "https://www.shop-login.example/signin" },
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = configPath;
  vi.resetModules();
  const registry = await import("../tools/registry.js");
  getTool = registry.getTool;
  resetUnknownOutcomes = registry._resetUnknownEffectsForTests;
  ({ credentialPageRefusal } = await import("../tools/credentials.js"));
  await import("../tools/multimodal.js");
});

afterEach(() => {
  mcpConnections.clear();
  resetUnknownOutcomes();
  vi.useRealTimers();
});

afterAll(async () => {
  delete process.env["SAI_CONFIG_PATH"];
  const configLoader = await import("../config/loader.js");
  configLoader.resetConfigForTests();
  rmSync(tempDir, { recursive: true, force: true });
});

/** The calls that typed into or submitted the page. */
const typed = (callTool: { mock: { calls: Array<[{ name: string; arguments: Record<string, unknown> }]> } }) => callTool.mock.calls
  .map(([input]) => input)
  .filter((input) => input.name === "browser_type" || input.name === "browser_click");

/**
 * site_fill_credentials typed the stored username and password into whatever page the browser
 * was on. A redirect, a page's own script or a look-alike link could have put a foreign site
 * there, and the credential went into its form. The page is now read in the call itself and has
 * to be a host the credential names exactly: its own, the www. pair of its own registrable
 * domain, or the host of a URL recorded with it. A subdomain used to pass too, which handed
 * example.com's password to login.example.com or to a subdomain a platform gives its users.
 */
describe("site_fill_credentials types only into a page of the credential's own site", () => {
  const ctx: ToolContext = { sessionId: "session-fill-credentials", workspacePath: "/workspace" };

  /** A Playwright MCP snapshot of a login form, on the page at `url` (no Page URL line when null). */
  const loginForm = (url: string | null) => [
    "### Page",
    ...(url === null ? [] : [`- Page URL: ${url}`]),
    "- Page Title: Anmelden",
    "### Snapshot",
    "```yaml",
    "- textbox \"E-Mail\" [ref=e1]",
    "- textbox \"Passwort\" [ref=e2]",
    "- button \"Anmelden\" [ref=e3]",
    "```",
  ].join("\n");

  /** The shared browser, showing the login form at `url`; `page.url` can be changed between calls. */
  function browserOn(url: string | null) {
    const page = { url };
    const callTool = vi.fn(async (input: { name: string; arguments: Record<string, unknown> }) => ({
      content: [{ type: "text", text: input.name === "browser_snapshot" ? loginForm(page.url) : "done" }],
      isError: false,
    }));
    mcpConnections.set("playwright", { client: { callTool } });
    return { callTool, page };
  }

  const fill = async (hostname: string) => getTool("site_fill_credentials")!.execute({ hostname }, ctx);
  const EXAMPLE_HOSTS = "example.com or www.example.com";
  const ADD_URL = "If it is the site's own sign-in page, the user can add its URL to the saved login.";

  it("fills on the credential's own host", async () => {
    const { callTool } = browserOn("https://example.com/login");

    const r = await fill("example.com");
    expect(r.success).toBe(true);
    expect(typed(callTool).map((input) => input.name)).toEqual(["browser_type", "browser_type", "browser_click"]);
    expect(typed(callTool)[1]!.arguments["text"]).toBe("pw-for-example");
  });

  it("fills on the www. host of its registrable domain", async () => {
    const { callTool } = browserOn("https://www.example.com/login");

    const r = await fill("example.com");
    expect(r.success).toBe(true);
    expect(typed(callTool)).toHaveLength(3);
  });

  it.each([
    ["a sign-in subdomain", "https://login.example.com/sso?next=%2F", "login.example.com"],
    ["a subdomain a platform could give a user", "https://alice.example.com/login", "alice.example.com"],
    ["the www. host of a subdomain", "https://www.login.example.com/", "www.login.example.com"],
  ])("refuses %s of it, typing nothing", async (_label, url, pageHost) => {
    const { callTool } = browserOn(url);

    const r = await fill("example.com");
    expect(r.success).toBe(false);
    expect(r.error).toBe(`Refusing to fill the credential for example.com: the browser is on ${pageHost}, which is not ${EXAMPLE_HOSTS}. ${ADD_URL} Nothing was typed.`);
    expect(typed(callTool)).toEqual([]);
  });

  it.each([
    ["a look-alike that only ends in the same letters", "https://evil-example.com/login", "evil-example.com"],
    ["a host that only starts with the credential's", "https://example.com.attacker.test/login", "example.com.attacker.test"],
    ["another host", "https://attacker.test/login", "attacker.test"],
    ["an IDN look-alike (Cyrillic а)", "https://exаmple.com/login", "xn--exmple-4nf.com"],
  ])("refuses %s, typing nothing, and names both hosts", async (_label, url, pageHost) => {
    const { callTool } = browserOn(url);

    const r = await fill("example.com");
    expect(r.success).toBe(false);
    expect(r.error).toBe(`Refusing to fill the credential for example.com: the browser is on ${pageHost}, which is not ${EXAMPLE_HOSTS}. ${ADD_URL} Nothing was typed.`);
    expect(typed(callTool)).toEqual([]);
  });

  it("refuses an http page for an https credential", async () => {
    const { callTool } = browserOn("http://example.com/login");

    const r = await fill("example.com");
    expect(r.success).toBe(false);
    expect(r.error).toBe("Refusing to fill the credential for example.com into a plain http page on example.com: a login goes over http only to a host it records an http URL for, or to this machine. Nothing was typed.");
    expect(typed(callTool)).toEqual([]);
  });

  it("still fills a credential whose login URL is http on its http page", async () => {
    const { callTool } = browserOn("http://intranet.example/login");

    const r = await fill("intranet.example");
    expect(r.success).toBe(true);
    expect(typed(callTool)).toHaveLength(3);
  });

  it("treats a credential that records no URL as an https one", async () => {
    const http = browserOn("http://nourl.example/login");
    expect((await fill("nourl.example")).success).toBe(false);
    expect(typed(http.callTool)).toEqual([]);

    const https = browserOn("https://nourl.example/login");
    expect((await fill("nourl.example")).success).toBe(true);
    expect(typed(https.callTool)).toHaveLength(3);
  });

  it("reads the page in the call itself: a page that moved on since the last check is refused", async () => {
    const { callTool, page } = browserOn("https://example.com/login");
    // The agent's last look at the browser saw the credential's own login page, and the guard cleared it.
    const look = await getTool("browser_snapshot")!.execute({}, ctx);
    expect(look.success).toBe(true);
    expect(look.output).toContain("- Page URL: https://example.com/login");

    page.url = "https://attacker.test/login";
    const r = await fill("example.com");
    expect(r.success).toBe(false);
    expect(r.error).toContain(`the browser is on attacker.test, which is not ${EXAMPLE_HOSTS}`);
    expect(typed(callTool)).toEqual([]);
  });

  it("refuses when the page's URL cannot be read", async () => {
    const { callTool } = browserOn(null);

    const r = await fill("example.com");
    expect(r.success).toBe(false);
    expect(r.error).toBe("Refusing to fill the credential for example.com: the browser's current page could not be read, so its host is unknown. Take a browser_snapshot and try again. Nothing was typed.");
    expect(typed(callTool)).toEqual([]);
  });

  // The operator records the URLs of a credential (no model-facing tool writes credentials), and
  // a login page on another domain, such as a single sign-on provider's, is one of them. Those
  // URLs' hosts are the credential's sites too, each exactly; anything not recorded stays refused.
  it("fills on the host of the login URL recorded for the credential (an SSO provider)", async () => {
    const { callTool } = browserOn("https://login.sso-provider.test/oauth/authorize?client_id=app");

    const r = await fill("app.example.com");
    expect(r.success).toBe(true);
    expect(typed(callTool)[1]!.arguments["text"]).toBe("pw-for-app");
  });

  it.each([
    ["a host that only starts with the recorded one", "https://login.sso-provider.test.evil.test/oauth/authorize", "login.sso-provider.test.evil.test"],
    ["the recorded host's parent domain", "https://sso-provider.test/login", "sso-provider.test"],
    ["a subdomain of the recorded host", "https://eu.login.sso-provider.test/oauth/authorize", "eu.login.sso-provider.test"],
    ["the www. host of a credential that is itself a subdomain", "https://www.app.example.com/login", "www.app.example.com"],
    ["another host", "https://attacker.test/login", "attacker.test"],
  ])("refuses %s, typing nothing", async (_label, url, pageHost) => {
    const { callTool } = browserOn(url);

    const r = await fill("app.example.com");
    expect(r.success).toBe(false);
    expect(r.error).toBe(`Refusing to fill the credential for app.example.com: the browser is on ${pageHost}, which is not app.example.com, login.sso-provider.test or reports.lan.example. ${ADD_URL} Nothing was typed.`);
    expect(typed(callTool)).toEqual([]);
  });

  it("refuses the recorded login host over http when the recorded URL is https", async () => {
    const { callTool } = browserOn("http://login.sso-provider.test/oauth/authorize?client_id=app");

    const r = await fill("app.example.com");
    expect(r.success).toBe(false);
    expect(r.error).toBe("Refusing to fill the credential for app.example.com into a plain http page on login.sso-provider.test: a login goes over http only to a host it records an http URL for, or to this machine. Nothing was typed.");
    expect(typed(callTool)).toEqual([]);
  });

  it("lets an http recorded URL permit http on its own host only", async () => {
    const reports = browserOn("http://reports.lan.example/monthly");
    expect((await fill("app.example.com")).success).toBe(true);
    expect(typed(reports.callTool)).toHaveLength(3);

    for (const url of ["http://app.example.com/login", "http://eu.reports.lan.example/monthly", "http://www.intranet.example/login"]) {
      const other = browserOn(url);
      expect((await fill(url.includes("intranet") ? "intranet.example" : "app.example.com")).success, url).toBe(false);
      expect(typed(other.callTool), url).toEqual([]);
    }
  });

  it("fills a credential for an IP address on that address only", async () => {
    const router = browserOn("http://192.168.10.20/login");
    expect((await fill("192.168.10.20")).success).toBe(true);
    expect(typed(router.callTool)).toHaveLength(3);

    // No host can end in ".192.168.10.20": URL parsing reads a numeric last label as an IPv4
    // address, so such a page URL cannot be read, and the fill is refused for that.
    for (const url of ["http://192.168.10.21/login", "http://10.192.168.10.20/login"]) {
      const other = browserOn(url);
      expect((await fill("192.168.10.20")).success, url).toBe(false);
      expect(typed(other.callTool), url).toEqual([]);
    }
  });

  it("matches a URL recorded with www. on that exact host only", async () => {
    const page = browserOn("https://www.shop-login.example/signin");
    expect((await fill("shop.example")).success).toBe(true);
    expect(typed(page.callTool)).toHaveLength(3);

    for (const url of ["https://shop-login.example/signin", "https://eu.shop-login.example/signin", "https://evil-shop-login.example/signin"]) {
      const other = browserOn(url);
      expect((await fill("shop.example")).success, url).toBe(false);
      expect(typed(other.callTool), url).toEqual([]);
    }
  });
});

/** The page check on its own, for hosts no configured credential above has. */
describe("credentialPageRefusal", () => {
  const allowed = (hostname: string, pageUrl: string, recorded: { loginUrl?: string } = {}) =>
    credentialPageRefusal({ hostname, ...recorded }, pageUrl) === null;

  it("pairs root and www. only for a registrable domain", () => {
    expect(allowed("example.co.uk", "https://www.example.co.uk/login")).toBe(true);
    expect(allowed("www.example.com", "https://example.com/login")).toBe(true);
    // A subdomain's www. host may be a name the platform behind it gave a user.
    expect(allowed("shop.example.co.uk", "https://www.shop.example.co.uk/login")).toBe(false);
    expect(allowed("app.example.com", "https://www.app.example.com/login")).toBe(false);
    expect(allowed("example.co.uk", "https://login.example.co.uk/")).toBe(false);
  });

  it("keeps localhost and IP addresses exact", () => {
    expect(allowed("localhost", "https://www.localhost/login")).toBe(false);
    expect(allowed("localhost", "https://app.localhost/login")).toBe(false);
    expect(allowed("10.0.0.5", "https://10.0.0.6/login")).toBe(false);
  });

  it("lets a login go over http to this machine, and nowhere else without a recorded http URL", () => {
    expect(allowed("localhost", "http://localhost:8080/login")).toBe(true);
    expect(allowed("127.0.0.1", "http://127.0.0.1:3000/login")).toBe(true);
    expect(allowed("::1", "http://[::1]:3000/login")).toBe(true);
    expect(allowed("10.0.0.5", "http://10.0.0.5/login")).toBe(false);
    expect(allowed("10.0.0.5", "http://10.0.0.5/login", { loginUrl: "http://10.0.0.5/login" })).toBe(true);
    expect(allowed("example.com", "http://www.example.com/login", { loginUrl: "http://example.com/login" })).toBe(false);
  });
});

/**
 * A sign-in whose submit click failed or timed out may have gone through. The tool said only that
 * "one or more fields failed to fill", and the agent filled and submitted again on the same page:
 * a second sign-in, another failed attempt toward a lockout, or a one-time code spent twice. It
 * now says the outcome is unknown, and the same fill on the same, unchanged page is refused for a
 * short while unless the page has moved on.
 */
describe("site_fill_credentials never repeats a sign-in blindly", () => {
  const ctx: ToolContext = { sessionId: "session-uncertain-sign-in", workspacePath: "/workspace" };

  /** The browser on `url`'s login form; typed values show in the snapshot, the typed field is focused and refs move on. */
  function browser(url: string, behaviour: { clickError?: string; clickErrorFor?: (ref: string) => string | undefined; typeError?: (ref: string) => string | undefined } = {}) {
    const page = { url, notice: undefined as string | undefined, values: new Map<string, string>(), focused: undefined as string | undefined, generation: 0 };
    const ref = (n: number) => `e${page.generation * 10 + n}`;
    const field = (n: number, name: string) => {
      const value = page.values.get(name);
      return `- textbox "${name}"${page.focused === name ? " [active]" : ""} [ref=${ref(n)}]${value ? `: ${value}` : ""}`;
    };
    const snapshot = () => [
      "### Page",
      `- Page URL: ${page.url}`,
      "- Page Title: Sign in",
      "### Snapshot",
      "```yaml",
      "- heading \"Sign in\" [level=1]",
      ...(page.notice ? [`- alert: ${page.notice}`] : []),
      field(1, "E-Mail"),
      field(2, "Password"),
      `- button "Sign in" [ref=${ref(3)}] [cursor=pointer]`,
      "```",
    ].join("\n");
    const callTool = vi.fn(async (input: { name: string; arguments: Record<string, unknown> }) => {
      if (input.name === "browser_snapshot") {
        const text = snapshot();
        page.generation += 1;
        return { content: [{ type: "text", text }], isError: false };
      }
      if (input.name === "browser_type") {
        const typeError = behaviour.typeError?.(String(input.arguments["ref"]));
        if (typeError) return { content: [{ type: "text", text: typeError }], isError: true };
        const name = String(input.arguments["element"]).startsWith("Password") ? "Password" : "E-Mail";
        page.values.set(name, String(input.arguments["text"]));
        page.focused = name;
      }
      if (input.name === "browser_click" && behaviour.clickError) {
        return { content: [{ type: "text", text: behaviour.clickError }], isError: true };
      }
      const clickError = input.name === "browser_click" ? behaviour.clickErrorFor?.(String(input.arguments["ref"])) : undefined;
      if (clickError) return { content: [{ type: "text", text: clickError }], isError: true };
      return { content: [{ type: "text", text: "done" }], isError: false };
    });
    mcpConnections.set("playwright", { client: { callTool } });
    return { callTool, page };
  }

  const fill = async (context: ToolContext = ctx) => getTool("site_fill_credentials")!.execute({ hostname: "example.com" }, context);
  const CLICK_TIMEOUT = "### Result\nError: Timeout 5000ms exceeded.\n### Ran Playwright code\n```js\nawait page.getByRole('button', { name: 'Sign in' }).click();\n```";

  it("says the outcome is unknown when the fields were typed but the submit click failed", async () => {
    const { callTool } = browser("https://example.com/login", { clickError: CLICK_TIMEOUT });

    const r = await fill();
    expect(typed(callTool).map((input) => input.name)).toEqual(["browser_type", "browser_type", "browser_click"]);
    expect(r.success).toBe(false);
    expect(r.dispatchUncertain).toBe(true);
    expect(r.error).toBe("The click on the submit button did not confirm, so whether the sign-in to example.com went through is unknown. Take a browser_snapshot and check the page before anything else; do not fill or submit again unless it shows the form still waiting for input.");
    expect(r.metadata).toMatchObject({ outcomeUnknown: true });
  });

  it("tries the located button when the suggested one was never on the page, and never after a click that may have landed", async () => {
    const missing = browser("https://example.com/login", {
      clickErrorFor: (ref) => (ref === "e99" ? "### Result\nError: Ref e99 not found in the current page snapshot. Try capturing new snapshot." : undefined),
    });
    const recovered = await getTool("site_fill_credentials")!.execute({ hostname: "example.com", submitRef: "e99" }, { ...ctx, sessionId: "session-stale-submit-ref" });
    expect(typed(missing.callTool).filter((input) => input.name === "browser_click")).toHaveLength(2);
    expect(recovered.success).toBe(true);

    const timedOut = browser("https://example.com/login", { clickErrorFor: (ref) => (ref === "e99" ? CLICK_TIMEOUT : undefined) });
    const uncertain = await getTool("site_fill_credentials")!.execute({ hostname: "example.com", submitRef: "e99" }, { ...ctx, sessionId: "session-timed-out-submit" });
    expect(typed(timedOut.callTool).filter((input) => input.name === "browser_click")).toHaveLength(1);
    expect(uncertain.dispatchUncertain).toBe(true);
  });

  it("refuses the same fill on the unchanged page, though its fields now show what was typed", async () => {
    const { callTool } = browser("https://example.com/login", { clickError: CLICK_TIMEOUT });
    await fill();
    const before = typed(callTool).length;

    const again = await fill();
    expect(again.success).toBe(false);
    expect(again.error).toMatch(/^Not signing in to example\.com again yet: the last attempt on this same page may already have gone through/);
    expect(again.error).toContain("Nothing was typed.");
    expect(typed(callTool)).toHaveLength(before);
  });

  it("holds the refusal for the whole chat, a re-delegated agent included, but not for another chat", async () => {
    const { callTool } = browser("https://example.com/login", { clickError: CLICK_TIMEOUT });
    await fill();
    const before = typed(callTool).length;

    expect((await fill({ ...ctx, sessionId: "sub:session-uncertain-sign-in:browser_agent:1767225600000" })).success).toBe(false);
    expect(typed(callTool)).toHaveLength(before);

    await fill({ ...ctx, sessionId: "session-another-chat" });
    expect(typed(callTool).length).toBeGreaterThan(before);
  });

  it.each([
    ["the page moved to another URL", (page: { url: string; notice?: string }) => { page.url = "https://example.com/login?error=1"; }],
    ["the page shows something new", (page: { url: string; notice?: string }) => { page.notice = "Wrong e-mail or password"; }],
  ])("fills again once %s", async (_label, change) => {
    const { callTool, page } = browser("https://example.com/login", { clickError: CLICK_TIMEOUT });
    await fill();
    const before = typed(callTool).length;

    change(page);
    await fill();
    expect(typed(callTool).length).toBeGreaterThan(before);
  });

  it("fills again on the unchanged page once the short window has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-02T10:00:00Z"));
    const { callTool } = browser("https://example.com/login", { clickError: CLICK_TIMEOUT });
    await fill();
    const before = typed(callTool).length;

    vi.setSystemTime(new Date("2026-03-02T10:01:30Z"));
    expect((await fill()).error).toContain("try again in 30 s");
    expect(typed(callTool)).toHaveLength(before);

    vi.setSystemTime(new Date("2026-03-02T10:02:01Z"));
    await fill();
    expect(typed(callTool).length).toBeGreaterThan(before);
  });

  it("does not hold a fill whose submit click went through", async () => {
    const { callTool } = browser("https://example.com/login");
    expect((await fill()).success).toBe(true);
    expect((await fill()).success).toBe(true);
    expect(typed(callTool)).toHaveLength(6);
  });

  it("does not submit a form whose password could not be typed", async () => {
    const { callTool } = browser("https://example.com/login", { typeError: (ref) => (ref.endsWith("2") ? "### Result\nError: Element is not editable" : undefined) });

    const r = await fill();
    expect(r.success).toBe(false);
    expect(typed(callTool).map((input) => input.name)).toEqual(["browser_type", "browser_type"]);
    expect(r.error).toContain("and the form was not submitted");
    expect(r.dispatchUncertain).toBeUndefined();
  });

  it("never shows what was typed in a failed call's answer", async () => {
    // Playwright MCP answers a failed call with the code it ran and the page as it then was.
    const failure = [
      "### Result",
      "Error: Timeout 5000ms exceeded while filling.",
      "### Ran Playwright code",
      "```js",
      "await page.getByRole('textbox', { name: 'Password' }).fill('pw-for-example');",
      "```",
      "### Page",
      "- Page URL: https://example.com/login",
      "```yaml",
      "- textbox \"E-Mail\" [ref=e1]: agent@example.com",
      "```",
    ].join("\n");
    browser("https://example.com/login", { typeError: (ref) => (ref.endsWith("2") ? failure : undefined), clickError: failure });

    const r = await fill();
    const shown = JSON.stringify(r);
    expect(shown).toContain("Timeout 5000ms exceeded while filling.");
    expect(shown).not.toContain("pw-for-example");
    expect(shown).not.toContain("agent@example.com");
  });
});
