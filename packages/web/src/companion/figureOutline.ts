/** The outline of this installation's avatar, or of the orb that stands in its place (companionModel.ts). */
import { loadAvatar } from "../avatar/avatarFiles";
import { bustView } from "../avatar/avatarFormat";
import { ballOutline, outlineOf } from "./companionModel";
import type { Outline } from "./useSolidAreas";

const SIDE = 40;
export const ORB_OUTLINE: Outline = { rows: ballOutline(SIDE), side: SIDE };

/** Read from its picture, which is there already when the avatar is. */
export async function avatarOutline(folder: string): Promise<Outline> {
  const files = await loadAvatar(folder);
  const context = new OffscreenCanvas(SIDE, SIDE).getContext("2d");
  if (!files || !context) return ORB_OUTLINE;
  const picture = await createImageBitmap(files.picture);
  const { left, top, width, height } = bustView(files.meta);
  context.drawImage(picture, left, top, width, height, 0, 0, SIDE, SIDE);
  picture.close();
  const { data } = context.getImageData(0, 0, SIDE, SIDE);
  return { rows: outlineOf(Array.from({ length: SIDE * SIDE }, (_, at) => data[at * 4 + 3]!), SIDE), side: SIDE };
}
