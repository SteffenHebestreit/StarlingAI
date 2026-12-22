/**
 * The page's sound: one AudioContext for the voice, the short tones that mark a turn's start, end,
 * a question and a failure, and the microphone (voiceCapture.ts).
 *
 * A browser lets a page make sound only once the user has interacted with it; unlockAudio() is
 * called from the clicks that switch speech on.
 */

import type { SpeechSink } from "./speechPlayer";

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

/** A stretch of a clip this long whose loudest sample is over this part of the whole clip's loudest is heard… */
const ONSET_SECONDS = 0.01;
const ONSET_LEVEL = 0.02;
/** …and this much before it is kept, for a word that begins softly. */
const LEAD_SECONDS = 0.1;

/**
 * Where a clip begins to be heard, in seconds. The cloned voice starts each one with silence, 0.37 s
 * of it in the middle and up to 0.7 s (118 clips), which would be waited through before every piece.
 */
export function onsetOf(samples: Float32Array, sampleRate: number): number {
  const length = Math.max(1, Math.round(sampleRate * ONSET_SECONDS));
  const peaks: number[] = [];
  for (let from = 0; from < samples.length; from += length) {
    let peak = 0;
    for (let index = from; index < Math.min(from + length, samples.length); index += 1) peak = Math.max(peak, Math.abs(samples[index]!));
    peaks.push(peak);
  }
  const loudest = peaks.reduce((highest, peak) => Math.max(highest, peak), 0);
  // Silence has no onset, and is played from its beginning.
  const first = peaks.findIndex((peak) => peak > loudest * ONSET_LEVEL);
  return Math.max(0, (first * length) / sampleRate - LEAD_SECONDS);
}

/**
 * One clip on its way through the speakers. Held, it is taken off the output and started again
 * later: the AudioContext itself keeps running, because the microphone runs on it.
 */
class Clip {
  private ctx: AudioContext | null = null;
  private buffer: AudioBuffer | null = null;
  private source: AudioBufferSourceNode | null = null;
  private held = false;
  private over = false;
  /** Where in the clip its sound begins, in seconds: what is before it is never played. */
  private onset = 0;
  /** Where in the clip the running source began, and when on the context's clock. */
  private from = 0;
  private startedAt = 0;
  /** The furthest place heard. */
  private reached = 0;
  private watchdog: number | undefined;
  private finished: () => void = () => undefined;
  private failed: (error: Error) => void = () => undefined;

  /** Plays the clip; resolves when it has been heard to its end or end() is called, rejects when it stands still. */
  run(ctx: AudioContext, buffer: AudioBuffer): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.ctx = ctx;
      this.buffer = buffer;
      this.onset = onsetOf(buffer.getChannelData(0), buffer.sampleRate);
      this.from = this.onset;
      this.reached = this.onset;
      this.finished = resolve;
      this.failed = reject;
      if (!this.held) this.start();
    });
  }

  end(): void {
    this.over = true;
    this.silence();
    this.finished();
  }

  /** The clip should have ended by now. Where the context's clock has stood still, the rest was never heard. */
  private overdue(): void {
    if (this.played() < HEARD_WHOLE) this.failed(new Error("The sound broke off"));
    this.end();
  }

  pause(): void {
    this.held = true;
    this.silence();
    this.from = Math.max(this.onset, this.reached - REWIND_SECONDS);
  }

  resume(): void {
    if (this.over || !this.held) return;
    this.held = false;
    if (this.buffer) this.start();
  }

  played(): number {
    const length = (this.buffer?.duration ?? 0) - this.onset;
    return length > 0 ? Math.min(1, (this.place() - this.onset) / length) : 0;
  }

  private place(): number {
    return Math.max(this.reached, this.source && this.ctx ? this.from + this.ctx.currentTime - this.startedAt : 0);
  }

  private start(): void {
    const ctx = this.ctx!;
    const buffer = this.buffer!;
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    // `ended` can be missed when the context is suspended mid-clip; the clip's length bounds the wait.
    this.watchdog = window.setTimeout(() => this.overdue(), (buffer.duration - this.from) * 1_000 + 2_000);
    source.onended = () => this.end();
    this.source = source;
    this.startedAt = ctx.currentTime;
    source.start(0, this.from);
  }

  private silence(): void {
    this.reached = Math.min(this.buffer?.duration ?? 0, this.place());
    window.clearTimeout(this.watchdog);
    const { source } = this;
    if (!source) return;
    this.source = null;
    source.onended = null;
    try { source.stop(); } catch { /* never started */ }
    source.disconnect();
  }
}

let clip: Clip | null = null;

/** Plays synthesised speech through the page's AudioContext. */
export const webAudioSink: SpeechSink = {
  async play(audio, signal) {
    if (signal.aborted) return;
    // Taken note of before it is decoded: a pause in between holds it too.
    const playing = new Clip();
    clip = playing;
    const onAbort = () => playing.end();
    const forget = () => { if (clip === playing) clip = null; };
    try {
      const ctx = await runningContext(signal);
      const buffer = await ctx.decodeAudioData(await audio.arrayBuffer());
      if (!signal.aborted) {
        signal.addEventListener("abort", onAbort, { once: true });
        await playing.run(ctx, buffer);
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
