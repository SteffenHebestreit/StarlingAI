/**
 * The microphone. Opened once, it either listens — and records each thing the user says, from just
 * before they started to the pause after they finished — or records straight away until a pause
 * (the mic button), or is paused while the assistant works.
 *
 * While it listens it tells of every pause as soon as there is one, with the recording so far: what
 * was said can be transcribed and judged while the pause lasts, and the utterance ended sooner or
 * later than usual (setEndSilence). It never stops listening between two utterances.
 *
 * Called by a wake word, it was another microphone that heard it (the desktop app's). What was said since is
 * in the recording as well, as if this one had been open all along: where the one goes on from the other, what
 * both have heard shows (sameSound.ts).
 *
 * Recordings are 16 kHz WAV (vad.ts encodeWav): every speech service reads them, and the start of
 * an utterance is in them — a recorder started only once speech was heard lost its first syllable,
 * and the first utterance of a hands-free conversation went to the detector, not the recording.
 */

import { desktopBridge, type HeardSound } from "@/desktop/bridge";
import { audioContext } from "./audioOutput";
import workletUrl from "./microphoneWorklet.ts?worker&url";
import { secondsInto, type Sound } from "./sameSound";
import { BARGE_IN_VAD_OPTIONS, DEFAULT_VAD_OPTIONS, EnergyVad, PreRoll, beginningOf, encodeWav, levelOf, type HeardFrame } from "./vad";

/** What the user has said up to a pause. */
export interface SpeechSnapshot {
  audio: Blob;
  /** How much of it was speech. */
  speechMs: number;
}

export interface Utterance extends SpeechSnapshot {
  /**
   * Whether speech followed the last snapshot, or there was none: a transcript of that snapshot is not
   * all of it. A voice that trails off too softly to be told of as onResume counts as well.
   */
  sinceSnapshot: boolean;
}

export interface UtteranceEvents {
  /** Speech started while listening — the moment to stop the assistant's voice. */
  onSpeechStart?(): void;
  /** While listening: the user paused, once per pause. They may go on, or the utterance ends with it. */
  onPause?(snapshot: SpeechSnapshot): void;
  /** They went on after a pause that was told of: what its snapshot holds is not all they say. */
  onResume?(): void;
  /**
   * A recording ended: what was said, or null when nothing usable was. A sound over the assistant's
   * voice too brief to be something said gives null as soon as it has faded, so the voice can go on.
   */
  onUtterance(utterance: Utterance | null): void;
}

export interface VoiceCaptureEvents extends UtteranceEvents {
  /** The microphone's level, 0..1, about twenty times a second. */
  onLevel?(level: number): void;
  /** The microphone was unplugged, or the browser no longer allows it. Without this a recording ends there, with what was heard. */
  onLost?(): void;
}

export interface VoiceCaptureOptions {
  /** The pause that ends an utterance. */
  endSilenceMs: number;
  /** This much silence within an utterance is a pause to tell of (350 ms when not given). */
  pauseMs?: number;
  /** Recording straight away, this long with no speech ends the recording. */
  noSpeechTimeoutMs?: number;
  /** The recording's sample rate: 16 kHz for a transcriber (the default), more for a voice to clone. */
  wavRate?: number;
  /** What another microphone has heard by now. It is asked for as soon as this one hears as well. */
  soundBefore?: () => Promise<HeardSound | null>;
}

/**
 * Less speech than this is a knock or a click, not something said. In a quiet moment whatever lasts
 * long enough to start an utterance has more. Over the assistant's voice, where only the loud part of
 * a word counts, "Stopp" and "Doch" have hardly more.
 */
const MIN_SPEECH_MS = 160;
/** The same for a recording from the mic button, which is made to say more than one short word. */
const MIN_RECORDED_SPEECH_MS = 300;
/** Longer than the gaps within a sentence, short enough for a transcript to be there before the utterance ends. */
const PAUSE_MS = 350;
/** How far before the first sound of what is said a recording begins; a longer gap than this comes before it, not within it. */
const LEAD_IN_MS = 450;
/** How far back that first sound is looked for when speech is detected: a soft or halting beginning takes this long to be heard as speech. */
const PRE_ROLL_MS = 2_000;
/** A word this soon after the wake word was said in the same breath: "Hey Starling, stopp". Such a one is shorter than one said by itself… */
const SAME_BREATH_MS = 1_000;
/** …and this much of a voice is enough to begin with. The wake word's own end, which may still be heard once it was recognised, is shorter. */
const SAME_BREATH_START_MS = 120;
/** The other microphone's sound is asked for when this one has heard as much itself. Its first tenths are softer, until the browser has settled what is noise. */
const HEARD_BY_BOTH_S = 0.5;
/** The first microphone a page opens can take two seconds to give its first sound. Asked for later than this, the other one's would be of no use. */
const BEGINS_LIMIT_MS = 5_000;
/** Once asked for, that sound is there at once, or not at all. */
const SOUND_BEFORE_LIMIT_MS = 1_500;
/** The two are put together by this much of it… */
const COMPARED_S = 0.3;
/** …but not by the last of it: the other one may be a little behind. */
const BEHIND_S = 0.1;
/** However busy the computer, this one is not further behind the other than that. */
const AHEAD_S = 1;
/** After a snapshot, a sound this loud… */
const TRAILING_LEVEL = 0.004;
/** …and above the room's noise by this factor… */
const TRAILING_RATIO = 1.3;
/** …for this long is still the voice, though too soft to end the pause. */
const TRAILING_MS = 80;

export type RecorderMode = "paused" | "listening" | "recording";

/** A brief sound over the assistant's voice that was not taken for speech. */
interface DroppedSound {
  frames: HeardFrame[];
  speechMs: number;
  /** How long it has been quiet since. */
  quietMs: number;
}

/** Turns microphone frames into utterances. Free of the browser's audio APIs: VoiceCapture feeds it. */
export class UtteranceRecorder {
  private currentMode: RecorderMode = "paused";
  private readonly vad: EnergyVad;
  private readonly preRoll = new PreRoll(PRE_ROLL_MS);
  private frames: HeardFrame[] = [];
  private capturing = false;
  private heardSpeech = false;
  private speechMs = 0;
  private recordedMs = 0;
  /** How many of the frames, at their end, are silence. */
  private quietFrames = 0;
  private pauseReported = false;
  /** How long the voice has been going on too softly since the last snapshot, and whether that was long enough to be a word. */
  private trailingMs = 0;
  private trailed = false;
  private bargeIn = false;
  /** So long it is still the breath the wake word was said in. */
  private breathMs = 0;
  /** The speech under way started over the assistant's voice. */
  private overVoice = false;
  /** The last sound that was dropped, while what follows may still belong to it. */
  private dropped: DroppedSound | null = null;
  /** The dropped sound that the speech under way followed: recorded with it, but not what it is judged by. */
  private before: DroppedSound | null = null;

  constructor(
    private readonly events: UtteranceEvents,
    private readonly options: VoiceCaptureOptions,
    private sampleRate = 48_000,
  ) {
    this.vad = new EnergyVad({ endSilenceMs: options.endSilenceMs });
  }

  get mode(): RecorderMode {
    return this.currentMode;
  }

  setSampleRate(sampleRate: number): void {
    this.sampleRate = sampleRate;
    this.preRoll.drain();
  }

  /** Waits for speech and records it, each utterance on its own. Calling it while listening changes nothing. */
  listen(): void {
    if (this.currentMode === "listening") return;
    this.reset();
    this.currentMode = "listening";
  }

  /** Records from now until the user pauses after speaking, or finish(). */
  record(endSilenceMs = this.options.endSilenceMs): void {
    this.reset();
    this.vad.setOptions({ endSilenceMs });
    this.currentMode = "recording";
    this.capturing = true;
  }

  /** Ignores the frames until listen() or record(). */
  pause(): void {
    this.currentMode = "paused";
    this.reset();
  }

  /**
   * While the assistant speaks: only a clear voice starts an utterance, not its own coming back. Once
   * one has started, silence is told as always: the assistant is quiet while the user talks.
   */
  setBargeIn(on: boolean): void {
    this.bargeIn = on;
    this.vad.setOptions(on ? BARGE_IN_VAD_OPTIONS : {
      minLevel: DEFAULT_VAD_OPTIONS.minLevel,
      startRatio: DEFAULT_VAD_OPTIONS.startRatio,
      startMs: this.breathMs > 0 ? SAME_BREATH_START_MS : DEFAULT_VAD_OPTIONS.startMs,
      echoRatio: DEFAULT_VAD_OPTIONS.echoRatio,
    });
  }

  /**
   * The silence that ends the utterance under way, counted from its last sound; when that much has
   * already passed, the next silent frame ends it. It holds for the pause it was judged by: once the
   * user goes on, their next pause is waited for as usual until it is judged itself.
   */
  setEndSilence(ms: number): void {
    if (this.capturing) this.vad.setOptions({ endSilenceMs: ms });
  }

  /** Ends the recording under way now, with what it has. */
  finish(): void {
    if (this.capturing) this.emit();
  }

  /** @param begins false for a wake word: nothing was said with it yet. What follows within a breath has it at its beginning. */
  push(samples: Float32Array, level = levelOf(samples), begins = true): void {
    if (this.currentMode === "paused") return;
    const ms = (samples.length / this.sampleRate) * 1_000;
    const { startLevel, echoLevel } = this.vad;
    const event = this.vad.push(level, ms);
    const voiced = level > Math.max(DEFAULT_VAD_OPTIONS.minLevel, this.vad.noiseLevel * 2);

    if (this.currentMode === "listening" && !this.capturing) {
      this.keep({ samples, ms, voiced: voiced && (!this.bargeIn || level > echoLevel), speech: this.bargeIn ? level > startLevel : voiced });
      if (!begins) this.takeBreath();
      else if (event === "start") this.begin();
      else if (this.breathMs > 0 && (this.breathMs -= ms) <= 0) this.endBreath();
      return;
    }
    if (!this.capturing) return;
    this.frames.push({ samples, ms, voiced, speech: voiced });
    this.recordedMs += ms;
    this.quietFrames = this.vad.silenceMs > 0 ? this.quietFrames + 1 : 0;
    if (voiced) this.speechMs += ms;
    if (event === "start") this.heardSpeech = true;
    if (event === "end") {
      this.emit();
      return;
    }
    if (this.currentMode === "listening") {
      this.followPauses(level, ms);
      return;
    }
    if (!this.heardSpeech && this.recordedMs >= (this.options.noSpeechTimeoutMs ?? 8_000)) this.emit();
  }

  /** This was the wake word. What is said next may be a single short word. */
  private takeBreath(): void {
    this.vad.reset();
    this.vad.setOptions({ startMs: SAME_BREATH_START_MS });
    this.breathMs = SAME_BREATH_MS;
  }

  private endBreath(): void {
    this.breathMs = 0;
    this.vad.setOptions({ startMs: (this.bargeIn ? BARGE_IN_VAD_OPTIONS : DEFAULT_VAD_OPTIONS).startMs });
  }

  /** Keeps a frame heard while nothing is being said: it may be the beginning of the next utterance. */
  private keep(frame: HeardFrame): void {
    const gap = this.preRoll.push(frame);
    if (!this.dropped) return;
    if (!frame.voiced) this.dropped.quietMs += frame.ms;
    if (gap || this.dropped.quietMs >= this.options.endSilenceMs) this.dropped = null;
  }

  private begin(): void {
    const held = this.preRoll.drain();
    const own = held.slice(beginningOf(held, LEAD_IN_MS));
    this.capturing = true;
    this.overVoice = this.bargeIn;
    this.before = this.dropped;
    this.dropped = null;
    this.frames = this.before ? held : own;
    this.speechMs = speechIn(own);
    this.events.onSpeechStart?.();
  }

  /** Tells when the user pauses within an utterance, and when they go on. */
  private followPauses(level: number, ms: number): void {
    const { silenceMs, noiseLevel } = this.vad;
    if (silenceMs === 0) {
      if (!this.pauseReported) return;
      this.pauseReported = false;
      this.trailingMs = 0;
      this.trailed = false;
      this.vad.setOptions({ endSilenceMs: this.options.endSilenceMs });
      this.events.onResume?.();
      return;
    }
    if (this.pauseReported) {
      this.trailingMs = level > Math.max(TRAILING_LEVEL, noiseLevel * TRAILING_RATIO) ? this.trailingMs + ms : 0;
      if (this.trailingMs >= TRAILING_MS) this.trailed = true;
      return;
    }
    if (silenceMs < (this.options.pauseMs ?? PAUSE_MS)) return;
    if (this.speechMs < MIN_SPEECH_MS) {
      if (this.overVoice) this.drop();
      return;
    }
    if (!this.events.onPause) return;
    this.pauseReported = true;
    this.events.onPause(this.recorded());
  }

  /**
   * Ends a brief sound over the assistant's voice before its pause is over. It may still have been a
   * word ("Nein … am Dienstag"): what follows within the usual silence is recorded together with it.
   */
  private drop(): void {
    const dropped = { frames: this.frames, speechMs: this.speechMs, quietMs: this.vad.silenceMs };
    this.reset();
    this.dropped = dropped;
    this.events.onUtterance(null);
  }

  private emit(): void {
    const { frames, quietFrames } = this;
    const wasRecording = this.currentMode === "recording";
    const usable = this.speechMs >= (wasRecording ? MIN_RECORDED_SPEECH_MS : MIN_SPEECH_MS);
    const utterance = usable ? { ...this.recorded(), sinceSnapshot: !this.pauseReported || this.trailed } : null;
    this.reset();
    if (wasRecording) this.currentMode = "paused";
    // The next word may have begun already, too softly to be told from silence: the silence this
    // utterance ended with is also what comes before the next one.
    else for (const frame of frames.slice(frames.length - quietFrames)) this.preRoll.push(frame);
    this.events.onUtterance(utterance);
  }

  private recorded(): SpeechSnapshot {
    const frames = [...(this.before?.frames ?? []), ...this.frames].map((frame) => frame.samples);
    return {
      audio: new Blob([encodeWav(frames, this.sampleRate, this.options.wavRate)], { type: "audio/wav" }),
      speechMs: this.speechMs + (this.before?.speechMs ?? 0),
    };
  }

  private reset(): void {
    this.capturing = false;
    this.heardSpeech = false;
    this.frames = [];
    this.speechMs = 0;
    this.recordedMs = 0;
    this.quietFrames = 0;
    this.pauseReported = false;
    this.trailingMs = 0;
    this.trailed = false;
    this.dropped = null;
    this.before = null;
    this.preRoll.drain();
    this.vad.reset();
    this.vad.setOptions({ endSilenceMs: this.options.endSilenceMs });
    this.endBreath();
  }
}

/**
 * How many samples a frame has: the longest power of two, as the browser wants one, that is no longer
 * than some 43 ms. The times in vad.ts are made for that; of longer frames, one with a knock in it
 * would be speech.
 */
export function frameLength(sampleRate: number): number {
  return 2 ** Math.floor(Math.log2(sampleRate * 0.047));
}

/** Sound at one rate as this microphone would have given it, at another. The last frame may be shorter. */
function framesAt(rate: number, { samples, rate: from, word }: HeardSound): Array<{ samples: Float32Array; ofWord: boolean }> {
  const length = frameLength(rate);
  const total = Math.floor((samples.length * rate) / from);
  return Array.from({ length: Math.ceil(total / length) }, (_, index) => {
    const start = index * length;
    const frame = Float32Array.from({ length: Math.min(length, total - start) }, (_sample, at) => {
      const place = ((start + at) * from) / rate;
      const before = Math.floor(place);
      const one = samples[before]!;
      return one + ((samples[before + 1] ?? one) - one) * (place - before);
    });
    return { samples: frame, ofWord: start < word * rate };
  });
}

/** How much `before` holds of what `own` has heard and still hears, in samples of `own`. */
function heardByBoth(own: Sound, before: Sound): number {
  const { samples, rate } = own;
  const from = samples.length - Math.round((COMPARED_S + BEHIND_S) * rate);
  if (from < 0) return samples.length;
  const last = { samples: before.samples.subarray(-(AHEAD_S + COMPARED_S + BEHIND_S) * before.rate), rate: before.rate };
  const place = secondsInto(last, { samples: samples.subarray(from, from + Math.round(COMPARED_S * rate)), rate });
  // Nothing to go by: it is quiet, or the browser still damps what this one hears. The two are rarely more than 0.06 s apart, and then the other one is behind.
  if (place === undefined) return samples.length;
  return from + Math.round((last.samples.length / last.rate - place) * rate);
}

/** How much of these frames is speech. */
function speechIn(frames: readonly HeardFrame[]): number {
  return frames.reduce((sum, frame) => sum + (frame.speech ? frame.ms : 0), 0);
}

/** What comes of it, or null when that takes longer. */
async function within<T>(ms: number, coming: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return await Promise.race([coming, late]).finally(() => clearTimeout(timer));
}

/** Gives a microphone back to the browser, which shows it as in use until then. */
function release(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

/** The contexts that have the part which reads the microphone. */
const loaded = new WeakSet<AudioContext>();
/** How often it was not to be had. A browser keeps that for good for an address in a context: it is asked for under another one. */
const failed = new WeakMap<AudioContext, number>();

/** The microphone, read through the page's AudioContext into an UtteranceRecorder. */
export class VoiceCapture {
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: AudioWorkletNode | null = null;
  private readonly recorder: UtteranceRecorder;
  /** The open() under way, until close() or another one. */
  private opening: object | null = null;
  private rate = 0;
  /** What is heard while the sound from before is still to come. */
  private held: Float32Array[] | null = null;
  private before: HeardSound | null = null;
  /** So many of the next samples are in that as well. */
  private known = 0;
  private onEnough: () => void = () => undefined;

  constructor(private readonly events: VoiceCaptureEvents, private readonly options: VoiceCaptureOptions) {
    this.recorder = new UtteranceRecorder(events, options);
  }

  get isOpen(): boolean {
    return this.stream !== null;
  }

  /** Opens the microphone, asking for permission the first time. Closed meanwhile, it stays closed. */
  async open(): Promise<void> {
    if (this.stream) return;
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone capture is unavailable in this browser");
    const ctx = audioContext();
    if (!ctx) throw new Error("This browser cannot process audio");
    const opening = {};
    this.opening = opening;
    if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);
    // Once is enough. In Safari the microphone counts as asked for by the click only when nothing is loaded in between,
    // and otherwise one "no" by mistake holds until the page is loaded anew.
    if (!loaded.has(ctx)) {
      const times = failed.get(ctx);
      await ctx.audioWorklet.addModule(times ? `${workletUrl}${workletUrl.includes("?") ? "&" : "?"}again=${times}` : workletUrl).catch((error: unknown) => {
        failed.set(ctx, (times ?? 0) + 1);
        throw error;
      });
      loaded.add(ctx);
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    if (this.opening !== opening) {
      release(stream);
      return;
    }
    this.stream = stream;
    desktopBridge()?.microphone(true);
    for (const track of stream.getTracks()) track.onended = () => {
      if (this.stream !== stream) return;
      // From here on Firefox gives no sound at all, not even silence: no pause would ever end the recording.
      if (this.events.onLost) this.events.onLost();
      else this.finish();
    };
    const { soundBefore } = this.options;
    this.held = soundBefore ? [] : null;
    this.known = 0;
    try {
      this.connect(ctx, stream);
    } catch (error) {
      this.close();
      throw error;
    }
    if (soundBefore) await this.fetch(soundBefore);
  }

  /** Whatever goes wrong with it: what this microphone hears is there. */
  private async fetch(soundBefore: () => Promise<HeardSound | null>): Promise<void> {
    const { held, rate } = this;
    await within(BEGINS_LIMIT_MS, new Promise<void>((resolve) => { this.onEnough = resolve; }));
    // Closed meanwhile, it is for nobody any more. The next one to be opened may want that sound.
    if (this.held !== held) return;
    const own = Float32Array.from(held!.flatMap((piece) => [...piece]));
    const sound = await within(SOUND_BEFORE_LIMIT_MS, soundBefore()).catch(() => null);
    if (!sound || this.held !== held) return;
    this.before = sound;
    this.known = heardByBoth({ samples: own, rate }, sound);
  }

  private connect(ctx: AudioContext, stream: MediaStream): void {
    this.rate = ctx.sampleRate;
    this.recorder.setSampleRate(ctx.sampleRate);
    this.source = ctx.createMediaStreamSource(stream);
    this.processor = new AudioWorkletNode(ctx, "microphone", {
      channelCount: 1, channelCountMode: "explicit", processorOptions: { length: frameLength(ctx.sampleRate) },
    });
    this.processor.port.onmessage = ({ data: piece }: MessageEvent<Float32Array>) => {
      this.events.onLevel?.(Math.min(1, levelOf(piece) * 4));
      if (!this.held) {
        this.take(piece);
        return;
      }
      this.held.push(piece);
      if (this.held.length * piece.length >= HEARD_BY_BOTH_S * this.rate) this.onEnough();
    };
    // It runs only while connected to the output, and gives nothing out: nobody hears themselves.
    this.source.connect(this.processor).connect(ctx.destination);
  }

  /** What the sound from before holds as well is recorded already. */
  private take(piece: Float32Array): void {
    const known = Math.min(this.known, piece.length);
    this.known -= known;
    if (known < piece.length) this.recorder.push(piece.subarray(known));
  }

  listen(): void {
    this.recorder.listen();
    const { held, before } = this;
    this.held = null;
    this.before = null;
    if (!held) return;
    if (before) for (const { samples, ofWord } of framesAt(this.rate, before)) this.recorder.push(samples, undefined, !ofWord);
    for (const piece of held) this.take(piece);
  }
  record(endSilenceMs?: number): void { this.recorder.record(endSilenceMs); }
  pause(): void { this.recorder.pause(); }
  setBargeIn(on: boolean): void { this.recorder.setBargeIn(on); }
  setEndSilence(ms: number): void { this.recorder.setEndSilence(ms); }
  finish(): void { this.recorder.finish(); }

  /** Releases the microphone. */
  close(): void {
    this.opening = null;
    this.recorder.pause();
    if (this.processor) {
      this.processor.port.onmessage = null;
      this.processor.port.postMessage("close");
      this.processor.disconnect();
    }
    this.source?.disconnect();
    if (this.stream) {
      release(this.stream);
      desktopBridge()?.microphone(false);
    }
    this.held = null;
    this.before = null;
    this.onEnough();
    this.processor = null;
    this.source = null;
    this.stream = null;
  }
}
