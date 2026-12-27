import { afterEach, describe, expect, it, vi } from "vitest";
import { avatarMeta } from "./avatar.fixture";
import type { AvatarFiles } from "./avatarFiles";
import { readAvatarMeta } from "./avatarFormat";
import { AvatarPlayer } from "./avatarPlayer";

// What it draws was compared by hand, in a browser, with the pictures that the format's own program makes; that comparison is not in
// this repository. This is what goes wrong before.

/** A picture as a browser hands it out: closed, it has no size any more. */
const image = (width: number, height: number) => ({ width, height, close() { this.width = this.height = 0; } });
const SIZES = { picture: [1024, 1024], mouth: [3 * 350, 3 * 341], eyes: [3 * 336, 129] } as const;

/** Asked for by the last create(). */
let contexts = 0;

/** Makes a player from pictures of these sizes, on a canvas that has `gl` for its context. */
async function create(gl: object | null, sizes: Partial<Record<keyof typeof SIZES, readonly [number, number]>> = {}) {
  contexts = 0;
  const images = Object.entries({ ...SIZES, ...sizes }).map(([name, [width, height]]) => [name, image(width, height)] as const);
  vi.stubGlobal("createImageBitmap", async (name: string) => new Map<string, unknown>(images).get(name));
  const files = { meta: readAvatarMeta(avatarMeta()), picture: "picture", mouth: "mouth", eyes: "eyes", flows: new Float32Array(1) } as unknown as AvatarFiles;
  const getContext = () => { contexts += 1; return gl; };
  const outcome = await AvatarPlayer.create({ getContext } as unknown as HTMLCanvasElement, files).catch((error: Error) => error.message);
  expect(images.map(([, { width }]) => width), "a picture was not given back").toEqual([0, 0, 0]);
  return outcome;
}

afterEach(() => vi.unstubAllGlobals());

describe("AvatarPlayer.create", () => {
  it("says which picture does not fit the description, and what size it has, before it takes one of the browser's few contexts", async () => {
    expect(await create({}, { picture: [512, 512] })).toBe("cutout.webp has 512 x 512 pixels, not 1024 x 1024");
    expect(await create({}, { mouth: [700, 1023] })).toBe("cutout-mouth.webp has 700 x 1023 pixels, not 1050 x 1023");
    expect(contexts).toBe(0);
  });

  it("says that a device is too small for it, and gives its context back", async () => {
    const loseContext = vi.fn();
    expect(await create({ getParameter: () => 1_000, isContextLost: () => false, getExtension: () => ({ loseContext }) }))
      .toBe("This device takes textures of 1000 pixels, the avatar needs 1050");
    expect(loseContext).toHaveBeenCalledTimes(1);
  });

  it("says that a browser draws none", async () => {
    expect(await create(null)).toBe("This browser offers no WebGL2");
  });

  it("makes none, and finds no fault with the avatar, where the graphics card has just taken the context back", async () => {
    let lost = false;
    const gl = {
      // The browser tells of it a task later.
      getParameter: () => { setTimeout(() => { lost = true; }); return null; },
      isContextLost: () => lost,
    };
    expect(await create(gl)).toBeNull();
  });
});
