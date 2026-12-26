/**
 * The browser's own voice (speechSynthesis): what speaks when the speech service is down or a piece
 * of the answer could not be synthesised.
 */

import type { FallbackVoice } from "./speechPlayer";
import { spokenLength } from "./spokenForm";
import { localeFor, piecesWithin } from "./speechText";
import { UtteranceHeard, type SpokenNow } from "./utteranceHeard";

function available(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined";
}

/** The installed voice for `language`: its exact locale first, then any of the language, the default one breaking ties. */
function voiceFor(language: string): SpeechSynthesisVoice | null {
  const locale = localeFor(language).toLowerCase();
  const prefix = language.toLowerCase().slice(0, 2);
  let best: { voice: SpeechSynthesisVoice; score: number } | null = null;
  for (const voice of window.speechSynthesis.getVoices()) {
    const lang = (voice.lang || "").toLowerCase().replace(/_/g, "-");
    const score = (lang === locale ? 6 : lang.startsWith(prefix) ? 4 : 0) + (voice.default ? 1 : 0);
    if (score > 0 && (!best || score > best.score)) best = { voice, score };
  }
  return best?.voice ?? null;
}

/** What is being said now: the engine has one voice, and cannot be trusted to hold it mid-word. */
interface Speaking {
  /** Characters of the whole text, and of the pieces said to their end. */
  readonly total: number;
  before: number;
  /** Where in the current piece the last word began. */
  at: number;
  /** How far the current utterance has come: a browser takes a moment to begin with it. */
  heard: UtteranceHeard | null;
  paused: boolean;
  /** Cuts the utterance short. */
  interrupt: () => void;
  /** Ends the wait while it is held. */
  wake: () => void;
}

let speaking: Speaking | null = null;

/** What is heard of the browser's voice at this moment; null while it is silent. */
export const browserVoiceNow = (): SpokenNow | null => speaking?.heard?.now ?? null;

/** Speaks one piece from its character `at` on; resolves when it ends, is interrupted, or `signal` aborts; rejects when it cannot be said. */
function speakPiece(piece: string, language: string, state: Speaking, signal: AbortSignal): Promise<"ended" | "interrupted"> {
  return new Promise((resolve, reject) => {
    const synth = window.speechSynthesis;
    const from = state.at;
    const text = piece.slice(from);
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = localeFor(language);
    const voice = voiceFor(language);
    if (voice) utterance.voice = voice;
    let finished = false;
    let watchdog: number | undefined;
    const heard = new UtteranceHeard(text, language);
    state.heard = heard;
    // Where the browser tells neither of its beginning nor of a word, it counts as heard after a second.
    const untold = window.setTimeout(() => heard.sounds(), 1_000);
    const finish = (how: "ended" | "interrupted" | Error) => {
      if (finished) return;
      finished = true;
      heard.stops();
      window.clearTimeout(untold);
      window.clearTimeout(watchdog);
      signal.removeEventListener("abort", interrupt);
      state.interrupt = () => undefined;
      if (how instanceof Error) reject(how);
      else resolve(how);
    };
    const interrupt = () => {
      finish("interrupted");
      synth.cancel();
    };
    // Some browsers never fire `end` for an utterance: how long the rest is to say bounds the wait, from
    // every word that is told of, however slow the voice. One that takes longer still is silenced, since
    // nobody could stop it any more.
    const watch = (rest: string) => {
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => {
        finish("ended");
        synth.cancel();
      }, 4_000 + spokenLength(rest, language) * 120);
    };
    utterance.onstart = () => { if (!finished) heard.begins(); };
    utterance.onend = () => finish("ended");
    // "not-allowed" before the page was clicked, a voice that is gone: nothing was said. Cut short by
    // somebody else's cancel(), the utterance is over like any other.
    utterance.onerror = ({ error }) => finish(error === "interrupted" || error === "canceled" ? "ended" : new Error(`The browser's voice failed: ${error}`));
    utterance.onboundary = ({ charIndex, charLength, name }) => {
      if (finished) return;
      heard.comesTo(charIndex, name !== "sentence", charLength);
      state.at = from + charIndex;
      watch(text.slice(charIndex));
    };
    state.interrupt = interrupt;
    signal.addEventListener("abort", interrupt, { once: true });
    watch(text);
    synth.speak(utterance);
  });
}

export const browserVoice: FallbackVoice = {
  available,
  async speak(text, language, signal) {
    // Long utterances are cut off after about fifteen seconds in some browsers: one piece at a time.
    const pieces = piecesWithin(text, 200);
    const state: Speaking = {
      total: pieces.reduce((sum, piece) => sum + piece.length, 0),
      before: 0,
      at: 0,
      heard: null,
      paused: false,
      interrupt: () => undefined,
      wake: () => undefined,
    };
    speaking = state;
    let failed = false;
    const onAbort = () => state.wake();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (const piece of pieces) {
        state.at = 0;
        // Held, a piece is said again from the word it was held in.
        for (let how = "interrupted"; how === "interrupted";) {
          // It may have been let go and held again before this goes on.
          while (state.paused && !signal.aborted) await new Promise<void>((resolve) => { state.wake = resolve; });
          if (signal.aborted) return;
          how = await speakPiece(piece, language, state, signal);
        }
        state.before += piece.length;
      }
    } catch (error) {
      // What broke off stays known, for played() to say how far it came.
      failed = true;
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!failed && speaking === state) speaking = null;
    }
  },
  pause() {
    if (!speaking || speaking.paused) return;
    speaking.paused = true;
    speaking.interrupt();
  },
  resume() {
    if (!speaking || !speaking.paused) return;
    speaking.paused = false;
    speaking.wake();
  },
  played() {
    return speaking && speaking.total > 0 ? Math.min(1, (speaking.before + speaking.at) / speaking.total) : 0;
  },
};
