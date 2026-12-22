import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** A context whose clock the test moves; its clips are ten seconds long. */
class FakeContext {
  state = "running";
  currentTime = 0;
  destination = {};
  suspend = vi.fn();
  sources: FakeSource[] = [];
  decoding: Promise<void> = Promise.resolve();
  resume = vi.fn(async () => { this.state = "running"; });

  /** Seconds of silence before the clip's sound. */
  silence = 0;

  async decodeAudioData(): Promise<{ duration: number; sampleRate: number; getChannelData: () => Float32Array }> {
    await this.decoding;
    const samples = new Float32Array(10_000).map((_, index) => (index < this.silence * 1_000 ? 0.001 : 0.5));
    return { duration: 10, sampleRate: 1_000, getChannelData: () => samples };
  }

  tones: Array<{ frequency: { value: number }; start: ReturnType<typeof vi.fn> }> = [];
  createOscillator() {
    const oscillator = { type: "", frequency: { value: 0 }, connect: <T>(to: T) => to, start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(), onended: null };
    this.tones.push(oscillator);
    return oscillator;
  }
  createGain() {
    return { gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: <T>(to: T) => to, disconnect: vi.fn() };
  }

  createBufferSource(): FakeSource {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }
}

class FakeSource {
  buffer: unknown = null;
  onended: (() => void) | null = null;
  offset: number | undefined;
  stopped = false;
  connect = vi.fn();
  disconnect = vi.fn();
  start(_when: number, offset: number): void { this.offset = offset; }
  /** A source that is stopped tells its end a little later, as in a browser. */
  stop(): void {
    this.stopped = true;
    setImmediate(() => this.onended?.());
  }
}

const context = new FakeContext();
const audio = new Blob(["clip"]);

async function flush(): Promise<void> {
  for (let round = 0; round < 5; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

const made = vi.fn(function AudioContext() { return context; });
vi.stubGlobal("window", {
  AudioContext: made,
  setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => { clearTimeout(timer); },
});
const { EARCONS, audioContext, onsetOf, playEarcon, unlockAudio, webAudioSink: sink } = await import("./audioOutput");

describe("webAudioSink", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    context.sources = [];
    context.state = "running";
    context.currentTime = 100;
    context.decoding = Promise.resolve();
    context.silence = 0;
  });
  afterEach(() => {
    // Every clip is over, whatever its test did.
    vi.runAllTimers();
    vi.useRealTimers();
  });

  /** Starts a clip; `over` tells whether it has ended, `failure` what it was rejected with. */
  function start(signal: AbortSignal = new AbortController().signal): { over: () => boolean; failure: () => string | undefined } {
    let ended = false;
    let failure: string | undefined;
    void sink.play(audio, signal).then(() => { ended = true; }, (error: Error) => { failure = error.message; });
    return { over: () => ended, failure: () => failure };
  }

  it("holds a clip and goes on a moment before that place, on a context that keeps running", async () => {
    const clip = start();
    await flush();
    context.currentTime += 4;
    expect(sink.played()).toBeCloseTo(0.4);
    sink.pause();
    sink.pause();
    context.currentTime += 60;
    // Held: the clip is silent, and has not ended, however long it takes.
    vi.advanceTimersByTime(60_000);
    await flush();
    expect(context.sources.map((source) => source.stopped)).toEqual([true]);
    expect(clip.over()).toBe(false);
    expect(sink.played()).toBeCloseTo(0.4);
    sink.resume();
    sink.resume();
    expect(context.sources).toHaveLength(2);
    expect(context.sources[1]!.offset).toBeCloseTo(3.6);
    context.currentTime += 0.2;
    // Said again, not heard anew.
    expect(sink.played()).toBeCloseTo(0.4);
    context.currentTime += 1.2;
    expect(sink.played()).toBeCloseTo(0.5);
    expect(context.suspend).not.toHaveBeenCalled();
    context.sources[1]!.onended!();
    await flush();
    expect(clip.over()).toBe(true);
    expect(sink.played()).toBe(0);
  });

  it("leaves out the silence a clip begins with, but for a moment, and counts only what is heard", async () => {
    context.silence = 0.6;
    start();
    await flush();
    expect(context.sources[0]!.offset).toBeCloseTo(0.5);
    expect(sink.played()).toBe(0);
    context.currentTime += 4.75;
    expect(sink.played()).toBeCloseTo(0.5);
    vi.runAllTimers();
    await flush();

    context.sources = [];
    start();
    await flush();
    context.currentTime += 0.1;
    sink.pause();
    sink.resume();
    // Not back into the silence.
    expect(context.sources[1]!.offset).toBeCloseTo(0.5);
  });

  it("begins at the start when it is held in the first moment, or before the clip is decoded", async () => {
    start();
    await flush();
    context.currentTime += 0.1;
    sink.pause();
    sink.resume();
    expect(context.sources[1]!.offset).toBe(0);
    vi.runAllTimers();
    await flush();

    let decoded = () => undefined as void;
    context.decoding = new Promise<void>((resolve) => { decoded = resolve; });
    context.sources = [];
    start();
    await flush();
    sink.pause();
    decoded();
    await flush();
    expect(context.sources).toHaveLength(0);
    sink.resume();
    expect(context.sources.map((source) => source.offset)).toEqual([0]);
  });

  it("has heard nothing of a clip that was held before it was decoded, however late its sound begins", async () => {
    context.silence = 0.6;
    start();
    sink.pause();
    await flush();
    expect(sink.played()).toBe(0);
    sink.resume();
    expect(context.sources.map((source) => source.offset)).toEqual([0.5]);
  });

  it("ends at once when it is stopped, playing or held, and leaves nothing held for the next clip", async () => {
    for (const held of [false, true]) {
      context.sources = [];
      const abort = new AbortController();
      const clip = start(abort.signal);
      await flush();
      if (held) sink.pause();
      abort.abort();
      await flush();
      expect(clip.over()).toBe(true);
      expect(context.sources[0]!.stopped).toBe(true);
      sink.resume();
      expect(context.sources).toHaveLength(1);
      start();
      await flush();
      expect(context.sources).toHaveLength(2);
      vi.runAllTimers();
      await flush();
    }
  });

  it("never lets a clip be heard that is stopped while it is decoded", async () => {
    let decoded = () => undefined as void;
    context.decoding = new Promise<void>((resolve) => { decoded = resolve; });
    const abort = new AbortController();
    const clip = start(abort.signal);
    await flush();
    abort.abort();
    decoded();
    await flush();
    expect(context.sources).toHaveLength(0);
    expect(clip.over()).toBe(true);
  });

  it("holds and lets go the new clip, though the one before it ends only then", async () => {
    const abort = new AbortController();
    start(abort.signal);
    await flush();
    abort.abort();
    start();
    await flush();
    sink.pause();
    expect(context.sources.map((source) => source.stopped)).toEqual([true, true]);
    sink.resume();
    expect(context.sources).toHaveLength(3);
  });

  it("wakes a context that the browser has put to sleep while a clip was held", async () => {
    start();
    await flush();
    sink.pause();
    context.state = "suspended";
    sink.resume();
    expect(context.state).toBe("running");
    expect(context.sources).toHaveLength(2);
  });

  it("ends a clip whose end the browser does not tell, counted from where it went on", async () => {
    const clip = start();
    await flush();
    context.currentTime += 8;
    vi.advanceTimersByTime(8_000);
    sink.pause();
    vi.advanceTimersByTime(30_000);
    sink.resume();
    context.currentTime += 4.3;
    vi.advanceTimersByTime(4_300);
    await flush();
    expect(clip.over()).toBe(false);
    vi.advanceTimersByTime(200);
    await flush();
    expect(clip.over()).toBe(true);
    expect(sink.played()).toBe(0);
  });

  it("rejects a clip that stands still, and tells how far it came", async () => {
    const clip = start();
    await flush();
    context.currentTime += 1;
    vi.advanceTimersByTime(12_100);
    await flush();
    expect(clip.over()).toBe(false);
    expect(clip.failure()).toBe("The sound broke off");
    expect(sink.played()).toBeCloseTo(0.1);
    // It is over all the same: nothing starts it again.
    sink.pause();
    sink.resume();
    expect(context.sources).toHaveLength(1);
    start();
    expect(sink.played()).toBe(0);
    await flush();
  });

  it("does not wait for a context that the page may not start yet, longer than a moment or than a stop", async () => {
    context.state = "suspended";
    context.resume.mockImplementation(() => new Promise<void>(() => undefined));
    const abort = new AbortController();
    const stopped = start(abort.signal);
    await flush();
    expect(stopped.over()).toBe(false);
    abort.abort();
    await flush();
    expect(stopped.over()).toBe(true);
    const blocked = start();
    await flush();
    vi.advanceTimersByTime(400);
    await flush();
    expect(blocked.failure()).toBeUndefined();
    vi.advanceTimersByTime(200);
    await flush();
    expect(blocked.failure()).toBe("Audio is blocked until the page is clicked");
    // Once it may, a clip starts as soon as the context runs.
    context.resume.mockImplementation(async () => { context.state = "running"; });
    const allowed = start();
    await flush();
    expect(context.sources).toHaveLength(1);
    context.sources[0]!.onended!();
    await flush();
    expect(allowed.over()).toBe(true);
  });
});

describe("the page's context", () => {
  it("is one for everything, and woken by a click", () => {
    expect(audioContext()).toBe(audioContext());
    expect(made).toHaveBeenCalledTimes(1);
    context.state = "suspended";
    unlockAudio();
    expect(context.state).toBe("running");
  });

  it("plays a tone now or not at all: none waits for the click that lets the page make sound", async () => {
    context.tones = [];
    context.state = "running";
    playEarcon("done");
    expect(context.tones.map((tone) => tone.frequency.value)).toEqual(EARCONS.done.map((tone) => tone.frequency));
    context.tones = [];
    context.state = "suspended";
    playEarcon("done");
    await flush();
    expect(context.tones).toHaveLength(EARCONS.done.length);
    context.tones = [];
    context.state = "suspended";
    context.resume.mockImplementationOnce(async () => undefined);
    playEarcon("done");
    await flush();
    expect(context.tones).toEqual([]);
  });
});

describe("onsetOf", () => {
  /** A clip at 1 kHz: for each stretch how long it is in milliseconds and how loud. */
  const clip = (...stretches: Array<[ms: number, level: number]>) => Float32Array.from(stretches.flatMap(([ms, level]) => new Array<number>(ms).fill(level)));

  it("is a moment before the first sound, however soft the whole clip is", () => {
    for (const loud of [0.9, 0.05]) expect(onsetOf(clip([400, loud * 0.01], [500, -loud], [200, 0]), 1_000)).toBeCloseTo(0.3);
  });

  it("takes a soft beginning for sound", () => {
    expect(onsetOf(clip([400, 0], [100, 0.02], [500, 0.5]), 1_000)).toBeCloseTo(0.3);
  });

  it("is the start for a clip that begins at once, one of nothing but silence, and an empty one", () => {
    expect(onsetOf(clip([50, 0], [500, 0.5]), 1_000)).toBe(0);
    expect(onsetOf(clip([500, 0]), 1_000)).toBe(0);
    expect(onsetOf(new Float32Array(0), 1_000)).toBe(0);
  });
});
