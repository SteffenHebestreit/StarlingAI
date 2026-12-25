import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bustView, degreesOf, placeIn, readAvatarMeta, type Box } from "./avatarFormat";
import { avatarMeta } from "./avatar.fixture";

/** The same avatar with one part of it changed. */
const changed = (part: "picture" | "mouth" | "eyes" | "flows" | "cutout", change: Record<string, unknown>) => {
  const meta = avatarMeta();
  return { ...meta, [part]: { ...meta[part], ...change } };
};

describe("readAvatarMeta", () => {
  it("reads what an avatar is drawn from, and leaves out the rest", () => {
    const meta = readAvatarMeta({ ...avatarMeta(), eyes_open_wide: 3, feather: 12.5 });
    expect(meta.picture.size).toEqual([1024, 1024]);
    expect(meta.mouth).toEqual({ box: [341, 391, 691, 732], columns: 3, rows: 3, open: [0, 0.4, 1], colour: [-1, 0, 1] });
    expect(meta.feather, "it fades over a part of a pixel as well").toBe(12.5);
    expect(meta).not.toHaveProperty("eyes_open_wide");
  });

  it("shows the pictures without their backdrop, or the opaque ones where there are no others", () => {
    const { cutout: _, ...opaque } = avatarMeta();
    expect(readAvatarMeta(avatarMeta()).files).toEqual({ picture: "cutout.webp", mouth: "cutout-mouth.webp", eyes: "cutout-eyes.webp" });
    expect(readAvatarMeta(opaque).files).toEqual({ picture: "picture.webp", mouth: "mouth.webp", eyes: "eyes.webp" });
  });

  it.each([
    ["something else", { name: "app" }, /format/],
    ["a list", [], /no avatar/],
    ["a newer format", { ...avatarMeta(), version: 2 }, /version 2/],
    ["a cutout that is only half there", changed("cutout", { eyes: undefined }), /cutout.eyes/],
    ["a cutout that names nothing", { ...avatarMeta(), cutout: "cutout.webp" }, /cutout/],
    ["a picture without a size", { ...avatarMeta(), picture: { file: "picture.webp" } }, /picture.size/],
    ["a box outside the picture", changed("eyes", { box: [345, 310, 1025, 439] }), /eyes.box/],
    ["an empty box", { ...avatarMeta(), head: [100, 100, 100, 200] }, /head/],
    ["openings that go down again", changed("mouth", { open: [0, 0.6, 0.5] }), /mouth.open/],
    ["two openings of one size", changed("mouth", { open: [0, 0.5, 0.5] }), /mouth.open/],
    ["fewer openings than columns", changed("mouth", { open: [0, 1] }), /mouth.open/],
    ["no neutral lips", changed("mouth", { colour: [-1, 0.1, 1] }), /colour has no 0/],
    ["fields of another size", changed("flows", { size: [200, 198] }), /207 x 198/],
    ["a head that cannot nod", changed("flows", { names: ["yaw-", "yaw+", "pitch+", "roll+", "roll-", "brow"] }), /pitch-/],
    ["an edge that does not fade", { ...avatarMeta(), feather: 0 }, /feather/],
    ["an edge that says nothing", { ...avatarMeta(), feather: "16" }, /feather/],
  ])("refuses %s and says why", (_, meta, reason) => {
    expect(() => readAvatarMeta(meta)).toThrow(reason);
  });

  it.each(["../secret.webp", "a/b.webp", "..", "x\\y.webp", "a.webp?token=1", "https://example.org/x.webp", ""])("takes no file from outside the avatar's folder: %s", (name) => {
    expect(() => readAvatarMeta(changed("cutout", { picture: name }))).toThrow(/plain name/);
    expect(() => readAvatarMeta({ ...changed("mouth", { file: name }), cutout: undefined })).toThrow(/plain name/);
    expect(() => readAvatarMeta(changed("flows", { file: name }))).toThrow(/plain name/);
  });
});

describe("the example in docs/avatar.md", () => {
  const document = readFileSync(new URL("../../../../docs/avatar.md", import.meta.url), "utf8");
  const example = () => JSON.parse(/```json\r?\n([\s\S]*?)```/.exec(document)![1]!) as Record<string, Record<string, unknown>>;

  it("is an avatar that is taken, with and without the cutout that its table shows", () => {
    expect(readAvatarMeta(example()).files.mouth).toBe("mouth.webp");
    const cutout = JSON.parse(/`(\{ "picture": "cutout[^`]*)`/.exec(document)![1]!) as unknown;
    expect(readAvatarMeta({ ...example(), cutout }).files.mouth).toBe("cutout-mouth.webp");
  });

  it("holds what is needed and nothing else: without any one of its fields it is refused", () => {
    for (const [name, value] of Object.entries(example())) {
      const without = example();
      delete without[name];
      expect(() => readAvatarMeta(without), name).toThrow(/^avatar\.json: /);
      if (typeof value !== "object" || Array.isArray(value)) continue;
      for (const field of Object.keys(value)) {
        const lacking = example();
        delete lacking[name]![field];
        expect(() => readAvatarMeta(lacking), `${name}.${field}`).toThrow(/^avatar\.json: /);
      }
    }
  });
});

describe("a state on the avatar's scales", () => {
  it("lies between two of the pictures, and never outside them", () => {
    const open = [0, 0.1, 0.4, 1];
    expect(placeIn(0.1, open)).toBe(1);
    expect(placeIn(0.25, open)).toBeCloseTo(1.5);
    expect(placeIn(0.7, open)).toBeCloseTo(2.5);
    expect(placeIn(-1, open)).toBe(0);
    expect(placeIn(7, open)).toBe(3);
  });

  it("moves the head by the field of its direction only", () => {
    const state = { open: 0, colour: 0, closed: 0, yaw: 4, pitch: -2, roll: 0, brow: 1 };
    expect(Object.fromEntries(["yaw+", "yaw-", "pitch+", "pitch-", "roll+", "brow"].map((name) => [name, degreesOf(name, state)])))
      .toEqual({ "yaw+": 4, "yaw-": 0, "pitch+": 0, "pitch-": 2, "roll+": 0, brow: 0 });
  });
});

it("shows all of a picture that is square", () => {
  expect(bustView(readAvatarMeta(avatarMeta()))).toEqual({ left: 0, top: 0, width: 1024, height: 1024 });
});

it.each<[string, size: [number, number], head: Box, left: number, top: number]>([
  ["high", [1024, 1600], [246, 144, 773, 872], 0, 103],
  ["high, with the head at the upper edge", [1024, 1600], [246, 10, 773, 738], 0, 0],
  ["high, with the head at the lower edge", [1024, 1600], [246, 800, 773, 1528], 0, 576],
  ["wide", [1600, 1024], [646, 44, 1173, 772], 397.5, 0],
  ["wide, with the head at the right edge", [1600, 1024], [1060, 44, 1587, 772], 576, 0],
])("shows a square of a picture that is %s: the head and what is below it, and nothing from beyond the edge", (_, size, head, left, top) => {
  const view = bustView(readAvatarMeta({ ...avatarMeta(), picture: { size }, head }));
  expect(view).toMatchObject({ left, width: 1024, height: 1024 });
  expect(Math.round(view.top)).toBe(top);
});
