/** The files of an installation's avatar (gateway/avatar-routes.ts), on a bare Hono app. */
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as configLoader from "../config/loader.js";
import { registerAvatarRoutes } from "../gateway/avatar-routes.js";
import { PRODUCT } from "../product/index.js";

const said = vi.hoisted(() => vi.fn());
vi.mock("../logger.js", async (original) => ({ ...(await original<typeof import("../logger.js")>()), childLogger: () => ({ info: said }) }));
vi.mock("node:fs/promises", async (original) => {
  const files = await original<typeof import("node:fs/promises")>();
  return { ...files, readFile: vi.fn(files.readFile) };
});

const baseConfig = configLoader.getConfig();
let app: Hono;
let workspace: string;
let folder: string;
const ask = (name: string, init?: RequestInit) => app.request(`/api/avatar/${name}`, init);
const put = (name: string, content: string | Uint8Array) => writeFileSync(join(folder, name), content);

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "sai-avatar-"));
  folder = join(workspace, PRODUCT.stateDirName, "avatar");
  mkdirSync(folder, { recursive: true });
  vi.spyOn(configLoader, "getConfig").mockReturnValue({ ...baseConfig, workspacePath: workspace });
  app = new Hono();
  registerAvatarRoutes(app);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workspace, { recursive: true, force: true });
});

describe("GET /api/avatar/:file", () => {
  it.each([
    ["avatar.json", "application/json; charset=utf-8"],
    ["cutout-mouth.webp", "image/webp"],
    ["flows.bin", "application/octet-stream"],
  ])("hands out %s to every page, signed in or not", async (name, type) => {
    put(name, "what is in it");
    const answer = await ask(name, { headers: { Origin: "https://another.example" } });
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe("what is in it");
    expect(["content-type", "content-length", "access-control-allow-origin", "cache-control", "x-content-type-options"].map((header) => answer.headers.get(header)))
      .toEqual([type, "13", "*", "no-cache", "nosniff"]);
  });

  it("says that nothing has changed since, and hands out the new file when something has", async () => {
    put("avatar.json", "{}");
    const tag = (await ask("avatar.json")).headers.get("etag")!;
    const same = await ask("avatar.json", { headers: { "If-None-Match": tag } });
    expect([same.status, await same.text()]).toEqual([304, ""]);
    // As long as the one before: only its time tells the two apart.
    put("avatar.json", "[]");
    utimesSync(join(folder, "avatar.json"), new Date(), new Date(Date.now() + 5_000));
    const other = await ask("avatar.json", { headers: { "If-None-Match": tag } });
    expect([other.status, await other.text()]).toEqual([200, "[]"]);
  });

  it("answers that there is none, which is no error, and with one where a file is missing", async () => {
    const none = await ask("avatar.json");
    expect([none.status, await none.text()]).toEqual([204, ""]);
    expect((await ask("cutout.webp")).status).toBe(404);
    rmSync(folder, { recursive: true });
    expect((await ask("avatar.json")).status).toBe(204);
  });

  it("says in the log where it looked for one, and says it once", async () => {
    said.mockClear();
    await ask("avatar.json");
    await ask("avatar.json");
    expect(said.mock.calls.map(([{ folder: where }]) => where)).toEqual([folder]);
  });

  it("reads a file anew that could not be read", async () => {
    put("avatar.json", "{}");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(readFile).mockRejectedValueOnce(new Error("the disk is busy"));
    expect((await ask("avatar.json")).status).toBe(500);
    expect((await ask("avatar.json")).status).toBe(200);
  });

  it("hands a large file out in pieces, and holds no copy of it for a reader that stalls", async () => {
    const large = Uint8Array.from({ length: 300_000 }, (_, at) => at % 251);
    put("flows.bin", large);
    const [read, stalled] = [(await ask("flows.bin")).body!.getReader(), (await ask("flows.bin")).body!.getReader()];
    const first = await stalled.read();
    expect(first.value!.length).toBeLessThanOrEqual(65_536);
    const pieces: Uint8Array[] = [];
    for (let next = await read.read(); !next.done; next = await read.read()) pieces.push(next.value);
    expect(Buffer.concat(pieces).equals(large)).toBe(true);
    expect(pieces[0]!.buffer, "the two read from one copy").toBe(first.value!.buffer);
  });

  it("holds one copy of a file, however its name is spelled", async () => {
    put("flows.bin", "fields");
    // Where the disk tells the two names apart, a second one for the same file.
    try { linkSync(join(folder, "flows.bin"), join(folder, "FLOWS.BIN")); } catch { /* it does not */ }
    const [one, other] = [await (await ask("flows.bin")).body!.getReader().read(), await (await ask("FLOWS.BIN")).body!.getReader().read()];
    expect(other.value!.buffer).toBe(one.value!.buffer);
  });

  it.each([
    "..%2Fsecret.json", "%2e%2e%2Fsecret.json", "..%5Csecret.json", "%2e%2e", "avatar.json%00", "avatar.json::$DATA", "avatar.json.", "avatar.json%20",
    ".hidden.json", "notes.txt", "avatar", "AVATAR~1.JSON", "inner%2Favatar.json", "%252e%252e%252Fsecret.json",
  ])("takes no name but a plain one: %s", async (name) => {
    writeFileSync(join(folder, "..", "secret.json"), "secret");
    for (const own of ["avatar.json", ".hidden.json", "notes.txt", "avatar"]) put(own, "secret");
    mkdirSync(join(folder, "inner"));
    writeFileSync(join(folder, "inner", "avatar.json"), "secret");
    // Windows opens avatar.json by these names, other disks would have to hold a file that is called so.
    if (/~|\.$|%20$/.test(name)) put(decodeURIComponent(name), "secret");
    const answer = await ask(name);
    expect(answer.status).toBe(404);
    expect(await answer.text()).not.toContain("secret");
  });

  it("hands out neither a folder nor what a link leads to", async (test) => {
    mkdirSync(join(folder, "folder.json"));
    expect((await ask("folder.json")).status).toBe(404);
    writeFileSync(join(workspace, "secret.json"), "secret");
    try {
      symlinkSync(join(workspace, "secret.json"), join(folder, "link.json"));
    } catch {
      // Windows lets only some accounts make a link to a file.
      return test.skip();
    }
    expect((await ask("link.json")).status).toBe(404);
  });
});
