/**
 * What belongs to a fork built on this repository and is its own to answer for (docs/forking.md): its
 * folder under config/, its extensions, and the folders its product.json declares. A test that walks
 * the sources or the shipped configuration leaves it out, so that a fork's suite does not fail on it.
 */
// @ts-expect-error — plain .mjs, no types
import { PRODUCT, surfaceNames } from "../../../../../scripts/product.mjs";

const OWN: string[] = [
  "packages/core/src/extensions",
  ...(surfaceNames() as string[]).map((name) => `config/${name}`),
  ...((PRODUCT.rootAllowlist?.directories ?? []) as string[]),
];

/** Whether `path`, given from the repository's root, is a fork's. */
export function isForksOwn(path: string): boolean {
  const from = path.replace(/\\/g, "/");
  return OWN.some((own) => from === own || from.startsWith(`${own}/`));
}
