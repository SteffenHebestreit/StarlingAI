// @ts-check
/** Where the figure stands on the desktop, and the window around it with room for its cards. */

/** @typedef {import("./computer.mjs").Area} Area @typedef {import("./computer.mjs").Point} Point @typedef {"left" | "right"} Side */

/** The window, and in it the figure with the edge beside it, as the page draws them (packages/web/src/companion/companion.css). */
const WINDOW = { width: 424, height: 800 };
const FIGURE = 208;
const EDGE = 12;
/** Less is no room for a card. */
const LEAST_HEIGHT = 480;

/** @param {number} value @param {number} least @param {number} most */
const clamp = (value, least, most) => Math.max(least, Math.min(most, value));

/**
 * The window for a figure whose lower left corner is at `figure`, in the corner beside the clock without one. Its
 * cards open towards the middle of the screen, so it can stand at either edge.
 * @param {Area} area what the desktop's own bars leave free @param {Point | undefined} figure @param {number} [zoom]
 * @returns {{ bounds: Area, side: Side }}
 */
export function standAt(area, figure, zoom = 1) {
  const [size, edge] = [Math.round(FIGURE * zoom), Math.round(EDGE * zoom)];
  const right = area.x + area.width;
  const bottom = area.y + area.height;
  const x = figure?.x ?? right;
  const foot = clamp((figure?.y ?? bottom) + edge, Math.min(bottom, area.y + Math.round(LEAST_HEIGHT * zoom)), bottom);
  const side = x + size / 2 < area.x + area.width / 2 ? "left" : "right";
  const width = Math.min(Math.round(WINDOW.width * zoom), area.width);
  const height = Math.min(Math.round(WINDOW.height * zoom), foot - area.y);
  return { bounds: { x: clamp(side === "left" ? x - edge : x + size + edge - width, area.x, right - width), y: foot - height, width, height }, side };
}

/** @param {Area} one @param {Area} other */
export const overlap = (one, other) => one.x < other.x + other.width && other.x < one.x + one.width && one.y < other.y + other.height && other.y < one.y + one.height;

/** Between two windows side by side. */
const GAP = 8;

/**
 * Where a window goes that would lie over `taken` in the middle of the screen: beside it, narrower if it has to be.
 * @param {Area} area @param {{ width: number, height: number, minWidth: number }} window @param {Area} taken
 * @returns {Area | undefined} undefined when the middle is free, or there is no room beside it
 */
export function beside(area, { width, height, minWidth }, taken) {
  const high = Math.min(height, area.height);
  const y = area.y + Math.round((area.height - high) / 2);
  if (!overlap({ x: area.x + Math.round((area.width - width) / 2), y, width, height: high }, taken)) return undefined;
  const left = taken.x - GAP - area.x;
  const right = area.x + area.width - (taken.x + taken.width + GAP);
  const room = Math.max(left, right);
  if (room < minWidth) return undefined;
  const wide = Math.min(width, room);
  const x = Math.round((room - wide) / 2);
  return { x: left >= right ? area.x + x : area.x + area.width - x - wide, y, width: wide, height: high };
}

/** The middle of the figure: the display it stands on is the one that has this. @param {Point} figure @param {number} [zoom] @returns {Point} */
export const middleOf = ({ x, y }, zoom = 1) => ({ x: Math.round(x + (FIGURE * zoom) / 2), y: Math.round(y - (FIGURE * zoom) / 2) });

/** The lower left corner of the figure in its window. @param {Area} bounds @param {Side} side @param {number} [zoom] @returns {Point} */
export function figureIn(bounds, side, zoom = 1) {
  const [size, edge] = [Math.round(FIGURE * zoom), Math.round(EDGE * zoom)];
  return { x: side === "left" ? bounds.x + edge : bounds.x + bounds.width - edge - size, y: bounds.y + bounds.height - edge };
}
