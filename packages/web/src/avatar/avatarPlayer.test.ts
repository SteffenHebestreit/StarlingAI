import { afterEach, describe, expect, it, vi } from "vitest";
import { avatarMeta } from "./avatar.fixture";
import type { AvatarFiles } from "./avatarFiles";
import { readAvatarMeta } from "./avatarFormat";
import { AvatarPlayer } from "./avatarPlayer";

// What it draws is compared with the format's own pictures in a browser; this is what goes wrong before.

/** A picture as a browser hands it out: closed, it has no size any more. */
const image = (width: number, height: number) => ({ width, height, close() { this.width = this.height = 0; } });
const SIZES = { picture: [1024, 1024], mouth: [3 * 350, 3 * 341], eyes: [3 * 336, 129] } as const;

/** Makes a player from pictures of these sizes, on a canvas that has `gl` for its context. */
async function create(gl: object, sizes: Partial<Record<keyof typeof SIZES, readonly [number, number]>> = {}) {
  const images = Object.entries({ ...SIZES, ...sizes }).map(([name, [width, height]]) => [name, image(width, height)] as const);
  vi.stubGlobal("createImageBitmap", async (name: string) => new Map<string, unknown>(images).get(name));
  const files = { meta: readAvatarMeta(avatarMeta()), picture: "picture", mouth: "mouth", eyes: "eyes", flows: new Float32Array(1) } as unknown as AvatarFiles;
  const outcome = await AvatarPlayer.create({ getContext: () => gl } as unknown as HTMLCanvasElement, files).catch((error: Error) => error.message);
  expect(images.map(([, { width }]) => width), "a picture was not given back").toEqual([0, 0, 0]);
  return outcome;
}

afterEach(() => vi.unstubAllGlobals());

describe("AvatarPlayer.create", () => {
  it("says which picture does not fit the description, and what size it has", async () => {
    expect(await create({}, { picture: [512, 512] })).toBe("cutout.webp has 512 x 512 pixels, not 1024 x 1024");
    expect(await create({}, { mouth: [700, 1023] })).toBe("cutout-mouth.webp has 700 x 1023 pixels, not 1050 x 1023");
  });

  it("says that a device is too small for it", async () => {
    expect(await create({ getParameter: () => 1_000, isContextLost: () => false })).toBe("This device takes textures of 1000 pixels, the avatar needs 1050");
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
