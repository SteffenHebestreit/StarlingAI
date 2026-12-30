/**
 * The conversation behind an interface that is no chat: what was said, what the running turn does, what
 * waits for the person, and what they say themselves, typed or spoken. It is the same conversation as the
 * chat's. The page at /stage lays it out over a window (pages/Stage.vue), the one at /companion as single
 * items on the person's desktop (pages/Companion.vue).
 */
import { computed, onMounted, onUnmounted, ref, shallowRef, watch, type Ref } from "vue";
import { sanitizeAssistantMessageContent } from "@/composables/assistantContent";
import { useAnswerDraft, useCardAnswer } from "@/composables/cardAnswer";
import { browserLanguage, chatText } from "@/composables/chatText";
import { canObserveComputerSession } from "@/composables/computerSessions";
import { readImageSettingsPayload } from "@/composables/imageSettings";
import { forbiddenReason } from "@/composables/rpcErrors";
import { STREAMING_ID, turnBubbles } from "@/composables/turnSegments";
import { stepsFor } from "@/composables/turnSteps";
import { formatCountdown } from "@/composables/userInputs";
import { useNow } from "@/composables/useNow";
import { useVoice } from "@/speech/useVoice";
import { figureState, stageScene, workBoard, type StageSurface } from "@/stage/stageModel";
import { stageText } from "@/stage/stageText";
import { useComputerStore } from "@/stores/computer";
import { useGatewayStore } from "@/stores/gateway";
import { useMultimodalStore } from "@/stores/multimodal";

/** The speech service can come up after the gateway, or go and come back: it is looked for again this often while it is not there. */
const SPEECH_AGAIN_MS = 60_000;

export interface StageOptions {
  /** Called with each message on its way out. */
  onSend?: () => void;
  /** Begin a conversation when there is none; without it, the first message does. */
  beginAtOnce?: boolean;
  /** The conversation to go on with, instead of the one this page had. */
  goOnWith?: string;
  /** Whether the person has the page before them, where it can be hidden (speech/useVoice.ts). */
  heard?: Readonly<Ref<boolean>>;
}

export function useStage({ onSend = () => {}, beginAtOnce = true, goOnWith, heard }: StageOptions = {}) {
  const gateway = useGatewayStore();
  const computer = useComputerStore();
  const multimodal = useMultimodalStore();
  const lang = browserLanguage();
  const now = useNow();

  // ── The conversation ────────────────────────────────────────────────────────
  onMounted(() => { gateway.stageOnScreen = true; gateway.chatOnScreen = true; });
  onUnmounted(() => { gateway.stageOnScreen = false; gateway.chatOnScreen = false; });
  const needsSignIn = computed(() => !gateway.token || gateway.authFailed);
  watch(() => gateway.connected, async (connected) => {
    if (!connected) return;
    const wanted = goOnWith;
    goOnWith = undefined;
    // One that is gone: this page's own, then.
    if (wanted && wanted !== gateway.currentSessionId) await gateway.switchSession(wanted).catch(() => undefined);
    if (beginAtOnce && !gateway.currentSessionId && gateway.mayCall("session.create")) await gateway.createSession().catch(() => undefined);
    await multimodal.fetch();
  }, { immediate: true });
  let lookedAt = Date.now();
  function lookForSpeech(): void {
    lookedAt = Date.now();
    const { status } = multimodal;
    if (gateway.connected && (!status || [status.stt, status.tts].some(({ ok, disabled }) => !ok && !disabled))) void multimodal.fetch();
  }
  watch(now, (time) => { if (time - lookedAt >= SPEECH_AGAIN_MS) lookForSpeech(); });

  const live = computed(() => gateway.messages.find(({ id }) => id === STREAMING_ID));
  const scene = computed(() => stageScene(gateway.messages, sanitizeAssistantMessageContent(gateway.streamingText, live.value?.toolCalls)));
  const caption = computed(() => {
    if (scene.value.caption) return scene.value.caption;
    if (gateway.isLoading) return gateway.liveProgress?.text || live.value?.statusText || chatText.workingOnIt(lang);
    return scene.value.asked ? "" : stageText.greeting(lang);
  });
  const said = computed(() => gateway.messages.filter(({ id, role, progress, content }) => role !== "system" && !progress && id !== STREAMING_ID && content.trim() !== ""));
  /** Written into a turn that ended before it read them. They stay in the conversation, and are offered to be sent again. */
  const unread = computed(() => gateway.messages.filter(({ steer }) => steer?.state === "undelivered"));

  const work = computed(() => {
    if (!live.value) return [];
    const steps = turnBubbles(gateway.messages, live.value.requestId).reverse().flatMap((bubble) => stepsFor(bubble));
    return workBoard(steps, Object.values(live.value.swarmState?.tasks ?? {}), now.value, lang);
  });
  const screenId = computed(() => {
    const seen = computer.activeSessions.find(({ id }) => id === computer.observedSessionId);
    return seen && canObserveComputerSession(seen) ? seen.id : null;
  });

  // ── What waits for the person ───────────────────────────────────────────────
  const waitsForPerson = computed(() => Boolean(gateway.pendingApproval || gateway.pendingInputRequest || gateway.hasOpenUserInput));
  const left = (deadline: number | undefined): string => {
    if (!deadline) return "";
    return deadline > now.value ? chatText.expiresIn(lang, formatCountdown(deadline - now.value)) : chatText.expiringNow(lang);
  };
  const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
  function tellNotSent(error: unknown): void {
    const noAccess = forbiddenReason(reasonOf(error));
    note.value = noAccess === null ? chatText.answerNotSentHint(lang) : chatText.noAccess(lang, noAccess);
  }
  const { ready: approvalReady, answer: giveApproval } = useCardAnswer(() => gateway.pendingApproval?.approvalId, tellNotSent);
  // The approval's card stands above the question's, which moves up once that is answered.
  const { ready: questionReady, answer: giveAnswer } = useCardAnswer(() => gateway.pendingInputRequest && `${gateway.pendingInputRequest.inputId} ${gateway.pendingApproval?.approvalId}`, tellNotSent);
  async function approve(approved: boolean): Promise<void> {
    const approval = gateway.pendingApproval;
    if (!approval) return;
    note.value = "";
    const taken = await giveApproval(() => gateway.respondApproval(approval.approvalId, approved));
    // One that was over is gone from here, and told as a notice.
    if (taken === false && gateway.pendingApproval?.approvalId === approval.approvalId) note.value = stageText.notTaken(lang);
  }
  const { text: answerText, take: takeAnswer } = useAnswerDraft(
    () => gateway.pendingInputRequest, () => gateway.openQuestions,
    () => (gateway.currentSessionTranscriptLoading ? null : gateway.currentSessionId), addToDraft,
  );
  async function answerQuestion(answer: string): Promise<void> {
    const request = gateway.pendingInputRequest;
    if (!request) return;
    const putBack = takeAnswer(request.inputId);
    if (!await giveAnswer(() => gateway.respondInput(request.inputId, answer))) putBack();
  }
  const imageSettings = computed(() => {
    const request = gateway.configuringUserInputId ? gateway.userInputs[gateway.configuringUserInputId] : undefined;
    const payload = request?.kind === "image_settings" ? readImageSettingsPayload(request.payload) : null;
    return request && payload ? { request, payload } : null;
  });

  // ── What the person says ────────────────────────────────────────────────────
  const draft = ref("");
  const told = ref("");
  /** What became of their words; of their Stop, for as long as that waits for the connection. */
  const note = computed({ get: () => (gateway.stopUnheard ? chatText.stopWaits(lang) : told.value), set: (words: string) => { told.value = words; ofTurn = false; } });
  /** It says what the running turn does with their words, and is gone when that is over. */
  let ofTurn = false;
  watch(() => gateway.isLoading, () => { if (ofTurn) note.value = ""; });
  function addToDraft(text: string): void {
    draft.value = [draft.value.trim(), text.trim()].filter(Boolean).join(" ");
  }

  /** Words that did not go out, back where they can be sent again; not over what has been typed since. */
  function putBack(words: string): void {
    if (!draft.value.trim()) draft.value = words;
  }
  /** The message on its way, from the Enter on: where there is no conversation yet, one is made for it before its turn begins. */
  const onItsWay = shallowRef<Promise<boolean>>();
  const sending = computed(() => onItsWay.value !== undefined);
  /** Sends words as an ordinary message, or into the running turn. False when they did not get there. */
  function send(words: string): Promise<boolean> {
    const sent = deliver(words, onItsWay.value);
    onItsWay.value = sent;
    void sent.finally(() => { if (onItsWay.value === sent) onItsWay.value = undefined; });
    return sent;
  }
  async function deliver(words: string, before: Promise<boolean> | undefined): Promise<boolean> {
    note.value = "";
    onSend();
    const spoken = voice.spokenMark(words);
    // While a conversation is being made for the one before, these words would get there first, or have one of their own.
    if (!gateway.isLoading && before && !await before) {
      // That one is back in the field, and they belong to it.
      addToDraft(words);
      return false;
    }
    try {
      if (!gateway.isLoading) {
        await gateway.sendMessage(words, undefined, undefined, undefined, { spoken });
        return true;
      }
      const state = await gateway.steerRunningTurn(words, { spoken });
      // Nothing went out. What the turn did not take is in the conversation, and must not come back here as well.
      if (state === null) putBack(words);
      if (state === "undelivered") note.value = chatText.steerUndelivered(lang);
      else if (state === "held" || state === "queued") {
        note.value = state === "held" ? chatText.steerHeld(lang) : chatText.steerQueued(lang);
        ofTurn = true;
      }
      return state !== null && state !== "undelivered";
    } catch (error) {
      const noAccess = forbiddenReason(reasonOf(error));
      note.value = noAccess === null ? chatText.notSent(lang, reasonOf(error)) : chatText.noAccess(lang, noAccess);
      putBack(words);
      return false;
    }
  }
  /** Once more, what no turn has read. */
  async function resend(id: string): Promise<void> {
    onSend();
    await gateway.resendSteer(id);
  }
  async function submit(): Promise<void> {
    const words = draft.value.trim();
    if (!words) return;
    draft.value = "";
    await send(words);
  }

  const sendDraft = (surface: StageSurface): Promise<boolean> => send(stageText.sendWords(lang, surface.id));

  const stopping = ref(false);
  async function stop(): Promise<void> {
    stopping.value = true;
    voice.stopSpeaking();
    try {
      await gateway.cancelTurn();
    } finally {
      stopping.value = false;
    }
  }
  async function startAnew(): Promise<void> {
    await gateway.createSession().catch((error: unknown) => { note.value = chatText.notSent(lang, reasonOf(error)); });
  }

  // ── The voice ───────────────────────────────────────────────────────────────
  const ttsAvailable = computed(() => Boolean(multimodal.status?.tts.ok));
  const voice = useVoice({ ttsAvailable, recordSilenceMs: ref(4_000), appendToComposer: addToDraft, submit: send, notes: true, noSwitch: true, ...(heard ? { heard } : {}) });
  const { conversation: talking, phase, activity, notice: voiceNotice, approvalBySpeech } = voice;
  const canTalk = computed(() => Boolean(multimodal.status?.stt.ok)
    && typeof navigator.mediaDevices?.getUserMedia === "function"
    && (ttsAvailable.value || "speechSynthesis" in window));
  const voiceLabel = computed(() => {
    if (phase.value === "hearing") return chatText.hearingYou(lang);
    if (phase.value === "transcribing") return chatText.transcribingShort(lang);
    return phase.value === "listening" ? chatText.listeningJustTalk(lang) : "";
  });
  const figure = computed(() => figureState({
    asks: waitsForPerson.value,
    hears: phase.value === "listening" || phase.value === "hearing",
    speaks: activity.value !== null,
    writes: gateway.streamingText !== "",
    works: gateway.isLoading,
  }));

  return {
    gateway, voice, lang, now, needsSignIn, scene, caption, said, unread, work, screenId,
    waitsForPerson, left, approvalReady, approve, questionReady, answerText, answerQuestion, imageSettings,
    draft, note, sending, send, resend, submit, sendDraft, stopping, stop, startAnew,
    talking, phase, activity, canTalk, lookForSpeech, voiceNotice, approvalBySpeech, voiceLabel, figure,
  };
}
