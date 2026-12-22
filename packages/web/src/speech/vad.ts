/**
 * Hearing the user: when speech starts and ends in a microphone's frames, the moment before it
 * started (so its first syllable is not lost), and the recording as a WAV a speech service reads.
 *
 * Free of the browser's audio APIs; voiceCapture.ts feeds it frames.
 */

/** The loudness of a frame: its root mean square, 0 for silence, about 0.3 for loud speech. */
export function levelOf(frame: Float32Array): number {
  if (frame.length === 0) return 0;
  let sum = 0;
  for (let index = 0; index < frame.length; index += 1) sum += frame[index]! * frame[index]!;
  return Math.sqrt(sum / frame.length);
}

export interface VadOptions {
  /** A frame quieter than this is never speech, however quiet the room. */
  minLevel: number;
  /** Speech is louder than the room's noise by this factor… */
  startRatio: number;
  /** …for this long, before it counts as started. */
  startMs: number;
  /** Over the assistant's voice, speech is also louder than its echo by this factor. 0: it does not speak. */
  echoRatio: number;
  /** Below the noise by this factor of it, a frame is silence again. */
  endRatio: number;
  /** Once speech has started, a frame quieter than this is silence, whatever it took to start it. */
  silenceLevel: number;
  /** This much silence ends the speech. */
  endSilenceMs: number;
  /** Speech this long is ended regardless. */
  maxSpeechMs: number;
}

export const DEFAULT_VAD_OPTIONS: VadOptions = {
  minLevel: 0.012,
  startRatio: 3,
  startMs: 180,
  echoRatio: 0,
  endRatio: 1.8,
  silenceLevel: 0.009,
  endSilenceMs: 1_200,
  maxSpeechMs: 60_000,
};

/**
 * While the assistant speaks: only a clear voice counts as speech, not its own echo. It is told by
 * its loudness, against the level and against the echo heard so far, not by lasting longer: "Stopp"
 * at an ordinary loudness is this loud for three or four frames of 43 ms.
 */
export const BARGE_IN_VAD_OPTIONS: Partial<VadOptions> = { minLevel: 0.03, startRatio: 5, startMs: 120, echoRatio: 1.5 };

/**
 * What the echo's level is multiplied by for each frame that is louder than it, and for each that is
 * not: it settles where one frame in twenty is louder. A knock or a word said over the voice moves
 * it as little as any other frame, however loud it is.
 */
const ECHO_RISE = 1.03;
const ECHO_FALL = 0.9985;

/**
 * Whoever speaks leaves gaps, and in them the room is heard: of the frames of this long, this part is
 * no louder than it. (In 400 recorded turns, and in the voice the assistant speaks with, that part is
 * nearly always under a twentieth of the voice's loudness.) A sound without such gaps is a noise of the room.
 */
const ROOM_MS = 4_000;
const ROOM_SHARE = 0.05;
/**
 * A sound that is so even that its loud frames are no louder than this many times its quiet ones is
 * all noise. (In the recorded turns they are seven times as loud and more.)
 */
const ROOM_SPREAD = 3;
/**
 * The room is not louder than the loudest frame of this long: once a noise has ended, a quiet voice is
 * soon heard again. A noise that only stops for a moment, as a machine does between two strokes, stays known.
 */
const ROOM_FALL_MS = 300;

export type VadEvent = "start" | "end" | null;

/** Detects speech by loudness against the room's noise and the assistant's echo, both of which it keeps learning. */
export class EnergyVad {
  private options: VadOptions;
  private noise: number;
  /** The levels of the last ROOM_MS. */
  private readonly recent: number[] = [];
  private echo = 0;
  private voicedMs = 0;
  private silentMs = 0;
  private speechMs = 0;
  private speaking = false;

  constructor(options: Partial<VadOptions> = {}) {
    this.options = { ...DEFAULT_VAD_OPTIONS, ...options };
    this.noise = this.options.minLevel / 2;
  }

  get inSpeech(): boolean {
    return this.speaking;
  }

  /** The room's noise level as learnt so far. */
  get noiseLevel(): number {
    return this.noise;
  }

  /** How loud the assistant's voice comes back at its loudest, as learnt so far. */
  get echoLevel(): number {
    return this.echo;
  }

  /** What a frame must be louder than now to count towards a start. */
  get startLevel(): number {
    const { minLevel, startRatio, echoRatio } = this.options;
    return Math.max(minLevel, this.noise * startRatio, this.echo * echoRatio);
  }

  /** How long it has been quiet at the end of the speech under way, or of the speech that has just ended. */
  get silenceMs(): number {
    return this.silentMs;
  }

  setOptions(options: Partial<VadOptions>): void {
    this.options = { ...this.options, ...options };
  }

  /** Feeds one frame's level; says when speech starts or ends. */
  push(level: number, frameMs: number): VadEvent {
    const { startMs, echoRatio, endRatio, silenceLevel, endSilenceMs, maxSpeechMs } = this.options;
    this.learnRoom(level, frameMs);
    if (!this.speaking) {
      const { startLevel } = this;
      if (echoRatio > 0) this.learnEcho(level);
      if (level > startLevel) {
        this.voicedMs += frameMs;
        if (this.voicedMs >= startMs) {
          this.speaking = true;
          this.speechMs = this.voicedMs;
          this.voicedMs = 0;
          this.silentMs = 0;
          return "start";
        }
        return null;
      }
      // A cough or a click fades.
      this.voicedMs = Math.max(0, this.voicedMs - frameMs / 2);
      return null;
    }
    this.speechMs += frameMs;
    this.silentMs = level < Math.max(silenceLevel, this.noise * endRatio) ? this.silentMs + frameMs : 0;
    if (this.silentMs >= endSilenceMs || this.speechMs >= maxSpeechMs) {
      this.speaking = false;
      this.speechMs = 0;
      return "end";
    }
    return null;
  }

  /**
   * The room's noise is the mean of what is not speech. While the assistant speaks that may be its
   * echo, or a user too soft to interrupt it: then only what is quieter counts. While somebody speaks
   * nothing does, since their soft sounds are as quiet as the noise. A noise that begins meanwhile is
   * told by the last seconds as a whole.
   */
  private learnRoom(level: number, frameMs: number): void {
    const loudest = this.options.echoRatio > 0 ? this.noise : this.startLevel;
    if (!this.speaking && level <= loudest) this.noise = this.noise * 0.95 + level * 0.05;
    this.recent.push(level);
    if (this.recent.length * frameMs < ROOM_MS) return;
    const sorted = [...this.recent].sort((a, b) => a - b);
    const levelAt = (share: number) => sorted[Math.floor(sorted.length * share)]!;
    const quiet = levelAt(ROOM_SHARE);
    const room = levelAt(1 - ROOM_SHARE) < quiet * ROOM_SPREAD ? levelAt(0.5) : quiet;
    const last = Math.max(...this.recent.slice(-Math.floor(ROOM_FALL_MS / frameMs)));
    this.noise = Math.min(Math.max(this.noise, room), last);
    this.recent.shift();
  }

  private learnEcho(level: number): void {
    const { minLevel, echoRatio } = this.options;
    // Below this an echo makes no difference to what counts as speech.
    this.echo = Math.max(minLevel / echoRatio, this.echo * (level > this.echo ? ECHO_RISE : ECHO_FALL));
  }

  /** Forgets any speech under way; the noise and the echo learnt are kept. */
  reset(): void {
    this.speaking = false;
    this.voicedMs = 0;
    this.silentMs = 0;
    this.speechMs = 0;
  }
}

/** A microphone frame, judged when it was heard. */
export interface HeardFrame {
  samples: Float32Array;
  ms: number;
  /** Louder than the room, and than the assistant's voice coming back: it may belong to something said. */
  voiced: boolean;
  /** Loud enough to count as speech; over the assistant's voice, as loud as a start takes. */
  speech: boolean;
}

/** The last frames, about `maxMs` of them, so a recording that starts when speech is detected begins before it. */
export class PreRoll {
  private frames: HeardFrame[] = [];
  private heldMs = 0;

  constructor(private readonly maxMs: number) {}

  /** Takes a frame; whether an old one had to go for it. */
  push(frame: HeardFrame): boolean {
    this.frames.push(frame);
    this.heldMs += frame.ms;
    let full = false;
    while (this.frames.length > 1 && this.heldMs - this.frames[0]!.ms >= this.maxMs) {
      this.heldMs -= this.frames.shift()!.ms;
      full = true;
    }
    return full;
  }

  /** The frames held, oldest first; the buffer is empty afterwards. */
  drain(): HeardFrame[] {
    const frames = this.frames;
    this.frames = [];
    this.heldMs = 0;
    return frames;
  }
}

/**
 * Where in these frames the speech they end with begins: at its first sound, across gaps shorter
 * than `leadMs`, and that long before it. Speech is detected late when it starts softly or with a
 * short word and a gap, and the first word is often the one that matters ("Nein, …").
 */
export function beginningOf(frames: readonly HeardFrame[], leadMs: number): number {
  let at = frames.length;
  for (let quietMs = 0; at > 0 && quietMs < leadMs; at -= 1) {
    const frame = frames[at - 1]!;
    quietMs = frame.voiced ? 0 : quietMs + frame.ms;
  }
  return at;
}

/** Mono samples at `fromRate`, at `toRate` (each output sample the mean of the input samples it covers). */
export function resample(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (toRate >= fromRate) return samples;
  const ratio = fromRate / toRate;
  const length = Math.floor(samples.length / ratio);
  const output = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const start = Math.floor(index * ratio);
    const end = Math.min(samples.length, Math.floor((index + 1) * ratio));
    let sum = 0;
    for (let at = start; at < end; at += 1) sum += samples[at]!;
    output[index] = end > start ? sum / (end - start) : 0;
  }
  return output;
}

/** Frames of mono samples as a 16-bit PCM WAV file, at `toRate` (16 kHz: what speech recognisers use). */
export function encodeWav(frames: readonly Float32Array[], sampleRate: number, toRate = 16_000): ArrayBuffer {
  const total = frames.reduce((sum, frame) => sum + frame.length, 0);
  const joined = new Float32Array(total);
  let offset = 0;
  for (const frame of frames) {
    joined.set(frame, offset);
    offset += frame.length;
  }
  const rate = Math.min(sampleRate, toRate);
  const samples = resample(joined, sampleRate, rate);
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const text = (at: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) view.setUint8(at + index, value.charCodeAt(index));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]!));
    view.setInt16(44 + index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return buffer;
}
