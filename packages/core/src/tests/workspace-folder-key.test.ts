import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as configLoader from "../config/loader.js";
import { authenticatedUserFromToken, createToken, verifyScopedToken, verifyToken } from "../gateway/auth.js";
import { registerWorkspaceRoutes } from "../gateway/workspace-routes.js";
import { testAccount } from "./support/test-account.js";

/**
 * A page the assistant made is shown out of the workspace, and every script in it can read the page's own address.
 *
 * The person's whole sign-in stood in that address. A script from anywhere, and generated pages load some, could open the
 * gateway's socket with it, have a command run on the person's linked computer and say yes to it itself. What stands there now
 * opens the page's own folder and nothing else (gateway/folder-key.ts). It is in the path, so it also goes along with what the
 * page loads beside itself, for which a browser sends no cookie out of a frame without an origin.
 */
const SECRET = "folder-key-test-secret-folder-key-test-secret";
process.env["SAI_JWT_SECRET"] = SECRET;
const ws = mkdtempSync(join(tmpdir(), "sai-folder-key-"));
const alice = testAccount("alice"), bob = testAccount("bob");
const FILES = {
  "index.html": "<link rel=stylesheet href=theme.css>", "theme.css": "h1{color:teal}", "teil/zweite.html": "<h1>zwei</h1>", "ä b.txt": "Umlaut", "logo.svg": "<svg/>",
};
const FOLDER = "generated/site";
const enc = Buffer.from(FOLDER).toString("base64url");
let config: Record<string, unknown>;
const app = new Hono();
registerWorkspaceRoutes(app);

function fill(root: string, whose: string): void {
  for (const [name, content] of Object.entries(FILES)) {
    mkdirSync(join(root, FOLDER, name, ".."), { recursive: true });
    writeFileSync(join(root, FOLDER, name), content);
  }
  writeFileSync(join(root, FOLDER, "whose.txt"), whose);
  writeFileSync(join(root, "generated", "beside.txt"), "not of this folder");
}
fill(ws, "everybody's");
fill(join(ws, "users", alice.id), "alice's");
fill(join(ws, "users", bob.id), "bob's");

const keyOf = (address: string): string => address.split("/~")[1]!.split("/")[0]!;
/** What a browser makes of a reference in the page at this address, or of the redirect it was answered with. */
const beside = (address: string, reference: string): string => { const { pathname, search } = new URL(reference, `http://x${address}`); return pathname + search; };
/** Shown to somebody, as the dashboard's frame does it: the address that is left when the redirect was followed. */
async function show(token: string, file = "index.html", more = ""): Promise<string> {
  const asked = `/api/workspace/site/${enc}/${file}?token=${encodeURIComponent(token)}${more}`;
  const answer = await app.request(asked);
  expect([answer.status, answer.headers.get("set-cookie")]).toEqual([302, null]);
  return beside(asked, answer.headers.get("location")!);
}

beforeEach(() => {
  config = { auth: { enabled: false, provider: "builtin", users: [] }, workspacePath: ws, gateway: { jwtSecret: SECRET } };
  vi.spyOn(configLoader, "getConfig").mockImplementation(() => config as unknown as ReturnType<typeof configLoader.getConfig>);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(() => { delete process.env["SAI_JWT_SECRET"]; rmSync(ws, { recursive: true, force: true }); });

describe("a page the assistant made", () => {
  it("is shown under an address that holds nothing of the sign-in", async () => {
    const token = await createToken("operator", { role: "admin", displayName: "Mira Beispiel" });
    const address = await show(token, "index.html", "&v=3");
    expect(address).toMatch(/^\/api\/workspace\/site\/~[\w-]+\.[\w-]+\.[\w-]+\/index\.html\?v=3$/);
    expect(address).not.toContain(token);
    expect(Buffer.from(keyOf(address).split(".")[1]!, "base64url").toString(), "nor more of the person than their folder says").not.toContain("Mira");
  });

  it("holds a key no other door takes", async () => {
    const key = keyOf(await show(await createToken("operator", { role: "admin" })));
    expect([await verifyToken(key), await authenticatedUserFromToken(key), await verifyScopedToken(key, "another")]).toEqual([null, null, null]);
    const statuses = await Promise.all([
      app.request(`/api/workspace/file?path=${FOLDER}/index.html`, { headers: { Authorization: `Bearer ${key}` } }),
      app.request(`/api/workspace/site/${enc}/index.html?token=${key}`),
      app.request(`/api/workspace/preview?root=${FOLDER}&token=${key}`),
      app.request("/api/app/some/", { headers: { Cookie: `sai_app_token=${key}` } }),
    ]);
    expect(statuses.map(({ status }) => status)).toEqual([401, 401, 401, 401]);
  });

  it("gets what it refers to beside itself, although nothing else goes along with that", async () => {
    const address = await show(await createToken("operator"));
    for (const [name, content] of Object.entries(FILES)) {
      const answer = await app.request(beside(address, name));
      expect([answer.status, await answer.text()], name).toEqual([200, content]);
      // It has no origin of its own: without these a browser keeps a stylesheet, a font or a module from it.
      expect([answer.headers.get("cross-origin-resource-policy"), answer.headers.get("access-control-allow-origin")], name).toEqual(["cross-origin", "*"]);
    }
    const second = beside(address, "teil/zweite.html");
    expect(await (await app.request(beside(second, "../theme.css"))).text(), "from a page further down").toBe(FILES["theme.css"]);
  });

  it("may ask with words of its own, a token of its own too", async () => {
    const address = await show(await createToken("operator"));
    const answer = await app.request(beside(address, "theme.css?token=of-the-page&v=2"));
    expect([answer.status, await answer.text()]).toEqual([200, FILES["theme.css"]]);
  });

  it("tells nobody its address, which holds the key", async () => {
    const answer = await app.request(await show(await createToken("operator")));
    // Its host has to stay: some that are embedded in a page (a video, a map) want to know where.
    expect(answer.headers.get("referrer-policy")).toBe("strict-origin");
  });

  it("gets nothing from outside of its folder", async () => {
    const key = keyOf(await show(await createToken("operator")));
    for (const file of ["..%2Fbeside.txt", "%2e%2e%2Fbeside.txt", "teil%2F..%2F..%2Fbeside.txt"]) {
      const answer = await app.request(`/api/workspace/site/~${key}/${file}`);
      expect([answer.status, await answer.text()], file).toEqual([400, "File path escapes root directory"]);
    }
  });

  it("has no origin of its own in a tab either", async () => {
    const token = await createToken("operator");
    const answers = [await app.request(await show(token)), await app.request(await show(token, "logo.svg")), await app.request(`/api/workspace/site/${enc}/index.html`, { headers: { Authorization: `Bearer ${token}` } })];
    for (const answer of answers) expect(answer.headers.get("content-security-policy")!.split("; ")).toContain("sandbox allow-scripts");
  });

  it("is gone when the sign-in it was opened with is over", async () => {
    const address = await show(await createToken("operator", {}, "1h"));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 59 * 60_000 });
    expect((await app.request(address)).status).toBe(200);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect((await app.request(address)).status).toBe(401);
  });

  it("opens by no cookie any more, not by one of an earlier version either", async () => {
    const Cookie = `sai_site_token=${await createToken("operator")}`;
    expect((await app.request(`/api/workspace/site/${enc}/index.html`, { headers: { Cookie } })).status).toBe(401);
  });

  it("comes at once for whoever can send a header, as before", async () => {
    const answer = await app.request(`/api/workspace/site/${enc}/theme.css`, { headers: { Authorization: `Bearer ${await createToken("operator")}` } });
    expect([answer.status, await answer.text(), answer.headers.get("access-control-allow-origin"), answer.headers.get("cross-origin-resource-policy")]).toEqual([200, FILES["theme.css"], null, "same-origin"]);
  });

  it("says at the first request what is wrong with it", async () => {
    const token = await createToken("operator");
    const asked = async (path: string) => { const answer = await app.request(path); return [answer.status, await answer.text()]; };
    expect(await asked(`/api/workspace/site/${enc}/none.html?token=${token}`)).toEqual([404, "File not found"]);
    expect(await asked(`/api/workspace/preview?root=${FOLDER}&file=none.html&token=${token}`)).toEqual([404, "File not found"]);
    expect(await asked(`/api/workspace/preview?token=${token}`)).toEqual([400, "root query parameter is required"]);
    expect(await asked(`/api/workspace/site/~${"x".repeat(20)}/index.html`)).toEqual([401, "Unauthorized"]);
    expect(await asked(`/api/workspace/site/~/index.html?token=${token}`), "a sign-in does not help a key that is none").toEqual([401, "Unauthorized"]);
  });

  // Below a path of its host (web/src/composables/gatewayUrl.ts) the proxy in front takes that path off, and leaves a redirect as it is.
  it.each(["", "/starling"])("opens from every address that leads to it, with the gateway at '%s'", async (below) => {
    const token = await createToken("operator");
    for (const [asked, file] of [
      [`/api/workspace/site/${enc}/index.html?token=${token}`, "index.html"],
      [`/api/workspace/site/${enc}/teil/zweite.html?token=${token}`, "teil/zweite.html"],
      [`/api/workspace/site/${enc}/teil%2Fzweite.html?token=${token}`, "teil/zweite.html"],
      [`/api/workspace/site/${enc}//index.html?token=${token}`, "index.html"],
      [`/api/workspace/site/${enc}/?token=${token}`, "index.html"],
      [`/api/workspace/site/${enc}?token=${token}`, "index.html"],
      [`/api/workspace/preview?root=${FOLDER}&file=${encodeURIComponent("/ä b.txt")}&token=${token}`, "ä b.txt"],
    ] as const) {
      let at = below + asked, answer = await app.request(asked);
      for (let hops = 0; answer.status === 302 && hops < 3; hops += 1) {
        at = beside(at, answer.headers.get("location")!);
        expect(at.startsWith(`${below}/api/workspace/site/`), at).toBe(true);
        answer = await app.request(at.slice(below.length));
      }
      expect([answer.status, await answer.text(), at.includes(token), at.includes("//")], asked).toEqual([200, FILES[file], false, asked.includes("//")]);
    }
  });

  it("is led nowhere else by the name of its folder", async () => {
    const asked = "/api/workspace/site/%2F%2Fother.example?token=a-sign-in";
    const answer = await app.request(asked);
    expect(new URL(answer.headers.get("location")!, `http://gateway.example${asked}`).origin).toBe("http://gateway.example");
  });
});

describe("with accounts", () => {
  beforeEach(() => { config["auth"] = { enabled: true, provider: "builtin", users: [alice.record, bob.record] }; });
  const of = (account: typeof alice, name: string) => createToken(name, account.claims);

  it("a key opens the folder of whoever it was made for", async () => {
    const [hers, his] = [await show(await of(alice, "alice")), await show(await of(bob, "bob"))];
    expect(await Promise.all([hers, his].map(async (address) => (await app.request(beside(address, "whose.txt"))).text()))).toEqual(["alice's", "bob's"]);
  });

  it("a key of an account that is gone opens nothing", async () => {
    const address = await show(await of(alice, "alice"));
    config["auth"] = { enabled: true, provider: "builtin", users: [bob.record] };
    expect((await app.request(address)).status).toBe(401);
    // Somebody else has got her name since.
    config["auth"] = { enabled: true, provider: "builtin", users: [bob.record, { ...alice.record, id: `alice-${"0".repeat(16)}` }] };
    expect((await app.request(address)).status).toBe(401);
  });
});
