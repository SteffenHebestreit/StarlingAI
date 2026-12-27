/**
 * One voice for the page. Everything the assistant says goes through here: the acknowledgement of
 * a spoken request, the lines while a turn runs, and the answer. A line never talks over another —
 * one that matters more replaces it, one that matters less is dropped — and Stop silences all of it.
 * A pause holds it where it is, so that a cough or a "mhm" does not cost the listener the rest.
 *
 * A text is synthesised in pieces (speechText.ts speechChunks), each written the way it is said
 * (spokenForm.ts): the first piece plays while the next ones are synthesised, and a piece that
 * arrives as a stream (speechStream.ts) while the rest of itself is, so an answer starts within a
 * moment instead of its first sentence's synthesis. A piece the speech service cannot make, or the
 * page cannot play, hands the rest of the text to the browser's own voice when there is one; whatever
 * happens, the player ends idle.
 *
 * Free of Vue and of the store: synthesis, playback and the fallback voice are passed in.
 */

import { spokenLength, toSpokenForm } from "./spokenForm";
import { allOf, SpeechStream, type SpeechAudio } from "./speechStream";
import { sentencesOf, speechChunks, VOICE_PACE } from "./speechText";

export type SpeechPriority = "ack" | "progress" | "reply";

const RANK: Readonly<Record<SpeechPriority, number>> = { ack: 1, progress: 2, reply: 3 };

/** What is playing now, held and let go. Each of these does nothing while nothing is. */
export interface PlaybackControls {
  pause(): void;
  /** Goes on a moment before the place it was held at, so that no word is lost. */
  resume(): void;
  /** How much of it has been heard, from 0 to 1; of one that could not be played to its end, how far it came. */
  played(): number;
}

export interface PlayOptions {
  /** What the clip says, for lips that form it (avatar/voiceMouth.ts). */
  said?: { readonly text: string; readonly language: string };
  /** How long the clip is likely to be, for played() while it is still being made. */
  expectedSeconds?: number;
  /** Told how long the voice was silent, each time it goes on after having run out before its clip was made. */
  onSilence?(ms: number): void;
}

export interface SpeechSink extends PlaybackControls {
  /** Plays a clip to its end. Resolves early, without error, when `signal` aborts; rejects when it cannot play it whole. */
  play(audio: SpeechAudio, signal: AbortSignal, options?: PlayOptions): Promise<void>;
}

export interface FallbackVoice extends PlaybackControls {
  available(): boolean;
  /** Speaks `text` in the browser's own voice; resolves when it is done or `signal` aborts, rejects when it cannot. */
  speak(text: string, language: string, signal: AbortSignal): Promise<void>;
}

export interface SpeechPlayerOptions {
  /** `text` is written the way it is said (spokenForm.ts). */
  synthesize(text: string, language: string, signal: AbortSignal): Promise<SpeechAudio>;
  sink: SpeechSink;
  fallback?: FallbackVoice;
  /** Whether the speech service is up; while it is not, the fallback voice speaks. */
  serviceAvailable(): boolean;
  /** Synthesised pieces kept for phrases said again and for replays. */
  cacheEntries?: number;
  /** Pieces synthesised ahead of the one playing; the pieces are cut for VOICE_PACE.piecesAhead of them. */
  lookahead?: number;
  /** Told once for every reply, when it has ended or was stopped. */
  onTiming?(timing: SpeechTiming): void;
}

/** How a reply was heard. */
export interface SpeechTiming {
  /** From the call to its first sound; for a reply that ended before that (`pieces` 0), until it ended. */
  synthesisMs: number;
  /** The longest silence between two of its pieces, or in one that ran out. A pause is none: it was asked for. */
  longestGapMs: number;
  /** The pieces that were played, whole or in part. */
  pieces: number;
  /** Stopped, or replaced by another speech, before its end. */
  stopped: boolean;
}

export interface SpeakRequest {
  /** Speakable text (speechText.ts toSpeakableText). */
  text: string;
  /** Two-letter code. */
  language: string;
  priority: SpeechPriority;
  /** What the page shows while it plays. */
  label?: string;
}

export type SpeakOutcome = "done" | "stopped" | "dropped" | "failed";

export interface SpeechActivity {
  id: number;
  priority: SpeechPriority;
  label?: string;
  text: string;
  language: string;
  /** The piece playing, from 0. */
  piece: number;
  pieces: number;
  voice: "service" | "browser";
  /** Held by pause(), to go on with resume(). */
  paused: boolean;
}

/** A speech under way, or the last one. */
interface Speech {
  readonly activity: SpeechActivity;
  readonly abort: AbortController;
  /** Its pieces as they are written; the voice is given them as they are said. */
  readonly pieces: string[];
  /** How many of them have been heard to their end. */
  done: number;
  /** What is playing now, the text it says, and how long a part of that text sounds. */
  playing: { controls: PlaybackControls; text: string; lengthOf: (text: string) => number } | null;
  /** What was heard of a piece that broke off. */
  part: string;
  /** What had been heard when it ended. */
  heard: string | null;
  /** Pieces the service has yet to make. */
  unmade: number;
  readonly startedAt: number;
  firstSoundAt: number | null;
  /** When the last piece ended, until the next one is there. */
  silentSince: number | null;
  longestGapMs: number;
  piecesPlayed: number;
}

/** Waits for `promise`, or rejects as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/**
 * The words of `text` that were finished when `share` of its sound had been heard. A date is short to
 * write and long to say: the place is where the words said so far are as long as what was heard.
 */
function wordsWithin(text: string, share: number, lengthOf: (text: string) => number): string {
  if (share >= 1) return text;
  // The share is a quotient: a word that ends exactly there is not lost to rounding.
  const heard = lengthOf(text) * Math.max(0, share) + 1e-6;
  const ends = [...text.matchAll(/\S+/g)].map((word) => word.index + word[0].length);
  for (const end of ends.reverse()) {
    const words = text.slice(0, end);
    if (lengthOf(words) <= heard) return words;
  }
  return "";
}

/**
 * How much of a voice is there before it begins, in seconds: the parts after the first come faster
 * than they are heard, but unevenly. A service that is slower than that is given more time from then
 * on, up to a point: a voice made slower than it speaks runs out whatever it begins with.
 */
const LEAD = { seconds: 0.3, atMost: 0.8, easing: 0.98 } as const;
/** What the learned pace of the voice starts from counts as much as this many characters heard. */
const PACE_PRIOR_CHARS = 150;

/** The browser's voice counts its place in what is written. */
const writtenLength = (text: string) => text.length;

export class SpeechPlayer {
  private active: Speech | null = null;
  private last: Speech | null = null;
  private nextId = 1;
  private readonly cache = new Map<string, SpeechAudio>();
  /** The clips asked for that are not all there yet. */
  private readonly inflight = new Map<string, { promise: Promise<SpeechAudio>; signal: AbortSignal }>();
  private lead: number = LEAD.seconds;
  /** How long the voice has spoken, and how many characters. */
  private pace = { seconds: PACE_PRIOR_CHARS / VOICE_PACE.charsPerSecond, chars: PACE_PRIOR_CHARS };
  private readonly listeners = new Set<(activity: SpeechActivity | null) => void>();
  /** Syntheses ahead of time under way: they give way to a speech, which somebody waits for. */
  private readonly prefetching = new Set<{ key: string; abort: AbortController }>();
  private readonly whenFree: Array<() => void> = [];
  private readonly whenResumed: Array<() => void> = [];

  constructor(private readonly options: SpeechPlayerOptions) {}

  /** What is being said now, or null. */
  get current(): SpeechActivity | null {
    return this.active ? { ...this.active.activity } : null;
  }

  /** Whether something is heard at this moment: not while it is held, nor before its first piece is made. */
  get sounding(): boolean {
    return Boolean(this.active?.playing) && !this.active?.activity.paused;
  }

  onChange(listener: (activity: SpeechActivity | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Says `request`. Speech of higher priority than it is left playing and it is dropped; speech of
   * the same or lower priority is stopped for it.
   */
  async speak(request: SpeakRequest): Promise<SpeakOutcome> {
    const text = request.text.trim();
    if (!text) return "done";
    if (this.active && RANK[this.active.activity.priority] > RANK[request.priority]) return "dropped";
    const useService = this.options.serviceAvailable();
    const fallback = this.options.fallback?.available() ? this.options.fallback : undefined;
    if (!useService && !fallback) return "failed";
    this.stop();

    const pieces = this.piecesOf(text, request.language);
    const activity: SpeechActivity = {
      id: this.nextId++,
      priority: request.priority,
      ...(request.label ? { label: request.label } : {}),
      text,
      language: request.language,
      piece: 0,
      pieces: pieces.length,
      voice: useService ? "service" : "browser",
      paused: false,
    };
    const speech: Speech = {
      activity,
      abort: new AbortController(),
      pieces,
      done: 0,
      playing: null,
      part: "",
      heard: null,
      unmade: useService ? pieces.length : 0,
      startedAt: Date.now(),
      firstSoundAt: null,
      silentSince: null,
      longestGapMs: 0,
      piecesPlayed: 0,
    };
    const { signal } = speech.abort;
    this.active = speech;
    this.last = speech;
    if (useService) this.interruptPrefetch(pieces.map((piece) => this.keyOf(piece, request.language)));
    this.emit();
    let outcome: SpeakOutcome = "failed";
    try {
      if (useService) outcome = await this.playPieces(speech, fallback);
      else outcome = await this.speakRest(speech, 0, fallback!);
    } catch {
      outcome = signal.aborted ? "stopped" : "failed";
    } finally {
      if (this.active === speech) {
        this.end(speech, false);
        this.emit();
      }
    }
    return outcome;
  }

  /** Stops what is being said — only when it has `priority`, if one is named. */
  stop(priority?: SpeechPriority): void {
    if (!this.active) return;
    if (priority && this.active.activity.priority !== priority) return;
    const speech = this.active;
    this.end(speech, true);
    speech.abort.abort();
    this.emit();
  }

  /** Holds what is being said where it is. The pieces after it are still made. */
  pause(): void {
    const speech = this.active;
    if (!speech || speech.activity.paused) return;
    speech.activity.paused = true;
    speech.playing?.controls.pause();
    this.emit();
  }

  /** Goes on with what pause() held, a moment before the place it was held at. */
  resume(): void {
    const speech = this.active;
    if (!speech || !speech.activity.paused) return;
    speech.activity.paused = false;
    speech.playing?.controls.resume();
    for (const resumed of this.whenResumed.splice(0)) resumed();
    this.emit();
  }

  /**
   * What has been heard of the speech under way, or of the last one, as it was written: the pieces
   * that were played, and of the one playing the share played, up to its last whole word.
   */
  heard(): string {
    return this.last ? this.last.heard ?? this.heardOf(this.last) : "";
  }

  /** Synthesises `text` ahead, so saying it later starts at once. Best effort, and after any speech that needs the service. */
  async prefetch(text: string, language: string): Promise<void> {
    for (const piece of this.piecesOf(text.trim(), language)) {
      let made = false;
      while (!made) {
        while (!this.serviceIsFree()) await new Promise<void>((resolve) => { this.whenFree.push(resolve); });
        const entry = { key: this.keyOf(piece, language), abort: new AbortController() };
        this.prefetching.add(entry);
        await this.audioFor(piece, language, entry.abort.signal).then(allOf).catch(() => undefined);
        this.prefetching.delete(entry);
        // Made, or impossible to make: either way done with. One that gave way to a speech is made after it.
        made = !entry.abort.signal.aborted;
      }
    }
  }

  /** Forgets every synthesised piece — the voice that made them has changed — and how fast that voice spoke. */
  clearCache(): void {
    this.cache.clear();
    this.pace = { seconds: PACE_PRIOR_CHARS / VOICE_PACE.charsPerSecond, chars: PACE_PRIOR_CHARS };
  }

  /** A text's pieces, measured as they are said: "22.12." takes the voice longer than six characters do. */
  private piecesOf(text: string, language: string): string[] {
    return speechChunks(text, { lengthOf: (part) => spokenLength(part, language) });
  }

  private heardOf(speech: Speech): string {
    const { playing } = speech;
    const part = playing ? wordsWithin(playing.text, playing.controls.played(), playing.lengthOf) : speech.part;
    return [...speech.pieces.slice(0, speech.done), part].filter(Boolean).join(" ");
  }

  /** The speech is over: what was heard of it is noted, and whoever waited for it goes on. */
  private end(speech: Speech, stopped: boolean): void {
    speech.heard = this.heardOf(speech);
    this.active = null;
    // Told at once, before anything that takes its place has begun.
    if (speech.activity.priority === "reply") {
      this.options.onTiming?.({
        synthesisMs: (speech.firstSoundAt ?? Date.now()) - speech.startedAt,
        longestGapMs: speech.longestGapMs,
        pieces: speech.piecesPlayed,
        stopped,
      });
    }
    for (const waiting of this.whenResumed.splice(0)) waiting();
    this.announceFree();
  }

  private async playPieces(speech: Speech, fallback: FallbackVoice | undefined): Promise<SpeakOutcome> {
    const { pieces, activity } = speech;
    const { signal } = speech.abort;
    const lookahead = Math.max(0, this.options.lookahead ?? VOICE_PACE.piecesAhead);
    const audio: Array<Promise<SpeechAudio> | undefined> = [];
    const lengthOf = (text: string) => spokenLength(text, activity.language);
    // The service makes one piece at a time: one that nobody will hear holds up the next speech.
    const synthesis = new AbortController();
    const cancel = () => synthesis.abort();
    signal.addEventListener("abort", cancel, { once: true });
    const request = (index: number) => {
      if (index >= pieces.length || audio[index]) return;
      const ask = () => this.audioFor(pieces[index]!, activity.language, synthesis.signal);
      // Asked for together, a later piece may reach the service first, and this one waits for the whole of it.
      const pending = audio[index - 1]?.then(ask) ?? ask();
      const settled = () => {
        speech.unmade -= 1;
        this.announceFree();
      };
      // Rejections are read when the piece's turn comes; until then they are not unhandled.
      pending.then(allOf).then(settled, settled);
      audio[index] = pending;
    };

    try {
      for (let index = 0; index < pieces.length; index += 1) {
        for (let ahead = index; ahead <= index + lookahead; ahead += 1) request(ahead);
        try {
          const clip = await audio[index]!;
          if (clip instanceof SpeechStream) await clip.voiceAhead(this.lead, signal);
          if (signal.aborted) return "stopped";
          this.update(activity, { piece: index });
          let ranOut = false;
          const options: PlayOptions = {
            said: { text: toSpokenForm(pieces[index]!, activity.language), language: activity.language },
            expectedSeconds: (lengthOf(pieces[index]!) * this.pace.seconds) / this.pace.chars,
            onSilence: (ms) => {
              ranOut = true;
              speech.longestGapMs = Math.max(speech.longestGapMs, ms);
              this.lead = Math.min(LEAD.atMost, this.lead + ms / 1_000);
            },
          };
          await this.play(speech, { controls: this.options.sink, text: pieces[index]!, lengthOf }, () => this.options.sink.play(clip, signal, options));
          if (signal.aborted) return "stopped";
          if (!ranOut) this.lead = Math.max(LEAD.seconds, this.lead * LEAD.easing);
          speech.done = index + 1;
        } catch {
          if (signal.aborted) return "stopped";
          if (!fallback) return "failed";
          cancel();
          speech.unmade = 0;
          this.announceFree();
          const from = this.afterWhatWasHeard(speech, index);
          this.update(activity, { piece: from, pieces: pieces.length, voice: "browser" });
          return await this.speakRest(speech, from, fallback);
        }
      }
      return "done";
    } finally {
      cancel();
      signal.removeEventListener("abort", cancel);
    }
  }

  /**
   * The piece the browser's own voice goes on with after piece `index` broke off. The sentences heard
   * whole become a piece of their own, so that they are not said twice. How far the voice came is an
   * estimate: a sentence counts only when a word of the next one was heard too.
   */
  private afterWhatWasHeard(speech: Speech, index: number): number {
    const piece = speech.pieces[index]!;
    let heard = 0;
    for (const sentence of sentencesOf(piece)) {
      const end = piece.indexOf(sentence, heard) + sentence.length;
      if (end >= speech.part.length) break;
      heard = end;
    }
    if (heard === 0) return index;
    speech.pieces.splice(index, 1, piece.slice(0, heard), piece.slice(heard).trim());
    speech.part = "";
    speech.done = index + 1;
    return speech.done;
  }

  /** The browser's own voice says the speech from its piece `from` on. */
  private async speakRest(speech: Speech, from: number, fallback: FallbackVoice): Promise<SpeakOutcome> {
    const { signal } = speech.abort;
    const text = speech.pieces.slice(from).join(" ");
    await this.play(speech, { controls: fallback, text, lengthOf: writtenLength }, () => fallback.speak(text, speech.activity.language, signal));
    if (signal.aborted) return "stopped";
    speech.done = speech.pieces.length;
    return "done";
  }

  /** Plays one part of a speech, once it is not held, and keeps its times. */
  private async play(speech: Speech, playing: NonNullable<Speech["playing"]>, start: () => Promise<void>): Promise<void> {
    if (speech.silentSince !== null) speech.longestGapMs = Math.max(speech.longestGapMs, Date.now() - speech.silentSince);
    while (speech.activity.paused && !speech.abort.signal.aborted) {
      await new Promise<void>((resolve) => { this.whenResumed.push(resolve); });
    }
    if (speech.abort.signal.aborted) return;
    const before = speech.firstSoundAt;
    speech.firstSoundAt ??= Date.now();
    speech.piecesPlayed += 1;
    speech.playing = playing;
    speech.part = "";
    try {
      await start();
    } catch (error) {
      const share = playing.controls.played();
      if (share > 0) {
        // It broke off: what came before that was heard.
        speech.part = wordsWithin(playing.text, share, playing.lengthOf);
      } else {
        speech.firstSoundAt = before;
        speech.piecesPlayed -= 1;
      }
      throw error;
    } finally {
      speech.playing = null;
      speech.silentSince = Date.now();
    }
  }

  private serviceIsFree(): boolean {
    return !this.active || this.active.unmade <= 0;
  }

  private announceFree(): void {
    if (this.serviceIsFree()) for (const waiting of this.whenFree.splice(0)) waiting();
  }

  /** Ends the syntheses ahead of time that a speech with these pieces would have to wait for. */
  private interruptPrefetch(keys: readonly string[]): void {
    if (keys.every((key) => this.cache.has(key))) return;
    for (const { key, abort } of this.prefetching) if (!keys.includes(key)) abort.abort();
  }

  private keyOf(text: string, language: string): string {
    return `${language}\u0000${toSpokenForm(text, language)}`;
  }

  /** The clip that says `text`, or its beginning: it may still be arriving. */
  private audioFor(text: string, language: string, signal: AbortSignal): Promise<SpeechAudio> {
    const key = this.keyOf(text, language);
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return Promise.resolve(cached);
    }
    // A synthesis already under way is shared — unless the speech that asked for it was stopped,
    // which cancels it: its rejection is still on its way, and joining it would fail this one too.
    const running = this.inflight.get(key);
    if (running && !running.signal.aborted) return untilAborted(running.promise, signal);
    const promise = this.options.synthesize(toSpokenForm(text, language), language, signal);
    const entry = { promise, signal };
    this.inflight.set(key, entry);
    const forget = () => { if (this.inflight.get(key) === entry) this.inflight.delete(key); };
    promise.then(async (audio) => {
      await allOf(audio);
      if (audio instanceof SpeechStream) this.learnPace(audio, spokenLength(text, language));
      this.remember(key, audio);
    }).then(forget, forget);
    return untilAborted(promise, signal);
  }

  private learnPace(clip: SpeechStream, chars: number): void {
    this.pace = { seconds: this.pace.seconds + clip.length / clip.sampleRate - clip.onset, chars: this.pace.chars + chars };
  }

  private remember(key: string, audio: SpeechAudio): void {
    const limit = Math.max(1, this.options.cacheEntries ?? 48);
    this.cache.delete(key);
    this.cache.set(key, audio);
    while (this.cache.size > limit) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private update(activity: SpeechActivity, change: Partial<Pick<SpeechActivity, "piece" | "pieces" | "voice">>): void {
    Object.assign(activity, change);
    if (this.active?.activity.id === activity.id) this.emit();
  }

  private emit(): void {
    const snapshot = this.current;
    for (const listener of this.listeners) listener(snapshot);
  }
}
