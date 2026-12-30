/**
 * The chat's voice: what the assistant says and plays while a turn runs and when it answers, the
 * microphone, and the hands-free conversation that joins the two.
 *
 * With speech on, a turn starts with a tone (and, for a spoken request, a short acknowledgement),
 * names the kinds of work it reaches when it runs longer (turnNarrator.ts), calls the user with a
 * tone and a line when it waits on them, and ends with a tone and its answer read aloud — in full
 * when it is short, as a summary when it is long, with the full text a click away. Stop silences
 * all of it, and an answer is read only when it is this turn's.
 *
 * In a conversation the microphone stays open, while a turn runs too (voiceConversation.ts). A
 * message that was spoken is marked as such, so its answer opens with what a person would say; that
 * opening is what is read, and the rest stays on the screen.
 */

import { useStorage } from "@vueuse/core";
import { computed, onBeforeUnmount, ref, shallowRef, watch, type Ref } from "vue";
import { useGatewayStore, type ChatMessage, type SpokenMark, type VoiceTiming } from "@/stores/gateway";
import { useMultimodalStore } from "@/stores/multimodal";
import type { HeardSound } from "@/desktop/bridge";
import { screenLocked } from "@/desktop/screenLock";
import { browserLanguage, chatText } from "@/composables/chatText";
import { turnLanguage, turnText } from "@/composables/turnText";
import { playEarcon, unlockAudio, webAudioSink, type Earcon } from "./audioOutput";
import { approvalQuestion, contentWasHeard, type ApprovalQuestion } from "./approvalQuestion";
import { browserVoice } from "./browserVoice";
import { UNKNOWN_END_SILENCE_MS } from "./endpointing";
import { PhraseBook, phrasesFor, spokenPhraseLanguage, type PhraseKind } from "./speechPhrases";
import { SpeechPlayer, type SpeakOutcome, type SpeechActivity, type SpeechPriority, type SpeechTiming } from "./speechPlayer";
import { ScreenAwake } from "./screenAwake";
import { detectLanguage, isShortForSpeech, languageCode, leadSentences, spokenOpening, toSpeakableText } from "./speechText";
import { spokenQuestion } from "./spokenQuestion";
import { TurnNarrator } from "./turnNarrator";
import type { Milestone } from "./speechPhrases";
import { lastAssistantMessage, turnOutcome } from "./turnOutcome";
import { VoiceCapture, type Utterance } from "./voiceCapture";
import { PAUSE_MS, VoiceConversation, type ConversationPhase, type OpenQuestion, type Transcript, type UtteranceTiming } from "./voiceConversation";

/** What a running turn makes heard: spoken lines and tones, tones only, or nothing until its answer. */
export type SpeechUpdates = "voice" | "tones" | "off";
/** The language speech is transcribed in; "auto" lets the speech service tell. */
export type SttLanguage = "auto" | "de" | "en" | "pl";
export type VoicePhase = ConversationPhase;

export interface SpokenReply {
  messageId: string;
  /** The whole answer as it is spoken. */
  fullText: string;
  /** What was said: the answer, its opening, or its summary. */
  spokenText: string;
  /** Less than the whole answer was said. */
  summarized: boolean;
  language: string;
}

export type RecordingOutcome =
  | { kind: "transcribed"; text: string; language?: string }
  | { kind: "empty" }
  | { kind: "error"; message: string };

interface TurnRecord {
  sessionId: string | null;
  narrator: TurnNarrator;
  /** The newest assistant message before the turn: its answer is one after it. */
  previousAssistantId: string | null;
  language: string;
  /** What the person asked for, with what they have added by voice since: a word about a part of it is no halt. */
  request: string;
  startedAt: number;
  /** The message that opened it was spoken; its times, when the conversation took them. */
  spoken: { timing?: UtteranceTiming } | null;
  /** Whether to acknowledge the request is decided: it was, or something else told of the work. */
  acknowledged: boolean;
  ackSpoken: boolean;
  /** The person wants no word about how far it is: its questions and its answer only. */
  quiet: boolean;
}

/** An exchange by voice, up to its answer. */
interface SpokenExchange {
  sessionId: string | null;
  timing: UtteranceTiming;
  startedAt: number;
  answeredAt: number;
  ackSpoken: boolean;
}

/** A message that was spoken, from its transcript to the turn it opens. */
interface SpokenMessage {
  text: string;
  language: string | null;
  heardReply?: string;
  timing?: UtteranceTiming;
}

/** The speech service unloads an idle voice after five minutes; it is used again before that. */
const WARM_EVERY_MS = 4 * 60_000;
/** A summary that takes longer than this is not waited for: the answer's opening is read instead. */
const SUMMARY_TIMEOUT_MS = 12_000;
/** A spoken request is acknowledged once its turn does some work, and not before this. */
const ACK_AFTER_MS = 1_500;
/** Without a sign of work it is acknowledged after this: silence reads as not having been heard. */
const ACK_LATEST_MS = 4_000;
const MAX_SUMMARIES = 16;
/** The label of a turn's question while it is read out. */
const QUESTION = "question";
/** The lines that tell what became of something the person said. */
const OF_THEIR_WORDS: ReadonlySet<PhraseKind> = new Set(["understood", "approved", "refused", "onScreen", "notTaken"]);
/** The figure on the desktop comes with the answer, and is in sight a moment after that. */
const COMES_MS = 2_000;
/** A line about their words that has not begun by then is left out: the answer and the turn's questions wait for it. */
const LINE_BEGINS_MS = 8_000;
/** As many of the microphone's levels in a row as start an utterance over the voice (vad.ts startMs, some 43 ms each). */
const ECHO_LEVELS = 3;

/** The assistant was called by its wake word, which something else has heard. */
export interface SpokenCall {
  word: string;
  /** What was said since. */
  sound(): Promise<HeardSound | null>;
  /** The conversation is over again, and nobody has said anything to the assistant. cannotHear: they may have, but there is no microphone, or what was said last could not be understood. */
  inVain(how: { cannotHear: boolean }): void;
}

export interface UseVoiceOptions {
  ttsAvailable: Ref<boolean>;
  /** Sends what the user said in a conversation. False when it did not go out, for which the page has said why. */
  submit(text: string): Promise<boolean>;
  /** Puts a transcript in the composer (the mic button, a wake word, an audio file). */
  appendToComposer(text: string): void;
  /** The silence that ends a recording from the mic button. */
  recordSilenceMs: Ref<number>;
  /** The page shows an answer as a caption (the stage): what a check noted at its end is said, as it is shown. */
  notes?: boolean;
  /** Whether the person has the page before them. The figure on the desktop may be hidden: it says nothing then, and its microphone is closed. */
  heard?: Readonly<Ref<boolean>>;
  /** The page has no switch for reading aloud: it answers in the way it was asked, typed or spoken. */
  noSwitch?: boolean;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useVoice(options: UseVoiceOptions) {
  const gateway = useGatewayStore();
  const multimodal = useMultimodalStore();

  const speakEnabled = useStorage<boolean>("sai_speak_reply", false);
  const speechUpdates = useStorage<SpeechUpdates>("sai_speech_updates", "voice");
  const sttLanguage = useStorage<SttLanguage>("sai_stt_language", "auto");
  const conversation = ref(false);
  /** What was asked last was spoken, or they talked with it since. */
  const spokenTo = ref(false);
  const readsAloud = computed(() => conversation.value || (options.noSwitch ? spokenTo.value : speakEnabled.value));
  const phase = ref<VoicePhase>("off");
  const activity = shallowRef<SpeechActivity | null>(null);
  const preparingReply = ref(false);
  const lastReply = ref<SpokenReply | null>(null);
  const micLevel = ref(0);
  const recording = ref<"idle" | "recording" | "processing">("idle");
  const notice = ref("");
  /** From a turn's start until its answer was read out, or it is clear that nothing is. */
  const answerDue = ref(false);
  /** Somebody speaks, or will as soon as the running turn has ended: a reload would cut that off. */
  const busy = computed(() => conversation.value || recording.value !== "idle" || activity.value !== null || preparingReply.value
    || (readsAloud.value && answerDue.value));

  const phrases = new PhraseBook();
  const player = new SpeechPlayer({
    synthesize: (text, language, signal) => gateway.streamSpeech({ text, language }, { signal }),
    sink: webAudioSink,
    fallback: browserVoice,
    serviceAvailable: () => options.ttsAvailable.value,
    onTiming: (timing) => noteTiming(timing),
  });
  const unsubscribe = player.onChange((next) => { activity.value = next; });

  /** The spoken exchange whose answer is being read, until its times are noted. */
  let timedReply: (SpokenExchange & { speakingAt: number; held: number; wentOn: number; loudestLevel: number }) | null = null;
  let echoLevels: number[] = [];

  /**
   * Notes how much of the answer comes back through the loudspeaker: the loudest the microphone was, for
   * as long as it takes to interrupt, while the answer was heard and nobody spoke. The newest level waits
   * for the one after it, by which it is known whether somebody began to speak.
   */
  function noteEcho(level: number): void {
    if (!timedReply || !player.sounding) {
      echoLevels = [];
      return;
    }
    const earlier = echoLevels.slice(-ECHO_LEVELS);
    echoLevels = [...earlier, level];
    if (earlier.length === ECHO_LEVELS) timedReply.loudestLevel = Math.max(timedReply.loudestLevel, Math.min(...earlier));
  }

  function noteTiming(timing: SpeechTiming): void {
    const reply = timedReply;
    timedReply = null;
    if (!reply) return;
    const report: VoiceTiming = {
      endSilenceMs: reply.timing.endSilenceMs,
      transcribeMs: reply.timing.transcribeMs,
      answerMs: reply.answeredAt - reply.startedAt,
      // What the person waited: from their last word to the answer's first. Nothing when it had none.
      ...(timing.pieces > 0 ? {
        synthesisMs: timing.synthesisMs,
        firstSoundMs: reply.speakingAt + timing.synthesisMs - reply.timing.speechEndedAt,
        longestGapMs: timing.longestGapMs,
      } : {}),
      pieces: timing.pieces,
      held: reply.held,
      wentOn: reply.wentOn,
      loudestLevel: Math.round(reply.loudestLevel * 100),
      interrupted: timing.stopped,
      ackSpoken: reply.ackSpoken,
    };
    void gateway.reportVoiceTiming(reply.sessionId, report);
  }

  // ── Language ────────────────────────────────────────────────────────────
  const lastLanguage = ref<string | null>(null);
  const defaultLanguage = () => languageCode(multimodal.config.tts.defaultLanguage) ?? "en";
  const preferredLanguage = () => lastLanguage.value ?? defaultLanguage();
  /** The newest transcript on its way into a message: into the composer, or sent by the conversation. */
  let spokenMessage: SpokenMessage | null = null;

  const locked = screenLocked();
  /** Whoever is at a locked screen need not be the person who is signed in: it neither speaks to them nor listens. */
  const heard = () => !locked.value && (options.heard?.value ?? true);
  const audible = () => heard() && readsAloud.value;

  function tone(kind: Earcon): void {
    if (audible() && speechUpdates.value !== "off") playEarcon(kind);
  }

  /** What became of something the person said is being told: no line about the work takes its place. */
  let telling: Promise<unknown> | null = null;

  function say(kind: PhraseKind, language: string, priority: SpeechPriority = "progress"): void {
    // Nobody is talked over. What became of their words is told while those are still being dealt with.
    const ofTheirWords = OF_THEIR_WORDS.has(kind);
    if (!audible() || (ofTheirWords ? talk.userGoesOn : talk.userHasFloor)) return;
    const phrase = phrases.pick(kind, language);
    const said = player.speak({ text: phrase.text, language: phrase.language, priority, label: phrase.text });
    if (!ofTheirWords) return;
    const late = window.setTimeout(() => { if (telling === told && !player.sounding && !activity.value?.paused) player.stop(priority); }, LINE_BEGINS_MS);
    const told = said.finally(() => {
      window.clearTimeout(late);
      if (telling === told) telling = null;
    });
    telling = told;
  }

  // ── The answer ──────────────────────────────────────────────────────────
  let replyAbort: AbortController | null = null;
  /** Whether an answer is there and waits for the person to have finished speaking. */
  let answerWaiting = () => false;
  const summaries = new Map<string, string>();

  async function summaryOf(message: ChatMessage, signal: AbortSignal): Promise<string> {
    const cached = summaries.get(message.id);
    if (cached) return cached;
    const abort = new AbortController();
    const timer = window.setTimeout(() => abort.abort(), SUMMARY_TIMEOUT_MS);
    const onAbort = () => abort.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const maxSentences = multimodal.config.tts.speakReplySummaryMaxSentences ?? 3;
      const summary = toSpeakableText(await gateway.summarizeForSpeech({ text: message.content, maxSentences }, { signal: abort.signal }));
      if (!summary) throw new Error("The summary was empty");
      summaries.set(message.id, summary);
      while (summaries.size > MAX_SUMMARIES) summaries.delete(summaries.keys().next().value!);
      return summary;
    } finally {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Waits for the person to have finished, and with an answer until they were told what became of their
   * words; false when what they said, or anything else, ended this meanwhile.
   */
  async function floorIsFree(abort: AbortController, hasAnswer: () => boolean): Promise<boolean> {
    const waits = () => !abort.signal.aborted && hasAnswer();
    answerWaiting = waits;
    await talk.whenQuiet();
    while (telling && waits()) {
      await telling;
      await talk.whenQuiet();
    }
    if (answerWaiting === waits) answerWaiting = () => false;
    return !abort.signal.aborted;
  }

  /** Says a speakable text; the player writes it the way a voice needs it (spokenForm.ts). */
  function speakText(text: string, language: string, priority: SpeechPriority, label: string): Promise<SpeakOutcome> {
    return player.speak({ text, language, priority, label });
  }

  /**
   * Reads an answer aloud: a short one in full, a long one as a summary. The answer to a spoken
   * message opens with what is meant for the ear, and that opening is read: nothing is waited for.
   */
  async function speakReply(message: ChatMessage, opts: { spoken?: boolean; fallbackLanguage?: string; exchange?: SpokenExchange } = {}): Promise<void> {
    const fullText = toSpeakableText(message.content);
    if (!fullText) return;
    const language = detectLanguage(fullText) ?? opts.fallbackLanguage ?? preferredLanguage();
    dropReply();
    const abort = new AbortController();
    replyAbort = abort;
    let spokenText = fullText;
    let summarized = false;
    const opening = opts.spoken ? spokenOpening(message.content, { notes: options.notes }) : null;
    if (opening?.text && opening.rest && !opening.onlyNotes) {
      summarized = true;
      spokenText = opening.text;
    } else if (!isShortForSpeech(fullText)) {
      summarized = true;
      preparingReply.value = true;
      try {
        spokenText = await summaryOf(message, abort.signal);
      } catch {
        // Stopped, or replaced by another answer: nothing to say. Otherwise the summary failed or
        // took too long, and the answer's opening stands in for it.
        if (abort.signal.aborted) return;
        spokenText = `${leadSentences(fullText)} ${phrases.pick("fullAnswerInChat", language).text}`;
      } finally {
        if (replyAbort === abort) preparingReply.value = false;
      }
      if (opening?.onlyNotes) spokenText = `${spokenText} ${opening.text}`;
    }
    // The person may have begun to speak while the summary was made. What they say decides whether
    // this is still wanted: a stop or a new message aborts it.
    if (!await floorIsFree(abort, () => true)) return;
    lastLanguage.value = language;
    lastReply.value = { messageId: message.id, fullText, spokenText, summarized, language };
    // What is still being read ends here, and is told of before this answer's times are taken.
    player.stop();
    timedReply = opts.exchange ? { ...opts.exchange, speakingAt: Date.now(), held: 0, wentOn: 0, loudestLevel: 0 } : null;
    if (await readOut(spokenText, language, summarized ? "summary" : "answer") === "failed") {
      timedReply = null;
      notice.value = chatText.couldNotSpeak(browserLanguage());
    }
  }

  /** Reads the last answer, or what stands for it. */
  async function readOut(text: string, language: string, label: string): Promise<SpeakOutcome> {
    const outcome = await speakText(text, language, "reply", label);
    if (outcome === "done") talk.answerHeard();
    readAgainIfUnheard();
    return outcome;
  }

  /** Ends the preparing of an answer, and one that waits to be read. */
  function dropReply(): void {
    replyAbort?.abort();
    replyAbort = null;
    preparingReply.value = false;
  }

  /** Silences the answer, a summary being made for it, and any line under way. */
  function endSpeech(): void {
    noteQuestionHeard();
    dropReply();
    player.stop();
  }

  /** The progress lines that wait for the one before them are said for as long as this stays the same. */
  let queueOfLines = {};

  /** Silences everything, with the lines that wait. */
  function stopSpeaking(): void {
    queueOfLines = {};
    endSpeech();
  }

  function latestAnswer(): ChatMessage | undefined {
    for (let index = gateway.messages.length - 1; index >= 0; index -= 1) {
      const message = gateway.messages[index];
      if (message?.role === "assistant" && message.id !== "streaming" && !message.blocked && !message.progress && message.content.trim()) return message;
    }
    return undefined;
  }

  async function speakLatest(): Promise<void> {
    unlockAudio();
    const message = latestAnswer();
    if (message) await speakReply(message);
  }

  async function readFullReply(): Promise<void> {
    unlockAudio();
    const reply = lastReply.value;
    if (!reply) return;
    dropReply();
    lastReply.value = { ...reply, spokenText: reply.fullText, summarized: false };
    await readOut(reply.fullText, reply.language, "answer");
  }

  async function replay(): Promise<void> {
    unlockAudio();
    const reply = lastReply.value;
    if (!reply) return;
    await readOut(reply.spokenText, reply.language, reply.summarized ? "summary" : "answer");
  }

  function dismissReply(): void {
    if (activity.value?.priority === "reply" || preparingReply.value) return;
    lastReply.value = null;
  }

  function toggleSpeak(): void {
    unlockAudio();
    speakEnabled.value = !speakEnabled.value;
    if (speakEnabled.value) {
      followTurn();
      return;
    }
    stopSpeaking();
    if (conversation.value) stopConversation();
  }

  // ── The running turn ────────────────────────────────────────────────────
  let turn: TurnRecord | null = null;
  let narratorTimer: number | null = null;

  function lastUserText(): string {
    for (let index = gateway.messages.length - 1; index >= 0; index -= 1) {
      const message = gateway.messages[index];
      if (message?.role === "user") return message.content;
    }
    return "";
  }

  function waitingFor(): { key: string; approval: boolean } | null {
    if (gateway.pendingApproval) return { key: `approval:${gateway.pendingApproval.approvalId}`, approval: true };
    if (gateway.pendingInputRequest) return { key: `ask:${gateway.pendingInputRequest.inputId}`, approval: false };
    const card = gateway.sessionUserInputs[0];
    if (card) return { key: `card:${card.inputId}`, approval: false };
    if (gateway.pendingIntervention) return { key: `intervention:${gateway.pendingIntervention.reasonCode}`, approval: false };
    return null;
  }

  function stopNarrator(): void {
    if (narratorTimer !== null) window.clearInterval(narratorTimer);
    narratorTimer = null;
  }

  /** Tells of the running turn from here on, one that began before anything was to be heard included. */
  function followTurn(): void {
    if (!gateway.isLoading || !audible()) return;
    turn ??= turnRecord(null);
    answerDue.value = true;
    stopNarrator();
    narratorTimer = window.setInterval(tickNarrator, 1_000);
  }

  let approverNamed: { of: TurnRecord; approvalId: string } | null = null;
  /**
   * Whom the turn waits for, in place of the person: who only listens would not know whom to ask. Once for
   * each, as soon as it can be said: the wait may have begun before the voice followed this turn.
   */
  function nameApprover(current: TurnRecord): void {
    const awaited = gateway.awaitedApprover;
    if (!awaited || speechUpdates.value !== "voice" || activity.value || openQuestion()) return;
    if (approverNamed?.of === current && approverNamed.approvalId === awaited.approvalId) return;
    approverNamed = { of: current, approvalId: awaited.approvalId };
    sayProgress({ text: turnText.waitingForApprover(turnLanguage(current.language), awaited.toolName, awaited.approverRoles), kind: "approver" });
  }

  function tickNarrator(): void {
    if (!turn || !audible() || speechUpdates.value === "off" || talk.userHasFloor || telling) return;
    nameApprover(turn);
    const streaming = gateway.messages.find((message) => message.id === "streaming");
    const cue = turn.narrator.observe({ now: Date.now(), steps: streaming?.steps ?? [], waitingFor: waitingFor(), held: gateway.awaitedApprover !== null });
    const unread = unreadQuestion();
    if (turn.quiet && cue?.kind !== "needsInput" && !unread) return;
    acknowledge(turn, streaming?.steps?.length ?? 0, cue !== null || unread !== null);
    if (cue?.kind === "needsInput" || unread) tone("attention");
    if (unread) {
      askAloud(unread);
      return;
    }
    if (!cue || speechUpdates.value !== "voice") return;
    if (cue.kind === "milestone") say(cue.milestone, turn.language);
    else if (cue.kind === "stillWorking") say(cue.long ? "stillWorkingLong" : "stillWorking", turn.language);
    else say(cue.approval ? "approval" : "needsInput", turn.language);
  }

  /**
   * Tells the person who spoke a request that it is being worked on: not at once, because small talk
   * and quick answers need no such word ("Danke" was told that work was starting), and not when the
   * turn has something of its own to say.
   */
  function acknowledge(current: TurnRecord, steps: number, spokeOtherwise: boolean): void {
    if (current.acknowledged) return;
    if (spokeOtherwise || !current.spoken) {
      current.acknowledged = true;
      return;
    }
    const elapsed = Date.now() - current.startedAt;
    if (elapsed < ACK_AFTER_MS || (steps === 0 && elapsed < ACK_LATEST_MS)) return;
    current.acknowledged = true;
    if (speechUpdates.value !== "voice" || activity.value) return;
    current.ackSpoken = true;
    // No line of the narrator's: it says nothing of the work, and the first line that does may follow soon.
    say("ack", current.language, "ack");
  }

  interface QuestionAloud {
    id: string;
    text: string;
    language: string;
    /** An approval a spoken yes may give: what has to be heard of it first. */
    approval?: ApprovalQuestion;
  }

  /** The question read out last, and whether the person heard anything of it; of an approval, all of what would be done. */
  let asked: (QuestionAloud & { heard: boolean; again: boolean }) | null = null;

  /** Has the question read once more as soon as nobody speaks; until then it counts as not heard. */
  function readAgain(): void {
    if (asked) asked.again = true;
  }

  /** What was cut off by something else that was read is not known to them. */
  function readAgainIfUnheard(): void {
    if (asked && !asked.heard && activity.value?.label !== QUESTION) readAgain();
  }

  /**
   * It is put to somebody else, and an admin sees it in their chat. The card says whose it is; read out it
   * would sound like the admin's own, and what they say next would answer it in the other person's name. So
   * an approval takes a yes only as a click. A no turns the call down for them, as "Deny" on the card does.
   */
  const isAnothers = (prompt: { askedOf?: string }): boolean => prompt.askedOf !== undefined;

  /** The approval the turn waits for as it is read out; null when it is one for the screen, or nothing is read to anybody. */
  function approvalAloud(): QuestionAloud | null {
    const pending = gateway.pendingApproval;
    if (!pending?.spokenApproval || isAnothers(pending) || !conversation.value || speechUpdates.value === "off") return null;
    if (asked?.id === pending.approvalId) return asked;
    const language = turn?.language ?? preferredLanguage();
    const approval = approvalQuestion(pending.spokenApproval, language, new Date());
    return approval && { id: pending.approvalId, text: approval.text, language, approval };
  }

  /** The question the turn waits on, when it is to be read out and was not. An approval comes first. */
  function unreadQuestion(): QuestionAloud | null {
    if (gateway.pendingApproval) {
      const approval = approvalAloud();
      return approval === asked && !asked?.again ? null : approval;
    }
    const request = gateway.pendingInputRequest;
    if (!request || isAnothers(request) || (request.inputId === asked?.id && !asked.again) || !(conversation.value || speechUpdates.value === "voice")) return null;
    const language = detectLanguage(request.question) ?? turn?.language ?? preferredLanguage();
    return { id: request.inputId, text: spokenQuestion(request.question, request.choices, language), language };
  }

  /** Reads the turn's question out, with its choices: the answer can be spoken too. */
  function askAloud(question: QuestionAloud): void {
    const asking = { ...question, heard: false, again: false };
    asked = asking;
    void speakText(question.text, question.language, "reply", QUESTION).then((outcome) => {
      // Without a voice it is on the screen only, like any other; an approval nobody heard is given there.
      if (outcome === "done" || (outcome === "failed" && !question.approval)) asking.heard = true;
    });
  }

  function noteQuestionHeard(): void {
    if (!asked || activity.value?.label !== QUESTION) return;
    if (asked.approval ? contentWasHeard(asked.approval, player.heard()) : player.heard()) asked.heard = true;
  }

  // Answered on the page, or gone with its turn: nobody needs to hear the rest of it.
  watch(() => [gateway.pendingInputRequest?.inputId, gateway.pendingApproval?.approvalId], (open) => {
    if (asked && !open.includes(asked.id) && activity.value?.label === QUESTION) player.stop("reply");
  });

  /** What a progress message tells of, for the narrator: its plan, or a step or a specialist that came back. */
  const PROGRESS_TELLS: Record<string, Milestone | undefined> = { plan: "planning", step: "delegating", milestone: "delegating" };
  let progressLines: Promise<unknown> = Promise.resolve();

  /**
   * A progress message the running turn posted (stores/gateway.ts liveProgress), said in the turn's
   * own words instead of a set phrase. One at a time: a step that finishes while the plan is still
   * being read waits for it rather than cutting it off. Dropped once the turn has ended or the voice
   * was stopped, and by the player while the answer is being read.
   */
  function sayProgress(progress: { text: string; kind: string }): void {
    const current = turn;
    if (!current || current.quiet || !audible() || speechUpdates.value !== "voice") return;
    current.narrator.noteSpoken(Date.now(), PROGRESS_TELLS[progress.kind]);
    // Of a plan the sentence above its steps: a numbered list is for the eye.
    const text = spokenOpening(progress.text).text || leadSentences(toSpeakableText(progress.text));
    if (!text) return;
    current.acknowledged = true;
    const queue = queueOfLines;
    progressLines = progressLines.then(async () => {
      await talk.whenQuiet();
      while (telling) {
        await telling;
        await talk.whenQuiet();
      }
      // While the turn waits for them nothing else is said: a "yes, great" to it would answer the question.
      if (turn !== current || current.quiet || queueOfLines !== queue || openQuestion()) return undefined;
      current.narrator.noteSpoken(Date.now(), PROGRESS_TELLS[progress.kind]);
      return speakText(text, detectLanguage(progress.text) ?? current.language, "progress", text);
    }).catch(() => undefined);
  }

  watch(() => gateway.liveProgress, (progress) => {
    if (progress) sayProgress(progress);
  });

  function turnRecord(spoken: SpokenMessage | null): TurnRecord {
    // The language the chat shows this turn in (stores/gateway.ts notes it on the live bubble), so
    // what is said and what is shown agree; a spoken request's own language wins.
    const shown = gateway.messages.find((message) => message.id === "streaming")?.language;
    return {
      sessionId: gateway.currentSessionId,
      narrator: new TurnNarrator(Date.now()),
      previousAssistantId: lastAssistantMessage(gateway.messages)?.id ?? null,
      language: spoken?.language ?? shown ?? detectLanguage(lastUserText()) ?? preferredLanguage(),
      request: spoken?.text ?? lastUserText(),
      startedAt: Date.now(),
      spoken: spoken && { ...(spoken.timing ? { timing: spoken.timing } : {}) },
      acknowledged: false,
      ackSpoken: false,
      quiet: false,
    };
  }

  function onTurnStart(): void {
    turn = turnRecord(spokenMessage);
    answerDue.value = true;
    if (!spokenMessage) spokenTo.value = false;
    spokenMessage = null;
    // A new request: whatever was still being said belongs to the last one.
    stopSpeaking();
    tone("start");
    followTurn();
  }

  /** Waits a moment for the page to come into sight. */
  function comesIntoSight(): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        window.clearTimeout(timer);
        stop();
        resolve();
      };
      const timer = window.setTimeout(done, COMES_MS);
      const stop = watch(heard, done);
    });
  }

  async function onTurnEnd(): Promise<void> {
    stopNarrator();
    const ended = turn;
    turn = null;
    if (!telling) player.stop("progress");
    player.stop("ack");
    if (!ended || ended.sessionId !== gateway.currentSessionId || !readsAloud.value) return;
    const answeredAt = Date.now();
    const result = () => turnOutcome(gateway.messages, ended.previousAssistantId);
    // The person is speaking: the answer waits, and what they say decides whether they still want it.
    // When it opened a new turn, it is that turn's answer they want to hear.
    dropReply();
    const abort = new AbortController();
    replyAbort = abort;
    if (!heard()) await comesIntoSight();
    if (!await floorIsFree(abort, () => result().kind === "answer")) return;
    if (turn || ended.sessionId !== gateway.currentSessionId || !audible()) return;
    const outcome = result();
    if (outcome.kind === "silent") return;
    if (outcome.kind === "failed") {
      tone("error");
      if (speechUpdates.value === "voice" && !telling) say("failed", ended.language);
      return;
    }
    tone("done");
    await speakReply(outcome.message, {
      spoken: ended.spoken !== null,
      fallbackLanguage: ended.language,
      ...(ended.spoken?.timing
        ? { exchange: { sessionId: ended.sessionId, timing: ended.spoken.timing, startedAt: ended.startedAt, answeredAt, ackSpoken: ended.ackSpoken } }
        : {}),
    });
  }

  watch(() => gateway.isLoading, (loading, was) => {
    if (loading && !was) onTurnStart();
    else if (!loading && was) void onTurnEnd().finally(() => { if (!turn) answerDue.value = false; });
  });

  watch(() => gateway.currentSessionId, (_id, before) => {
    stopNarrator();
    turn = null;
    stopSpeaking();
    lastReply.value = null;
    // A chat without an id gets one from its first message, which must not be lost by that. One that is
    // opened in its place is another chat, and is being loaded.
    if (before || gateway.currentSessionTranscriptLoading) talk.changeChat();
  });

  // ── Transcription ───────────────────────────────────────────────────────
  async function transcribe(audio: Blob, signal?: AbortSignal): Promise<Transcript> {
    const hint = sttLanguage.value === "auto" ? undefined : sttLanguage.value;
    const result = await gateway.transcribeAudio(audio, { ...(hint ? { language: hint } : {}), ...(signal ? { signal } : {}) });
    // It works again: what had failed before is no longer what the page has to tell.
    notice.value = "";
    const text = result.text?.trim() ?? "";
    const language = languageCode(result.language) ?? hint ?? detectLanguage(text);
    if (language) lastLanguage.value = language;
    return { text, ...(language ? { language } : {}), ...(result.confidence !== undefined ? { confidence: result.confidence } : {}) };
  }

  /** Transcribes an audio file into the composer. */
  async function transcribeFile(file: File): Promise<RecordingOutcome> {
    try {
      const result = await transcribe(file);
      if (!result.text) return { kind: "empty" };
      options.appendToComposer(result.text);
      spokenMessage = { text: result.text, language: result.language ?? null };
      return { kind: "transcribed", ...result };
    } catch (error) {
      return { kind: "error", message: errorText(error) };
    }
  }

  /**
   * The mark for a message about to be sent as `text`: it was spoken, wholly or in part, and its
   * answer will be read aloud. A transcript the user deleted from the composer marks nothing.
   */
  function spokenMark(text: string): SpokenMark | undefined {
    if (!spokenMessage || !text.includes(spokenMessage.text)) {
      spokenMessage = null;
      return undefined;
    }
    if (!audible()) return undefined;
    return { spoken: true, ...(spokenMessage.heardReply !== undefined ? { heardReply: spokenMessage.heardReply } : {}) };
  }

  // ── The mic button ──────────────────────────────────────────────────────
  let manualCapture: VoiceCapture | null = null;
  let manualDone: ((outcome: RecordingOutcome) => void) | null = null;

  async function finishManual(utterance: Utterance | null): Promise<void> {
    manualCapture?.close();
    manualCapture = null;
    micLevel.value = 0;
    const done = manualDone;
    manualDone = null;
    if (!utterance) {
      recording.value = "idle";
      done?.({ kind: "empty" });
      return;
    }
    recording.value = "processing";
    try {
      const result = await transcribe(utterance.audio);
      if (!result.text) {
        done?.({ kind: "empty" });
        return;
      }
      options.appendToComposer(result.text);
      spokenMessage = { text: result.text, language: result.language ?? null };
      done?.({ kind: "transcribed", ...result });
    } catch (error) {
      done?.({ kind: "error", message: errorText(error) });
    } finally {
      recording.value = "idle";
    }
  }

  /** Records until the user pauses, then transcribes into the composer; resolves with how it went. */
  async function startRecording(): Promise<RecordingOutcome> {
    if (recording.value !== "idle" || manualCapture || conversation.value) return { kind: "error", message: chatText.micInUse(browserLanguage()) };
    unlockAudio();
    stopSpeaking();
    const capture = new VoiceCapture(
      { onUtterance: (utterance) => { void finishManual(utterance); }, onLevel: (level) => { micLevel.value = level; } },
      { endSilenceMs: options.recordSilenceMs.value, noSpeechTimeoutMs: 10_000 },
    );
    manualCapture = capture;
    try {
      await capture.open();
    } catch (error) {
      if (manualCapture === capture) manualCapture = null;
      return { kind: "error", message: errorText(error) };
    }
    // The page was left while the browser asked for the microphone.
    if (manualCapture !== capture) return { kind: "empty" };
    recording.value = "recording";
    const outcome = new Promise<RecordingOutcome>((resolve) => { manualDone = resolve; });
    capture.record();
    tone("listen");
    return outcome;
  }

  /** Ends the mic-button recording now. */
  function finishRecording(): void {
    manualCapture?.finish();
  }

  // ── Conversation ────────────────────────────────────────────────────────
  // What becomes of what the person says is decided in voiceConversation.ts; here it is joined to
  // the microphone, the voice and the turn.

  /** Not a word more about how far the running turn is: its questions and its answer only. */
  function quietTurn(): void {
    if (turn) turn.quiet = true;
  }

  /** The question the running turn waits on. What only the page can answer is never taken from speech. */
  function openQuestion(): OpenQuestion | null {
    if (gateway.pendingApproval) {
      const id = gateway.pendingApproval.approvalId;
      noteQuestionHeard();
      const current = asked?.id === id ? asked : null;
      return {
        id, kind: "approval", bySpeech: approvalAloud() !== null, known: current !== null && current.heard && !current.again,
        reading: current !== null && activity.value?.label === QUESTION,
      };
    }
    if (gateway.pendingInputRequest) {
      const id = gateway.pendingInputRequest.inputId;
      if (isAnothers(gateway.pendingInputRequest)) return { id, kind: "screen", known: true, anothers: true };
      noteQuestionHeard();
      return { id, kind: "spoken", known: speechUpdates.value === "off" || (asked?.id === id && asked.heard) };
    }
    const card = gateway.sessionUserInputs[0];
    return card ? { id: card.inputId, kind: "screen", known: true } : null;
  }

  /** What the conversation was begun with, when it was not a click. */
  let spokenCall: SpokenCall | undefined;
  let calledClearly = false;
  const soundSince = async ({ sound }: SpokenCall): Promise<HeardSound | null> => {
    const heardSince = await sound();
    calledClearly = heardSince?.clear === true;
    return heardSince;
  };

  const talk = new VoiceConversation({
    openMicrophone: (events) => new VoiceCapture(
      { ...events, onLevel: (level) => { micLevel.value = level; noteEcho(level); }, onLost: endWithoutMicrophone },
      { endSilenceMs: UNKNOWN_END_SILENCE_MS, pauseMs: PAUSE_MS, ...(spokenCall ? { soundBefore: soundSince.bind(null, spokenCall) } : {}) },
    ),
    transcribe,
    interpret: ({ text, during, saying, before, approval }, signal) => gateway.interpretInterjection(
      {
        text, during,
        ...(saying ? { saying } : {}),
        ...(before ? { before } : {}),
        ...(during === "work" && turn?.request ? { request: turn.request } : {}),
        // The approval or question as it was read out; nothing for one that is only on the screen.
        ...(approval !== undefined ? { approval: asked?.id === approval ? asked.text : "" } : {}),
      },
      { signal },
    ),
    voice: {
      speaking: () => (activity.value?.priority === "reply" || preparingReply.value ? "reply" : activity.value ? "line" : null),
      hold: () => {
        if (timedReply) timedReply.held += 1;
        player.pause();
      },
      goOn: () => {
        if (timedReply) timedReply.wentOn += 1;
        player.resume();
      },
      stop: () => endSpeech(),
      stopReading: () => player.stop("reply"),
      // Of an answer still being prepared nothing was heard, whatever was said last.
      heard: () => (activity.value ? player.heard() : ""),
      waiting: () => answerWaiting(),
    },
    turn: {
      running: () => gateway.isLoading,
      question: openQuestion,
      answered: (approvalId) => {
        const answer = gateway.approvalAnswer(approvalId);
        return answer && { answer: answer.approved ? "approve" : "refuse", here: answer.clicked };
      },
    },
    submit: async (text, { language, heardReply, timing }) => {
      spokenMessage = { text, language: language ?? preferredLanguage(), ...(heardReply !== undefined ? { heardReply } : {}), timing };
      return await options.submit(text);
    },
    addToTurn: async (text) => {
      // Should the turn end before it reads this, it opens the next one.
      spokenMessage = { text, language: preferredLanguage() };
      const current = turn;
      const taken = await options.submit(text);
      if (taken && current) current.request += `\n${text}`;
      return taken;
    },
    answer: (questionId, text) => gateway.respondInput(questionId, text),
    answerApproval: async (approvalId, answer) => {
      const taken = await gateway.respondApproval(approvalId, answer === "approve", { spoken: true, ...(answer === "change" ? { differently: true } : {}) });
      if (!taken) notice.value = chatText.approvalNotTaken(browserLanguage());
      return taken;
    },
    askAgain: (questionId) => { if (asked?.id === questionId) readAgain(); },
    stopTurn: () => gateway.cancelTurn(),
    quietTurn,
    signal: (kind, detail) => {
      if (kind === "heard") {
        tone("heard");
        return;
      }
      if (kind === "failed" || kind === "tooLate") {
        const why = kind === "tooLate" ? chatText.approvalNotTaken(browserLanguage()) : detail;
        if (why) notice.value = why;
        tone("error");
      }
      // They were told of their words: no word that the request was heard is needed after that.
      if (turn) turn.acknowledged = true;
      if (speechUpdates.value === "voice") say(({ added: "understood", approved: "approved", refused: "refused", onScreen: "onScreen", tooLate: "notTaken", failed: "notTaken" } as const)[kind], turn?.language ?? preferredLanguage());
    },
    calledClearly: () => calledClearly,
    nobodyCame: ({ noService }) => stopConversation({ cannotHear: noService }),
    onPhase: (next) => { phase.value = next; },
    now: () => Date.now(),
  });

  /** The approval the turn waits for can be answered with a spoken yes. */
  const approvalBySpeech = computed(() => approvalAloud() !== null);

  const screen = new ScreenAwake();

  async function startConversation(call?: SpokenCall): Promise<void> {
    if (!heard()) return;
    unlockAudio();
    spokenCall = call;
    calledClearly = false;
    try {
      if (!await talk.start(call?.word)) return;
    } catch (error) {
      notice.value = errorText(error);
      call?.inVain({ cannotHear: true });
      return;
    }
    conversation.value = true;
    if (!options.noSwitch) speakEnabled.value = true;
    readAgainIfUnheard();
    followTurn();
    screen.keep();
    notice.value = "";
    // Whoever called it by voice may be speaking to it already.
    if (!talk.userHasFloor) playEarcon("listen");
  }

  /** Somebody said the wake word. In a conversation it listens already. */
  async function answerCall(call: SpokenCall): Promise<void> {
    if (!talk.active) await startConversation(call);
  }

  function stopConversation({ cannotHear = false } = {}): void {
    const inVain = talk.calledInVain;
    // What was typed before a call that nobody made is answered in writing all the same.
    if (conversation.value && !inVain) spokenTo.value = true;
    conversation.value = false;
    screen.release();
    talk.stop();
    micLevel.value = 0;
    if (cannotHear && telling) {
      // Why it does not hear them is said to its end, for they may not be before the screen, and goes on when they spoke over it.
      queueOfLines = {};
      dropReply();
      player.resume();
    } else stopSpeaking();
    if (inVain) spokenCall?.inVain({ cannotHear });
  }

  /** Nobody is to go on talking to a page that no longer hears them. */
  function endWithoutMicrophone(): void {
    tone("error");
    stopConversation({ cannotHear: true });
    notice.value = chatText.micLost(browserLanguage());
  }

  /** Says nothing more and stops listening, also when the browser is still asking for the microphone. */
  function hush(): void {
    if (manualCapture) void finishManual(null);
    if (conversation.value || talk.active) stopConversation();
    else stopSpeaking();
  }

  async function toggleConversation(): Promise<void> {
    // Called by voice, it is about to begin, and that is what they want.
    if (talk.active && !conversation.value && spokenCall) return;
    // Pressed again while the browser still asks for the microphone, it is called off.
    if (conversation.value || talk.active) stopConversation();
    else await startConversation();
  }

  watch(heard, (now) => {
    if (now) followTurn();
    else hush();
  });

  watch(
    [() => gateway.isLoading, activity, preparingReply, () => gateway.pendingApproval, () => gateway.pendingInputRequest, () => gateway.sessionUserInputs[0]],
    () => talk.sync(),
  );

  // ── Keeping the voice loaded ────────────────────────────────────────────
  let warmTimer: number | null = null;
  let lastWarmAt = 0;
  const prefetched = new Set<string>();

  async function prefetchPhrases(language: string): Promise<void> {
    const lang = spokenPhraseLanguage(language);
    if (prefetched.has(lang)) return;
    prefetched.add(lang);
    for (const kind of ["ack", "needsInput", "stillWorking"] as const) {
      for (const text of phrasesFor(kind, lang)) await player.prefetch(text, lang);
    }
  }

  async function warm(): Promise<void> {
    if (!options.ttsAvailable.value || !audible() || document.visibilityState !== "visible") return;
    lastWarmAt = Date.now();
    const languages = [...new Set([defaultLanguage(), lastLanguage.value].filter((code): code is string => Boolean(code)))];
    for (const language of languages) {
      await gateway.warmSpeech(language).catch(() => undefined);
      void prefetchPhrases(language);
    }
  }

  watch([readsAloud, heard, options.ttsAvailable], () => {
    const on = audible() && options.ttsAvailable.value;
    if (on && warmTimer === null) {
      void warm();
      warmTimer = window.setInterval(() => { void warm(); }, WARM_EVERY_MS);
    } else if (!on && warmTimer !== null) {
      window.clearInterval(warmTimer);
      warmTimer = null;
    }
  }, { immediate: true });

  const onVisibility = () => {
    if (document.visibilityState === "visible" && warmTimer !== null && Date.now() - lastWarmAt >= WARM_EVERY_MS) void warm();
  };
  document.addEventListener("visibilitychange", onVisibility);

  // After a reload with speech on, the page may not make sound until the user interacts with it:
  // the first click or key (sending a message is one) lets it.
  const unlockOnGesture = () => {
    if (!audible()) return;
    unlockAudio();
    document.removeEventListener("pointerdown", unlockOnGesture, true);
    document.removeEventListener("keydown", unlockOnGesture, true);
  };
  document.addEventListener("pointerdown", unlockOnGesture, true);
  document.addEventListener("keydown", unlockOnGesture, true);

  // Another voice speaks now: what was synthesised with the old one is not reused.
  watch(
    () => JSON.stringify([multimodal.config.tts.api, multimodal.config.tts.voices, multimodal.config.tts.defaultVoiceId, multimodal.config.tts.defaultSpeaker]),
    () => {
      player.clearCache();
      prefetched.clear();
    },
  );

  onBeforeUnmount(() => {
    unsubscribe();
    stopNarrator();
    turn = null;
    stopConversation();
    manualCapture?.close();
    manualCapture = null;
    if (warmTimer !== null) window.clearInterval(warmTimer);
    document.removeEventListener("visibilitychange", onVisibility);
    document.removeEventListener("pointerdown", unlockOnGesture, true);
    document.removeEventListener("keydown", unlockOnGesture, true);
  });

  return {
    speakEnabled,
    speechUpdates,
    sttLanguage,
    conversation,
    phase,
    activity,
    preparingReply,
    lastReply,
    micLevel,
    recording,
    busy,
    notice,
    approvalBySpeech,
    toggleSpeak,
    toggleConversation,
    answerCall,
    startRecording,
    finishRecording,
    transcribeFile,
    spokenMark,
    speakLatest,
    readFullReply,
    replay,
    stopSpeaking,
    hush,
    quietTurn,
    dismissReply,
  };
}
