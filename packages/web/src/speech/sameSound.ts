/**
 * Two microphones in one room hear the same, each with a delay of its own. Nobody tells how long that is, and on
 * a busy computer it can be a third of a second. The sound itself shows it: where one is like the other, it is
 * the same moment.
 */

export interface Sound {
  samples: Float32Array;
  /** Samples a second. */
  rate: number;
}

/** Enough for a voice, and quick to compare. */
const COARSE_HZ = 4_000;
/**
 * From here on it is the same sound. Of 24 sentences, each read to two microphones that clean up what they hear for
 * themselves, 0.3 s were alike by 0.5 and more at their place, and by 0.3 at most in the second before.
 */
const ALIKE = 0.5;

/** So many seconds into `long` the same is heard as in `short`; undefined when it is not in there, or too quiet to say. */
export function secondsInto(long: Sound, short: Sound): number | undefined {
  const there = coarse(long);
  const here = coarse(short);
  let best = ALIKE;
  let place: number | undefined;
  for (let at = 0; at + here.length <= there.length; at += 1) {
    const alike = likeness(here, there.subarray(at, at + here.length));
    if (alike > best) [best, place] = [alike, at / COARSE_HZ];
  }
  return place;
}

function coarse({ samples, rate }: Sound): Float32Array {
  const step = rate / COARSE_HZ;
  return Float32Array.from({ length: Math.floor(samples.length / step) }, (_, at) => {
    const part = samples.subarray(Math.floor(at * step), Math.floor((at + 1) * step));
    return part.reduce((sum, sample) => sum + sample, 0) / part.length;
  });
}

/** 1 for the same sound, however loud; 0 for two that have nothing to do with each other, and for silence. */
function likeness(one: Float32Array, other: Float32Array): number {
  let [a, b, aa, bb, ab] = [0, 0, 0, 0, 0];
  for (let at = 0; at < one.length; at += 1) {
    const [x, y] = [one[at]!, other[at]!];
    a += x;
    b += y;
    aa += x * x;
    bb += y * y;
    ab += x * y;
  }
  const { length } = one;
  const power = (aa - (a * a) / length) * (bb - (b * b) / length);
  return power > 1e-9 ? (ab - (a * b) / length) / Math.sqrt(power) : 0;
}
