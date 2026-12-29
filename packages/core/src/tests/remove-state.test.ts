import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error -- plain JS module of the host scripts, without types
import { removeState, removeStates } from "../../../../scripts/remove-state.mjs";

/** What `sai wipe`, `sai stop --volumes` and `sai start --fresh` remove from the host's disk. */
describe("removeState", () => {
  let base = "";
  beforeEach(() => { base = mkdtempSync(join(tmpdir(), "sai-remove-state-")); });
  afterEach(() => { rmSync(base, { recursive: true, force: true }); });

  function installationBelow(folder: string): string {
    const root = join(base, folder);
    mkdirSync(join(root, "state", "memory", "Übersicht"), { recursive: true });
    writeFileSync(join(root, "state", "memory", "Übersicht", "note.md"), "a memory");
    writeFileSync(join(root, "state", "keep.txt"), "not named");
    return root;
  }

  // On Windows rmSync of Node 25.1 removed nothing here, and raised nothing.
  it.each(["plain", "Jürgen Müßig", "山田"])("removes what is below a folder named %s, and only what it was given", async (folder) => {
    const root = installationBelow(folder);

    expect(await removeState(root, "state/memory")).toBe("removed");
    expect(existsSync(join(root, "state", "memory"))).toBe(false);
    expect(existsSync(join(root, "state", "keep.txt"))).toBe(true);
    expect(await removeState(root, "state/memory")).toBe("absent");
  });

  it("does not report a removal that left the files there", async () => {
    const root = installationBelow("plain");
    await expect(removeState(root, "state/memory", async () => undefined)).rejects.toThrow("still there");
  });

  // The closing line of a wipe said "removed" under the warning that something could not be.
  it("says of a list whether all that was there is gone", async () => {
    const root = installationBelow("plain");
    const said: string[] = [];
    const say = { removed: (rel: string) => said.push(`removed ${rel}`), kept: (rel: string) => said.push(`kept ${rel}`) };
    expect(await removeStates(root, ["state/memory", "state/none"], say, async () => undefined)).toEqual({ found: 1, gone: false });
    expect(await removeStates(root, ["state/memory", "state/none"], say)).toEqual({ found: 1, gone: true });
    expect(await removeStates(root, ["state/memory"], say)).toEqual({ found: 0, gone: true });
    expect(said).toEqual(["kept state/memory", "removed state/memory"]);
  });

  // Only which path it would remove: nothing is ever removed below the root of a drive here.
  it("takes a checkout at the root of a drive for an installation too", async () => {
    const drive = parse(base).root;
    const rel = relative(drive, join(installationBelow("plain"), "state", "memory"));
    const asked: string[] = [];
    const record = async (path: string): Promise<void> => { asked.push(path); };
    await expect(removeState(drive, rel, record)).rejects.toThrow("still there");
    await expect(removeState(drive, ".", record)).rejects.toThrow("outside");
    expect(asked).toEqual([join(drive, rel)]);
  });

  it("removes nothing outside the installation, a neighbour whose name begins alike among it", async () => {
    const root = installationBelow("plain");
    const neighbour = installationBelow("plain-two");
    await expect(removeState(root, "../plain-two/state")).rejects.toThrow("outside");
    await expect(removeState(root, ".")).rejects.toThrow("outside");
    expect(existsSync(join(neighbour, "state", "keep.txt"))).toBe(true);
    expect(existsSync(root)).toBe(true);
  });
});
