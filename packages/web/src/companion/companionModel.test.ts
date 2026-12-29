import { describe, expect, it } from "vitest";
import { ballOutline, isHere, outlineOf, placeOutline, readingMs, timeGoesBy, toRead, within } from "./companionModel";

describe("the figure on the desktop is there", () => {
  const none = new Set<string>();

  it("for a reason, from its time to its end", () => {
    expect(isHere([], none, 10)).toBe(false);
    expect(isHere([{ key: "question:1" }], none, 10)).toBe(true);
    const news = [{ key: "news:1", from: 10, until: 20 }];
    expect([9, 10, 19, 20].map((now) => isHere(news, none, now))).toEqual([false, true, true, false]);
  });

  it("not for what the person has put away, but for the next thing", () => {
    const putAway = new Set(["question:1"]);
    expect(isHere([{ key: "question:1" }], putAway, 10)).toBe(false);
    expect(isHere([{ key: "question:1" }, { key: "question:2" }], putAway, 10)).toBe(true);
  });

  it("as long as somebody needs to read what it says, within bounds", () => {
    expect(readingMs(0)).toBe(12_000);
    expect(readingMs(600)).toBe(51_000);
    expect(readingMs(100_000)).toBe(120_000);
  });
});

describe("what is to be read", () => {
  /** What becomes of it, a second at a time: somebody uses the computer (+), or nothing is touched (.), it is locked (L), nobody can say (?), or it is not on show ( ). */
  const after = (seconds: string, takes = 10_000) => {
    const item = toRead(takes);
    let unused = 0;
    for (const second of seconds) {
      unused = second === "+" ? 0 : unused + 1_000;
      timeGoesBy(item, 1_000, { onShow: second !== " ", unused: second === "?" ? undefined : second === "L" ? Infinity : unused });
    }
    return { seen: item.seen, over: item.over };
  };

  it("is seen after half its time before somebody, and goes after all of it", () => {
    expect(after("++++")).toEqual({ seen: false, over: false });
    expect(after("+++++")).toEqual({ seen: true, over: false });
    expect(after("+++++ L ?.")).toEqual({ seen: true, over: true });
  });

  it("is not seen by somebody who left as it came, or a little before", () => {
    for (const left of ["", "+", "++++"]) expect(after(left + ".".repeat(300)), left).toEqual({ seen: false, over: false });
    expect(after("L".repeat(300))).toEqual({ seen: false, over: false });
  });

  it("is seen by somebody who only reads, as soon as they touch something, and leaves them a moment then", () => {
    expect(after("+" + ".".repeat(12))).toEqual({ seen: false, over: false });
    expect(after("+" + ".".repeat(12) + "+")).toEqual({ seen: true, over: false });
    expect(after("+" + ".".repeat(12) + "+....")).toEqual({ seen: true, over: false });
    expect(after("+" + ".".repeat(12) + "+.....")).toEqual({ seen: true, over: true });
    // Away for longer than that, they had not been reading.
    expect(after("+" + ".".repeat(40) + "++++")).toEqual({ seen: false, over: false });
  });

  it("waits for somebody, and begins anew when it was cut short", () => {
    expect(after("++++ ++++L++++")).toEqual({ seen: false, over: false });
    expect(after("????????? ?????????")).toEqual({ seen: false, over: false });
  });

  it("goes after its time before nobody knows whom, and is not seen by that", () => {
    expect(after("?".repeat(10))).toEqual({ seen: false, over: true });
    expect(after("?".repeat(10) + "  LL")).toEqual({ seen: false, over: true });
    // On show once more, before somebody this time.
    expect(after("?".repeat(10) + " ++++")).toEqual({ seen: false, over: true });
    expect(after("?".repeat(10) + " +++++")).toEqual({ seen: true, over: true });
    expect(after("++++??++")).toEqual({ seen: true, over: false });
  });
});

describe("what it takes up of the screen", () => {
  it("follows the picture: what lies beside a head belongs to the program behind it", () => {
    const picture = [
      0, 0, 0, 0,
      0, 255, 0, 0,
      0, 255, 255, 0,
      20, 255, 24, 255,
    ];
    expect(outlineOf(picture, 4)).toEqual([
      { x: 1, y: 1, width: 1, height: 1 },
      { x: 1, y: 2, width: 2, height: 1 },
      { x: 1, y: 3, width: 3, height: 1 },
    ]);
  });

  it("is round for the orb", () => {
    const rows = ballOutline(8);
    expect(rows).toHaveLength(8);
    expect(rows[0]!.width).toBeLessThan(rows[3]!.width);
    expect(rows[3]!.width).toBe(8);
    for (const { x, width } of rows) expect(2 * x + width).toBe(8);
  });

  it("is laid over its place with a little room for its movement, and never beyond that place", () => {
    const place = { x: 100, y: 50, width: 80, height: 80 };
    expect(placeOutline([{ x: 4, y: 4, width: 2, height: 1 }], 8, place)).toEqual([{ x: 130, y: 80, width: 40, height: 30 }]);
    expect(placeOutline([{ x: 0, y: 0, width: 8, height: 1 }], 8, place)).toEqual([{ x: 100, y: 50, width: 80, height: 20 }]);
  });

  it("is in whole pixels that cut nothing off", () => {
    expect(within({ x: 1.4, y: 2.6, width: 10.2, height: 5 }, { x: 0, y: 0, width: 100, height: 100 })).toEqual({ x: 1, y: 2, width: 11, height: 6 });
    expect(within({ x: 95, y: -4, width: 10, height: 10 }, { x: 0, y: 0, width: 100, height: 100 })).toEqual({ x: 95, y: 0, width: 5, height: 6 });
    expect(within({ x: 5, y: 95, width: 10, height: 10 }, { x: 0, y: 0, width: 100, height: 100 })).toEqual({ x: 5, y: 95, width: 10, height: 5 });
    expect(within({ x: 120, y: 5, width: 10, height: 10 }, { x: 0, y: 0, width: 100, height: 100 })).toMatchObject({ width: 0, height: 10 });
  });
});
