/** The files of an installation's avatar (gateway/avatar-routes.ts), on a bare Hono app. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as configLoader from "../config/loader.js";
import { registerAvatarRoutes } from "../gateway/avatar-routes.js";
import { PRODUCT } from "../product/index.js";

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

  it.each([
    "..%2Fsecret.json", "%2e%2e%2Fsecret.json", "..%5Csecret.json", "%2e%2e", "avatar.json%00", "avatar.json::$DATA", "avatar.json.", "avatar.json%20",
    ".hidden.json", "notes.txt", "avatar", "AVATAR~1.JSON", "inner%2Favatar.json", "%252e%252e%252Fsecret.json",
  ])("takes no name but a plain one: %s", async (name) => {
    writeFileSync(join(folder, "..", "secret.json"), "secret");
    for (const own of ["avatar.json", ".hidden.json", "notes.txt", "avatar"]) put(own, "secret");
    mkdirSync(join(folder, "inner"));
    writeFileSync(join(folder, "inner", "avatar.json"), "secret");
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
