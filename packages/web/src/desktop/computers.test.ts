import { describe, expect, it } from "vitest";
import { abilitiesOf, computerState, newlyLinked, systemOf, type LinkedComputerEntry } from "./computers";

const computer = (over: Partial<LinkedComputerEntry> = {}): LinkedComputerEntry => ({
  id: "pc-1", name: "Laptop", platform: "linux", createdAt: "2026-12-29T10:00:00.000Z", online: true, inUse: false, mine: true,
  abilities: { screen: true, input: true, commands: false }, ...over,
});

describe("a linked computer's state", () => {
  it("tells first what keeps the assistant away from it", () => {
    expect(computerState(computer())).toBe("ready");
    expect(computerState(computer({ inUse: true }))).toBe("in-use");
    expect(computerState(computer({ inUse: true, stopped: true }))).toBe("stopped");
    expect(computerState(computer({ online: false, stopped: true }))).toBe("offline");
  });

  it("names what is allowed there, and nothing while that is not known", () => {
    expect(abilitiesOf(computer())).toEqual([{ name: "Screen", on: true }, { name: "Mouse and keyboard", on: true }, { name: "Commands", on: false }]);
    expect(abilitiesOf(computer({ abilities: { screen: false, input: true, commands: true } })).map((each) => each.on)).toEqual([false, false, true]);
    expect(abilitiesOf(computer({ abilities: undefined }))).toEqual([]);
  });

  it("names its system as the app there does, and otherwise the kind of computer it is", () => {
    expect(systemOf(computer({ system: "Ubuntu 24.04.3 LTS" }))).toBe("Ubuntu 24.04.3 LTS");
    expect([systemOf(computer()), systemOf(computer({ platform: "mac" }))]).toEqual(["Linux", "macOS"]);
  });

  it("names updates of its system where the app there knows of them", () => {
    const updates = (mode?: "unsupported" | "off" | "look" | "ask" | "unasked") =>
      abilitiesOf(computer({ abilities: { screen: true, input: true, commands: true, ...(mode ? { updates: mode } : {}) } })).slice(3);
    expect([updates(), updates("unsupported")]).toEqual([[], []]);
    expect(updates("off")).toEqual([{ name: "Updates", on: false }]);
    expect(updates("look")).toEqual([{ name: "Look for updates", on: true }]);
    for (const mode of ["ask", "unasked"] as const) expect(updates(mode)).toEqual([{ name: "Updates", on: true }]);
  });
});

describe("the computer a code linked", () => {
  it("is the caller's one that was not there before", () => {
    const known = new Set(["pc-1"]);
    expect(newlyLinked(known, [computer()])).toBeUndefined();
    // An admin's list has everybody's: another person linking theirs is not this code's.
    expect(newlyLinked(known, [computer(), computer({ id: "pc-2", mine: false })])).toBeUndefined();
    expect(newlyLinked(known, [computer(), computer({ id: "pc-3", name: "Desk" })])?.name).toBe("Desk");
  });
});
