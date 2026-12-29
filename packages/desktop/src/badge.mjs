// @ts-check
/** The icon next to the clock with a dot in its corner: something is new. */

/** In the accent of the app, as the system wants its pixels: blue, green, red, opacity. */
const DOT = [0xff, 0xa9, 0x3a, 0xff];

/** @param {Buffer} pixels of a square picture, four bytes each @returns {Buffer} */
export function withDot(pixels) {
  const marked = Buffer.from(pixels);
  const side = Math.sqrt(pixels.length / 4);
  const radius = side * 0.24;
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) {
      const away = Math.hypot(x + 0.5 - (side - radius), y + 0.5 - radius);
      // A gap around it, so that it stands out from whatever is under it.
      if (away <= radius * 1.35) marked.set(away <= radius ? DOT : [0, 0, 0, 0], (y * side + x) * 4);
    }
  }
  return marked;
}
