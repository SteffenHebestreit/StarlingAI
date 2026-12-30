// @ts-check
/** The page that listens for the wake word (ear.mjs) has an address of its own, and may read what it consists of: its two files and the library. */
import { createRequire } from "node:module";
import { dirname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEME = "starlingai-ear";
const ORIGIN = `${SCHEME}://app`;
export const PAGE = `${ORIGIN}/ui/ear.html`;

const LIBRARY = dirname(createRequire(import.meta.url).resolve("wake-word-detection/package.json"));
const ITS_OWN = new Set(["ear.html", "ear.js"]);
/** By the first part of the address. @type {Readonly<Record<string, string>>} */
const FOLDERS = { ui: join(dirname(fileURLToPath(import.meta.url)), "ui"), src: join(LIBRARY, "src"), assets: join(LIBRARY, "assets") };

/** An address of that page's, or its origin. @param {string | undefined} address */
export function isOfEar(address) {
  if (address === undefined || !URL.canParse(address)) return false;
  const { protocol, host } = new URL(address);
  return `${protocol}//${host}` === ORIGIN;
}

/** @param {string} address @returns {string | undefined} the file it stands for */
export function fileOf(address) {
  if (!isOfEar(address)) return undefined;
  const [, folder = "", ...rest] = decodeURIComponent(new URL(address).pathname).split("/");
  if (folder === "ui" && !ITS_OWN.has(rest.join("/"))) return undefined;
  const root = Object.hasOwn(FOLDERS, folder) ? FOLDERS[folder] : undefined;
  const file = root && normalize(join(root, ...rest));
  return root && file?.startsWith(root + sep) ? file : undefined;
}
