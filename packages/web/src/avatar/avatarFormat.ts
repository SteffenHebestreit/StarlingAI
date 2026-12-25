/**
 * An avatar made of pictures: what its folder holds, and how a state is read from it.
 *
 * The format is "picture-avatar", version 1 (docs/avatar.md). An avatar is one picture and what
 * moves in it: a grid of mouths (how far open × how round or wide), a row of eyes from open to closed,
 * and coarse fields that say how far away the colour of each place is read when the head turns, nods or
 * tilts, or the brows rise. A page draws it from these files alone; no model runs for it.
 *
 * Its three pictures can come a second time without their backdrop: `cutout` names them then, each of
 * the same size as the one it stands for and with transparency. An interface shows those where there
 * are some, on its own ground.
 *
 * Pure: avatar.json in, its checked form out.
 */

/** What the avatar shows at one moment. Degrees are the head's; the rest goes from 0 to 1, `colour` from -1 to 1. */
export interface AvatarState {
  /** How far the mouth is open. */
  open: number;
  /** Lips from round (-1) to wide (1). */
  colour: number;
  /** Eyelids: 1 is shut. */
  closed: number;
  /** The face to the viewer's right, down, and tilted to the viewer's right. */
  yaw: number;
  pitch: number;
  roll: number;
  /** Raised brows. */
  brow: number;
}

export const REST: Readonly<AvatarState> = { open: 0, colour: 0, closed: 0, yaw: 0, pitch: 0, roll: 0, brow: 0 };

/** Left, top, right and bottom in pixels of the picture; right and bottom are outside. */
export type Box = [left: number, top: number, right: number, bottom: number];

export interface AvatarMeta {
  picture: { size: [width: number, height: number] };
  /** The head from the hair to the collar. */
  head: Box;
  /** Pixels over which a mouth or an eye fades into the picture at its edge. */
  feather: number;
  mouth: { box: Box; columns: number; rows: number; open: number[]; colour: number[] };
  eyes: { box: Box; columns: number; closed: number[] };
  flows: { file: string; box: Box; step: number; size: [columns: number, rows: number]; names: string[] };
  /** The files of the pictures that are shown: those without their backdrop, or the opaque ones where there are no others. */
  files: { picture: string; mouth: string; eyes: string };
}

/** Every field a head moves by; an avatar may have more of them, which are left alone. */
const FIELDS = ["yaw+", "yaw-", "pitch+", "pitch-", "roll+", "roll-", "brow"] as const;

function must(holds: boolean, problem: string): asserts holds {
  if (!holds) throw new Error(`avatar.json: ${problem}`);
}

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

function part(meta: Fields, name: string): Fields {
  const found = meta[name];
  must(isObject(found), `"${name}" is missing`);
  return found;
}

/** A file beside avatar.json: a plain name, so that an avatar's folder names nothing outside itself. */
function fileName(value: unknown, of: string): string {
  must(typeof value === "string" && /^(?!\.\.?$)[^/\\?#]+$/.test(value), `the file of "${of}" has to be a plain name`);
  return value;
}

function wholeNumbers(value: unknown, count: number, name: string): number[] {
  must(Array.isArray(value) && value.length === count && value.every(Number.isInteger), `${name} needs ${count} whole numbers`);
  return value as number[];
}

function wholeNumber(value: unknown, name: string): number {
  must(Number.isInteger(value) && (value as number) > 0, `${name} needs a whole number above 0`);
  return value as number;
}

function ascending(value: unknown, count: number, name: string): number[] {
  must(
    Array.isArray(value) && value.length === count
      && value.every((entry, index) => Number.isFinite(entry) && (index === 0 || entry > (value[index - 1] as number))),
    `${name} needs ${count} ascending values`,
  );
  return value as number[];
}

/** What avatar.json says, or an error whose sentence tells what is wrong with it. */
export function readAvatarMeta(meta: unknown): AvatarMeta {
  must(isObject(meta), "this is no avatar");
  must(typeof meta["format"] === "string" && meta["format"].endsWith("picture-avatar"), `the format is ${JSON.stringify(meta["format"])}, not "picture-avatar"`);
  must(meta["version"] === 1, `version ${JSON.stringify(meta["version"])} of the format, this page reads version 1`);

  const picture = part(meta, "picture");
  const [width, height] = wholeNumbers(picture["size"], 2, "picture.size") as [number, number];
  const box = (value: unknown, name: string): Box => {
    const [left, top, right, bottom] = wholeNumbers(value, 4, name) as Box;
    must(0 <= left && left < right && right <= width && 0 <= top && top < bottom && bottom <= height, `${name} is empty or leaves the picture`);
    return [left, top, right, bottom];
  };

  const mouth = part(meta, "mouth");
  const columns = wholeNumber(mouth["columns"], "mouth.columns");
  const rows = wholeNumber(mouth["rows"], "mouth.rows");
  const colour = ascending(mouth["colour"], rows, "mouth.colour");
  must(colour.includes(0), "mouth.colour has no 0");

  const eyes = part(meta, "eyes");
  const lids = wholeNumber(eyes["columns"], "eyes.columns");

  const flows = part(meta, "flows");
  const fieldsBox = box(flows["box"], "flows.box");
  const step = wholeNumber(flows["step"], "flows.step");
  const size = wholeNumbers(flows["size"], 2, "flows.size") as [number, number];
  const samples = [Math.ceil((fieldsBox[2] - fieldsBox[0]) / step), Math.ceil((fieldsBox[3] - fieldsBox[1]) / step)];
  must(size[0] === samples[0] && size[1] === samples[1], `flows.size does not fit flows.box and flows.step, which make ${samples.join(" x ")} samples`);
  const names = flows["names"];
  must(
    Array.isArray(names) && names.every((name) => typeof name === "string") && new Set(names).size === names.length,
    "flows.names has to be a list of different names",
  );
  const lacking = FIELDS.filter((name) => !names.includes(name));
  must(lacking.length === 0, `flows.names lacks ${lacking.join(", ")}`);

  const feather = meta["feather"];
  must(typeof feather === "number" && feather > 0, "feather needs a number above 0");

  const cutout = meta["cutout"] === undefined ? null : part(meta, "cutout");
  const file = (name: string, opaque: Fields) => (cutout ? fileName(cutout[name], `cutout.${name}`) : fileName(opaque["file"], name));

  return {
    picture: { size: [width, height] },
    head: box(meta["head"], "head"),
    feather,
    mouth: { box: box(mouth["box"], "mouth.box"), columns, rows, open: ascending(mouth["open"], columns, "mouth.open"), colour },
    eyes: { box: box(eyes["box"], "eyes.box"), columns: lids, closed: ascending(eyes["closed"], lids, "eyes.closed") },
    flows: { file: fileName(flows["file"], "flows"), box: fieldsBox, step, size, names: names as string[] },
    files: { picture: file("picture", picture), mouth: file("mouth", mouth), eyes: file("eyes", eyes) },
  };
}

/** Where a value lies in an ascending list, as an index with a fraction. */
export function placeIn(value: number, list: readonly number[]): number {
  if (value <= list[0]!) return 0;
  const next = list.findIndex((entry) => entry > value);
  if (next < 0) return list.length - 1;
  return next - 1 + (value - list[next - 1]!) / (list[next]! - list[next - 1]!);
}

/** How much of a field that moves the head a state uses: "yaw+" takes the positive degrees, "yaw-" the negative ones, any other 0. */
export function degreesOf(name: string, state: AvatarState): number {
  const [, axis, sign] = /^(yaw|pitch|roll)([+-])$/.exec(name) ?? [];
  if (!axis) return 0;
  const degrees = state[axis as "yaw" | "pitch" | "roll"];
  return Math.max(0, sign === "+" ? degrees : -degrees);
}

/** The part of the picture that is drawn, in its pixels. */
export interface AvatarView {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** What a square that is only a part of the picture leaves free above the head, as a share of its side. */
const BUST_ABOVE = 0.04;

/** Head and shoulders as a square: all of a picture that is square, else as much as fits round the head and below it. */
export function bustView(meta: AvatarMeta): AvatarView {
  const [width, height] = meta.picture.size;
  const [left, top, right] = meta.head;
  const side = Math.min(width, height);
  const within = (at: number, room: number) => Math.max(0, Math.min(at, room - side));
  return { left: within((left + right - side) / 2, width), top: within(top - BUST_ABOVE * side, height), width: side, height: side };
}
