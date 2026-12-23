/**
 * Speech on its way from the service. A voice is made hardly faster than it speaks, so a clip that is
 * waited for whole is heard late; this one is played while the rest of it is still being made.
 *
 * What has arrived stays: several may read a stream, each from where it wants, and a whole one is a
 * clip like any other, kept for a phrase said again.
 */

/** A stretch of a voice this long whose loudest sample is over this part of the loudest one is heard… */
const ONSET_SECONDS = 0.01;
const ONSET_LEVEL = 0.02;
/** …and this much before it is kept, for a word that begins softly. */
const LEAD_SECONDS = 0.1;
/**
 * The loudest sample of a voice, at least: until all of it is there, a breath may be the loudest yet.
 * The quietest of 156 clips reached 0.30. With this and what has arrived by the time a clip begins, no
 * onset came later than in the whole clip, and 12 came earlier: a moment more of silence.
 */
const LOUDEST_AT_LEAST = 0.3;

/** The loudest sample of every ONSET_SECONDS. */
class Loudness {
  readonly peaks: number[] = [];
  private readonly size: number;
  private filled = 0;

  constructor(private readonly sampleRate: number) {
    this.size = Math.max(1, Math.round(sampleRate * ONSET_SECONDS));
  }

  add(samples: Float32Array): void {
    for (const sample of samples) {
      if (this.filled === 0) this.peaks.push(0);
      const at = this.peaks.length - 1;
      this.peaks[at] = Math.max(this.peaks[at]!, Math.abs(sample));
      this.filled = (this.filled + 1) % this.size;
    }
  }

  /** Where the voice begins, in seconds; undefined while nothing is heard. */
  onset(loudestAtLeast: number): number | undefined {
    const loudest = this.peaks.reduce((highest, peak) => Math.max(highest, peak), loudestAtLeast);
    const first = this.peaks.findIndex((peak) => peak > loudest * ONSET_LEVEL);
    return first < 0 ? undefined : Math.max(0, (first * this.size) / this.sampleRate - LEAD_SECONDS);
  }
}

export class SpeechStream {
  private readonly parts: Float32Array[] = [];
  private readonly loudness: Loudness;
  private readonly listeners = new Set<() => void>();
  private arrived = 0;
  private outcome: { error?: Error } | null = null;
  private settle!: { whole: () => void; broken: (error: Error) => void };

  /** Settles when no more will come: rejects when the sound broke off. */
  readonly made: Promise<void>;

  constructor(readonly sampleRate: number) {
    this.loudness = new Loudness(sampleRate);
    this.made = new Promise((resolve, reject) => { this.settle = { whole: resolve, broken: reject }; });
    // Whoever plays the stream learns of its end there; nobody has to wait for this.
    this.made.catch(() => undefined);
  }

  /** A clip that is all there. */
  static of(samples: Float32Array, sampleRate: number): SpeechStream {
    const stream = new SpeechStream(sampleRate);
    stream.push(samples);
    stream.finish();
    return stream;
  }

  push(samples: Float32Array): void {
    if (this.outcome || samples.length === 0) return;
    this.parts.push(samples);
    this.loudness.add(samples);
    this.arrived += samples.length;
    this.tell();
  }

  finish(): void {
    if (this.outcome) return;
    this.outcome = {};
    this.settle.whole();
    this.tell();
  }

  /** No more will come, though there should have been more. */
  breakOff(error: Error): void {
    if (this.outcome) return;
    this.outcome = { error };
    this.settle.broken(error);
    this.tell();
  }

  /** Samples that have arrived. */
  get length(): number {
    return this.arrived;
  }

  /** Whether all of it is there. */
  get whole(): boolean {
    return this.outcome !== null && !this.outcome.error;
  }

  /** Why it broke off, if it did. */
  get error(): Error | undefined {
    return this.outcome?.error;
  }

  get ended(): boolean {
    return this.outcome !== null;
  }

  /**
   * Where the voice begins, in seconds, as far as can be told by now. The cloned voice starts a clip
   * with silence, 0.38 s of it in the middle and up to 0.86 s (156 clips), which would be waited
   * through before every piece. A clip of nothing but silence has no onset and is played from its start.
   */
  get onset(): number {
    return this.loudness.onset(this.outcome ? 0 : LOUDEST_AT_LEAST) ?? (this.outcome ? 0 : this.arrived / this.sampleRate);
  }

  /** Waits until `seconds` of the voice are there, or all of it; rejects when it broke off before that. */
  async voiceAhead(seconds: number, signal: AbortSignal): Promise<void> {
    const enough = () => this.ended || this.arrived / this.sampleRate - this.onset >= seconds;
    while (!enough() && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          forget();
          signal.removeEventListener("abort", done);
          resolve();
        };
        const forget = this.onMore(done);
        signal.addEventListener("abort", done, { once: true });
      });
    }
    if (this.error && !signal.aborted) throw this.error;
  }

  /** Calls `listener` whenever more has arrived, and when no more will. */
  onMore(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** The samples from `from` up to `to`, with silence where there are none. */
  read(from: number, to: number): Float32Array {
    const samples = new Float32Array(Math.max(0, to - from));
    let start = 0;
    for (const part of this.parts) {
      const [first, last] = [Math.max(from, start), Math.min(to, start + part.length)];
      if (first < last) samples.set(part.subarray(first - start, last - start), first - from);
      start += part.length;
      if (start >= to) break;
    }
    return samples;
  }

  private tell(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

/** A clip, or one that is still arriving. */
export type SpeechAudio = Blob | SpeechStream;

/** Waits until all of `audio` is there; rejects when it broke off. */
export function allOf(audio: SpeechAudio): Promise<void> {
  return audio instanceof SpeechStream ? audio.made : Promise.resolve();
}

// ── From the service's answer ─────────────────────────────────────────────

interface WavHeader {
  sampleRate: number;
  channels: number;
  /** Where the sound begins, in bytes. */
  dataAt: number;
  /** How many bytes it has; undefined when the file was begun before anybody knew. */
  dataLength: number | undefined;
}

const PCM = 1;
/** The format is told in an extension, whose first two bytes are the code it would have had. */
const EXTENSIBLE = 0xfffe;
/**
 * A size that cannot be true: 0xFFFFFFFF, or one just under 2 GB, whichever the writer of a WAV begun
 * before its length was known takes. From here on it is not believed (over 10 hours at 24 kHz).
 */
const UNKNOWN_SIZE = 0x7000_0000;
/** A header longer than this is none that a speech service writes. */
const LONGEST_HEADER = 65_536;

/** The header of a WAV of 16-bit samples; "more" when `bytes` end before it does, null for anything else. */
export function wavHeader(bytes: Uint8Array): WavHeader | "more" | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const name = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12) return "RIFF".startsWith(name(0)) || name(0) === "RIFF" ? "more" : null;
  if (name(0) !== "RIFF" || name(8) !== "WAVE") return null;
  let format: { sampleRate: number; channels: number } | null = null;
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = view.getUint32(at + 4, true);
    if (name(at) === "data") {
      return format && { ...format, dataAt: at + 8, dataLength: size >= UNKNOWN_SIZE || size === 0 ? undefined : size };
    }
    if (name(at) === "fmt ") {
      if (at + 8 + size > bytes.length) return "more";
      const code = view.getUint16(at + 8, true);
      const kind = code === EXTENSIBLE && size >= 26 ? view.getUint16(at + 32, true) : code;
      const channels = view.getUint16(at + 10, true);
      if (kind !== PCM || view.getUint16(at + 22, true) !== 16 || channels < 1) return null;
      format = { channels, sampleRate: view.getUint32(at + 12, true) };
    }
    at += 8 + size + (size % 2);
  }
  return bytes.length > LONGEST_HEADER ? null : "more";
}

function joined(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

/** 16-bit samples as they are played; of several channels, the mean. */
function samplesOf(bytes: Uint8Array, channels: number): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return new Float32Array(bytes.length / 2 / channels).map((_, frame) => {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) sum += view.getInt16((frame * channels + channel) * 2, true);
    return sum / channels / 32_768;
  });
}

/**
 * What the speech service answered with: a stream when it is a WAV of 16-bit samples, which can be
 * played as it arrives, and the whole clip when it is anything else.
 */
export async function receiveSpeech(response: Response): Promise<SpeechAudio> {
  if (!response.body) return response.blob();
  const reader = response.body.getReader();
  let head = new Uint8Array(0);
  let header = wavHeader(head);
  while (header === "more") {
    const { done, value } = await reader.read();
    if (done) break;
    head = joined([head, value]);
    header = wavHeader(head);
  }
  if (header === null || header === "more") {
    const parts = [head];
    for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(joined([next.value]));
    return new Blob(parts, { type: response.headers.get("content-type") ?? "" });
  }
  const stream = new SpeechStream(header.sampleRate);
  void fill(stream, reader, header, head.subarray(header.dataAt));
  return stream;
}

async function fill(stream: SpeechStream, reader: ReadableStreamDefaultReader<Uint8Array>, header: WavHeader, first: Uint8Array): Promise<void> {
  const frame = 2 * header.channels;
  let missing = header.dataLength ?? Infinity;
  /** The beginning of a sample whose end is in the next part. */
  let rest = new Uint8Array(0);
  const take = (part: Uint8Array) => {
    const sound = joined([rest, part.subarray(0, Math.min(part.length, missing))]);
    missing -= Math.min(part.length, missing);
    const complete = sound.length - (sound.length % frame);
    rest = sound.slice(complete);
    stream.push(samplesOf(sound.subarray(0, complete), header.channels));
  };
  try {
    take(first);
    for (let next = await reader.read(); !next.done; next = await reader.read()) take(next.value);
    if (missing > 0 && missing !== Infinity) stream.breakOff(new Error("The speech service sent less sound than it said"));
    else if (stream.length === 0) stream.breakOff(new Error("The speech service sent no sound"));
    else stream.finish();
  } catch (error) {
    stream.breakOff(error instanceof Error ? error : new Error(String(error)));
  }
}

// ── At the page's sample rate ─────────────────────────────────────────────

/** Samples to each side of a place that its value is made of, at the source's own rate. */
const REACH = 16;

/** A kernel for every place between two samples that the two rates lead to. */
interface Kernels { step: number; phases: number; reach: number; weights: Float32Array[] }

const kernelsFor = new Map<string, Kernels>();

const divisor = (a: number, b: number): number => (b === 0 ? a : divisor(b, a % b));

function kernels(from: number, to: number): Kernels {
  const key = `${from}/${to}`;
  const known = kernelsFor.get(key);
  if (known) return known;
  const common = divisor(from, to);
  const [step, phases] = [from / common, to / common];
  // Towards a lower rate, what it cannot carry is taken out first.
  const cutoff = Math.min(1, to / from);
  const reach = Math.ceil(REACH / cutoff);
  const weights = Array.from({ length: phases }, (_, phase) => {
    const kernel = new Float32Array(2 * reach).map((__, index) => {
      const distance = index - reach + 1 - phase / phases;
      const x = Math.PI * distance * cutoff;
      const window = Math.abs(distance) >= reach ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * distance) / reach);
      return (x === 0 ? 1 : Math.sin(x) / x) * window;
    });
    const sum = kernel.reduce((total, weight) => total + weight, 0);
    return kernel.map((weight) => weight / sum);
  });
  const made = { step, phases, reach, weights };
  kernelsFor.set(key, made);
  return made;
}

/**
 * A stream's sound from one place on, at the rate of the page. The browser converts every buffer by
 * itself and knows nothing of the next one, which is heard as a click where two meet. Here each value
 * comes from the stream, whichever buffer it ends up in, so the parts are one sound.
 */
export class Playout {
  private readonly kernels: Kernels | null;

  /** @param begin the sample it starts with */
  constructor(private readonly stream: SpeechStream, private readonly begin: number, readonly sampleRate: number) {
    this.kernels = stream.sampleRate === sampleRate ? null : kernels(stream.sampleRate, sampleRate);
  }

  /** How many frames can be made of what has arrived. */
  get frames(): number {
    const { kernels: k, stream, begin } = this;
    if (!k) return Math.max(0, stream.length - begin);
    // The last samples wait for the ones after them, unless there are none.
    const samples = stream.length - begin - (stream.ended ? 0 : k.reach);
    return Math.max(0, Math.ceil((samples * k.phases) / k.step));
  }

  /** The frames from `from` up to `to`. */
  read(from: number, to: number): Float32Array<ArrayBuffer> {
    const { kernels: k, stream, begin } = this;
    if (!k) return new Float32Array(stream.read(begin + from, begin + to));
    const place = (frame: number) => begin + Math.floor((frame * k.step) / k.phases);
    const start = place(from) - k.reach + 1;
    const source = stream.read(start, place(Math.max(from, to - 1)) + k.reach + 1);
    return new Float32Array(to - from).map((_, index) => {
      const frame = from + index;
      const weights = k.weights[(frame * k.step) % k.phases]!;
      const first = place(frame) - k.reach + 1 - start;
      let sum = 0;
      for (let at = 0; at < weights.length; at += 1) sum += source[first + at]! * weights[at]!;
      return sum;
    });
  }
}
