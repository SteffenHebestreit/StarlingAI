<template>
  <div class="st-page">
    <header class="st-bar">
      <span class="st-bar__state">
        <span class="st-dot" :class="{ 'st-dot--on': gateway.connected }" />
        {{ gateway.connected ? stageText.connected(lang) : gateway.connecting || gateway.reconnecting ? stageText.connecting(lang) : stageText.notConnected(lang) }}
        <template v-if="voiceLabel"> · {{ voiceLabel }}</template>
      </span>
      <span class="st-bar__actions">
        <template v-if="!needsSignIn">
          <button type="button" class="st-link" :disabled="gateway.isLoading" @click="startAnew">{{ stageText.newConversation(lang) }}</button>
          <button type="button" class="st-link" :aria-expanded="transcriptOpen" @click="transcriptOpen = !transcriptOpen">{{ stageText.transcript(lang) }}</button>
        </template>
        <RouterLink v-if="!needsSignIn && !auth.isViewer" to="/computers" class="st-link">{{ stageText.computers(lang) }}</RouterLink>
        <RouterLink to="/" class="st-link">{{ stageText.toChat(lang) }}</RouterLink>
        <button v-if="gateway.isLoading" type="button" class="st-button st-button--stop" :disabled="stopping" @click="stop">
          {{ stopping ? chatText.stopping(lang) : chatText.stop(lang) }}
        </button>
      </span>
    </header>

    <!-- She stands on an interface of one's own; StarlingAI's own face is the orb, which takes her place where there is no avatar. -->
    <aside class="st-figure">
      <AvatarCanvas :ai-state="figure" :label="stageText.figure(lang)">
        <OrbCanvas :ai-state="figure" />
        <p class="st-figure__label">{{ stageText.figure(lang) }}</p>
      </AvatarCanvas>
    </aside>
    <!-- Over the figure, where nothing is clicked: beside the stage they would cover its buttons. -->
    <div class="st-aside">
      <!-- What waits for a person outside of this conversation: a job's approval, a browser that needs help. -->
      <OperatorRequestsDock v-if="gateway.connected" />
      <StageNotices :language="lang" />
    </div>

    <main class="st-main">
      <div v-if="needsSignIn" class="st-say">
        <p>{{ stageText.signIn(lang) }}</p>
        <RouterLink to="/" class="st-button st-button--main">{{ stageText.toDashboard(lang) }}</RouterLink>
      </div>
      <template v-else>
        <div class="st-say" :class="{ 'st-say--status': !scene.caption }" aria-live="polite">
          <p v-if="scene.asked" class="st-asked">{{ stageText.you(lang) }}: {{ scene.asked }}</p>
          <p class="st-caption">
            {{ caption }}
            <button v-if="scene.more && !gateway.isLoading" type="button" class="st-link" @click="transcriptOpen = true">{{ stageText.wholeAnswer(lang) }}</button>
          </p>
          <p v-for="message in unread" :key="message.id" class="st-unread">
            {{ stageText.unread(lang) }}{{ message.content }}
            <button type="button" class="st-link" :title="chatText.resendTitle(lang)" @click="gateway.resendSteer(message.id)">{{ chatText.resend(lang) }}</button>
          </p>
        </div>

        <!-- What waits for the person stands above everything, one at a time. -->
        <ApprovalCard
          v-if="gateway.pendingApproval"
          :key="gateway.pendingApproval.approvalId"
          :approval="gateway.pendingApproval"
          :waiting="gateway.pendingApprovals.length"
          :ready="approvalReady"
          :left="left(gateway.pendingApproval.deadline)"
          :by-speech="talking ? approvalBySpeech : undefined"
          :language="lang"
          @answer="approve"
        />
        <QuestionCard
          v-if="gateway.pendingInputRequest"
          v-model="answerText"
          :question="gateway.pendingInputRequest"
          :ready="questionReady"
          :left="left(gateway.pendingInputRequest.deadline)"
          :language="lang"
          @answer="answerQuestion"
        />
        <UserInputCard v-for="{ inputId } in gateway.sessionUserInputs" :key="inputId" :input-id="inputId" :language="lang" />
        <section v-if="gateway.pendingIntervention" class="st-card st-ask" role="alert">
          <h2 class="st-card__title">{{ gateway.pendingIntervention.summary }}</h2>
          <p>{{ gateway.pendingIntervention.detail }}</p>
          <div class="st-card__actions"><button type="button" class="st-button" @click="gateway.dismissIntervention()">{{ chatText.dismiss(lang) }}</button></div>
        </section>

        <div v-if="large" class="st-stage" :class="{ 'st-stage--beside': beside.length > 0 }">
          <div class="st-stage__main">
            <p v-if="lookingBack" class="st-back">
              {{ stageText.shownAt(lang, timeOf(lookingBack.at)) }}
              <button type="button" class="st-link" @click="focus = null">{{ stageText.backToNow(lang) }}</button>
            </p>
            <ScreenCard v-if="large.block === 'screen'" :key="large.id" :session-id="large.id" :language="lang" />
            <WorkBoard v-else-if="large.block === 'work'" :items="work" :language="lang" />
            <SurfaceCard
              v-else-if="large.block === 'surface'"
              :key="large.surface.id"
              :surface="large.surface"
              :language="lang"
              :live="!lookingBack"
              :busy="gateway.isLoading"
              @change="changeDraft(large.surface)"
              @send="sendDraft(large.surface)"
            />
          </div>
          <div v-if="beside.length > 0" class="st-stage__sides">
            <template v-for="item in beside" :key="`${item.block}:${item.id}`">
              <WorkBoard v-if="item.block === 'work'" :items="work" :language="lang" side />
              <SurfaceCard v-else-if="item.block === 'surface'" :surface="item.surface" :language="lang" side @open="focus = item.surface.id" />
            </template>
          </div>
        </div>
        <p v-else-if="!waitsForPerson" class="st-empty">{{ stageText.empty(lang) }}</p>
      </template>
    </main>

    <footer class="st-foot">
      <nav v-if="scene.shown.length > 0" class="st-strip" :aria-label="stageText.history(lang)">
        <button
          v-for="surface in scene.shown"
          :key="surface.id"
          type="button"
          class="st-tile"
          :class="{ 'st-tile--on': large?.block === 'surface' && large.id === surface.id }"
          @click="focus = surface.id"
        >
          <small>{{ timeOf(surface.at) }} · {{ stageText.kind(lang, surface.kind) }}</small>
          {{ surface.title || stageText.kind(lang, surface.kind) }}
        </button>
      </nav>
      <form class="st-composer" @submit.prevent="submit">
        <input ref="field" v-model="draft" type="text" class="st-field" :placeholder="stageText.placeholder(lang, canTalk)" :aria-label="stageText.placeholder(lang, canTalk)" :disabled="!gateway.connected" />
        <button v-if="canTalk" type="button" class="st-button" :aria-pressed="talking" @click="voice.toggleConversation()">
          {{ talking ? stageText.endTalk(lang) : stageText.talk(lang) }}
        </button>
        <button type="submit" class="st-button st-button--main" :disabled="!gateway.connected || !draft.trim()">{{ chatText.send(lang) }}</button>
        <p v-if="note || voiceNotice" class="st-composer__note" role="status">{{ note || voiceNotice }}</p>
      </form>
    </footer>

    <aside v-if="transcriptOpen" class="st-transcript" role="dialog" :aria-label="stageText.transcript(lang)">
      <header class="st-card__head">
        <h2 class="st-card__title">{{ stageText.transcript(lang) }}</h2>
        <button type="button" class="st-button" @click="transcriptOpen = false">{{ stageText.close(lang) }}</button>
      </header>
      <ol>
        <li v-for="message in said" :key="message.id" :class="`st-said--${message.role}`">
          <small>{{ message.role === "user" ? stageText.you(lang) : stageText.figure(lang) }} · {{ timeOf(message.timestamp) }}</small>
          <p v-if="message.role === 'user'">{{ message.content }}</p>
          <!-- eslint-disable-next-line vue/no-v-html -- sanitized in stage/answerMarkup.ts -->
          <div v-else class="prose prose-invert" v-html="answerHtml(message.id, message.content)" />
        </li>
      </ol>
    </aside>

    <ImageSettingsModal
      v-if="imageSettings"
      :key="imageSettings.request.inputId"
      :request="imageSettings.request"
      :payload="imageSettings.payload"
      :always-auto="gateway.currentSessionImageSettingsPrompt === 'auto'"
      :language="lang"
      @close="gateway.closeUserInputForm()"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * An interface that is no chat, for trying it out: a figure, one caption, and a stage beside it with
 * what is worth looking at (docs/architecture.md, "The Stage"). It holds the same conversation as the
 * chat. What the assistant shows comes out of its messages (stage/stageModel.ts); approvals, questions,
 * the work and a computer's screen are drawn here from the turn's own events.
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import AvatarCanvas from "@/components/AvatarCanvas.vue";
import ImageSettingsModal from "@/components/input/ImageSettingsModal.vue";
import UserInputCard from "@/components/input/UserInputCard.vue";
import OperatorRequestsDock from "@/components/OperatorRequestsDock.vue";
import OrbCanvas from "@/components/OrbCanvas.vue";
import { sanitizeAssistantMessageContent } from "@/composables/assistantContent";
import { useAnswerDraft, useCardAnswer } from "@/composables/cardAnswer";
import { browserLanguage, chatText } from "@/composables/chatText";
import { canObserveComputerSession } from "@/composables/computerSessions";
import { readImageSettingsPayload } from "@/composables/imageSettings";
import { forbiddenReason } from "@/composables/rpcErrors";
import { STREAMING_ID, turnBubbles } from "@/composables/turnSegments";
import { stepsFor } from "@/composables/turnSteps";
import { useEscapeToClose } from "@/composables/useEscapeToClose";
import { formatCountdown } from "@/composables/userInputs";
import { useNow } from "@/composables/useNow";
import { useVoice } from "@/speech/useVoice";
import { answerHtml } from "@/stage/answerMarkup";
import ApprovalCard from "@/stage/ApprovalCard.vue";
import QuestionCard from "@/stage/QuestionCard.vue";
import ScreenCard from "@/stage/ScreenCard.vue";
import { arrange, figureState, stageScene, workBoard, type ShownSurface, type StageSurface } from "@/stage/stageModel";
import StageNotices from "@/stage/StageNotices.vue";
import { stageText } from "@/stage/stageText";
import SurfaceCard from "@/stage/SurfaceCard.vue";
import WorkBoard from "@/stage/WorkBoard.vue";
import { useAuthStore } from "@/stores/auth";
import { useComputerStore } from "@/stores/computer";
import { useGatewayStore } from "@/stores/gateway";
import { useMultimodalStore } from "@/stores/multimodal";
import "@/stage/stage.css";

const gateway = useGatewayStore();
const auth = useAuthStore();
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
  if (!gateway.currentSessionId && gateway.mayCall("session.create")) await gateway.createSession().catch(() => undefined);
  await multimodal.fetch();
}, { immediate: true });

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

// ── What stands where ───────────────────────────────────────────────────────
const focus = ref<string | null>(null);
watch(() => scene.value.standing.join(), () => { focus.value = null; });
watch(() => gateway.currentSessionId, () => { focus.value = null; });

const work = computed(() => {
  if (!live.value) return [];
  const steps = turnBubbles(gateway.messages, live.value.requestId).reverse().flatMap((bubble) => stepsFor(bubble));
  return workBoard(steps, Object.values(live.value.swarmState?.tasks ?? {}), now.value, lang);
});
const screenId = computed(() => {
  const seen = computer.activeSessions.find(({ id }) => id === computer.observedSessionId);
  return seen && canObserveComputerSession(seen) ? seen.id : null;
});

type Placed = { block: "surface"; id: string; surface: ShownSurface } | { block: "work"; id: string } | { block: "screen"; id: string };
const placed = computed<Placed[]>(() => {
  const { main, sides } = arrange(scene.value, focus.value);
  const surfaces = [main, ...sides].flatMap((surface): Placed[] => (surface ? [{ block: "surface", id: surface.id, surface }] : []));
  // Somebody who looks something up is not interrupted; the screen the assistant works on is large else.
  if (main && main.id === focus.value) return surfaces;
  const board: Placed[] = work.value.length > 0 ? [{ block: "work", id: "work" }] : [];
  const [first, ...rest] = [...(screenId.value ? [{ block: "screen" as const, id: screenId.value }] : []), ...surfaces];
  return first ? [first, ...board, ...rest] : board;
});
const large = computed(() => placed.value[0] ?? null);
const beside = computed(() => placed.value.slice(1, 3));
const lookingBack = computed(() => (large.value?.block === "surface" && !scene.value.standing.includes(large.value.id) ? large.value.surface : null));
const timeOf = (at: Date): string => at.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });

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
const { ready: questionReady, answer: giveAnswer } = useCardAnswer(() => gateway.pendingInputRequest?.inputId, tellNotSent);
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
const field = ref<HTMLInputElement | null>(null);
const draft = ref("");
const note = ref("");
function addToDraft(text: string): void {
  draft.value = [draft.value.trim(), text.trim()].filter(Boolean).join(" ");
}

/** Words that did not go out, back where they can be sent again; not over what has been typed since. */
function putBack(words: string): void {
  if (!draft.value.trim()) draft.value = words;
}
/** Sends words as an ordinary message, or into the running turn. False when they did not get there. */
async function send(words: string): Promise<boolean> {
  note.value = "";
  focus.value = null;
  const spoken = voice.spokenMark(words);
  try {
    if (!gateway.isLoading) {
      await gateway.sendMessage(words, undefined, undefined, undefined, { spoken });
      return true;
    }
    const state = await gateway.steerRunningTurn(words, { spoken });
    // Nothing went out. What the turn did not take is in the conversation, and must not come back here as well.
    if (state === null) putBack(words);
    if (state === "undelivered") note.value = chatText.steerUndelivered(lang);
    else if (state === "held") note.value = chatText.steerHeld(lang);
    else if (state === "queued") note.value = chatText.steerQueued(lang);
    return state !== null && state !== "undelivered";
  } catch (error) {
    const noAccess = forbiddenReason(reasonOf(error));
    note.value = noAccess === null ? chatText.notSent(lang, reasonOf(error)) : chatText.noAccess(lang, noAccess);
    putBack(words);
    return false;
  }
}
async function submit(): Promise<void> {
  const words = draft.value.trim();
  if (!words) return;
  draft.value = "";
  await send(words);
}
/** Before what is being typed already: that is most likely the change itself. */
async function changeDraft(surface: StageSurface): Promise<void> {
  draft.value = stageText.changeInstead(lang, surface.id, draft.value);
  await nextTick();
  field.value?.focus();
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
const voice = useVoice({ ttsAvailable, recordSilenceMs: ref(4_000), appendToComposer: addToDraft, submit: send, notes: true });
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

// ── The whole conversation, in words ────────────────────────────────────────
const transcriptOpen = ref(false);
useEscapeToClose(() => transcriptOpen.value, () => { transcriptOpen.value = false; });
</script>
