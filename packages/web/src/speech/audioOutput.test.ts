import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayOptions } from "./speechPlayer";
import { Playout, SpeechStream } from "./speechStream";

/** What the page is to do in tasks of its own; the test runs them (FakeContext.tasks). */
const tasks = vi.hoisted((): Array<() => void> => []);
vi.mock("./nextTask", () => ({ nextTask: (run: () => void) => { tasks.push(run); } }));

/** Samples in a second, of the clips and of the context: a sample is a millisecond. */
const RATE = 1_000;

/** The sound of a clip between two of its places, in seconds: each sample says where in the clip it is, and is hardly heard before `silence`. */
function sound(from: number, to: number, silence = 0): Float32Array {
  return Float32Array.from({ length: Math.round((to - from) * RATE) }, (_, index) => {
    const place = Math.round(from * RATE) + index;
    return place < silence * RATE ? (place + 1) * 1e-7 : 0.4 + place * 1e-5;
  });
}

const placeOf = (sample: number) => (sample < 0.1 ? sample / 1e-7 - 1 : (sample - 0.4) / 1e-5) / RATE;

class FakeBuffer {
  readonly numberOfChannels = 1;
  private data: Float32Array;
  constructor(readonly length: number, readonly sampleRate: number) { this.data = new Float32Array(length); }
  copyToChannel(samples: Float32Array): void { this.data = samples.slice(0, this.length); }
  getChannelData(): Float32Array { return this.data; }
}

class FakeSource {
  buffer: FakeBuffer | null = null;
  onended: (() => void) | null = null;
  begin = Infinity;
  end = Infinity;
  over = false;
  connect = vi.fn();
  disconnect = vi.fn();
  constructor(private readonly context: FakeContext) {}
  start(when: number): void { this.context.started.push(() => this.heardFrom(when)); }
  /** As a browser does: in the first frame that is not before `when`, and at once when that has gone by. */
  private heardFrom(when: number): void {
    this.begin = Math.max(Math.ceil(when * RATE), Math.round(this.context.currentTime * RATE));
    this.end = this.begin + this.buffer!.length;
  }
  /** A source that is stopped tells its end a little later, as in a browser. */
  stop(): void {
    this.end = Math.min(this.end, Math.round(this.context.currentTime * RATE));
    this.over = true;
    setImmediate(() => this.onended?.());
  }
}

/** A context whose clock the test moves, and which knows what came out of its loudspeaker. */
class FakeContext {
  state = "running";
  currentTime = 0;
  sampleRate = RATE;
  baseLatency = 0;
  outputLatency: number | undefined;
  destination = {};
  suspend = vi.fn();
  sources: FakeSource[] = [];
  /** What the loudspeaker is told at the end of the task. */
  started: Array<() => void> = [];
  /** How long the task has taken: as in Firefox, the clock stands still until it ends. */
  taken = 0;
  /** Whether sources say that they have ended. */
  tellsEnds = true;
  decoding: Promise<void> = Promise.resolve();
  resume = vi.fn(async () => { this.state = "running"; });

  /** Of the clip that is decoded: ten seconds, of which the first are silent. */
  silence = 0;
  async decodeAudioData(): Promise<FakeBuffer> {
    await this.decoding;
    const buffer = new FakeBuffer(10 * RATE, RATE);
    buffer.copyToChannel(sound(0, 10, this.silence));
    return buffer;
  }
  createBuffer(_channels: number, length: number, rate: number): FakeBuffer {
    if (length === 0) throw new Error("A browser makes no empty buffer");
    return new FakeBuffer(length, rate);
  }
  createBufferSource(): FakeSource {
    const source = new FakeSource(this);
    this.sources.push(source);
    return source;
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

  /** Runs what the page is to do in tasks of its own. */
  tasks(): void {
    for (let task = tasks.shift(); task; task = tasks.shift()) {
      task();
      this.currentTime = Math.round((this.currentTime + this.taken) * 100) / 100;
      this.taken = 0;
      for (const tell of this.started.splice(0)) tell();
    }
  }

  /** Lets time pass, in steps of the hundredth of a second: for the page, and for the context unless its clock stands still. */
  pass(seconds: number, clock = true): void {
    this.tasks();
    for (let step = 0; step < Math.round(seconds * 100); step += 1) {
      if (clock) this.currentTime = Math.round((this.currentTime + 0.01) * 100) / 100;
      vi.advanceTimersByTime(10);
      for (const source of [...this.sources]) {
        if (source.over || source.end > this.currentTime * RATE) continue;
        source.over = true;
        if (this.tellsEnds) source.onended?.();
      }
      this.tasks();
    }
  }

  /** What was heard until now: each stretch of a clip that came without a gap, from one of its places to another. */
  get heard(): Array<[from: number, to: number]> {
    const frames = new Map<number, number>();
    for (const { begin, end, buffer } of this.sources) {
      for (let frame = begin; frame < Math.min(end, this.currentTime * RATE); frame += 1) {
        if (frames.has(frame)) throw new Error(`Two parts are heard at once, at ${frame}`);
        frames.set(frame, placeOf(buffer!.getChannelData()[frame - begin]!));
      }
    }
    const stretches: Array<[number, number]> = [];
    let last = -Infinity;
    for (const [frame, place] of [...frames].sort(([one], [other]) => one - other)) {
      const stretch = stretches.at(-1);
      if (stretch && frame === last + 1 && Math.abs(place - stretch[1]) < 0.0005) stretch[1] = place + 1 / RATE;
      else stretches.push([place, place + 1 / RATE]);
      last = frame;
    }
    return stretches.map(([from, to]) => [Math.round(from * 100) / 100, Math.round(to * 100) / 100]);
  }
}

const context = new FakeContext();
const audio = new Blob(["clip"]);
/** What passes until a clip is heard. */
const AHEAD = 0.02;

async function flush(): Promise<void> {
  for (let round = 0; round < 5; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Contexts the page has made, from the first test on. */
let made = 0;
vi.stubGlobal("window", {
  AudioContext: function AudioContext() { made += 1; return context; },
  setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => { clearTimeout(timer); },
});
const { EARCONS, audioContext, heardNow, playEarcon, unlockAudio, webAudioSink: sink } = await import("./audioOutput");

/** When a test begins, on a clock that never goes back: what was heard last would be heard once more. */
let begin = 0;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  tasks.length = 0;
  begin = Math.ceil(context.currentTime) + 100;
  Object.assign(context, { sources: [], state: "running", currentTime: begin, decoding: Promise.resolve(), silence: 0, tellsEnds: true, baseLatency: 0, outputLatency: undefined });
});
let playing: AbortController[] = [];
afterEach(async () => {
  // Every clip is over, whatever its test did.
  for (const clip of playing) clip.abort();
  playing = [];
  await flush();
  vi.useRealTimers();
});

/** Starts a clip; `over` tells whether it has ended, `failure` what it was rejected with. */
async function start(clip: Blob | SpeechStream = audio, options?: PlayOptions) {
  const abort = new AbortController();
  playing.push(abort);
  const state: { over: boolean; failure?: string; stop: () => void } = { over: false, stop: () => abort.abort() };
  void sink.play(clip, abort.signal, options).then(() => { state.over = true; }, (error: Error) => { state.failure = error.message; });
  await flush();
  context.tasks();
  return state;
}

describe("webAudioSink", () => {
  it("plays a clip from its beginning to its end, and is over then", async () => {
    const clip = await start();
    context.pass(5 + AHEAD);
    expect(sink.played()).toBeCloseTo(0.5, 3);
    context.pass(4.99);
    await flush();
    expect(clip.over).toBe(false);
    context.pass(0.01);
    await flush();
    expect(clip.over).toBe(true);
    expect(context.heard).toEqual([[0, 10]]);
    expect(context.sources.every((source) => source.disconnect.mock.calls.length > 0)).toBe(true);
  });

  it("holds a clip and goes on a moment before that place, on a context that keeps running", async () => {
    const clip = await start();
    context.pass(4 + AHEAD);
    expect(sink.played()).toBeCloseTo(0.4, 3);
    sink.pause();
    sink.pause();
    // Held: the clip is silent, and has not ended, however long it takes.
    context.pass(60);
    await flush();
    expect(context.heard).toEqual([[0, 4]]);
    expect(clip.over).toBe(false);
    expect(sink.played()).toBeCloseTo(0.4, 3);
    sink.resume();
    sink.resume();
    context.pass(0.2);
    // Said again, not heard anew.
    expect(sink.played()).toBeCloseTo(0.4, 3);
    context.pass(1.2 + AHEAD);
    expect(sink.played()).toBeCloseTo(0.5, 3);
    context.pass(5.01);
    await flush();
    expect(context.heard).toEqual([[0, 4], [3.6, 10]]);
    expect(clip.over).toBe(true);
    expect(sink.played()).toBe(0);
    expect(context.suspend).not.toHaveBeenCalled();
  });

  it("leaves out the silence a clip begins with, but for a moment, and counts only what is heard", async () => {
    context.silence = 0.6;
    await start();
    expect(sink.played()).toBe(0);
    context.pass(0.1 + AHEAD);
    sink.pause();
    sink.resume();
    context.pass(4.75 + AHEAD);
    expect(sink.played()).toBeCloseTo(0.5, 3);
    // Not back into the silence.
    expect(context.heard).toEqual([[0.5, 0.6], [0.5, 5.25]]);
  });

  it("begins at the start when it is held in the first moment, or before the clip is decoded", async () => {
    const first = await start();
    context.pass(0.1 + AHEAD);
    sink.pause();
    sink.resume();
    context.pass(1 + AHEAD);
    expect(context.heard).toEqual([[0, 0.1], [0, 1]]);
    first.stop();
    await flush();

    let decoded = () => undefined as void;
    context.decoding = new Promise<void>((resolve) => { decoded = resolve; });
    context.sources = [];
    context.silence = 0.6;
    await start();
    sink.pause();
    decoded();
    await flush();
    context.pass(1);
    expect(context.sources).toHaveLength(0);
    // Nothing of it has been heard, however late its sound begins.
    expect(sink.played()).toBe(0);
    sink.resume();
    context.pass(1 + AHEAD);
    expect(context.heard).toEqual([[0.5, 1.5]]);
  });

  it("ends at once when it is stopped, playing or held, and leaves nothing held for the next clip", async () => {
    for (const held of [false, true]) {
      context.sources = [];
      const clip = await start();
      context.pass(1 + AHEAD);
      if (held) sink.pause();
      clip.stop();
      await flush();
      expect(clip.over).toBe(true);
      sink.resume();
      context.pass(1);
      expect(context.heard).toEqual([[0, 1]]);
      const next = await start();
      context.pass(1 + AHEAD);
      expect(context.heard).toEqual([[0, 1], [0, 1]]);
      next.stop();
      await flush();
    }
  });

  it("never lets a clip be heard that is stopped while it is decoded", async () => {
    let decoded = () => undefined as void;
    context.decoding = new Promise<void>((resolve) => { decoded = resolve; });
    const clip = await start();
    clip.stop();
    decoded();
    await flush();
    context.pass(1);
    expect(context.sources).toHaveLength(0);
    expect(clip.over).toBe(true);
  });

  it("holds and lets go the new clip, though the one before it ends only then", async () => {
    const clip = await start();
    context.pass(1 + AHEAD);
    clip.stop();
    await start();
    context.pass(1 + AHEAD);
    sink.pause();
    context.pass(1);
    sink.resume();
    context.pass(1 + AHEAD);
    expect(context.heard).toEqual([[0, 1], [0, 1], [0.6, 1.6]]);
  });

  it("wakes a context that the browser has put to sleep while a clip was held", async () => {
    await start();
    sink.pause();
    context.state = "suspended";
    sink.resume();
    expect(context.state).toBe("running");
    context.pass(1 + AHEAD);
    expect(context.heard).toEqual([[0, 1]]);
  });

  it("goes on and ends though the browser tells no end, a moment after what it was given", async () => {
    context.tellsEnds = false;
    const clip = await start(SpeechStream.of(sound(0, 5), RATE));
    context.pass(4 + AHEAD);
    sink.pause();
    context.pass(30);
    sink.resume();
    context.pass(1.4 + AHEAD + 1.9);
    await flush();
    expect(clip.over).toBe(false);
    context.pass(0.2);
    await flush();
    expect(clip.over).toBe(true);
    expect(context.heard).toEqual([[0, 4], [3.6, 5]]);
    expect(sink.played()).toBe(0);
  });

  it("rejects a clip that stands still, and tells how far it came", async () => {
    const clip = await start();
    context.pass(1 + AHEAD);
    context.pass(6, false);
    await flush();
    expect(clip.failure).toBeUndefined();
    context.pass(2, false);
    await flush();
    expect(clip.failure).toBe("The sound broke off");
    expect(sink.played()).toBeCloseTo(0.1, 3);
    // It is over all the same: nothing starts it again.
    sink.pause();
    sink.resume();
    context.pass(1);
    expect(context.heard).toEqual([[0, 1]]);
    await start();
    expect(sink.played()).toBe(0);
  });

  it("takes a clip for heard whose clock stood still in its last moment", async () => {
    const clip = await start();
    context.pass(9.7 + AHEAD);
    context.pass(3, false);
    await flush();
    expect(clip).toMatchObject({ over: true });
    expect(clip.failure).toBeUndefined();
  });

  it("does not wait for a context that the page may not start yet, longer than a moment or than a stop", async () => {
    context.state = "suspended";
    context.resume.mockImplementation(() => new Promise<void>(() => undefined));
    const stopped = await start();
    expect(stopped.over).toBe(false);
    stopped.stop();
    await flush();
    expect(stopped.over).toBe(true);
    const blocked = await start();
    vi.advanceTimersByTime(400);
    await flush();
    expect(blocked.failure).toBeUndefined();
    vi.advanceTimersByTime(200);
    await flush();
    expect(blocked.failure).toBe("Audio is blocked until the page is clicked");
    // Once it may, a clip starts as soon as the context runs.
    context.resume.mockImplementation(async () => { context.state = "running"; });
    await start();
    context.pass(1 + AHEAD);
    expect(context.heard).toEqual([[0, 1]]);
  });

  it("hands a long clip over in short parts, ahead of what is heard: converting all of it would hold the page up", async () => {
    const convert = vi.spyOn(SpeechStream.prototype, "read");
    const clip = await start(SpeechStream.of(sound(0, 30), RATE));
    expect(Math.max(...context.sources.map((source) => source.buffer!.length))).toBe(2 * RATE);
    expect(convert.mock.calls.reduce((sum, [from, to]) => sum + to - from, 0)).toBe(6 * RATE);
    convert.mockRestore();
    context.pass(30 + AHEAD);
    await flush();
    expect(context.heard).toEqual([[0, 30]]);
    expect(clip.over).toBe(true);
  });

  it("hands every part over in a task of its own, however long making it takes, so that none begins late and is heard over", async () => {
    const convert = Playout.prototype.read;
    const slow = vi.spyOn(Playout.prototype, "read").mockImplementation(function read(this: Playout, from, to) {
      // The page's clock goes on, the context's does not.
      vi.advanceTimersByTime(50);
      context.taken += 0.05;
      return convert.call(this, from, to);
    });
    await start(SpeechStream.of(sound(0, 30), RATE));
    context.pass(31);
    slow.mockRestore();
    expect(context.sources[0]!.begin).toBe(begin * RATE + 70);
    expect(context.heard).toEqual([[0, 30]]);
  });
});

describe("a clip that is still being made", () => {
  /** A stream with its first `seconds` there. */
  function begun(seconds: number, silence = 0): SpeechStream {
    const stream = new SpeechStream(RATE);
    stream.push(sound(0, seconds, silence));
    return stream;
  }

  it("is heard while the rest of it arrives, as one sound", async () => {
    const stream = begun(0.9, 0.5);
    const clip = await start(stream);
    let there = 0.9;
    for (const [passes, arrives] of [[0.1, 0.03], [0.02, 0.5], [0.45, 0.47], [0.4, 0.8], [0.001, 0.1]] as const) {
      context.pass(passes);
      stream.push(sound(there, there + arrives));
      there += arrives;
    }
    context.pass(1);
    stream.finish();
    await flush();
    expect(clip.over).toBe(false);
    context.pass(3);
    await flush();
    expect(context.heard).toEqual([[0.4, 2.8]]);
    expect(clip.over).toBe(true);
  });

  it("goes on after it ran out when there is enough of it again, twice as much the next time, and tells the silence", async () => {
    const onSilence = vi.fn();
    const stream = begun(1);
    const clip = await start(stream, { onSilence });
    context.pass(1.5 + AHEAD);
    stream.push(sound(1, 1.4));
    context.pass(0.2);
    expect(context.heard).toEqual([[0, 1]]);
    expect(onSilence).not.toHaveBeenCalled();
    stream.push(sound(1.4, 1.5));
    context.tasks();
    expect(onSilence.mock.calls).toEqual([[700]]);
    context.pass(1);
    expect(context.heard).toEqual([[0, 1], [1, 1.5]]);
    stream.push(sound(1.5, 2.4));
    context.pass(0.5);
    expect(context.heard).toHaveLength(2);
    stream.push(sound(2.4, 2.5));
    context.pass(0.5 + AHEAD);
    expect(context.heard).toEqual([[0, 1], [1, 1.5], [1.5, 2]]);
    // Of the last of it there is no more to wait for.
    context.pass(1);
    stream.push(sound(2.5, 2.6));
    stream.finish();
    context.pass(0.2);
    await flush();
    expect(context.heard).toEqual([[0, 1], [1, 1.5], [1.5, 2.5], [2.5, 2.6]]);
    expect(onSilence).toHaveBeenCalledTimes(3);
    expect(clip.over).toBe(true);
  });

  it("asks for no more than two seconds after it ran out, however often it did", async () => {
    const stream = begun(0.1);
    await start(stream);
    let there = 0.1;
    for (const needed of [0.5, 1, 2, 2]) {
      context.pass(needed + 1);
      const runs = context.heard.length;
      stream.push(sound(there, there + needed - 0.01));
      context.pass(0.1);
      expect(context.heard).toHaveLength(runs);
      stream.push(sound(there + needed - 0.01, there + needed));
      context.pass(0.1);
      expect(context.heard).toHaveLength(runs + 1);
      there += needed;
    }
  });

  it("never lets two parts be heard at once when one arrives in the last moment", async () => {
    for (const early of [0.03, 0.02, 0.01, 0]) {
      context.sources = [];
      const stream = begun(1);
      const clip = await start(stream);
      context.pass(1 + AHEAD - early);
      stream.push(sound(1, 2));
      stream.finish();
      context.pass(1.1);
      await flush();
      expect(context.heard).toEqual(early >= 0.02 ? [[0, 2]] : [[0, 1], [1, 2]]);
      expect(clip.over).toBe(true);
    }
  });

  it("is started so far ahead that a context which plays in large blocks is not late", async () => {
    context.baseLatency = 0.05;
    await start();
    expect(context.sources[0]!.begin).toBe(begin * RATE + 70);
  });

  it("is given up when no more of it comes, and tells how far it came of what was expected, and the silence", async () => {
    const onSilence = vi.fn();
    const stream = begun(1);
    const clip = await start(stream, { expectedSeconds: 4, onSilence });
    context.pass(0.5 + AHEAD);
    expect(sink.played()).toBeCloseTo(0.125, 3);
    context.pass(0.5 + 7.9);
    await flush();
    expect(clip.failure).toBeUndefined();
    expect(onSilence).not.toHaveBeenCalled();
    context.pass(0.2);
    await flush();
    expect(clip.failure).toBe("The sound broke off");
    expect(onSilence.mock.calls).toEqual([[8_000]]);
    expect(sink.played()).toBeCloseTo(0.25, 3);
    // Nothing plays it any more.
    stream.push(sound(1, 3));
    context.pass(1);
    expect(context.heard).toEqual([[0, 1]]);
  });

  it("is given up all the same when a little of it comes now and then, which would be a voice in shreds", async () => {
    const stream = begun(1);
    const clip = await start(stream);
    context.pass(1 + AHEAD);
    for (let second = 0; second < 7; second += 1) {
      context.pass(1);
      stream.push(sound(1 + second * 0.05, 1.05 + second * 0.05));
    }
    await flush();
    expect(clip.failure).toBeUndefined();
    context.pass(1.1);
    await flush();
    expect(clip.failure).toBe("The sound broke off");
    expect(context.heard).toEqual([[0, 1]]);
  });

  it("goes on though the browser did not tell that it ran out, and counts no more as heard than there was", async () => {
    context.tellsEnds = false;
    const stream = begun(1);
    const clip = await start(stream, { expectedSeconds: 4 });
    context.pass(1 + 1.9);
    expect(sink.played()).toBeCloseTo(0.25, 3);
    stream.push(sound(1, 2));
    context.pass(0.2);
    context.pass(1);
    expect(context.heard).toEqual([[0, 1], [1, 2]]);
    expect(clip.failure).toBeUndefined();
  });

  it("is not taken for heard when the clock stands still, though as much was heard as was expected of it", async () => {
    const stream = begun(2);
    const clip = await start(stream, { expectedSeconds: 1 });
    context.pass(1.98 + AHEAD);
    context.pass(3, false);
    await flush();
    expect(clip.failure).toBe("The sound broke off");
  });

  it("is not given up when enough of it came just in time, though the page was too busy to hand it over", async () => {
    const stream = begun(1);
    const clip = await start(stream);
    context.pass(1 + AHEAD + 7.99);
    stream.push(sound(1, 3));
    // What is due by now is run before the task that hands the sound over.
    vi.advanceTimersByTime(20);
    context.pass(1);
    await flush();
    expect(clip.failure).toBeUndefined();
    expect(context.heard).toEqual([[0, 1], [1, 1.98]]);
  });

  it("leaves nobody waiting for more of a clip that is over", async () => {
    const stream = begun(1);
    const forget = vi.fn();
    vi.spyOn(stream, "onMore").mockReturnValue(forget);
    const clip = await start(stream);
    expect(forget).not.toHaveBeenCalled();
    clip.stop();
    await flush();
    expect(forget).toHaveBeenCalledTimes(1);
  });

  it("counts by its own length as soon as that is known, or longer than expected", async () => {
    const stream = begun(2);
    await start(stream, { expectedSeconds: 1 });
    context.pass(1 + AHEAD);
    expect(sink.played()).toBeCloseTo(0.5, 3);
    stream.push(sound(2, 4));
    expect(sink.played()).toBeCloseTo(0.25, 3);
    const other = begun(2);
    await start(other, { expectedSeconds: 10 });
    context.pass(1 + AHEAD);
    expect(sink.played()).toBeCloseTo(0.1, 3);
    other.finish();
    expect(sink.played()).toBeCloseTo(0.5, 3);
  });

  it("is heard as far as it is there when it breaks off, and says why", async () => {
    const stream = begun(2);
    const clip = await start(stream, { expectedSeconds: 4 });
    context.pass(0.5);
    stream.breakOff(new Error("The voice failed"));
    context.pass(1.5);
    await flush();
    expect(clip.failure).toBeUndefined();
    context.pass(AHEAD);
    await flush();
    expect(clip.failure).toBe("The voice failed");
    expect(context.heard).toEqual([[0, 2]]);
    expect(sink.played()).toBeCloseTo(0.5, 3);
  });

  it("can be held at any time: what arrives meanwhile is not heard, and that silence was asked for", async () => {
    const onSilence = vi.fn();
    const stream = begun(1);
    const clip = await start(stream, { onSilence });
    context.pass(1.2);
    // Run out, and held then: nothing gives it up either.
    sink.pause();
    context.pass(20);
    stream.push(sound(1, 3));
    context.pass(1);
    expect(context.heard).toEqual([[0, 1]]);
    sink.resume();
    context.pass(0.4 + AHEAD);
    sink.pause();
    stream.finish();
    context.pass(5);
    sink.resume();
    context.pass(3);
    await flush();
    expect(context.heard).toEqual([[0, 1], [0.6, 1], [0.6, 3]]);
    expect(onSilence).not.toHaveBeenCalled();
    expect(clip.over).toBe(true);
  });

  it("gives nothing more once it is held, though that was about to be handed over", async () => {
    const stream = begun(1);
    await start(stream);
    context.pass(0.5 + AHEAD);
    stream.push(sound(1, 2));
    sink.pause();
    context.pass(5);
    expect(context.heard).toEqual([[0, 0.5]]);
    expect(context.sources).toHaveLength(1);
  });

  it("tells each silence once, also when its clock stands still later on", async () => {
    const onSilence = vi.fn();
    const stream = begun(1);
    const clip = await start(stream, { onSilence });
    context.pass(1.5 + AHEAD);
    stream.push(sound(1, 5));
    context.pass(1);
    expect(onSilence.mock.calls).toEqual([[500]]);
    context.pass(9, false);
    await flush();
    expect(clip.failure).toBe("The sound broke off");
    expect(onSilence).toHaveBeenCalledTimes(1);
  });

  it("is stopped like any other, also while it has run out", async () => {
    const stream = begun(1);
    const clip = await start(stream);
    context.pass(1.5);
    clip.stop();
    await flush();
    expect(clip.over).toBe(true);
    stream.push(sound(1, 3));
    context.pass(20);
    expect(context.heard).toEqual([[0, 1]]);
  });
});

describe("heardNow", () => {
  const second = () => (heardNow() ? Math.round(heardNow()!.second * 100) / 100 : null);

  it("tells which second of which voice is heard, and nothing while none is", async () => {
    expect(heardNow()).toBeNull();
    const voice = SpeechStream.of(sound(0, 5), RATE);
    await start(voice);
    // Handed over, and not heard yet.
    expect(heardNow()).toBeNull();
    context.pass(AHEAD);
    expect(second()).toBe(0);
    context.pass(1.5);
    expect(second()).toBe(1.5);
    expect(heardNow()!.stream).toBe(voice);
    sink.pause();
    expect(heardNow()).toBeNull();
    context.pass(3);
    sink.resume();
    context.pass(0.5 + AHEAD);
    // It goes on a moment before the place it was held at.
    expect(second()).toBe(1.6);
    context.pass(3.5);
    expect(heardNow()).toBeNull();
    await flush();
    expect(heardNow()).toBeNull();
  });

  it("tells with it what the voice says, when it was told", async () => {
    const said = { text: "Guten Morgen.", language: "de" };
    await start(SpeechStream.of(sound(0, 1), RATE), { said });
    context.pass(0.5 + AHEAD);
    expect(heardNow()).toMatchObject(said);
    // Late loudspeakers still have the end of it to come.
    context.outputLatency = 0.3;
    sink.pause();
    expect(heardNow()).toMatchObject(said);
    context.outputLatency = 0;
    sink.resume();
    context.pass(0.1 + AHEAD);
    expect(heardNow()).toMatchObject(said);
  });

  it("is silent once the last sound is out, before the browser has told so", async () => {
    context.tellsEnds = false;
    await start(SpeechStream.of(sound(0, 1), RATE));
    context.pass(0.9 + AHEAD);
    expect(second()).toBe(0.9);
    context.pass(0.2);
    expect(heardNow()).toBeNull();
  });

  it("counts from the clip's own beginning, whose silence is left out", async () => {
    context.silence = 0.6;
    await start();
    context.pass(0.25 + AHEAD);
    expect(second()).toBe(0.75);
  });

  it.each([["loudspeakers that say how late they are", { outputLatency: 0.2 }], ["a browser that knows only its own delay", { baseLatency: 0.2 }]])(
    "tells what has left the loudspeakers, with %s", async (_, latency) => {
      Object.assign(context, latency);
      await start();
      const begun = AHEAD + context.baseLatency;
      context.pass(begun + 0.1);
      expect(heardNow()).toBeNull();
      context.pass(1.1);
      expect(second()).toBe(1);
    });

  it("goes on over late loudspeakers until the last sound has left them", async () => {
    context.outputLatency = 0.25;
    await start(SpeechStream.of(sound(0, 1), RATE));
    context.pass(1 + AHEAD);
    await flush();
    expect(second()).toBe(0.75);
    context.pass(0.2);
    expect(second()).toBe(0.95);
    context.pass(0.1);
    expect(heardNow()).toBeNull();
  });

  it("does so when the voice is held, and tells nothing of what was never played", async () => {
    context.outputLatency = 0.25;
    await start(SpeechStream.of(sound(0, 5), RATE));
    context.pass(2 + AHEAD);
    sink.pause();
    context.pass(0.2);
    expect(second()).toBe(1.95);
    context.pass(0.1);
    expect(heardNow()).toBeNull();
    sink.resume();
    context.pass(0.25 + AHEAD);
    expect(second()).toBe(1.6);
  });

  it("is silent while the context stands still, as during a call on a phone, and goes on with it", async () => {
    await start(SpeechStream.of(sound(0, 5), RATE));
    context.pass(1 + AHEAD);
    context.state = "interrupted";
    expect(heardNow()).toBeNull();
    context.state = "running";
    expect(second()).toBe(1);
  });

  it("is silent soon after the clock of a context that says it runs has stopped, as when its loudspeakers are gone, also when the voice is given up", async () => {
    context.outputLatency = 0.2;
    const clip = await start(SpeechStream.of(sound(0, 5), RATE));
    context.pass(1.2 + AHEAD);
    expect(second()).toBe(1);
    context.pass(0.2, false);
    expect(second()).toBe(1);
    context.pass(0.2, false);
    expect(heardNow()).toBeNull();
    context.pass(15, false);
    await flush();
    expect(clip.failure).toBe("The sound broke off");
    expect(heardNow()).toBeNull();
  });

  it("is silent while a voice has run out and the rest of it is still being made", async () => {
    const voice = new SpeechStream(RATE);
    voice.push(sound(0, 1));
    await start(voice);
    context.pass(0.5 + AHEAD);
    expect(second()).toBe(0.5);
    context.pass(1);
    expect(heardNow()).toBeNull();
    voice.push(sound(1, 3));
    context.pass(0.5 + AHEAD);
    expect(second()).toBe(1.5);
  });
});

describe("the page's context", () => {
  it("is one for everything, and woken by a click", () => {
    expect(audioContext()).toBe(audioContext());
    expect(made).toBe(1);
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
