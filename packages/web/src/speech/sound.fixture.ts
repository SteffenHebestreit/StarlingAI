/** Something like a voice, from `from` seconds on: tones that come and go, the same with every run. */
export function voice(seconds: number, rate: number, from = 0): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * rate) }, (_, index) => {
    const at = from + index / rate;
    const pitch = 120 + 30 * Math.sin(at * 3.1) + 15 * Math.sin(at * 11.7);
    return 0.2 * Math.sin(2 * Math.PI * pitch * at) * (1 + Math.sin(at * 17.3)) + 0.1 * Math.sin(2 * Math.PI * (430 + 210 * Math.sin(at * 5.3)) * at);
  });
}

/** Noise that is the same with every run, and another one with every seed. */
export function noise(seconds: number, rate: number, seed: number, level: number): Float32Array {
  let last = seed;
  return Float32Array.from({ length: Math.round(seconds * rate) }, () => {
    last = (last * 48_271) % 2_147_483_647;
    return (last / 2_147_483_647 - 0.5) * 2 * level;
  });
}
