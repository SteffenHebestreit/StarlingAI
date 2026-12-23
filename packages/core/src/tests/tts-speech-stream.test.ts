import { describe, expect, it, vi } from "vitest";
import { bodyAsItArrives, mergeWavAudioChunks } from "../multimodal/tts-chunking.js";

/** A body whose parts are given by hand, and which knows whether its reader gave it up. */
function handBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const state = { cancelled: undefined as unknown };
  const body = new ReadableStream<Uint8Array>({
    start(given) { controller = given; },
    cancel(reason) { state.cancelled = reason ?? "no reason"; },
  });
  return { body, state, give: (text: string) => controller.enqueue(new TextEncoder().encode(text)), end: () => controller.close(), fail: (error: Error) => controller.error(error) };
}
const text = (part: ReadableStreamReadResult<Uint8Array>) => new TextDecoder().decode(part.value);

describe("a body handed on as it arrives", () => {
  it("brings each part when it is there, and ends with the original", async () => {
    const { body, give, end } = handBody();
    give("one");
    const reader = (await bodyAsItArrives(body, 1_000)).getReader();
    expect(text(await reader.read())).toBe("one");
    give("two");
    expect(text(await reader.read())).toBe("two");
    end();
    expect((await reader.read()).done).toBe(true);
  });

  it("breaks off when nothing comes for the time allowed, and gives the original up", async () => {
    vi.useFakeTimers();
    try {
      const { body, state, give } = handBody();
      const brokeOff = vi.fn();
      give("one");
      const reader = (await bodyAsItArrives(body, 2_000, brokeOff)).getReader();
      expect(text(await reader.read())).toBe("one");
      const next = reader.read();
      const broken = expect(next).rejects.toThrow("Speech synthesis stalled for 2 s");
      await vi.advanceTimersByTimeAsync(1_999);
      expect(state.cancelled).toBeUndefined();
      expect(brokeOff).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await broken;
      expect(state.cancelled).toBeDefined();
      expect(brokeOff).toHaveBeenCalledExactlyOnceWith(new Error("Speech synthesis stalled for 2 s"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts the time from part to part, not from the beginning", async () => {
    vi.useFakeTimers();
    try {
      const { body, give } = handBody();
      give("");
      const reader = (await bodyAsItArrives(body, 1_000)).getReader();
      await reader.read();
      for (const part of ["one", "two", "three"]) {
        const next = reader.read();
        await vi.advanceTimersByTimeAsync(900);
        give(part);
        expect(text(await next)).toBe(part);
      }
      expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes a failure on, and a reader that gives up, which is none", async () => {
    const brokeOff = vi.fn();
    const failing = handBody();
    failing.give("one");
    const reader = (await bodyAsItArrives(failing.body, 1_000, brokeOff)).getReader();
    await reader.read();
    failing.fail(new Error("The connection was lost"));
    await expect(reader.read()).rejects.toThrow("The connection was lost");
    expect(brokeOff).toHaveBeenCalledExactlyOnceWith(new Error("The connection was lost"));

    brokeOff.mockClear();
    const left = handBody();
    left.give("one");
    await (await bodyAsItArrives(left.body, 1_000, brokeOff)).cancel("nobody listens");
    expect(left.state.cancelled).toBe("nobody listens");
    expect(brokeOff).not.toHaveBeenCalled();
  });

  it("fails while the reply can still say so when not even its first part comes", async () => {
    vi.useFakeTimers();
    try {
      const failing = handBody();
      failing.fail(new Error("The connection was lost"));
      await expect(bodyAsItArrives(failing.body, 1_000)).rejects.toThrow("The connection was lost");

      const { body, state } = handBody();
      const stalled = expect(bodyAsItArrives(body, 1_000)).rejects.toThrow("Speech synthesis stalled for 1 s");
      await vi.advanceTimersByTimeAsync(1_000);
      await stalled;
      expect(state.cancelled).toBeDefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** A WAV of 16 bit at 24 kHz; `length` is what its header says, where that is not the truth. */
function wav(sound: number[], length = sound.length): Uint8Array {
  const bytes = new Uint8Array(44 + sound.length);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, length === sound.length ? 36 + length : length, true);
  bytes.set(new TextEncoder().encode("WAVEfmt "), 8);
  [16, 0x0001_0001, 24_000, 48_000, 0x0010_0002].forEach((value, index) => view.setUint32(16 + index * 4, value, true));
  bytes.set(new TextEncoder().encode("data"), 36);
  view.setUint32(40, length, true);
  bytes.set(sound, 44);
  return bytes;
}

describe("clips put together", () => {
  it("may have been written without knowing their length, as an engine that streams writes them", () => {
    const merged = mergeWavAudioChunks([wav([1, 0, 2, 0], 0xffff_ffff), wav([3, 0], 0x7fff_ffff)]);
    expect([...merged]).toEqual([...wav([1, 0, 2, 0, 3, 0])]);
  });

  it("are refused when one is shorter than it says", () => {
    expect(() => mergeWavAudioChunks([wav([1, 0]), wav([3, 0], 400)])).toThrow("truncated");
  });
});
