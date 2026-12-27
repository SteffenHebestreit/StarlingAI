/**
 * The page's sound: one AudioContext for the voice, the short tones that mark a turn's start, end,
 * a question and a failure, and the microphone (voiceCapture.ts).
 *
 * A browser lets a page make sound only once the user has interacted with it; unlockAudio() is
 * called from the clicks that switch speech on.
 */

import { nextTask } from "./nextTask";
import type { PlayOptions, SpeechSink } from "./speechPlayer";
import { Playout, SpeechStream } from "./speechStream";

type AudioContextConstructor = new () => AudioContext;

let context: AudioContext | null = null;

/** The page's AudioContext, made on first use; null where the browser has none. */
export function audioContext(): AudioContext | null {
  if (context) return context;
  if (typeof window === "undefined") return null;
  const Ctor = (window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioContextConstructor }).webkitAudioContext) as
    AudioContextConstructor | undefined;
  if (!Ctor) return null;
  context = new Ctor();
  return context;
}

/** Lets the page make sound — call it from a click. */
export function unlockAudio(): void {
  const ctx = audioContext();
  if (ctx && ctx.state === "suspended") void ctx.resume().catch(() => undefined);
}

/** How long a page that may make sound needs at most to begin with it. */
const RESUME_LIMIT_MS = 500;

/**
 * Waits for `ctx` to run, for a moment only: while the page may not make sound yet, the browser
 * leaves this open until the user's next click, and a line would wait for that with all after it.
 */
function resumed(ctx: AudioContext, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      window.clearTimeout(limit);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const limit = window.setTimeout(done, RESUME_LIMIT_MS);
    signal.addEventListener("abort", done, { once: true });
    ctx.resume().then(done, done);
  });
}

async function runningContext(signal: AbortSignal): Promise<AudioContext> {
  const ctx = audioContext();
  if (!ctx) throw new Error("This browser cannot play audio");
  if (ctx.state !== "running") await resumed(ctx, signal);
  // A suspended context's clock stands still: a clip started on it would never end.
  if (ctx.state !== "running") throw new Error("Audio is blocked until the page is clicked");
  return ctx;
}

/** Said again when a clip goes on after a pause, so that the word it was held in is heard whole. */
const REWIND_SECONDS = 0.4;
/** A clip that came this far has been heard: its last moment is silence. */
const HEARD_WHOLE = 0.95;
/** From handing a part of a clip to the context until it is heard, at least: one handed over too late would begin late. */
const AHEAD_SECONDS = 0.02;
/** A clip is handed over in parts of this length, up to so much ahead: converting all of a long one at once would hold up the page. */
const PART_SECONDS = 2;
const GIVEN_AHEAD_SECONDS = 6;
/** A voice that ran out before its clip was made goes on when this much more of it is there, and twice as much every time again… */
const REFILL_SECONDS = 0.5;
const REFILL_AT_MOST_SECONDS = 2;
/** …and is given up when that takes longer than this. */
const REFILL_LIMIT_MS = 8_000;

const BROKE_OFF = "The sound broke off";

/** A context's clock that has not moved for so long stands still; most move it a hundred times a second, over Bluetooth every tenth of one. */
const STILL_MS = 300;

/** The place in a voice that is heard at a moment. */
export interface HeardNow {
  readonly stream: SpeechStream;
  /** Seconds from the stream's beginning. */
  readonly second: number;
  /** What it says, where that was told with the clip. */
  readonly text?: string;
  readonly language?: string;
}

/** A stretch of a voice on the context's clock, in seconds: from `start` to `end` it plays the stream from `from` on. */
interface Stretch { ctx: AudioContext; stream: SpeechStream; said: PlayOptions["said"]; from: number; start: number; end: number }

/** A clip's sound from where it was started on, until it is held or runs out. */
interface Run {
  readonly playout: Playout;
  /** Where in the clip it began, in seconds. */
  readonly from: number;
  /** The frame of the context's clock at which it begins; known when its first part is ready. */
  start: number | null;
  /** The frames handed to the context. */
  given: number;
  readonly sources: Set<AudioBufferSourceNode>;
}

/**
 * One clip on its way through the speakers, whole or still being made: it is handed to the context
 * part by part, each to begin in the frame after the one before it. Held, it is taken off the
 * output and started again later: the AudioContext itself keeps running, because the microphone runs
 * on it.
 */
class Clip {
  private sound: { ctx: AudioContext; stream: SpeechStream; options: PlayOptions } | null = null;
  private run: Run | null = null;
  private held = false;
  private over = false;
  /** Where in the clip its sound begins, in seconds: what is before it is never played. */
  private onset = 0;
  /** Where it goes on. */
  private from = 0;
  /** The furthest place heard. */
  private reached = 0;
  /** How much must be there for it to go on. */
  private refill = 0;
  /** When it ran out last, unless it was held since. */
  private silentSince: number | null = null;
  private timer: number | undefined;
  private forget: () => void = () => undefined;
  private finished: () => void = () => undefined;
  private failed: (error: Error) => void = () => undefined;

  /** Plays the clip; resolves when it has been heard to its end or end() is called, rejects when it breaks off or stands still. */
  play(ctx: AudioContext, stream: SpeechStream, options: PlayOptions): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.sound = { ctx, stream, options };
      this.onset = stream.onset;
      this.from = this.onset;
      this.reached = this.onset;
      this.finished = resolve;
      this.failed = reject;
      this.forget = stream.onMore(() => { if (this.run) this.give(this.run); else this.proceed(); });
      this.proceed();
    });
  }

  end(): void {
    this.over = true;
    this.silence();
    this.forget();
    this.finished();
  }

  pause(): void {
    this.held = true;
    this.silence();
    this.silentSince = null;
    this.from = Math.max(this.onset, this.reached - REWIND_SECONDS);
  }

  resume(): void {
    if (this.over || !this.held) return;
    this.held = false;
    this.proceed();
  }

  /** While the clip is still being made, its length is what is expected of it. */
  played(): number {
    if (!this.sound) return 0;
    const { stream, options } = this.sound;
    const arrived = stream.length / stream.sampleRate - this.onset;
    const length = stream.whole ? arrived : Math.max(arrived, options.expectedSeconds ?? 0);
    return length > 0 ? Math.min(1, (this.place() - this.onset) / length) : 0;
  }

  /** What the context has been given of the clip; null while that is nothing. */
  stretch(): Stretch | null {
    const { run, sound } = this;
    if (!run || run.start === null || !sound) return null;
    const { ctx, stream, options } = sound;
    const start = run.start / ctx.sampleRate;
    return { ctx, stream, said: options.said, from: run.from, start, end: start + run.given / ctx.sampleRate };
  }

  private place(): number {
    const { run, sound } = this;
    if (!run || run.start === null || !sound) return this.reached;
    const { currentTime, sampleRate } = sound.ctx;
    return Math.max(this.reached, run.from + Math.min(run.given / sampleRate, currentTime - run.start / sampleRate));
  }

  private fail(error: Error): void {
    this.tellSilence();
    this.failed(error);
    this.end();
  }

  /** Starts the sound where it is to go on, once enough of it is there. */
  private proceed(): void {
    if (!this.sound || this.held) return;
    const { ctx, stream } = this.sound;
    const begin = Math.round(this.from * stream.sampleRate);
    const playout = new Playout(stream, begin, ctx.sampleRate);
    if (stream.ended && playout.frames === 0) {
      if (stream.error) this.fail(stream.error);
      else this.end();
      return;
    }
    if (playout.frames === 0 || (!stream.ended && (stream.length - begin) / stream.sampleRate < this.refill)) {
      this.timer ??= window.setTimeout(() => this.fail(new Error(BROKE_OFF)), REFILL_LIMIT_MS);
      return;
    }
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    // There is enough of it: that it is given up may be due before its first part is handed over.
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.run = { playout, from: begin / stream.sampleRate, start: null, given: 0, sources: new Set() };
    this.give(this.run);
  }

  /**
   * Hands the context what it can be given by now, each part in a task of its own: Firefox tells its
   * loudspeaker of a part only when the task ends. After several of them the first one began late,
   * and the second one was heard over its end.
   */
  private give(run: Run): void {
    nextTask(() => {
      // Held, stopped or run out in the meantime.
      if (this.run !== run) return;
      const { ctx } = this.sound!;
      const unheard = () => (run.start === null ? 0 : (run.start + run.given) / ctx.sampleRate - ctx.currentTime);
      if (run.given < run.playout.frames && unheard() < GIVEN_AHEAD_SECONDS && this.givePart(run)) this.give(run);
      // `ended` can be missed when the context is suspended mid-clip; the length of what was given bounds the wait.
      window.clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.overdue(run), unheard() * 1_000 + 2_000);
    });
  }

  /** Whether the next part was ready in time to follow without a gap; if not, ranOut() goes on with it. */
  private givePart(run: Run): boolean {
    const { ctx } = this.sound!;
    const begun = performance.now();
    const to = Math.min(run.playout.frames, run.given + PART_SECONDS * ctx.sampleRate);
    const buffer = ctx.createBuffer(1, to - run.given, ctx.sampleRate);
    buffer.copyToChannel(run.playout.read(run.given, to), 0);
    // Making the part has taken a moment, and a context's clock may stand still until the task ends.
    const now = ctx.currentTime + (performance.now() - begun) / 1_000;
    const earliest = Math.ceil((now + AHEAD_SECONDS + (ctx.baseLatency || 0)) * ctx.sampleRate);
    if (run.start === null) {
      run.start = earliest;
      this.tellSilence();
    }
    const at = run.start + run.given;
    if (at < earliest) return false;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.onended = () => {
      source.disconnect();
      run.sources.delete(source);
      if (run.sources.size === 0) this.ranOut(run);
      else this.give(run);
    };
    // A hair before its frame: a context takes the next one after the time it is given, and a quotient may be rounded up.
    source.start((at - 0.001) / ctx.sampleRate);
    run.sources.add(source);
    run.given = to;
    return true;
  }

  /** All that was given has been heard: the clip is over, or the rest of it is not made yet. */
  private ranOut(run: Run): void {
    this.silence();
    this.from = run.from + run.given / this.sound!.ctx.sampleRate;
    this.silentSince = Date.now();
    this.refill = Math.min(REFILL_AT_MOST_SECONDS, Math.max(REFILL_SECONDS, this.refill * 2));
    this.proceed();
  }

  /** The silence after it ran out is over: there is more of it, or it is given up. */
  private tellSilence(): void {
    if (this.silentSince !== null) this.sound!.options.onSilence?.(Date.now() - this.silentSince);
    this.silentSince = null;
  }

  /** What was given should have been heard by now. Where the context's clock has stood still, it never was. */
  private overdue(run: Run): void {
    const { ctx, stream } = this.sound!;
    if (ctx.currentTime >= (run.start! + run.given) / ctx.sampleRate) this.ranOut(run);
    else if (stream.ended && this.played() >= HEARD_WHOLE) this.end();
    else this.fail(new Error(BROKE_OFF));
  }

  private silence(): void {
    this.reached = this.place();
    const stretch = this.stretch();
    if (stretch) before = { ...stretch, end: Math.min(stretch.end, stretch.ctx.currentTime) };
    window.clearTimeout(this.timer);
    this.timer = undefined;
    for (const source of this.run?.sources ?? []) {
      source.onended = null;
      try { source.stop(); } catch { /* never started */ }
      source.disconnect();
    }
    this.run = null;
  }
}

/** A clip that is no stream (speechStream.ts), read by the browser; of several channels, the mean. */
async function decoded(audio: Blob, ctx: AudioContext): Promise<SpeechStream> {
  const buffer = await ctx.decodeAudioData(await audio.arrayBuffer());
  const samples = new Float32Array(buffer.length);
  for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
    buffer.getChannelData(channel).forEach((sample, index) => { samples[index] = samples[index]! + sample / buffer.numberOfChannels; });
  }
  return SpeechStream.of(samples, buffer.sampleRate);
}

let clip: Clip | null = null;

/** Plays synthesised speech through the page's AudioContext. */
export const webAudioSink: SpeechSink = {
  async play(audio, signal, options = {}) {
    if (signal.aborted) return;
    // Taken note of before it is decoded: a pause in between holds it too.
    const playing = new Clip();
    clip = playing;
    const onAbort = () => playing.end();
    const forget = () => { if (clip === playing) clip = null; };
    try {
      const ctx = await runningContext(signal);
      const stream = audio instanceof SpeechStream ? audio : await decoded(audio, ctx);
      if (!signal.aborted) {
        signal.addEventListener("abort", onAbort, { once: true });
        await playing.play(ctx, stream, options);
      }
      forget();
    } catch (error) {
      // A clip that broke off stays known, for played() to say how far it came.
      if (!signal.aborted) throw error;
      forget();
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  },
  pause: () => clip?.pause(),
  resume: () => clip?.resume(),
  played: () => clip?.played() ?? 0,
};

/** What the context has played last: late loudspeakers still have its end to come. */
let before: Stretch | null = null;

/** Where the context's clock was seen last, and since when. */
let clock = { at: -1, since: 0 };

/** Whether nothing comes out of the context: stopped, by a call on a phone, or without a device, when it says that it runs and its clock stands still. */
function standsStill({ state, currentTime }: AudioContext): boolean {
  if (clock.at !== currentTime) clock = { at: currentTime, since: performance.now() };
  return state !== "running" || performance.now() - clock.since > STILL_MS;
}

function heardOf(stretch: Stretch | null): HeardNow | null {
  if (!stretch || standsStill(stretch.ctx)) return null;
  const { ctx, stream, said, from, start, end } = stretch;
  // What the context plays now leaves the loudspeakers later, over Bluetooth by a quarter of a second. Safari does not tell.
  const now = ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
  return now < start || now >= end ? null : { stream, second: from + now - start, ...said };
}

/** What the listener hears of the voice at this moment, for a mouth that moves with it; null while it is silent. */
export const heardNow = (): HeardNow | null => heardOf(clip?.stretch() ?? null) ?? heardOf(before);

export type Earcon = "start" | "done" | "attention" | "error" | "listen" | "heard";

interface Tone {
  /** Hz. */
  frequency: number;
  /** Seconds from the earcon's start. */
  at: number;
  /** Seconds. */
  duration: number;
}

/** Each earcon's tones: rising for a start, a bright pair for done, a double ping for a question, falling for a failure. */
export const EARCONS: Readonly<Record<Earcon, readonly Tone[]>> = {
  start: [{ frequency: 660, at: 0, duration: 0.08 }, { frequency: 880, at: 0.08, duration: 0.12 }],
  done: [{ frequency: 784, at: 0, duration: 0.1 }, { frequency: 1_047, at: 0.09, duration: 0.24 }],
  attention: [{ frequency: 988, at: 0, duration: 0.09 }, { frequency: 988, at: 0.16, duration: 0.09 }, { frequency: 1_319, at: 0.32, duration: 0.18 }],
  error: [{ frequency: 440, at: 0, duration: 0.14 }, { frequency: 311, at: 0.14, duration: 0.26 }],
  listen: [{ frequency: 1_175, at: 0, duration: 0.07 }],
  heard: [{ frequency: 880, at: 0, duration: 0.05 }, { frequency: 698, at: 0.06, duration: 0.07 }],
};

/** Plays an earcon; silently does nothing where the page cannot make sound yet. */
export function playEarcon(kind: Earcon, volume = 0.08): void {
  const ctx = audioContext();
  if (!ctx) return;
  if (ctx.state === "running") {
    scheduleEarcon(ctx, kind, volume);
    return;
  }
  // Once the user has interacted with the page, a suspended context may be resumed from anywhere.
  void ctx.resume().then(() => { if (ctx.state === "running") scheduleEarcon(ctx, kind, volume); }).catch(() => undefined);
}

function scheduleEarcon(ctx: AudioContext, kind: Earcon, volume: number): void {
  const begin = ctx.currentTime + 0.01;
  for (const tone of EARCONS[kind]) {
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = tone.frequency;
    const start = begin + tone.at;
    const end = start + tone.duration;
    // A soft attack and release: a bare sine starting and stopping clicks.
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(volume, start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, end);
    oscillator.connect(gain).connect(ctx.destination);
    oscillator.start(start);
    oscillator.stop(end + 0.02);
    oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
  }
}
