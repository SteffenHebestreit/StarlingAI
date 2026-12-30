<template>
  <div class="st-page">
    <header class="st-bar">
      <span class="st-bar__state" :class="{ 'st-bar__state--on': gateway.connected }">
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
      <OperatorRequestsDock v-if="gateway.connected" in-place />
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
            <button type="button" class="st-link" :title="chatText.resendTitle(lang)" @click="resend(message.id)">{{ chatText.resend(lang) }}</button>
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
        <h2 class="st-card__title st-card__name">{{ stageText.transcript(lang) }}</h2>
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
 * chat (stage/useStage.ts). What the assistant shows comes out of its messages (stage/stageModel.ts);
 * approvals, questions, the work and a computer's screen are drawn here from the turn's own events.
 */
import { computed, nextTick, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import AvatarCanvas from "@/components/AvatarCanvas.vue";
import ImageSettingsModal from "@/components/input/ImageSettingsModal.vue";
import UserInputCard from "@/components/input/UserInputCard.vue";
import OperatorRequestsDock from "@/components/OperatorRequestsDock.vue";
import OrbCanvas from "@/components/OrbCanvas.vue";
import { chatText } from "@/composables/chatText";
import { useEscapeToClose } from "@/composables/useEscapeToClose";
import { answerHtml } from "@/stage/answerMarkup";
import ApprovalCard from "@/stage/ApprovalCard.vue";
import QuestionCard from "@/stage/QuestionCard.vue";
import ScreenCard from "@/stage/ScreenCard.vue";
import { arrange, type ShownSurface, type StageSurface } from "@/stage/stageModel";
import StageNotices from "@/stage/StageNotices.vue";
import { stageText } from "@/stage/stageText";
import SurfaceCard from "@/stage/SurfaceCard.vue";
import { useStage } from "@/stage/useStage";
import WorkBoard from "@/stage/WorkBoard.vue";
import { useAuthStore } from "@/stores/auth";
import "@/stage/stage.css";

const auth = useAuthStore();
const route = useRoute();
const router = useRouter();
const {
  gateway, voice, lang, needsSignIn, scene, caption, said, unread, work, screenId, waitsForPerson, left, approvalReady, approve, questionReady, answerText, answerQuestion,
  imageSettings, draft, note, resend, submit, sendDraft, stopping, stop, startAnew, talking, canTalk, voiceNotice, approvalBySpeech, voiceLabel, figure,
} = useStage({ onSend: () => { focus.value = null; }, goOnWith: String(route.query["session"] ?? "") || undefined });
// Loaded anew, the page goes on with the conversation it was in, which may be another by then than the one that was in its address.
watch(() => gateway.currentSessionId, (id) => {
  if (id && id === route.query["session"]) void router.replace({ query: { ...route.query, session: undefined } });
}, { immediate: true });

// ── What stands where ───────────────────────────────────────────────────────
const focus = ref<string | null>(null);
watch(() => scene.value.standing.join(), () => { focus.value = null; });
watch(() => gateway.currentSessionId, () => { focus.value = null; });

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

// ── What the person says ────────────────────────────────────────────────────
const field = ref<HTMLInputElement | null>(null);
/** Before what is being typed already: that is most likely the change itself. */
async function changeDraft(surface: StageSurface): Promise<void> {
  draft.value = stageText.changeInstead(lang, surface.id, draft.value);
  await nextTick();
  field.value?.focus();
}

// ── The whole conversation, in words ────────────────────────────────────────
const transcriptOpen = ref(false);
useEscapeToClose(() => transcriptOpen.value, () => { transcriptOpen.value = false; });
// It lies over the cards, on a phone over all of them: it makes room for each one that comes.
watch(() => gateway.pendingApproval?.approvalId ?? gateway.pendingInputRequest?.inputId ?? gateway.hasOpenUserInput, (waits) => { if (waits) transcriptOpen.value = false; });
</script>
