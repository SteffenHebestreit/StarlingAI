<template>
  <div ref="root" class="cp-page" :class="`cp-page--${side}`" @pointermove="pointed" @pointerleave="pointed()" @pointerdown="touch" @keydown="touch" @keydown.esc="putAwayNow">
    <template v-if="here">
      <div class="cp-items">
        <button v-if="news.length > newsShown.length" type="button" class="st-link cp-more" data-solid @click="nextNews">{{ stageText.moreNews(lang, news.length - newsShown.length) }}</button>
        <section v-for="item in newsShown" :key="item.id" class="st-notice" :class="`st-notice--${item.level}`" role="status" data-solid>
          <strong>{{ item.title }}</strong>
          <p>{{ item.message }}</p>
          <div class="st-card__actions">
            <button v-if="item.action" type="button" class="st-link" @click="run(item)">{{ item.action.label }}</button>
            <button v-else-if="item.sessionId || item.targetPath" type="button" class="st-link" @click="open(item)">{{ stageText.openNotice(lang) }}</button>
            <button type="button" class="st-link" @click="dismiss(item)">{{ chatText.dismiss(lang) }}</button>
          </div>
        </section>

        <template v-if="inTalk">
          <SurfaceCard
            v-for="surface in surfaces"
            :key="surface.id"
            :surface="surface"
            :language="lang"
            :busy="gateway.isLoading"
            live
            can-open
            data-solid
            @open="openWindow()"
            @change="changeDraft(surface)"
            @send="sendDraft(surface)"
          />
        </template>

        <ApprovalCard
          v-if="gateway.pendingApproval"
          :key="gateway.pendingApproval.approvalId"
          :approval="gateway.pendingApproval"
          :waiting="gateway.pendingApprovals.length"
          :ready="approvalReady"
          :left="left(gateway.pendingApproval.deadline)"
          :by-speech="talking ? approvalBySpeech : undefined"
          :language="lang"
          data-solid
          @answer="approve"
        />
        <QuestionCard
          v-if="gateway.pendingInputRequest"
          v-model="answerText"
          :question="gateway.pendingInputRequest"
          :ready="questionReady"
          :left="left(gateway.pendingInputRequest.deadline)"
          :language="lang"
          data-solid
          @answer="answerQuestion"
        />
        <UserInputCard v-for="{ inputId } in gateway.sessionUserInputs" :key="inputId" :input-id="inputId" :language="lang" data-solid />
        <section v-if="gateway.pendingIntervention" class="st-card st-ask" role="alert" data-solid>
          <h2 class="st-card__title">{{ gateway.pendingIntervention.summary }}</h2>
          <p>{{ gateway.pendingIntervention.detail }}</p>
          <div class="st-card__actions"><button type="button" class="st-button" @click="gateway.dismissIntervention()">{{ chatText.dismiss(lang) }}</button></div>
        </section>

        <div v-if="words" class="cp-bubble" :class="{ 'cp-bubble--status': !finalWords }" aria-live="polite" data-solid>
          <p>{{ words }}</p>
          <button v-if="scene.more && finalWords && !gateway.isLoading" type="button" class="st-link" @click="openWindow()">{{ stageText.wholeAnswer(lang) }}</button>
        </div>
        <p v-for="message in unread" :key="message.id" class="cp-note" data-solid>
          {{ stageText.unread(lang) }}{{ message.content }}
          <button type="button" class="st-link" @click="gateway.resendSteer(message.id)">{{ chatText.resend(lang) }}</button>
        </p>
        <p v-if="note || voiceNotice" class="cp-note" role="status" data-solid>{{ note || voiceNotice }}</p>
      </div>

      <div class="cp-foot" :class="{ 'cp-foot--open': composing }">
        <button
          type="button" class="cp-figure" data-solid="figure" :aria-label="stageText.call(lang)" :aria-expanded="composing"
          @pointerdown="grab" @pointermove="drag" @pointerup="letGo" @pointercancel="letGo" @click="clicked"
        >
          <AvatarCanvas :ai-state="figure" label="" @shown="figureShown"><OrbCanvas :ai-state="figure" /></AvatarCanvas>
        </button>
        <span class="cp-label" data-solid>{{ stageText.figure(lang) }}<template v-if="offline || voiceLabel"> · {{ offline || voiceLabel }}</template></span>
        <div v-if="composing || over" class="cp-tools">
          <button v-for="{ name, label, path, run: act } in tools" :key="name" type="button" class="cp-tool" :aria-label="label" :title="label" data-solid @click="act">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="path" /></svg>
          </button>
        </div>
        <form v-if="composing" class="cp-composer" data-solid @submit.prevent="submit">
          <input ref="field" v-model="draft" type="text" class="st-field" :placeholder="offline || stageText.placeholder(lang, canTalk)" :aria-label="stageText.placeholder(lang, canTalk)" :disabled="!gateway.connected" />
          <button v-if="gateway.isLoading && !draft.trim()" type="button" class="st-button st-button--stop" :disabled="stopping" @click="stop">{{ chatText.stop(lang) }}</button>
          <button v-else-if="canTalk && !draft.trim()" type="button" class="st-button" :aria-pressed="talking" :disabled="!gateway.connected && !talking" @click="voice.toggleConversation()">{{ talking ? stageText.endTalk(lang) : stageText.talk(lang) }}</button>
          <button v-else type="submit" class="st-button st-button--main" :disabled="!gateway.connected || !draft.trim()">{{ chatText.send(lang) }}</button>
        </form>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * The assistant on the person's desktop, in the desktop app: no window, but a figure that comes when it is
 * called or has something to tell, single cards beside it for what is to be seen or answered, and nothing
 * else. When it is over, it goes (companion/useCompanion.ts). The rest of the screen stays as it was.
 *
 * It holds the same conversation as the stage (stage/useStage.ts), whose window it opens for more room.
 */
import { onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import AvatarCanvas from "@/components/AvatarCanvas.vue";
import UserInputCard from "@/components/input/UserInputCard.vue";
import OrbCanvas from "@/components/OrbCanvas.vue";
import { avatarOutline, ORB_OUTLINE } from "@/companion/figureOutline";
import { useCompanion } from "@/companion/useCompanion";
import { useSolidAreas, type Outline } from "@/companion/useSolidAreas";
import { chatText } from "@/composables/chatText";
import { desktopBridge } from "@/desktop/bridge";
import ApprovalCard from "@/stage/ApprovalCard.vue";
import QuestionCard from "@/stage/QuestionCard.vue";
import { stageText } from "@/stage/stageText";
import SurfaceCard from "@/stage/SurfaceCard.vue";
import { gatewayRestBaseUrl } from "@/stores/gateway";
import "@/stage/stage.css";
import "@/companion/companion.css";

/** Nothing in a browser, where the page is good for trying it out only: the figure is always there then. */
const bridge = desktopBridge()?.companion;
const field = ref<HTMLInputElement | null>(null);
const {
  gateway, voice, lang, scene, unread, left, approvalReady, approve, questionReady, answerText, answerQuestion, draft, note, sendDraft, stopping, stop,
  talking, canTalk, voiceNotice, approvalBySpeech, voiceLabel, figure,
  here, over, side, news, newsShown, composing, inTalk, surfaces, words, finalWords, offline, tools,
  touch, pointed, putAwayNow, call, submit, changeDraft, openWindow, dismiss, nextNews, run, open,
} = useCompanion({ bridge, focusField: () => field.value?.focus() });

// ── The figure ──────────────────────────────────────────────────────────────
const root = ref<HTMLElement | null>(null);
const outline = shallowRef<Outline>(ORB_OUTLINE);
async function figureShown(shown: boolean): Promise<void> {
  outline.value = shown ? await avatarOutline(`${gatewayRestBaseUrl(gateway.wsUrl)}/api/avatar/`).catch(() => ORB_OUTLINE) : ORB_OUTLINE;
}
useSolidAreas({ root: () => root.value, here: () => here.value, figure: () => outline.value, tell: (areas) => bridge?.shape(areas) });

/** Where it was grabbed, on the screen: the window moves along under the pointer. */
let grabbed: { x: number; y: number; moved: boolean } | null = null;
function grab(event: PointerEvent): void {
  if (event.button !== 0) return;
  grabbed = { x: event.screenX, y: event.screenY, moved: false };
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}
function drag(event: PointerEvent): void {
  if (!grabbed) return;
  const [x, y] = [event.screenX - grabbed.x, event.screenY - grabbed.y];
  // A hand that only clicks moves a little too.
  if (!grabbed.moved && Math.hypot(x, y) < 5) return;
  grabbed = { x: event.screenX, y: event.screenY, moved: true };
  bridge?.moveBy(x, y);
}
let dragged = false;
function letGo(): void {
  dragged = grabbed?.moved === true;
  grabbed = null;
  if (dragged) bridge?.moved();
}
function clicked(): void {
  // The end of a drag is a click as well.
  if (!dragged) call("hand");
  dragged = false;
}

onMounted(() => document.documentElement.classList.toggle("cp-clear", Boolean(bridge)));
onBeforeUnmount(() => document.documentElement.classList.remove("cp-clear"));
</script>
