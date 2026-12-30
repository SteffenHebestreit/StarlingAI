import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Utterance } from "./voiceCapture";
import { CALL_MS, TRANSCRIBE_LIMIT_MS, VoiceConversation, type MicrophoneEvents, type Transcript } from "./voiceConversation";

/**
 * Talks begun by the wake word, each on a random course of its own: they speak, cough and fall silent, the voice
 * reads and tells, the speech service answers, fails or hangs. Whatever happens, this is promised:
 * - who began to speak in time is heard to the end, and what they say to the assistant reaches it;
 * - they have CALL_MS from the call, from the end of what was read to them, and once from when their words were lost;
 * - when nobody came the microphone closes, which is told once, with whether the last words were lost.
 */

const STEP_MS = 100;
/** What comes of an utterance. "chat" is said to somebody else, "noise" by nobody. */
const SAID = { request: "Wie wird das Wetter morgen?", chat: "Gib mir mal das Salz.", noise: "[Musik]", fails: null, hangs: null };
type Kind = keyof typeof SAID;

const flush = async (): Promise<void> => { for (let step = 0; step < 12; step += 1) await Promise.resolve(); };

/** The same numbers for the same seed. */
function dice(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Nothing when all of it was kept, otherwise the course with what was not. */
async function course(seed: number): Promise<string[]> {
  const roll = dice(seed);
  const pick = <T>(...of: T[]): T => of[Math.floor(roll() * of.length)]!;
  const between = (least: number, most: number): number => least + Math.round(roll() * (most - least));
  const began = Date.now();
  const log = [`seed ${seed}`];
  let kept = true;
  const note = (line: string): void => { log.push(`${((Date.now() - began) / 1_000).toFixed(1)} ${line}`); };
  const breaks = (what: string): void => { kept = false; note(`!!! ${what}`); };

  let events!: MicrophoneEvents;
  let speaking: { kind: Kind; at: number } | null = null;
  const said: Kind[] = [];
  let voice: { what: "reply" | "line"; left: number; held: boolean } | null = null;
  let [reached, closed, ends, from] = [false, false, 0, Date.now()];
  const silence = (): void => {
    if (voice?.what === "reply") from = Date.now();
    voice = null;
  };

  const talk = new VoiceConversation({
    openMicrophone: (given) => {
      events = given;
      return { open: async () => {}, listen() {}, setBargeIn() {}, setEndSilence() {}, close: () => { closed = true; } };
    },
    transcribe: (audio, signal) => new Promise<Transcript>((resolve, reject) => {
      const { kind, ms } = audio as unknown as { kind: Kind; ms: number };
      const text = SAID[kind];
      if (kind !== "hangs") setTimeout(() => { if (text === null) reject(new Error("no speech service")); else resolve({ text, language: "de" }); }, ms);
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
    interpret: async ({ text }) => (text === SAID.chat ? "backchannel" : "message"),
    voice: {
      speaking: () => voice?.what ?? null, heard: () => "", waiting: () => false, stop: silence, stopReading: silence,
      hold: () => { if (voice) voice.held = true; }, goOn: () => { if (voice) voice.held = false; },
    },
    turn: { running: () => false, question: () => null, answered: () => null },
    submit: async () => { note("it has reached the assistant"); return reached = true; },
    addToTurn: async () => true, answer: async () => true, answerApproval: async () => true, askAgain() {}, stopTurn: async () => {}, quietTurn() {},
    signal: (kind) => {
      if (kind !== "failed") return;
      if (!log.some((line) => line.endsWith(" lost"))) from = Date.now();
      note("it is lost");
      voice ??= { what: "line", left: 2_800, held: false };
    },
    calledClearly: () => false,
    nobodyCame: ({ noService }) => {
      note(`nobody came${noService ? ", or was not understood" : ""}`);
      ends += 1;
      if (ends > 1) breaks("told twice");
      if (reached) breaks("ended a talk that has begun");
      if (said.includes("request")) breaks("what they said to the assistant did not reach it");
      if (speaking && speaking.at < from + CALL_MS) breaks("ended on somebody who had begun in time");
      if (Date.now() - from < CALL_MS - STEP_MS) breaks("they did not have their time");
      const last = said.at(-1);
      if (noService !== (last !== undefined && SAID[last] === null)) breaks("not true of the last words");
      talk.stop();
    },
    onPhase() {}, now: () => Date.now(),
  });

  const pass = async (ms: number): Promise<void> => {
    for (let gone = 0; gone < ms; gone += STEP_MS) {
      await vi.advanceTimersByTimeAsync(STEP_MS);
      await flush();
      if (!voice || voice.held || (voice.left -= STEP_MS) > 0) continue;
      silence();
      talk.sync();
      await flush();
    }
  };
  const recorded = (kind: Kind): Utterance => (
    { audio: { kind, ms: pick(100, 400, 2_000, between(100, 19_000)) } as unknown as Blob, speechMs: 1_500, sinceSnapshot: roll() < 0.5 });
  const endsToSpeak = async (kind: Kind): Promise<void> => {
    if (roll() < 0.6) {
      events.onPause(recorded(kind));
      await pass(600);
      if (!talk.active) return;
    }
    speaking = null;
    note(`they have said something: ${kind}`);
    said.push(kind);
    events.onUtterance(recorded(kind));
    await flush();
  };

  await talk.start("Hey Starling");
  const kinds = pick<Kind[]>(["request"], ["chat"], ["fails"], ["chat", "noise", "fails", "hangs"], ["request", "chat", "noise", "fails", "fails", "hangs"]);
  for (let step = between(3, 14); step > 0 && talk.active; step -= 1) {
    const what = speaking ? pick("end", "end", "end", "cough", "wait") : pick("speak", "speak", "speak", "reply", "line", "wait");
    if (what === "speak") {
      speaking = { kind: pick(...kinds), at: Date.now() };
      note("they begin to speak");
      events.onSpeechStart();
      await pass(between(400, 4_000));
    } else if (what === "end") await endsToSpeak(speaking!.kind);
    else if (what === "cough") {
      speaking = null;
      note("it was a cough");
      events.onUtterance(null);
    } else if (what !== "wait" && !voice) {
      note(`it speaks: ${what}`);
      voice = { what, left: between(300, 9_000), held: false };
      talk.sync();
    }
    await pass(roll() < 0.15 ? between(9_000, 17_000) : between(0, 3_500));
  }
  if (talk.active && speaking) await endsToSpeak(speaking.kind);
  // Nobody does anything any more. What was said by then is understood or given up, what is told is heard.
  for (let left = 2 * CALL_MS + TRANSCRIBE_LIMIT_MS * said.length + 15_000; left > 0 && !closed && !reached; left -= 1_000) await pass(1_000);
  if (!reached && !closed) breaks("the microphone stays open where nobody came");
  talk.stop();
  return kept ? [] : log;
}

beforeEach(() => { vi.useFakeTimers({ now: 1_800_000_000_000 }); });
afterEach(() => { vi.useRealTimers(); });

it("keeps what is promised to whoever called it, whatever happens", async () => {
  for (let seed = 1; seed <= 1_000; seed += 1) {
    expect(await course(seed)).toEqual([]);
    vi.clearAllTimers();
  }
});
