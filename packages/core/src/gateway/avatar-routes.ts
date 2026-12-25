/**
 * The avatar of this installation, for an interface that shows one in place of the orb
 * (docs/avatar.md): the files its operator put into <workspace>/<state directory>/avatar. None come
 * with the repository.
 *
 * Public, like the product's name (/api/product): an interface shows who speaks before anybody has
 * signed in, and a page on another origin may show it as well, so every origin may read the files.
 */
import { lstat, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Hono } from "hono";
import { getConfig } from "../config/loader.js";
import { childLogger } from "../logger.js";
import { existingStateFile } from "../product/index.js";

const log = childLogger("gateway:avatar");

const TYPES: Readonly<Record<string, string>> = {
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".bin": "application/octet-stream",
};

/** A plain name: no folder, no dot at the front, nothing that Windows reads as another file (a colon, a short name's tilde, a dot or a space at the end). */
const NAME = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*\.(?:json|webp|bin)$/i;

/**
 * Every file as it was read last. Nobody signs in here: a thousand readers that stall must not hold a thousand copies, nor may a name
 * in a thousand spellings, which are one file on Windows and macOS.
 */
const copies = new Map<string, { tag: string; bytes: Promise<Uint8Array> }>();
const PIECE = 64 * 1024;

/** `bytes` a piece at a time, each only when the one before has been taken. */
function inPieces(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(reader) {
      if (at >= bytes.length) return reader.close();
      reader.enqueue(bytes.subarray(at, at += PIECE));
    },
  });
}

export function registerAvatarRoutes(app: Hono): void {
  /** Where it was said to look for one, so that files in another folder are found out. */
  let missed = "";
  app.get("/api/avatar/:file", async (c) => {
    c.header("Access-Control-Allow-Origin", "*");
    c.header("Cache-Control", "no-cache");
    c.header("X-Content-Type-Options", "nosniff");
    const name = c.req.param("file");
    const folder = existingStateFile(getConfig().workspacePath, "avatar");
    const path = join(folder, name);
    const file = NAME.test(name) ? await lstat(path).catch(() => null) : null;
    if (!file?.isFile()) {
      if (name !== "avatar.json") return c.json({ error: "Not found" }, 404);
      if (missed !== folder) log.info({ folder: missed = folder }, "An interface asked for the avatar, and there is none in this folder");
      // Most installations have none. That is an answer and no error, which every browser would note.
      return c.body(null, 204);
    }
    const tag = `"${file.size.toString(36)}-${Math.trunc(file.mtimeMs).toString(36)}"`;
    c.header("ETag", tag);
    if (c.req.header("If-None-Match") === tag) return c.body(null, 304);
    const key = path.toLowerCase();
    let copy = copies.get(key);
    if (copy?.tag !== tag) copies.set(key, copy = { tag, bytes: readFile(path) });
    const bytes = await copy.bytes.catch((error: unknown) => {
      copies.delete(key);
      throw error;
    });
    c.header("Content-Type", TYPES[extname(name).toLowerCase()]!);
    c.header("Content-Length", String(bytes.length));
    return c.body(inPieces(bytes));
  });
}
