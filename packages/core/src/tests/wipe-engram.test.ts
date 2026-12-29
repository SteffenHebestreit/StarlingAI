import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain JS module of the host scripts, without types
import { wipeEngramStore } from "../../../../scripts/wipe-engram.mjs";

/**
 * `sai wipe` and engram's documents (scripts/wipe-engram.mjs). It removed the snapshot and restarted engram,
 * which wrote the snapshot anew on its way down: every document was still there under "store cleared".
 */
describe("wipeEngramStore", () => {
  /** A compose that runs engram, or not, and whose removal leaves `left`. */
  const compose = (running: boolean, left = "") => {
    const calls: string[] = [];
    const docker = (...args: string[]) => {
      calls.push(args[0]!);
      if (args[0] === "ps") return running ? "3f2a\n" : "\n";
      if (args[0] === "run") {
        expect(args).toEqual(expect.arrayContaining(["--rm", "--no-deps", "engram", "/data/store.pkl"]));
        // The journal beside the snapshot is read on a start as well.
        expect(args.find((arg) => arg.startsWith("rm "))).toContain('rm -f "$1" "$1".*');
        if (left === "fails") throw new Error("no such image");
        return left;
      }
      return "";
    };
    return { calls, docker };
  };

  it("kills engram before it removes the files, and starts it after", () => {
    const { calls, docker } = compose(true);
    expect(wipeEngramStore("/data/store.pkl", docker)).toBe("cleared");
    expect(calls).toEqual(["ps", "kill", "run", "start"]);
  });

  it.each(["/data/store.pkl.journal\n", "fails"])("does not report what it did not remove, and starts engram again (%j)", (left) => {
    const { calls, docker } = compose(true, left);
    expect(() => wipeEngramStore("/data/store.pkl", docker)).toThrow(left === "fails" ? "no such image" : "still there: /data/store.pkl.journal");
    expect(calls.at(-1)).toBe("start");
  });

  it("touches nothing where engram is not running", () => {
    const { calls, docker } = compose(false);
    expect(wipeEngramStore("/data/store.pkl", docker)).toBe("not running");
    expect(calls).toEqual(["ps"]);
  });
});
