/**
 * The hands-free conversation: what becomes of each thing the person says. The microphone stays open
 * from its start to its end, so they can finish a sentence that was taken for finished, answer a
 * question, add to a request while it is worked on, and talk over the assistant.
 *
 * - What they say is transcribed at their first pause, while it is still being waited whether they go
 *   on. The transcript says how long to wait (endpointing.ts), and is there when the wait is over.
 * - Speaking while the assistant speaks holds its voice. What was said then decides: a listener's
 *   "mhm", a cough or its own voice from the loudspeaker lets it go on where it was, "stop" ends it,
 *   anything else is the next message, sent with what they had heard of the answer.
 * - Speaking while a turn runs answers its question, stops it, silences it, or is added to it.
 * - An approval the turn waits for is refused by a spoken no, whatever it is for. A spoken yes gives it
 *   only when it is one that may be given by voice and all of it had been read out before they spoke.
 *   Either waits until they have nothing more under way: "yes", and after a breath "but at ten".
 * - A wake word may come from a television as well. What is heard after one is the assistant's only when it
 *   was said to it, unless the call itself was beyond doubt; and when nobody says anything to it the
 *   microphone closes again.
 * - What the turn asked may end as they speak to it, by a click, on another device or with its time. Their
 *   words are still about that: a no is no halt to the whole turn.
 *
 * Utterances are taken one after the other: the next one waits for the one before it. By the time one
 * is understood the turn may have ended, asked something or been followed by more words, so each is
 * taken for what it was when the person began to say it.
 *
 * Free of Vue, the store and the browser's audio: they are passed in.
 */

import { withoutCall } from "./calledBy";
import { endSilenceFor } from "./endpointing";
import type { SpeechSnapshot, Utterance } from "./voiceCapture";

export type ConversationPhase = "off" | "listening" | "hearing" | "transcribing" | "thinking" | "speaking";

/** What something said over the assistant's voice or its work amounts to (core agent/spoken-interjection.ts). */
export const INTERJECTIONS = ["backchannel", "stop", "quiet", "message", "approve", "refuse", "change", "cancel"] as const;
export type Interjection = (typeof INTERJECTIONS)[number];

/** What the person says to an approval: yes, no, or not like this but the way they say. */
export type ApprovalAnswer = Extract<Interjection, "approve" | "refuse" | "change">;

export interface Transcript {
  text: string;
  /** Two-letter code. */
  language?: string;
  /** 0..1, how sure the recogniser was; absent when it does not say. */
  confidence?: number;
}

/** The microphone as the conversation uses it (voiceCapture.ts VoiceCapture). */
export interface ConversationMicrophone {
  open(): Promise<void>;
  listen(): void;
  setBargeIn(on: boolean): void;
  setEndSilence(ms: number): void;
  close(): void;
}

/** What the microphone reports to the conversation. */
export interface MicrophoneEvents {
  onSpeechStart(): void;
  /** Told after PAUSE_MS of silence. */
  onPause(snapshot: SpeechSnapshot): void;
  onResume(): void;
  onUtterance(utterance: Utterance | null): void;
}

/** How the message came about in time, by ConversationPorts.now(). */
export interface UtteranceTiming {
  /** When their voice ended, before the pause that ended the utterance. */
  speechEndedAt: number;
  /** That pause. */
  endSilenceMs: number;
  /** From the end of the utterance to its transcript: nothing when the early one was ready. */
  transcribeMs: number;
}

export interface SubmitContext {
  language?: string;
  /**
   * What the person had heard of an answer that was cut off, or never begun, because they spoke; empty
   * when that was not a word. Absent when the last answer was read to its end.
   */
  heardReply?: string;
  timing: UtteranceTiming;
}

/** Words said over the assistant's voice or its work, or after its wake word, for the judge of what they amount to. */
export interface WordsOver {
  text: string;
  during: "work" | "reply" | "call";
  /** What the assistant had been heard saying; after a call the wake word. */
  saying: string;
  /** What the person had said a moment before, which this may be the rest of. */
  before: string;
  /** What the turn waited for when they began to speak, an approval or a question: they may be answering it. */
  approval?: string;
}

/** What the turn waits on the person for. */
export interface OpenQuestion {
  id: string;
  /** "spoken": anything said answers it. "approval": see ApprovalAnswer. "screen": it is answered on the page only (a settings card). */
  kind: "spoken" | "approval" | "screen";
  /**
   * They know what it asks: something of it was heard, or questions are not read out. Of an approval
   * all of what would be done was heard: only then does a yes count.
   */
  known: boolean;
  /** An approval a spoken yes may give. */
  bySpeech?: boolean;
  /** It is being read out now, held or not. */
  reading?: boolean;
  /** One for the screen that is put to somebody else, whose chat an admin has open. */
  anothers?: boolean;
}

export interface ConversationPorts {
  openMicrophone(events: MicrophoneEvents): ConversationMicrophone;
  transcribe(audio: Blob, signal: AbortSignal): Promise<Transcript>;
  /** Never rejects: when it cannot tell, it says "message". */
  interpret(words: WordsOver, signal: AbortSignal): Promise<Interjection>;
  /** The assistant's voice (speechPlayer.ts). */
  voice: {
    /** What is being said now, held or not: an answer (or the question of a turn), a line of a running turn, or nothing. */
    speaking(): "reply" | "line" | null;
    hold(): void;
    goOn(): void;
    /** Ends what is being said, and what is being prepared or waits to be said. */
    stop(): void;
    /** Ends the answer being read, and leaves the one that waits. */
    stopReading(): void;
    heard(): string;
    /** An answer is there and waits for the person to have finished: nothing of it has been said. */
    waiting(): boolean;
  };
  turn: {
    running(): boolean;
    question(): OpenQuestion | null;
    /** How this approval was answered, when it was: by their click on this page (`here`), or anywhere. */
    answered(approvalId: string): { answer: "approve" | "refuse"; here: boolean } | null;
  };
  /** Sends a message that opens a turn. False when it did not go out, for which the page says why. */
  submit(text: string, context: SubmitContext): Promise<boolean>;
  /** Hands a message to the running turn. False when the turn did not get it. */
  addToTurn(text: string): Promise<boolean>;
  /** False when the answer came too late. */
  answer(questionId: string, text: string): Promise<boolean>;
  /** False when it was not taken: it had run out, or needs a click. */
  answerApproval(approvalId: string, answer: ApprovalAnswer): Promise<boolean>;
  /** Reads the turn's question out once more. */
  askAgain(questionId: string): void;
  stopTurn(): Promise<void>;
  /** The turn works on without saying how far it is. */
  quietTurn(): void;
  /** Marks something on the page or in sound: heard, taken into the running turn, approved, refused, only on the screen, an approval that had ended, failed. */
  signal(kind: "heard" | "added" | "approved" | "refused" | "onScreen" | "tooLate" | "failed", detail?: string): void;
  /** The wake word was heard so clearly that it can hardly have been anything else. */
  calledClearly(): boolean;
  /** The wake word was heard, and then nobody said anything to the assistant. noService: they may have, but what was said last could not be understood. */
  nobodyCame(why: { noService: boolean }): void;
  onPhase(phase: ConversationPhase): void;
  now(): number;
}

/** The silence after which what was said so far is transcribed: longer than the gaps within a sentence. */
export const PAUSE_MS = 350;
/** Below this the recogniser made words of a noise. A real "Ja" has been seen at 0.39. */
export const MIN_CONFIDENCE = 0.35;
/** A transcript less sure than this is held against the time it took to say. */
const DOUBTFUL_CONFIDENCE = 0.6;
/** Nobody speaks faster than this: a cough of 0.3 s comes back as "Vielen Dank.". */
const MAX_LETTERS_PER_SECOND = 20;
/** Shorter words are said within a moment, and are the ones the measured time is least exact for. */
const MIN_LETTERS_TO_TIME = 8;
/**
 * Speech this soon after a message may be the rest of it, its pause having been taken for the end: the
 * judge is told what the message was. Measured on 48 endings and 16 halts right after a request: without
 * it 12 endings were taken for something else and 5 halts missed, with it 6, five of them a thank-you or
 * the like, and none.
 */
export const BEFORE_MS = 5_000;

/** Words this soon after an approval has ended may still be about it: a click on "Deny", and then "No, leave it". */
export const AFTER_APPROVAL_MS = 3_000;

/**
 * What ended this short before their voice was noticed ended as they began to speak, and nobody has read
 * by then what took its place (composables/cardAnswer.ts).
 */
export const UNSEEN_MS = 600;

/**
 * The assistant's voice coming back through the loudspeaker falls silent with it: so soon after the
 * voice was held. Nobody who meant to say something has finished by then, but for a word or two.
 */
const ECHO_FADES_MS = 400;

/**
 * How long the transcript of an utterance is waited for, from its end: whatever is said meanwhile, a halt
 * included, and any answer wait for it too. Long enough for a recogniser that has to be loaded first.
 */
export const TRANSCRIBE_LIMIT_MS = 20_000;

/** So long whoever said the wake word has time to say something to the assistant. What they begin by then is heard to its end. */
export const CALL_MS = 15_000;

/** What `work` comes to. Rejects, and aborts it, when it takes longer than `ms`; `signal` aborts it as well. */
async function within<T>(ms: number, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`The speech service did not answer within ${ms / 1_000} s`));
      abort.abort();
    }, ms);
  });
  try {
    return await Promise.race([work(abort.signal), late]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Whether what was picked up over the voice was the voice itself: it ended when the voice was held, and
 * half of its words or more are the ones the voice had just said. The recogniser mishears the rest,
 * which is cut off on both sides.
 */
function isEcho(text: string, overlap: Overlap, speechEndedAt: number): boolean {
  if (speechEndedAt - overlap.at > ECHO_FADES_MS) return false;
  const words = wordsOf(text);
  const said = new Set(wordsOf(overlap.heard).slice(-words.length - 3));
  const own = words.filter((word) => said.has(word)).length;
  return own > 0 && own * 2 >= words.length;
}

/** Whether a transcript is what somebody said, and not what the recogniser made of a noise. */
function wasSaid({ text, confidence }: Transcript, speechMs: number): boolean {
  const letters = text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  if (letters === 0) return false;
  // "*Husten*", "[laughter]", "(Applaus)": the recogniser names the noise itself.
  if (/^(?:\*[^*]*\*|\[[^\]]*\]|\([^)]*\))[.!]?$/.test(text)) return false;
  if (confidence === undefined) return true;
  if (confidence < MIN_CONFIDENCE) return false;
  return confidence >= DOUBTFUL_CONFIDENCE || letters < MIN_LETTERS_TO_TIME || letters / (speechMs / 1_000) <= MAX_LETTERS_PER_SECOND;
}

interface EarlyTranscript {
  result: Promise<Transcript | null>;
  abort: AbortController;
}

/** The voice that was held when the person began to speak over it. */
interface Overlap {
  /** What had been heard of it by then. */
  heard: string;
  at: number;
}

/** What the turn waits for, as far as words can be about it. */
type Prompt = Pick<OpenQuestion, "id" | "kind" | "known">;
/** Nobody speaks of a question they have not heard, and a settings card has its own controls. */
const canBeSpokenOf = ({ kind, known, anothers }: OpenQuestion): boolean => kind === "approval" || (known && (kind === "spoken" || anothers === true));

/** What was going on when the person began to speak. */
interface Begun {
  at: number;
  overlap: Overlap | null;
  /** What they speak over: an answer or a question being read, the work on their request, or nothing. */
  during: "reply" | "work" | null;
  /** What the turn waited for then, or had until a moment before (`over`): what they say may be about that. */
  prompt: (Prompt & { over: boolean }) | null;
  /** The turn had a question to be read: what was heard over then was that, and no answer. */
  asked: boolean;
}

/** An utterance that has ended. */
interface Said extends Begun {
  utterance: Utterance;
  early: EarlyTranscript | null;
  endedAt: number;
  speechEndedAt: number;
}

export class VoiceConversation {
  private microphone: ConversationMicrophone | null = null;
  private current: ConversationPhase = "off";
  private early: EarlyTranscript | null = null;
  /** The utterance under way. */
  private begun: Begun | null = null;
  /** The voice was held for the person, and nothing they said has ended it yet. */
  private held = false;
  /** When the voice of the utterance under way last fell silent. */
  private silentSince: number | null = null;
  /** Utterances ended and not dealt with yet. */
  private pending = 0;
  private queue: Promise<void> = Promise.resolve();
  /** What had been heard of an answer the person silenced, until they say what they want instead. */
  private silencedAt: string | null = null;
  /** The approval a yes was heard to that the recogniser was not sure of. */
  private doubtedYes: string | null = null;
  /** Their yes or no to an approval, given once they have nothing more under way. */
  private answered: { id: string; answer: "approve" | "refuse" } | null = null;
  /** A yes of theirs came too late: they are told once they have nothing more under way. */
  private missedYes = false;
  /** What was answered by voice last. The answer to a question is in their own words, as a change is. */
  private given: { id: string; answer: ApprovalAnswer } | null = null;
  /** What the turn waits for, as it was seen last. */
  private open: Prompt | null = null;
  /** What it waited for last and no longer does. */
  private ended: (Prompt & { at: number }) | null = null;
  /** The last thing they said that went to the assistant, and when it did: from then on the voice is silent. */
  private lastMessage: { text: string; endedAt: number; takenAt: number } | null = null;
  /** The wake word that began this talk. */
  private wakeWord: string | null = null;
  /** Somebody has said something to the assistant in it. */
  private spokenTo = false;
  /**
   * Nobody has said anything to the assistant since then. `over`: they had their time, which ended at `until`.
   * `lost`: what they said last could not be understood. `again`: they have been given their time once more for that.
   */
  private call: { until: number; over: boolean; lost: boolean; again: boolean; timer: ReturnType<typeof setTimeout> } | null = null;
  /** An answer or a question is being read to them. */
  private reading = false;
  /** From start() to stop(): what the microphone of an earlier one still reports is nobody's. */
  private session = {};
  /** Ends the understanding of what was said to the chat that was open. */
  private chat = new AbortController();
  private waiters: Array<() => void> = [];

  constructor(private readonly ports: ConversationPorts) {}

  get active(): boolean {
    return this.microphone !== null;
  }

  get phase(): ConversationPhase {
    return this.current;
  }

  private get hearing(): boolean {
    return this.begun !== null;
  }

  /** The person is speaking, or something they said is still being understood: nothing is to be said now. */
  get userHasFloor(): boolean {
    return this.hearing || this.pending > 0;
  }

  /** They are at their next words while what they said before is dealt with: not even that is to be told now. */
  get userGoesOn(): boolean {
    return this.hearing || this.pending > 1;
  }

  /** It was called by voice, and nobody has said anything to it by now. */
  get calledInVain(): boolean {
    return this.wakeWord !== null && !this.spokenTo;
  }

  /** Resolves once the person has nothing under way (at once when they have not), or the conversation ended. */
  whenQuiet(): Promise<void> {
    if (!this.active || !this.userHasFloor) return Promise.resolve();
    return new Promise((resolve) => { this.waiters.push(resolve); });
  }

  /**
   * Opens the microphone, and resolves with whether the conversation has begun. Rejects when it cannot be had.
   * @param wakeWord what it was called with, when it was called by voice
   */
  async start(wakeWord?: string): Promise<boolean> {
    if (this.microphone) return false;
    const session = {};
    this.session = session;
    this.wakeWord = wakeWord ?? null;
    this.spokenTo = false;
    const microphone = this.ports.openMicrophone({
      onSpeechStart: () => { if (this.session === session) this.speechStarted(); },
      onPause: (snapshot) => { if (this.session === session) this.speechPaused(snapshot); },
      onResume: () => { if (this.session === session) this.speechResumed(); },
      onUtterance: (utterance) => { if (this.session === session) this.speechEnded(utterance); },
    });
    this.microphone = microphone;
    try {
      await microphone.open();
    } catch (error) {
      // Ended by then, and nobody waits for it any more.
      if (this.session !== session) return false;
      this.stop();
      throw error;
    }
    // Ended while the browser was still asking for permission.
    if (this.session !== session) {
      microphone.close();
      return false;
    }
    if (wakeWord) this.waitForThem();
    microphone.listen();
    this.sync();
    return true;
  }

  /** From now on they have their time to say something. */
  private waitForThem(again = this.call?.again ?? false): void {
    const lost = this.call?.lost ?? false;
    this.endCall();
    const call = { until: this.ports.now() + CALL_MS, over: false, lost, again, timer: setTimeout(() => {
      call.over = true;
      this.endIfNobodyCame();
    }, CALL_MS) };
    this.call = call;
  }

  /** Somebody speaks to the assistant, or nobody does any more. */
  private endCall(): void {
    clearTimeout(this.call?.timer);
    this.call = null;
  }

  private endIfNobodyCame(): void {
    const { call, begun } = this;
    if (!call?.over || this.pending > 0 || (begun && begun.at < call.until)) return;
    // It has told or asked them something meanwhile, and they may be about to answer. That it could not understand
    // them once more is no such thing: it would be told after each passage a television has.
    const speaking = this.ports.voice.speaking();
    if (speaking === "reply" || (speaking === "line" && !call.lost)) this.waitForThem();
    else this.ports.nobodyCame({ noService: call.lost });
  }

  /**
   * What somebody said after the call is lost. The service may only have had to wake up: they have their time once
   * more to say it again. However much is lost after that, they are heard until it is over.
   */
  private lostWords(): void {
    const { call } = this;
    if (!call) return;
    call.lost = true;
    if (!call.again) this.waitForThem(true);
  }

  stop(): void {
    this.session = {};
    this.dropEarly();
    this.microphone?.close();
    this.microphone = null;
    this.begun = null;
    this.held = false;
    this.reading = false;
    this.wakeWord = null;
    this.endCall();
    this.forget();
    this.setPhase("off");
    this.wake();
  }

  /**
   * Another chat is open: what was said to the one before is not for this one, nor what was heard there.
   * The microphone stays open, and a sentence the person is in the middle of is said to this chat.
   */
  changeChat(): void {
    if (!this.microphone) return;
    if (this.begun) this.begun = { at: this.begun.at, overlap: null, during: null, prompt: null, asked: false };
    this.held = false;
    this.forget();
    this.settle();
  }

  private forget(): void {
    this.chat.abort();
    this.chat = new AbortController();
    this.pending = 0;
    this.queue = Promise.resolve();
    this.silencedAt = null;
    this.doubtedYes = null;
    this.answered = null;
    this.missedYes = false;
    this.given = null;
    this.open = null;
    this.ended = null;
    this.lastMessage = null;
  }

  /** The last answer has been heard to its end after all: read again, say. */
  answerHeard(): void {
    this.silencedAt = null;
  }

  /** Puts the phase and the microphone's thresholds in line with the turn and the voice. Call it when either changes. */
  sync(): void {
    if (!this.microphone) return;
    this.notePrompt();
    // Another turn, by whatever way it was opened: its answer is the last one from now on.
    if (this.ports.turn.running()) this.silencedAt = null;
    const speaking = this.ports.voice.speaking();
    // It has been read to its end: only from here on do they have their time to say something to it.
    if (this.reading && speaking !== "reply" && this.call) this.waitForThem();
    this.reading = speaking === "reply";
    // The assistant's own voice comes back through the loudspeaker, whatever it says.
    this.microphone.setBargeIn(speaking !== null && !this.hearing);
    if (this.hearing) this.setPhase("hearing");
    else if (this.pending > 0) this.setPhase("transcribing");
    else if (speaking === "reply") this.setPhase("speaking");
    else this.setPhase(this.ports.turn.running() && !this.ports.turn.question() ? "thinking" : "listening");
  }

  private setPhase(phase: ConversationPhase): void {
    if (phase === this.current) return;
    this.current = phase;
    this.ports.onPhase(phase);
  }

  /**
   * What the person said has been dealt with, or they fell silent: the voice held for them goes on once
   * they have nothing more under way. Something said after a "mhm" decides over the voice itself.
   */
  private settle(): void {
    if (this.answered && !this.userHasFloor) {
      this.enqueue((signal) => this.giveAnswer(signal));
      return;
    }
    if (this.missedYes && !this.userHasFloor) {
      this.missedYes = false;
      if (this.ports.turn.running()) this.ports.signal("tooLate");
    }
    if (this.held && !this.userHasFloor) {
      this.held = false;
      this.ports.voice.goOn();
    }
    this.sync();
    this.wake();
    this.endIfNobodyCame();
  }

  private silence(): void {
    this.held = false;
    this.ports.voice.stop();
  }

  private wake(): void {
    if (this.active && this.userHasFloor) return;
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  /** Keeps what the turn waits for, and what it waited for last. */
  private notePrompt(): void {
    const question = this.ports.turn.question();
    if (this.open && this.open.id !== question?.id) {
      this.ended = { ...this.open, at: this.ports.now() };
      this.open = null;
    }
    if (question && canBeSpokenOf(question)) this.open = { id: question.id, kind: question.kind, known: question.known };
  }

  /** What this was answered with by voice, or on any page, when it was. */
  private answerTo(id: string): ApprovalAnswer | null {
    return (this.given?.id === id ? this.given.answer : null) ?? this.ports.turn.answered(id)?.answer ?? null;
  }

  /** What they themselves answered it with here, by voice or by a click. */
  private ownAnswer(id: string): ApprovalAnswer | null {
    const click = this.ports.turn.answered(id);
    return this.given?.id === id ? this.given.answer : click?.here ? click.answer : null;
  }

  /** What words that begin at `at` may be about: what the turn waits for, or what it waited for until a moment before. */
  private promptSpokenOf(question: OpenQuestion | null, during: Begun["during"], at: number): Begun["prompt"] {
    const { ended } = this;
    // Negative when the clock was set back.
    const since = ended ? at - ended.at : -1;
    const unseen = since >= 0 && since < UNSEEN_MS;
    if (question && canBeSpokenOf(question) && !unseen) {
      // Their yes is on its way to the server, and what they say next is about what it sets going.
      if (this.ownAnswer(question.id) === "approve") return null;
      return { id: question.id, kind: question.kind, known: question.known, over: false };
    }
    // What is said over an answer is about the answer.
    if (!ended || since < 0 || (during !== "work" && !question)) return null;
    if (!unseen && (ended.kind !== "approval" || during !== "work" || since > AFTER_APPROVAL_MS)) return null;
    // After their own yes a no is a halt to what that set going, and after words of their own it is about those.
    const own = this.ownAnswer(ended.id);
    return own === "approve" || own === "change" ? null : { id: ended.id, kind: ended.kind, known: ended.known, over: true };
  }

  // ── What the microphone hears ───────────────────────────────────────────

  private speechStarted(): void {
    const { voice, turn } = this.ports;
    this.silentSince = null;
    const speaking = voice.speaking();
    if (speaking !== null) {
      voice.hold();
      this.held = true;
    }
    const at = this.ports.now();
    this.notePrompt();
    const question = turn.question();
    const during = speaking === "reply" ? "reply" : turn.running() || voice.waiting() ? "work" : null;
    this.begun = {
      at,
      overlap: speaking === null ? null : { heard: voice.heard(), at },
      during,
      prompt: this.promptSpokenOf(question, during, at),
      asked: question?.kind === "spoken" || question?.bySpeech === true,
    };
    this.sync();
  }

  private speechPaused(snapshot: SpeechSnapshot): void {
    this.dropEarly();
    this.silentSince = this.ports.now() - PAUSE_MS;
    const abort = new AbortController();
    // Failing is no matter: the whole utterance is transcribed when it ends.
    const result = this.ports.transcribe(snapshot.audio, abort.signal).catch(() => null);
    const early = { result, abort };
    this.early = early;
    void result.then((transcript) => {
      if (transcript && this.early === early) this.microphone?.setEndSilence(endSilenceFor(transcript.text));
    });
  }

  private speechResumed(): void {
    this.silentSince = null;
    this.dropEarly();
  }

  private dropEarly(): void {
    this.early?.abort.abort();
    this.early = null;
  }

  private speechEnded(utterance: Utterance | null): void {
    const { begun, early } = this;
    this.begun = null;
    this.early = null;
    if (!begun) return;
    if (!utterance) {
      // A cough, a click.
      early?.abort.abort();
      this.settle();
      return;
    }
    if (!begun.overlap) this.ports.signal("heard");
    const endedAt = this.ports.now();
    const said: Said = { ...begun, utterance, early, endedAt, speechEndedAt: this.silentSince ?? endedAt };
    this.enqueue((signal) => this.takeUtterance(said, signal));
  }

  /** Does `work` once what came before it is dealt with, unless the chat it was for is gone by then. It never rejects. */
  private enqueue(work: (signal: AbortSignal) => Promise<void>): void {
    this.pending += 1;
    this.sync();
    const { signal } = this.chat;
    this.queue = this.queue.then(() => (signal.aborted ? undefined : work(signal))).then(() => {
      if (signal.aborted) return;
      this.pending -= 1;
      this.settle();
    });
  }

  // ── What it amounts to ──────────────────────────────────────────────────

  private async takeUtterance(said: Said, signal: AbortSignal): Promise<void> {
    const { overlap } = said;
    try {
      const transcript = await this.transcriptOf(said, signal);
      if (signal.aborted) return;
      if (this.call) this.call.lost = false;
      if (!transcript || (overlap && isEcho(transcript.text, overlap, said.speechEndedAt))) return;
      await this.act(transcript, said, signal);
    } catch (error) {
      if (signal.aborted) return;
      // Something was said after their yes, and nobody knows what.
      this.takeBackYes();
      this.ports.signal("failed", error instanceof Error ? error.message : String(error));
      this.lostWords();
    }
  }

  /** What was said, or null when it was nothing anybody said. */
  private async transcriptOf({ utterance, early }: Said, chat: AbortSignal): Promise<Transcript | null> {
    const transcript = await within(TRANSCRIBE_LIMIT_MS, chat, async (signal) => {
      signal.addEventListener("abort", () => early?.abort.abort(), { once: true });
      const ready = early && !utterance.sinceSnapshot ? await early.result : null;
      if (ready) return ready;
      early?.abort.abort();
      signal.throwIfAborted();
      return await this.ports.transcribe(utterance.audio, signal);
    });
    const said = { ...transcript, text: transcript.text.trim() };
    return wasSaid(said, utterance.speechMs) ? said : null;
  }

  /** What they say, without the wake word before it. Later on in the talk one of a single word may as well be a part of that: "Computer kaufen". */
  private withoutTheCall(words: string): string {
    if (this.wakeWord === null) return words;
    const rest = withoutCall(words, this.wakeWord);
    return rest && this.spokenTo && !/\s/.test(this.wakeWord) ? words : rest;
  }

  /** Does what the words ask for. Whatever does not silence the held voice lets it go on afterwards. */
  private async act({ text: words, language, confidence }: Transcript, said: Said, signal: AbortSignal): Promise<void> {
    const { voice, turn } = this.ports;
    const { overlap, endedAt, speechEndedAt, prompt } = said;
    const text = this.withoutTheCall(words);
    if (!text) {
      // Only called, or called once more: it listens already.
      if (this.call) this.waitForThem();
      return;
    }
    // The first words are theirs when they begin with the call, and that was clear: two have heard it then.
    const doubtful = this.call !== null && !(text !== words && this.ports.calledClearly());
    if (doubtful) {
      const meaning = await this.ports.interpret({ text: words, during: "call", saying: this.wakeWord ?? "", before: "", ...(prompt ? { approval: prompt.id } : {}) }, signal);
      if (signal.aborted || meaning === "backchannel") return;
    }
    this.endCall();
    this.spokenTo = true;
    const heard = overlap?.heard ?? "";
    const context: SubmitContext = {
      ...(language ? { language } : {}),
      timing: { speechEndedAt, endSilenceMs: endedAt - speechEndedAt, transcribeMs: this.ports.now() - endedAt },
    };
    const note = () => { this.lastMessage = { text, endedAt, takenAt: this.ports.now() }; };
    const question = turn.question();
    if (question?.kind === "spoken" && question.id === prompt?.id) {
      // Over the question itself a hum is no answer, and a halt ends only the reading. Once it has been
      // read, anything is the answer, and at once.
      const meaning = said.during === "reply" ? await this.ports.interpret({ text, during: "reply", saying: heard, before: "" }, signal) : "message";
      if (signal.aborted || meaning === "backchannel") return;
      this.silence();
      if (meaning !== "message") return;
      note();
      this.given = { id: question.id, answer: "change" };
      // Over by now, or by the time it gets there: the turn went on without it, and has it as a message.
      const taken = turn.question()?.id === question.id && await this.ports.answer(question.id, text);
      if (!taken && !signal.aborted) await this.send(text, context, signal);
      return;
    }
    if (!said.during && !turn.running() && !voice.waiting()) {
      // Nothing was under way: an ordinary message. A line still being said belonged to the turn before.
      const heardReply = this.silencedAt;
      if (overlap) this.silence();
      note();
      await this.send(text, { ...context, ...(heardReply !== null ? { heardReply } : {}) }, signal);
      return;
    }

    // A question of the turn's they had not heard a word of was not what they spoke over. It is still to be read.
    const unheardQuestion = (question?.kind === "spoken" || question?.bySpeech === true) && said.during === "reply" && !heard;
    // Nor was a voice that a message of theirs had already ended: they speak to what came of that message.
    const ended = this.lastMessage !== null && said.at < this.lastMessage.takenAt;
    const during = said.during === "reply" && !unheardQuestion && !ended ? "reply" : "work";
    const before = during === "work" && this.lastMessage && said.at - this.lastMessage.endedAt < BEFORE_MS ? this.lastMessage.text : "";
    const meaning = await this.ports.interpret({ text, during, saying: ended ? "" : heard, before, ...(prompt ? { approval: prompt.id } : {}) }, signal);
    if (signal.aborted || meaning === "backchannel") return;
    // Nor is a yes the first time after a wake word that somebody on the telephone may have seemed to say.
    const sure = !doubtful && (confidence === undefined || confidence >= DOUBTFUL_CONFIDENCE);
    // What the turn waits for by now. What came up only while they spoke is not what they were speaking of.
    const open = turn.question();
    const still = open?.id === prompt?.id ? open : null;
    const approval = still?.kind === "approval" ? still : null;
    if (approval && (meaning === "approve" || meaning === "refuse" || meaning === "change")) {
      await this.takeApproval(meaning, text, note, { ...approval, known: prompt!.known, sure }, signal);
      return;
    }
    if (prompt?.kind === "approval" && (meaning === "approve" || meaning === "refuse")) {
      // Begun before the turn had their wish: a yes says that wish once more, and a no is handed on like it.
      const wished = this.given?.id === prompt.id && this.given.answer === "change";
      if (!wished) this.takeLate(meaning, prompt, sure);
      if (!wished || meaning === "approve") return;
    }
    if (prompt?.kind === "screen" && (meaning === "approve" || meaning === "refuse")) {
      // Somebody else's question: a yes or no of theirs is no answer to it, and no halt to that person's work.
      if (!still) return;
      this.silence();
      this.ports.signal("onScreen");
      return;
    }
    this.doubtedYes = null;
    if (meaning === "cancel" && turn.running()) {
      // Everything is called off, the approval with it.
      this.answered = null;
      this.silence();
      await this.ports.stopTurn();
      return;
    }
    if (meaning === "quiet") {
      // The turn may have ended meanwhile: its answer is not the talking they are tired of.
      if (!turn.running()) return;
      if (!unheardQuestion) this.silence();
      this.ports.quietTurn();
      return;
    }
    // A yes they go on from with something else is asked for once more. A no stays one.
    const tookBack = this.takeBackYes();
    const unread = voice.waiting();
    // What they had heard of the answer that ends here, if one does.
    const heardReply = unread ? "" : during === "reply" && !said.asked ? heard : null;
    // A yes or no to a question that is over is handed on like other words: the turn went on without it. With
    // no turn left a no is one to the talking, and so is calling everything off.
    if (meaning === "stop" || ((meaning === "refuse" || meaning === "cancel") && !turn.running())) {
      if (unread && during === "reply" && heard) {
        // An older answer read again: the new one that came meanwhile is not what they have heard enough of.
        this.held = false;
        voice.stopReading();
        return;
      }
      this.silence();
      // "Wait a moment": the turn waits for them as it is, or has its answer since. A halt would have been a
      // no, or a cancel.
      if (prompt && !prompt.over && turn.running()) return;
      // Over an answer, one read again while the next is worked on included, they have heard enough of it.
      if (turn.running()) {
        if (during === "work") await this.ports.stopTurn();
      } else if (heardReply !== null) this.silencedAt = heardReply;
      return;
    }
    if (!unheardQuestion || unread) this.silence();
    note();
    const cutAt = heardReply ?? this.silencedAt;
    // What only the screen can answer is not answered by voice, but what was said is not lost either.
    await this.send(
      text,
      { ...context, ...(cutAt !== null ? { heardReply: cutAt } : {}) },
      signal,
      open?.kind === "screen" || (open?.kind === "approval" && !open.bySpeech && !this.answered) ? "onScreen" : "added",
    );
    // It is still open, and what they said may have been a question about it. One that is about to be
    // read for the first time is not begun twice.
    if (approval?.bySpeech && !this.answered && !tookBack && !(unheardQuestion && !unread) && !signal.aborted) this.ports.askAgain(approval.id);
  }

  /** Whether they had said yes to an approval that is not given yet: it is asked for once more, while it waits. */
  private takeBackYes(): boolean {
    if (this.answered?.answer !== "approve") return false;
    const { id } = this.answered;
    this.answered = null;
    if (this.ports.turn.question()?.id === id) this.ports.askAgain(id);
    else this.missYes(id);
    return true;
  }

  /** Answers an approval with what they said to it. */
  private async takeApproval(
    answer: ApprovalAnswer, text: string, note: () => void,
    { id, bySpeech, known, reading, sure }: OpenQuestion & { sure: boolean }, signal: AbortSignal,
  ): Promise<void> {
    if (answer === "approve") {
      // "Yes. Go ahead."
      if (this.answered?.answer === "approve") return;
      this.answered = null;
      if (!bySpeech) {
        this.silence();
        this.ports.signal("onScreen");
        return;
      }
      // Over the reading: it goes on, and they can say yes once they have heard it.
      if (!known && reading) return;
      // Not heard in full, or hardly understood: it is read once more. The second such yes in a row is one.
      if (!known || (!sure && this.doubtedYes !== id)) {
        if (known) this.doubtedYes = id;
        this.ports.askAgain(id);
        return;
      }
    }
    else this.doubtedYes = null;
    this.silence();
    note();
    if (answer !== "change") {
      this.answered = { id, answer };
      return;
    }
    // A no that came before it stays one when the turn does not get what is to be different.
    const refused = this.answered?.answer === "refuse" ? this.answered : null;
    this.answered = null;
    // First the words, so that the turn finds them when the refusal lets it go on.
    if (!await this.ports.addToTurn(text)) {
      if (!signal.aborted) this.answered = refused;
      this.ports.signal("failed");
      return;
    }
    this.given = { id, answer };
    await this.ports.answerApproval(id, answer);
    if (!signal.aborted) this.ports.signal("added");
  }

  /**
   * A yes or a no to an approval that has ended as they spoke, or just before: by a click, on another
   * device, with its time. It is still one to that step alone: a no that met a click on "Deny" was taken
   * for a halt, and ended the whole turn.
   */
  private takeLate(answer: "approve" | "refuse", { id, known }: Prompt, sure: boolean): void {
    // It may still wait at the server (giveAnswer): a yes that would not have counted is not sent there.
    if (answer === "refuse" || (known && sure)) this.answered = { id, answer };
    else this.missYes(id);
  }

  /** Their yes came to nothing, which they have to know unless it has that answer anyway. */
  private missYes(id: string): void {
    if (this.answerTo(id) !== "approve") this.missedYes = true;
  }

  private async giveAnswer(signal: AbortSignal): Promise<void> {
    const { answered } = this;
    if (!answered) return;
    this.answered = null;
    if (!this.ports.turn.running()) return;
    if (this.answerTo(answered.id) === answered.answer) {
      // It has that answer already. After a no they hear that it was this step alone: so soon after a click
      // on "Deny" a mere "Stop!" is one, too.
      if (answered.answer === "refuse") this.ports.signal("refused");
      return;
    }
    // The server is asked even when the page shows another one by now, or none: this one may still
    // wait there, and if it has run out they have to be told. So they have when a click said the opposite.
    this.given = answered;
    try {
      const taken = await this.ports.answerApproval(answered.id, answered.answer);
      if (signal.aborted) return;
      if (!taken) this.given = null;
      this.ports.signal(!taken ? "failed" : answered.answer === "approve" ? "approved" : "refused");
    } catch (error) {
      if (signal.aborted) return;
      this.given = null;
      this.ports.signal("failed", error instanceof Error ? error.message : String(error));
    }
  }

  /** To the running turn when there is one by now, else as a message of its own. */
  private async send(text: string, context: SubmitContext, chat: AbortSignal, taken: "added" | "onScreen" = "added"): Promise<void> {
    const toTurn = this.ports.turn.running();
    const sent = toTurn ? await this.ports.addToTurn(text) : await this.ports.submit(text, context);
    if (!sent) {
      // The next message to this chat tells of the answer that was cut off instead.
      if (!chat.aborted && !this.ports.turn.running()) this.silencedAt = context.heardReply ?? null;
      this.ports.signal("failed");
    } else if (toTurn) this.ports.signal(taken);
  }
}
