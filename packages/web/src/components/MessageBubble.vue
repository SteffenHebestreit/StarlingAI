<template>
  <div v-if="!quietLiveBubble" :class="[
    'message-row',
    message.role === 'user'
      ? 'message-row--user'
      : message.role === 'system'
        ? 'message-row--system'
        : 'message-row--ai'
  ]">

    <div :class="[
      'message-bubble',
      message.role === 'user'
        ? 'message-bubble--user'
        : message.role === 'system'
          ? 'message-bubble--system'
          : 'message-bubble--ai',
      message.blocked && !message.stopped && 'message-bubble--error',
      message.progress && 'message-bubble--progress'
    ]">

      <!-- A message the turn posted while it worked: its plan, a step it finished. Not its answer. -->
      <div v-if="message.progress" class="progress-eyebrow">{{ turnText.progressLabel(bubbleLanguage) }}</div>
      <!-- What a scheduled task found: written by the gateway between turns, not by a turn. -->
      <div
        v-if="message.followUp"
        :class="['follow-up-eyebrow', message.followUp.failed && 'follow-up-eyebrow--failed']"
        :title="chatText.followUpTitle(bubbleLanguage)"
      >
        <span aria-hidden="true">◷</span>
        {{ chatText.followUp(bubbleLanguage, message.followUp.label) }}<template v-if="followUpState"> · {{ followUpState }}</template>
      </div>
      <!-- A turn the user stopped: their choice, not an error. -->
      <div v-if="message.stopped" class="guardrail-badge guardrail-badge--stopped">{{ turnText.stoppedBadge(bubbleLanguage) }}</div>
      <!-- Guardrail / blocked badge -->
      <div v-else-if="message.blocked" :class="['guardrail-badge', blockLabel.startsWith('⛔') ? 'guardrail-badge--blocked' : 'guardrail-badge--warn']">
        {{ blockLabel }}
      </div>
      <!-- An answer that failed left the user to type the question again: one press asks it again. -->
      <button
        v-if="message.blocked && !message.stopped && message.role === 'assistant' && !isStreaming && allowRewind !== false"
        type="button"
        class="export-btn retry-btn"
        :title="chatText.retryTitle(bubbleLanguage)"
        @click="emit('retry', message.id)"
      >{{ chatText.retry(bubbleLanguage) }}</button>
      <div v-if="visibleGuardrailEvents.length" class="guardrail-events">
        <div v-for="(label, i) in visibleGuardrailEvents" :key="i" class="guardrail-badge guardrail-badge--warn">
          {{ label }}
        </div>
      </div>

      <!-- Thinking FIRST. While a turn runs, what the model is reasoning about is the thing worth
           watching; the tool roll-call below is the audit trail. This used to sit under a
           fully-expanded step list, which pushed live reasoning off-screen exactly when it was
           happening. -->
      <div v-if="displayThinkingContent || isThinking" class="thinking-section">
        <button
          type="button"
          class="thinking-header"
          :aria-expanded="thinkingOpen || isThinking"
          @click="thinkingOpen = !thinkingOpen"
        >
          <span v-if="isThinking" class="thinking-indicators" aria-label="Thinking">
            <span class="thinking-dot">·</span>
            <span class="thinking-dot">·</span>
            <span class="thinking-dot">·</span>
          </span>
          <span v-else class="thinking-toggle-label">
            {{ thinkingOpen ? chatText.hideThinking(bubbleLanguage) : chatText.showThinking(bubbleLanguage) }}
          </span>
          <span v-if="!isThinking" class="thinking-chevron" aria-hidden="true">{{ thinkingOpen ? '▲' : '▼' }}</span>
        </button>
        <div v-if="thinkingOpen || isThinking" class="thinking-body">
          {{ displayThinkingContent }}
        </div>
      </div>

      <!-- Sub-agent reasoning — live while the delegate works, collapsed once it is history -->
      <div v-if="subAgentReasoning.length" class="thinking-section thinking-section--subagent">
        <button
          type="button"
          class="thinking-header"
          :aria-expanded="showSubAgentReasoning"
          @click="toggleSubAgentReasoning()"
        >
          <span class="thinking-toggle-label">
            {{ showSubAgentReasoning ? 'Hide' : 'Show' }} sub-agent thinking ({{ subAgentReasoning.length }})
          </span>
          <span class="thinking-chevron" aria-hidden="true">{{ showSubAgentReasoning ? '▲' : '▼' }}</span>
        </button>
        <div v-if="showSubAgentReasoning" class="thinking-body">
          <div
            v-for="(entry, i) in subAgentReasoning"
            :key="`subreason-${i}`"
            class="subagent-reasoning__entry"
          >
            <div class="subagent-reasoning__agent">{{ entry.agent }}</div>
            <div class="subagent-reasoning__text">{{ entry.text }}</div>
          </div>
        </div>
      </div>

      <!-- The turn as it happened: one line per step, in order, filling in with each step's
           outcome as it finishes. This replaces three things that each showed part of it — a
           live status pill, a four-line status trail, and a one-line summary that hid the flow
           behind a link. The full detail of any step opens in the side panel on click. -->
      <TurnStepStream
        :steps="turnSteps"
        :is-streaming="isStreamingMessage"
        :live-text="isStreamingMessage ? message.statusText : undefined"
        :start-collapsed="stepsStartCollapsed"
        :awaiting="awaitingSteps"
        :language="bubbleLanguage"
        :at-orb="liveAtOrb"
        @select="(stepId) => emit('show-step', message.id, stepId)"
      >
        <!-- A question a step is waiting on sits under that step, so it moves with the step
             when a message sent mid-turn cuts this bubble. -->
        <template #input="{ stepId }">
          <UserInputCard
            v-for="inputId in gateway.userInputPlacement.byStep[placementKey(message.id, stepId)] ?? []"
            :key="inputId"
            :input-id="inputId"
            :language="bubbleLanguage"
          />
        </template>
      </TurnStepStream>

      <!-- Image attachments -->
      <div v-if="imageAttachments.length" class="message-attachments">
        <figure
          v-for="(att, i) in imageAttachments"
          :key="`${att.filename}-${i}`"
          class="message-attachment-figure"
        >
          <!-- A button, so the keyboard can enlarge the picture too: a bare <img @click> took no focus. -->
          <button type="button" class="message-attachment-btn" :aria-label="chatText.enlarge(bubbleLanguage, att.filename)" :title="chatText.clickToEnlarge(bubbleLanguage)" @click="previewAttachment(att)">
            <img
              :src="att.dataUrl"
              :alt="att.filename"
              class="message-attachment-img"
            />
          </button>
          <figcaption class="message-attachment-caption">
            <span class="message-attachment-name">{{ att.filename }}</span>
            <button type="button" class="artifact-action" @click="downloadAttachment(att)">{{ chatText.download(bubbleLanguage) }}</button>
          </figcaption>
        </figure>
      </div>

      <!-- Video clips: played in place, like pictures are shown in place. -->
      <div v-if="videoAttachments.length" class="message-attachments message-attachments--video">
        <InlineVideo
          v-for="(att, i) in videoAttachments"
          :key="`video-${att.relativePath ?? att.filename}-${i}`"
          :attachment="att"
          :language="bubbleLanguage"
          @download="downloadAttachment(att)"
        />
      </div>

      <!-- Main content -->
      <div
        :class="['message-content-wrapper', { 'message-content-wrapper--collapsed': contentCollapsed && isLongContent && !isStreaming }]"
        @click="onMessageContentClick"
      >
        <div
          v-if="isStreaming"
          ref="renderedMessageRef"
          class="message-content prose-content"
          v-html="renderedStreamingContent"
        />
        <div
          v-else-if="mainContent"
          ref="renderedMessageRef"
          class="message-content prose-content"
          v-html="renderedContent"
        />
      </div>
      <button
        v-if="isLongContent && !isStreaming"
        @click="contentCollapsed = !contentCollapsed"
        class="collapse-toggle"
      >
        {{ contentCollapsed ? chatText.showMore(bubbleLanguage) : chatText.showLess(bubbleLanguage) }}
      </button>

      <!-- Diagrams stay VISIBLE — a mermaid artifact is the answer in picture form, not a file
           attached to it. Only its position changes: under the reply rather than above it. -->
      <div v-if="mermaidAttachments.length" class="artifact-diagrams">
        <div
          v-for="(att, i) in mermaidAttachments"
          :key="`mermaid-${att.filename}-${i}`"
          class="artifact-diagram"
        >
          <div v-if="mermaidPreviewLoading[mermaidAttachmentKey(att)]" class="artifact-diagram__placeholder">{{ chatText.renderingDiagram(bubbleLanguage) }}</div>
          <div v-else-if="mermaidPreviewErrors[mermaidAttachmentKey(att)]" class="artifact-diagram__placeholder artifact-diagram__placeholder--error">
            {{ mermaidPreviewErrors[mermaidAttachmentKey(att)] }}
          </div>
          <div
            v-else-if="mermaidPreviewSvg[mermaidAttachmentKey(att)]"
            class="mermaid-inline-diagram"
            v-html="mermaidPreviewSvg[mermaidAttachmentKey(att)]"
          />
        </div>
      </div>

      <!-- Artifacts — AFTER the answer, and as links rather than cards.
           They used to render above the content as full cards with inline previews, which pushed
           the actual reply below the fold on any turn that produced a file. The rich view already
           exists in the side panel; here one line each is enough to open, preview or download. -->
      <div v-if="artifactAttachments.length" class="artifact-links">
        <button
          v-for="(att, i) in artifactAttachments"
          :key="`${att.filename}-${i}`"
          class="artifact-link"
          :disabled="artifactPreviewLoading === att.filename"
          :title="`${att.filename}${att.size ? ' · ' + formatAttachmentSize(att.size) : ''}`"
          @click="onArtifactLinkClick(att)"
        >
          <span class="artifact-link__icon">{{ att.isDirectory ? '🗂' : '📄' }}</span>
          <span class="artifact-link__title">{{ att.title || att.filename }}</span>
          <span v-if="att.size" class="artifact-link__size">{{ formatAttachmentSize(att.size) }}</span>
        </button>
      </div>

      <!-- A message sent into a running turn: where it stands. It sits below everything the
           turn did before reading it, so the reader needs to know it was not what opened the
           turn — and, until it is read, that it is still on its way. -->
      <div v-if="steerBadge" :class="['steer-status', `steer-status--${steerBadge.tone}`]" :title="steerBadge.title">
        <span>{{ steerBadge.label }}</span>
        <button
          v-if="message.steer?.state === 'undelivered'"
          class="export-btn"
          :title="chatText.resendTitle(bubbleLanguage)"
          @click="emit('resend', message.id)"
        >{{ chatText.resend(bubbleLanguage) }}</button>
      </div>

      <!-- Timestamp + usage row -->
      <div class="message-footer">
        <div class="message-time">{{ formatTime(message.timestamp) }}</div>
        <div v-if="!isStreaming && mainContent && !message.progress" class="message-export-actions">
          <button
            type="button"
            class="export-btn"
            :class="copyState === 'copied' ? 'export-btn--done' : copyState === 'failed' ? 'export-btn--failed' : ''"
            :title="chatText.copyTitle(bubbleLanguage)"
            @click="copyMessageText"
          >{{ copyState === "copied" ? chatText.copied(bubbleLanguage) : copyState === "failed" ? chatText.copyFailed(bubbleLanguage) : chatText.copy(bubbleLanguage) }}</button>
          <button type="button" @click="exportMessageMarkdown" :title="chatText.markdownTitle(bubbleLanguage)" class="export-btn">⬇ MD</button>
          <button type="button" @click="exportMessagePDF" :title="chatText.pdfTitle(bubbleLanguage)" class="export-btn">⬇ PDF</button>
          <!-- Not on a message read mid-turn: restarting there would cut the turn it was read into
               in half, on the server as well as here. Nor while any turn runs: the rewind would
               cut the history under a runtime that is still appending to it. -->
          <button
            v-if="message.role === 'user' && !message.midTurn && !message.steer && allowRewind !== false"
            type="button"
            @click="emit('rewind', message.id)"
            :title="chatText.restartTitle(bubbleLanguage)"
            class="export-btn"
          >{{ chatText.restart(bubbleLanguage) }}</button>
        </div>
        <div
          v-if="(message.usage || message.perf) && message.role === 'assistant'"
          class="message-usage"
          :title="usageTooltip"
        >
          <span v-if="turnTokens > 0" class="message-usage__chip" aria-label="Total tokens">
            <span class="message-usage__value">{{ formatTokens(turnTokens) }}</span>
            <span class="message-usage__label">tok</span>
          </span>
          <span v-if="message.perf && message.perf.turnDurationMs > 0" class="message-usage__chip" aria-label="Turn duration">
            <span class="message-usage__value">{{ formatDuration(message.perf.turnDurationMs) }}</span>
          </span>
          <span v-if="turnModelCalls > 1" class="message-usage__chip" aria-label="Model call count">
            <span class="message-usage__value">{{ turnModelCalls }}</span>
            <span class="message-usage__label">LLM</span>
          </span>
          <span v-if="message.perf && message.perf.toolIterations > 0" class="message-usage__chip" aria-label="Tool iterations">
            <span class="message-usage__value">{{ message.perf.toolIterations }}</span>
            <span class="message-usage__label">tools</span>
          </span>
          <span
            v-if="message.perf && finishReasonNeedsAttention"
            class="message-usage__chip message-usage__chip--warn"
            aria-label="Turn finish reason"
          >
            {{ message.perf.finishReason }}
          </span>
        </div>
      </div>
    </div>

  </div>

  <!-- Image lightbox -->
  <Teleport to="body">
    <div
      v-if="lightboxUrl"
      ref="lightboxEl"
      class="fixed inset-0 z-modal flex items-center justify-center bg-black/80 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Image preview"
      @click.self="lightboxUrl = null"
    >
      <div class="relative max-w-4xl max-h-[90vh] p-2">
        <img :src="lightboxUrl" alt="Attachment preview" class="max-w-full max-h-[85vh] rounded-xl object-contain shadow-2xl" />
        <button
          @click="lightboxUrl = null"
          class="absolute -top-2 -right-2 w-7 h-7 rounded-full bg-gray-800 border border-gray-600 text-gray-300 hover:text-white hover:bg-gray-700 flex items-center justify-center text-sm transition-colors"
          aria-label="Close preview"
        >✕</button>
      </div>
    </div>
  </Teleport>

  <Teleport to="body">
    <div
      v-if="artifactPreview"
      ref="artifactPreviewEl"
      class="fixed inset-0 z-modal flex items-center justify-center bg-black/80 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      :aria-label="`Artifact preview: ${artifactPreview.title}`"
      @click.self="closeArtifactPreview"
    >
      <div class="artifact-preview-modal">
        <div class="artifact-preview-modal__header">
          <div>
            <div class="artifact-preview-modal__eyebrow">Artifact Preview</div>
            <div class="artifact-preview-modal__title">{{ artifactPreview.title }}</div>
          </div>
          <div class="artifact-preview-modal__actions">
            <!-- A file that can be previewed could not be saved from here: the click on its link
                 previews it, and the way to the download was the side panel. -->
            <button
              v-if="artifactPreviewSource && !artifactPreviewSource.externalUrl"
              type="button"
              class="artifact-action"
              @click="downloadAttachment(artifactPreviewSource, Boolean(artifactPreviewSource.isDirectory))"
            >⬇ {{ chatText.download(bubbleLanguage) }}</button>
            <button type="button" @click="closeArtifactPreview" class="artifact-preview-modal__close" aria-label="Close preview">✕</button>
          </div>
        </div>

        <div class="artifact-preview-modal__body">
          <iframe
            v-if="artifactPreview.kind === 'html' || artifactPreview.kind === 'pdf'"
            :src="artifactPreview.url"
            class="artifact-preview-frame"
            :sandbox="artifactPreview.sandbox"
            referrerpolicy="no-referrer"
          />
          <div v-else-if="artifactPreview.kind === 'website'" class="artifact-preview-website">
            <div v-if="artifactPreview.websiteMeta" class="artifact-preview-website__meta">
              <span class="artifact-preview-website__chip">Inlined assets: {{ artifactPreview.websiteMeta.inlinedAssetCount }}</span>
              <span v-if="artifactPreview.websiteMeta.skippedAssetCount > 0" class="artifact-preview-website__chip artifact-preview-website__chip--warn">
                Skipped: {{ artifactPreview.websiteMeta.skippedAssetCount }}
              </span>
              <span v-if="artifactPreview.websiteMeta.note" class="artifact-preview-website__note">{{ artifactPreview.websiteMeta.note }}</span>
            </div>
            <iframe
              :srcdoc="artifactPreview.srcdoc"
              class="artifact-preview-frame"
              :sandbox="artifactPreview.sandbox"
              referrerpolicy="no-referrer"
            />
          </div>
          <div v-else-if="artifactPreview.kind === 'mermaid'" class="artifact-preview-mermaid">
            <div class="artifact-preview-mermaid__canvas" v-html="artifactPreview.svg" />
            <pre v-if="artifactPreview.text">{{ artifactPreview.text }}</pre>
          </div>
          <div v-else-if="artifactPreview.kind === 'markdown'" class="artifact-preview-markdown prose-content" v-html="artifactPreview.html" />
          <pre v-else-if="artifactPreview.kind === 'text'">{{ artifactPreview.text }}</pre>
          <audio v-else-if="artifactPreview.kind === 'audio'" :src="artifactPreview.url" controls class="artifact-preview-audio" />
          <video v-else-if="artifactPreview.kind === 'video'" :src="artifactPreview.url" controls playsinline class="artifact-preview-video" />
          <ModelViewer v-else-if="artifactPreview.kind === 'model' && artifactPreview.url" :src="artifactPreview.url" :format="artifactPreview.filename.split('.').pop() || 'glb'" />
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script lang="ts">
// Module scope — shared by every bubble rather than set up again in each one.
//
// mermaid (hundreds of KB) is dynamically imported so it is NOT in the landing
// chat chunk — it loads only when a message actually contains a diagram. Rollup
// auto-splits the dynamic import into its own chunk. The render counter lives here
// too: mermaid.render takes an id for a scratch element in the document, and a
// counter per bubble handed two bubbles rendering at once the same id.
type MermaidModule = (typeof import("mermaid"))["default"];
let mermaidModule: MermaidModule | null = null;
let mermaidInitialized = false;
let mermaidRenderCounter = 0;
async function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidModule) mermaidModule = (await import("mermaid")).default;
  return mermaidModule;
}
</script>

<script setup lang="ts">
import { chatText } from "@/composables/chatText";
import { writeClipboard } from "@/composables/clipboard";
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, watch } from "vue";
import DOMPurify from "dompurify";
import { useProductStore } from "@/stores/product";
import TurnStepStream from "@/components/TurnStepStream.vue";
import UserInputCard from "@/components/input/UserInputCard.vue";
import InlineVideo from "@/components/InlineVideo.vue";
import { displayStatus, stepsFor } from "@/composables/turnSteps";
import { turnLanguage, turnText, type TurnLanguage } from "@/composables/turnText";
import { detectLanguage } from "@/speech/speechText";
import { localExpiresAt, placementKey } from "@/composables/userInputs";
import { escapeHtml, memoizedRenderMarkdown, renderMarkdown, renderStreamingMarkdown } from "@/composables/markdown";
import { useEscapeToClose } from "@/composables/useEscapeToClose";
import { useFocusTrap } from "@/composables/useFocusTrap";
import { finishReasonNeedsAttention as needsAttention } from "@/composables/finishReasons";
import "highlight.js/styles/github-dark.css";
import { sanitizeAssistantMessageContent, useGatewayStore, type ChatAttachment, type ChatMessage } from "@/stores/gateway";
// three.js and its loaders load only when a 3D model is opened.
const ModelViewer = defineAsyncComponent(() => import("@/components/ModelViewer.vue"));

// Product name comes from GET /api/product so a fork rebrands without editing this
// file (docs/fork-boilerplate-plan.md WS1).
const product = useProductStore();

interface ArtifactPreviewState {
  title: string;
  filename: string;
  kind: "html" | "pdf" | "text" | "markdown" | "audio" | "video" | "mermaid" | "website" | "model";
  url?: string;
  /** For kind=website only — rendered into an iframe srcdoc with theme/asset CSS inlined. */
  srcdoc?: string;
  text?: string;
  html?: string;
  svg?: string;
  sandbox?: string;
  /** For kind=website only — extra info shown above the iframe (page count, sub-page links). */
  websiteMeta?: {
    pageCount?: number;
    inlinedAssetCount: number;
    skippedAssetCount: number;
    note?: string;
  };
}

let mermaidInlineRenderToken = 0;

const MERMAID_START_RE = /^(?:%%\{.*\}%%|%%\s|flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|mindmap|timeline|gitGraph|quadrantChart|requirementDiagram|xychart-beta|block-beta|architecture-beta|packet-beta|kanban|sankey-beta|radar-beta|treemap-beta|info)\b/i;

const props = defineProps<{
  message: ChatMessage;
  isStreaming?: boolean;
  streamingText?: string;
  /** Live chain-of-thought for the in-flight turn (main assistant). */
  streamingReasoning?: string;
  /** Live per-sub-agent chain-of-thought for the in-flight turn. */
  streamingSubAgentReasoning?: Array<{ agent: string; text: string }>;
  autoCollapse?: boolean;
  /** A finished answer: its steps fold under their header unless one failed (the answer is the point). */
  foldSteps?: boolean;
  /** False while a turn runs: a Restart then would cut the history under it. */
  allowRewind?: boolean;
  /** The orb shows the running turn's steps and words (OrbActivity.vue), so the live bubble does not. */
  liveAtOrb?: boolean;
}>();

const emit = defineEmits<{
  rewind: [messageId: string];
  /** Try again to deliver a message sent into a running turn that never reached it. */
  resend: [messageId: string];
  /** Ask the question this (failed) answer belongs to once more. */
  retry: [messageId: string];
  /** Ask the page to show ONE step of this message in the side panel. */
  "show-step": [messageId: string, stepId: string];
}>();

const gateway = useGatewayStore();

const COLLAPSE_CHAR_THRESHOLD = 400;

const thinkingOpen = ref(false);
const lightboxUrl = ref<string | null>(null);
const artifactPreview = ref<ArtifactPreviewState | null>(null);
/** The attachment the open preview shows, so the preview can offer its download. */
const artifactPreviewSource = ref<ChatAttachment | null>(null);
const artifactPreviewLoading = ref<string | null>(null);
const renderedMessageRef = ref<HTMLElement | null>(null);
const contentCollapsed = ref(props.autoCollapse ?? false);
const turnSteps = computed(() => stepsFor(props.message));
/**
 * The language the turn is told in: the one the store noted when the turn started, else the
 * answer's own (a reloaded transcript), else English — the rest of the page is English.
 */
/** How the schedule stands after this post, when the post ended it. */
const followUpState = computed(() => {
  const mark = props.message.followUp;
  return mark?.ended ? chatText.followUpEnded(bubbleLanguage.value, mark.ended, mark.run) : mark?.failed ? chatText.followUpEnded(bubbleLanguage.value, "failed", mark.run) : "";
});

const bubbleLanguage = computed<TurnLanguage>(() =>
  turnLanguage(props.message.language ?? detectLanguage(props.message.content ?? "")));
const stepsStartCollapsed = computed(() => Boolean(props.autoCollapse)
  || (Boolean(props.foldSteps) && !props.message.blocked && !turnSteps.value.some((step) => displayStatus(step) === "failed")));
const isStreamingMessage = computed(() => props.message.id === "streaming");
/** This bubble's steps that have an open question under them. */
const awaitingSteps = computed(() => {
  const byStep = gateway.userInputPlacement.byStep;
  const awaiting: Record<string, { kind: string; expiresAt: string }> = {};
  for (const step of turnSteps.value) {
    const first = byStep[placementKey(props.message.id, step.id)]?.[0];
    const request = first ? gateway.userInputs[first] : undefined;
    if (request) awaiting[step.id] = { kind: request.kind, expiresAt: localExpiresAt(request) };
  }
  return awaiting;
});

/**
 * The live bubble with nothing of its own to show yet: no answer text, no thinking, no question
 * waiting on the user. Its steps are at the orb, so an empty frame here would only say "working"
 * a second time.
 */
const quietLiveBubble = computed(() => Boolean(props.liveAtOrb)
  && isStreamingMessage.value
  && !props.message.blocked
  && !mainStreamingText.value.trim()
  && !displayThinkingContent.value
  && subAgentReasoning.value.length === 0
  && Object.keys(awaitingSteps.value).length === 0
  && imageAttachments.value.length === 0);

const steerBadge = computed((): { label: string; tone: "pending" | "error" | "read"; title?: string } | null => {
  if (props.message.role !== "user") return null;
  // A reloaded message read mid-turn has no live state, only the flag.
  const state = props.message.steer?.state ?? (props.message.midTurn ? "consumed" : undefined);
  switch (state) {
    case "queued": return { label: "Queued — read at the turn's next step", tone: "pending" };
    case "held": return { label: "Waiting — sent when this turn finishes", tone: "pending" };
    case "undelivered": {
      // The reason matters here — a guardrail refusal needs rewording, a dropped connection only a resend.
      const error = props.message.steer?.error?.replace(/\s+/g, " ").trim();
      const shown = error && error.length > 120 ? `${error.slice(0, 119)}…` : error;
      return { label: shown ? `Not delivered — ${shown}` : "Not delivered", tone: "error", title: error };
    }
    case "consumed": return { label: "Sent mid-turn", tone: "read" };
    default: return null;
  }
});
const mermaidPreviewSvg = ref<Record<string, string>>({});
const mermaidPreviewErrors = ref<Record<string, string>>({});
const mermaidPreviewLoading = ref<Record<string, boolean>>({});

// ── Parse thinking blocks out of content ─────────────────────────────────────
const THINKING_RE = /<(thinking|think)>([\s\S]*?)<\/(thinking|think)>/gi;

function splitContent(raw: string): { thinking: string; main: string } {
  let thinking = "";
  const main = raw.replace(THINKING_RE, (_, _tag, content) => {
    thinking += content.trim();
    return "";
  }).trim();
  return { thinking, main };
}

const parsed = computed(() => props.message.stopped
  ? { thinking: "", main: turnText.stoppedNote(bubbleLanguage.value) }
  : splitContent(
  props.message.role === "assistant"
    ? sanitizeAssistantMessageContent(props.message.content ?? "", props.message.toolCalls)
    : (props.message.content ?? "")
));
const thinkingContent = computed(() => parsed.value.thinking);
const mainContent = computed(() => parsed.value.main);

const streamingThinkingContent = computed(() => {
  if (!props.isStreaming) return "";
  const text = props.streamingText ?? "";
  const completed = Array.from(text.matchAll(THINKING_RE), (match) => (match[2] ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
  const openMatch = text.match(/<(thinking|think)>([\s\S]*?)$/i);
  const open = (openMatch?.[2] ?? "").trim();
  return [completed, open].filter(Boolean).join("\n\n");
});
// Reasoning now arrives via the dedicated reasoning stream (message.reasoning
// when finalized, props.streamingReasoning while live). Fall back to the
// legacy inline-<think> parse for older transcripts / providers that still
// embed thinking in the content.
const displayThinkingContent = computed(() => {
  if (props.isStreaming) {
    return (props.streamingReasoning ?? "").trim() || streamingThinkingContent.value;
  }
  return (props.message.reasoning ?? "").trim() || thinkingContent.value;
});

// "Live thinking" indicator: reasoning tokens are arriving but the answer
// hasn't started yet, OR an inline <think> tag is still open.
const isThinking = computed(() => {
  if (!props.isStreaming) return false;
  if ((props.streamingReasoning ?? "").trim() && !mainStreamingText.value.trim()) return true;
  const text = props.streamingText ?? "";
  const opens = (text.match(/<(thinking|think)>/gi) ?? []).length;
  const closes = (text.match(/<\/(thinking|think)>/gi) ?? []).length;
  return opens > closes;
});

// ── Sub-agent reasoning (debug toggle) ───────────────────────────────────────
// Open while the delegate is still working — a live process view is the whole point of the
// panel, and collapsing it by default is what made a twenty-minute build indistinguishable
// from a hang. Once the turn is finished the same content is history, so it collapses back
// out of the transcript. An explicit click always wins from then on.
const subAgentReasoningOpen = ref(false);
const subAgentReasoningUserToggled = ref(false);
const showSubAgentReasoning = computed(() =>
  subAgentReasoningUserToggled.value ? subAgentReasoningOpen.value : props.isStreaming);
function toggleSubAgentReasoning(): void {
  const next = !showSubAgentReasoning.value;
  subAgentReasoningUserToggled.value = true;
  subAgentReasoningOpen.value = next;
}
const subAgentReasoning = computed(() => {
  if (props.isStreaming) return props.streamingSubAgentReasoning ?? [];
  return props.message.subAgentReasoning ?? [];
});

const mainStreamingText = computed(() => {
  const text = props.streamingText ?? "";
  const visibleText = text.replace(/<(thinking|think)>[\s\S]*$/i, "").trim();
  if (props.message.role !== "assistant") return visibleText;
  return sanitizeAssistantMessageContent(visibleText, props.message.toolCalls);
});

const isLongContent = computed(() => (mainContent.value?.length ?? 0) > COLLAPSE_CHAR_THRESHOLD);
const blockLabel = computed((): string => {
  const details = props.message.guardrailEvents?.[0]?.details ?? props.message.content ?? "";
  if (details.startsWith("LLM error:")) return "⚠ LLM connection error";
  if (details.startsWith("Request cancelled")) return "⚠ Request cancelled";
  if (/prompt injection|secret scan|output guardrail/i.test(details)) return "⛔ Blocked by guardrails";
  return "⚠ Request blocked";
});
// Most guardrail events are benign internal orchestration mechanics — the
// orchestrator enforced delegation, nudged routing, deduped a tool call, or the
// turn was blocked (already shown via the block badge above). Those belong in
// the audit log, not surfaced to the user as warnings. Only genuinely
// user-relevant outcomes (e.g. output redaction) are shown in chat.
// Chat shows ONLY genuinely user-relevant guardrail OUTCOMES (e.g. output redaction).
// ALLOWLIST, not denylist: internal orchestration mechanics — assistant_text_suppressed,
// synthesis_required, tool_calls_after_synthesis_required, source_sensitive_auto_build_*,
// raw_tool_evidence_dump_suppressed, delegation_*, etc. — are noise the user neither needs
// nor can act on, so they never render in chat (they remain in the audit log). A denylist
// leaked every new internal type into the conversation; an allowlist cannot. Real blocks
// are surfaced separately by the `message.blocked` badge above.
const GUARDRAIL_LABELS: Record<string, string> = {
  output_redacted: "🔒 Sensitive output was redacted",
};
const visibleGuardrailEvents = computed(() =>
  (props.message.guardrailEvents ?? [])
    .filter((ev) => Object.prototype.hasOwnProperty.call(GUARDRAIL_LABELS, ev.type))
    .map((ev) => GUARDRAIL_LABELS[ev.type]!),
);

/**
 * Keep the answer expanded while work is actually running — a message still being written
 * should not sit behind a "show more" the reader has to click to watch it arrive.
 */
watch(
  () => [props.isStreaming, turnSteps.value.some((step) => step.status === "running")],
  ([isStreamingNow, hasRunningSteps]) => {
    if (isStreamingNow && hasRunningSteps) contentCollapsed.value = false;
  },
  { immediate: true },
);

// De-duplicate before rendering: the same artifact can arrive both as a streamed
// tool-result and in the final message payload, so a raw list shows each file
// twice in the bubble (the side panel already dedups by filename). Key on the
// stable identity (relativePath / externalUrl / dataUrl / filename).
const dedupedAttachments = computed(() => {
  const list = props.message.attachments ?? [];
  const seen = new Set<string>();
  const out: typeof list = [];
  for (const attachment of list) {
    const key = attachment.relativePath || attachment.externalUrl || attachment.dataUrl || attachment.filename || "";
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(attachment);
  }
  return out;
});

const imageAttachments = computed(() => dedupedAttachments.value.filter((attachment) =>
  Boolean(attachment.dataUrl?.startsWith("data:image/") || attachment.dataUrl?.startsWith("blob:"))
));

// A clip with a workspace path plays in place; the links after the answer would only repeat it.
const videoAttachments = computed(() => dedupedAttachments.value.filter((attachment) =>
  attachment.previewMode === "video" && Boolean(attachment.relativePath) && !imageAttachments.value.includes(attachment)
));

const artifactAttachments = computed(() => dedupedAttachments.value.filter((attachment) =>
  !imageAttachments.value.includes(attachment) && !videoAttachments.value.includes(attachment)
));

const mermaidAttachments = computed(() => artifactAttachments.value.filter((attachment) => attachment.previewMode === "mermaid"));

watch(mermaidAttachments, (attachments) => {
  for (const attachment of attachments) {
    void ensureMermaidPreview(attachment);
  }
}, { immediate: true });

function mermaidAttachmentKey(attachment: ChatAttachment): string {
  return attachment.relativePath || attachment.filename;
}

function attachmentLabel(attachment: ChatAttachment): string {
  if (attachment.isDirectory) {
    return "Folder artifact";
  }

  if (attachment.externalUrl) {
    return "Live source";
  }

  switch (attachment.previewMode) {
    case "html":
      return "HTML artifact";
    case "pdf":
      return "PDF artifact";
    case "audio":
      return "Audio artifact";
    case "video":
      return "Video";
    case "model":
      return "3D model";
    case "image":
      return "Image attachment";
    case "mermaid":
      return "Mermaid diagram";
    case "markdown":
      return "Markdown artifact";
    case "json":
      return "JSON artifact";
    case "text":
      return "Document artifact";
    case "website":
      return "Website artifact";
    default:
      return attachment.sourceTool ? `${attachment.sourceTool} output` : "Workspace artifact";
  }
}

function formatAttachmentSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function isPreviewable(attachment: ChatAttachment): boolean {
  return Boolean(attachment.relativePath || attachment.externalUrl)
    && ["html", "pdf", "text", "markdown", "json", "audio", "video", "image", "mermaid", "website", "model"].includes(attachment.previewMode ?? "download");
}

async function ensureMermaidInitialized(): Promise<MermaidModule> {
  const mermaid = await loadMermaid();
  if (!mermaidInitialized) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "neutral",
    });
    mermaidInitialized = true;
  }
  return mermaid;
}

/**
 * Pull every relative <link rel="stylesheet"> and <script src> in the HTML,
 * fetch each from the workspace, and inline it as a <style> / <script> tag so
 * the website renders correctly inside an iframe srcdoc (which is opaque to
 * the gateway's authenticated /api/workspace/file endpoint and therefore can't
 * resolve relative <link href="theme.css"> on its own).
 *
 * Returns the rewritten HTML plus counts so the preview chrome can flag if
 * anything was skipped (external CDN, absolute URL, base64 data URI, etc.).
 */
async function inlineWebsiteAssets(
  html: string,
  baseDir: string,
): Promise<{ srcdoc: string; inlinedCount: number; skippedCount: number }> {
  let result = html;
  let inlinedCount = 0;
  let skippedCount = 0;

  const isInlinable = (href: string): boolean => {
    return Boolean(href)
      && !href.startsWith("http://")
      && !href.startsWith("https://")
      && !href.startsWith("//")
      && !href.startsWith("data:")
      && !href.startsWith("#");
  };

  const resolveSibling = (href: string): string => {
    if (href.startsWith("/")) return href.slice(1);
    return baseDir ? `${baseDir}/${href}` : href;
  };

  // <link rel="stylesheet" href="theme.css">  →  <style>...</style>
  const linkRegex = /<link\b[^>]*\brel\s*=\s*["']stylesheet["'][^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*\/?>/gi;
  const linkMatches = Array.from(result.matchAll(linkRegex));
  for (const match of linkMatches) {
    const href = match[1] ?? "";
    if (!isInlinable(href)) {
      skippedCount++;
      continue;
    }
    try {
      const sibling = resolveSibling(href);
      const { blob } = await gateway.fetchWorkspaceArtifactBlob(sibling, { disposition: "inline" });
      const css = await blob.text();
      result = result.replace(match[0], `<style data-inlined-from="${escapeHtml(href)}">\n${css}\n</style>`);
      inlinedCount++;
    } catch {
      skippedCount++;
    }
  }

  // Inline local script-src tags as inline script blocks.
  // Only inlines workspace-local files; CDN scripts like mermaid stay as-is.
  // The regex and the closing tag in the replacement use a no-op character
  // class so the literal closing-script substring never appears in source —
  // otherwise Vue's SFC parser would treat it as the end of this script setup
  // block. Same reason we don't say the literal substring in this comment.
  const scriptCloseTag = "<\/scr" + "ipt>";
  const scriptRegex = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>\s*<\/scr[i]pt>/gi;
  const scriptMatches = Array.from(result.matchAll(scriptRegex));
  for (const match of scriptMatches) {
    const src = match[1] ?? "";
    if (!isInlinable(src)) {
      skippedCount++;
      continue;
    }
    try {
      const sibling = resolveSibling(src);
      const { blob } = await gateway.fetchWorkspaceArtifactBlob(sibling, { disposition: "inline" });
      const js = await blob.text();
      result = result.replace(
        match[0],
        `<scr` + `ipt data-inlined-from="${escapeHtml(src)}">\n${js}\n${scriptCloseTag}`,
      );
      inlinedCount++;
    } catch {
      skippedCount++;
    }
  }

  return { srcdoc: result, inlinedCount, skippedCount };
}

async function renderMermaidSvg(source: string, suffix: string): Promise<string> {
  const mermaid = await ensureMermaidInitialized();
  const normalizedSource = normalizeMermaidSource(source);
  const id = `mermaid-${++mermaidRenderCounter}-${suffix.replace(/[^a-z0-9_-]/gi, "-")}`;
  const rendered = await mermaid.render(id, normalizedSource);
  return DOMPurify.sanitize(rendered.svg, {
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
  });
}

function normalizeMermaidSource(rawSource: string): string {
  const withoutBom = rawSource.replace(/^\uFEFF/, "").trim();
  const fenced = withoutBom.match(/```mermaid\s*\r?\n([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : withoutBom;
  const lines = candidate.split(/\r?\n/);
  const startIndex = lines.findIndex((line) => MERMAID_START_RE.test(line.trim()));
  const diagram = startIndex >= 0 ? lines.slice(startIndex).join("\n").trim() : candidate;
  return collapseMermaidMultilineLabels(diagram);
}

function collapseMermaidMultilineLabels(source: string): string {
  const lines = source.split(/\r?\n/);
  const collapsed: string[] = [];
  let buffer = "";
  let squareDepth = 0;
  let roundDepth = 0;
  let curlyDepth = 0;

  const applyBalances = (line: string): void => {
    for (const char of line) {
      if (char === "[") squareDepth++;
      else if (char === "]") squareDepth = Math.max(0, squareDepth - 1);
      else if (char === "(") roundDepth++;
      else if (char === ")") roundDepth = Math.max(0, roundDepth - 1);
      else if (char === "{") curlyDepth++;
      else if (char === "}") curlyDepth = Math.max(0, curlyDepth - 1);
    }
  };

  const hasOpenLabel = (): boolean => squareDepth > 0 || roundDepth > 0 || curlyDepth > 0;
  const flush = (): void => {
    if (buffer) collapsed.push(buffer);
    buffer = "";
    squareDepth = 0;
    roundDepth = 0;
    curlyDepth = 0;
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!buffer) {
      buffer = line;
      applyBalances(line);
      continue;
    }

    if (hasOpenLabel()) {
      buffer += ` ${line.trim()}`;
      applyBalances(line);
      continue;
    }

    flush();
    buffer = line;
    applyBalances(line);
  }

  flush();
  return collapsed.join("\n");
}

async function renderInlineMermaidBlocks(): Promise<void> {
  const token = ++mermaidInlineRenderToken;
  await nextTick();
  if (token !== mermaidInlineRenderToken) return;

  const container = renderedMessageRef.value;
  if (!container) return;

  const mermaidBlocks = Array.from(container.querySelectorAll("pre > code.language-mermaid"));
  for (const block of mermaidBlocks) {
    if (token !== mermaidInlineRenderToken) return;

    const pre = block.parentElement;
    if (!(pre instanceof HTMLElement)) continue;

    const source = block.textContent?.trim();
    if (!source) continue;

    const mount = document.createElement("div");
    mount.className = "mermaid-inline-diagram";
    pre.replaceWith(mount);

    try {
      mount.innerHTML = await renderMermaidSvg(source, "inline-message");
    } catch (error) {
      mount.replaceWith(Object.assign(document.createElement("div"), {
        className: "artifact-diagram__placeholder artifact-diagram__placeholder--error",
        textContent: `Diagram preview failed: ${error instanceof Error ? error.message : String(error)}`,
      }));
    }
  }
}

async function ensureMermaidPreview(attachment: ChatAttachment): Promise<void> {
  const key = mermaidAttachmentKey(attachment);
  if (!attachment.relativePath || mermaidPreviewSvg.value[key] || mermaidPreviewErrors.value[key] || mermaidPreviewLoading.value[key]) {
    return;
  }

  mermaidPreviewLoading.value = { ...mermaidPreviewLoading.value, [key]: true };
  try {
    const { blob } = await gateway.fetchWorkspaceArtifactBlob(attachment.relativePath, { disposition: "inline" });
    const source = await blob.text();
    mermaidPreviewSvg.value = {
      ...mermaidPreviewSvg.value,
      [key]: await renderMermaidSvg(source, key),
    };
  } catch (error) {
    mermaidPreviewErrors.value = {
      ...mermaidPreviewErrors.value,
      [key]: `Diagram preview failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    mermaidPreviewLoading.value = { ...mermaidPreviewLoading.value, [key]: false };
  }
}

function closeArtifactPreview(): void {
  artifactPreviewSource.value = null;
  if (artifactPreview.value?.url?.startsWith("blob:")) {
    URL.revokeObjectURL(artifactPreview.value.url);
  }
  artifactPreview.value = null;
}

useEscapeToClose(() => lightboxUrl.value !== null, () => { lightboxUrl.value = null; });
useEscapeToClose(() => artifactPreview.value !== null, closeArtifactPreview);
// Both cover the page. A previewed page keeps the keys pressed inside its frame; Tab coming out
// of it lands back on the preview's own buttons.
const lightboxEl = ref<HTMLElement | null>(null);
const artifactPreviewEl = ref<HTMLElement | null>(null);
useFocusTrap(lightboxEl);
useFocusTrap(artifactPreviewEl);

async function previewAttachment(attachment: ChatAttachment): Promise<void> {
  if (attachment.dataUrl?.startsWith("data:image/")) {
    lightboxUrl.value = attachment.dataUrl;
    return;
  }

  artifactPreviewLoading.value = attachment.filename;
  closeArtifactPreview();
  artifactPreviewSource.value = attachment;

  try {
    if (attachment.externalUrl) {
      artifactPreview.value = {
        title: attachment.title || attachment.filename,
        filename: attachment.filename,
        kind: attachment.previewMode === "pdf" ? "pdf" : attachment.previewMode === "audio" ? "audio" : "html",
        url: attachment.externalUrl,
        // Generated/external HTML is untrusted. Never combine scripts with
        // allow-same-origin: that would let the artifact shed its sandbox and
        // access the dashboard origin/token storage.
        sandbox: attachment.previewMode === "html" ? "allow-scripts" : undefined,
      };
      return;
    }

    if (!attachment.relativePath) return;

    // Website project (a directory with index.html): serve it from the gateway static
    // preview server (token in the query so an iframe src works) — the SAME path the side
    // panel uses (Chat.vue openPanelArtifact). This MUST run before the blob fetch:
    // relativePath is the DIRECTORY, so /api/workspace/file can't return it as a single
    // file — that is why the opened-message preview was blank while the side panel worked.
    if (attachment.previewMode === "website" || attachment.isDirectory) {
      artifactPreview.value = {
        title: attachment.title || attachment.filename,
        filename: attachment.filename,
        kind: "html",
        url: gateway.buildWorkspacePreviewUrl(attachment.relativePath),
        sandbox: "allow-scripts",
      };
      return;
    }

    const { blob, filename } = await gateway.fetchWorkspaceArtifactBlob(attachment.relativePath, { disposition: "inline" });
    if (attachment.previewMode === "image") {
      lightboxUrl.value = URL.createObjectURL(blob);
      return;
    }

    if (attachment.previewMode === "mermaid") {
      const source = await blob.text();
      artifactPreview.value = {
        title: attachment.title || filename,
        filename,
        kind: "mermaid",
        text: source,
        svg: await renderMermaidSvg(source, filename),
      };
      return;
    }

    if (attachment.previewMode === "markdown") {
      const text = await blob.text();
      artifactPreview.value = {
        title: attachment.title || filename,
        filename,
        kind: "markdown",
        text,
        html: renderMarkdown(text),
      };
      return;
    }

    if ((attachment.previewMode ?? "download") === "text" || attachment.previewMode === "json") {
      artifactPreview.value = {
        title: attachment.title || filename,
        filename,
        kind: "text",
        text: await blob.text(),
      };
      return;
    }

    const url = URL.createObjectURL(blob);
    artifactPreview.value = {
      title: attachment.title || filename,
      filename,
      kind: attachment.previewMode === "model" ? "model" : attachment.previewMode === "audio" ? "audio" : attachment.previewMode === "video" ? "video" : attachment.previewMode === "pdf" ? "pdf" : "html",
      url,
      sandbox: attachment.previewMode === "html" ? "allow-scripts" : undefined,
    };
  } catch (error) {
    artifactPreview.value = {
      title: attachment.title || attachment.filename,
      filename: attachment.filename,
      kind: "text",
      text: `Preview failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    artifactPreviewLoading.value = null;
  }
}

function openExternalAttachment(attachment: ChatAttachment): void {
  if (!attachment.externalUrl) return;
  window.open(attachment.externalUrl, "_blank", "noopener,noreferrer");
}

/**
 * One click, the obvious action for that artifact.
 *
 * The card this replaced offered Preview / Open / Download / ZIP as four buttons stacked above the
 * reply. A link in the footer has room for one, so it picks the action a person actually wants:
 * see it if it can be shown, follow it if it lives elsewhere, otherwise save it. The other actions
 * remain on the artifact in the side panel.
 */
async function onArtifactLinkClick(attachment: ChatAttachment): Promise<void> {
  if (isPreviewable(attachment)) {
    await previewAttachment(attachment);
    return;
  }
  if (attachment.externalUrl) {
    openExternalAttachment(attachment);
    return;
  }
  await downloadAttachment(attachment, Boolean(attachment.isDirectory));
}

/**
 * Single delegated click handler on the message-content-wrapper that catches
 * clicks on any [data-copy-code] button injected by the marked code renderer
 * and copies the matching <code> block's text to the clipboard. Falls back to
 * a temporary <textarea> selectAll-and-copy when navigator.clipboard is
 * unavailable (older browsers, insecure context, etc.).
 */
/** The whole message as it was written (its Markdown), with a word of confirmation on the button. */
const copyState = ref<"idle" | "copied" | "failed">("idle");
let copyStateTimer: number | null = null;
function copyMessageText(): void {
  const flash = (state: "copied" | "failed"): void => {
    copyState.value = state;
    if (copyStateTimer !== null) window.clearTimeout(copyStateTimer);
    copyStateTimer = window.setTimeout(() => { copyState.value = "idle"; copyStateTimer = null; }, 1800);
  };
  writeClipboard(mainContent.value).then(() => flash("copied"), () => flash("failed"));
}

function onMessageContentClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null;
  if (!target) return;
  // A link in an answer leaves by a new tab. The sanitiser strips `target`, so a click used to
  // navigate the dashboard's own tab away — out of the chat, and out of a running turn's view.
  // A link to a place on this page (#…) stays a jump.
  const link = target.closest("a[href]") as HTMLAnchorElement | null;
  if (link && !target.closest("[data-copy-code], [data-svg-mode-button]")) {
    const href = link.getAttribute("href") ?? "";
    if (href && !href.startsWith("#") && !/^javascript:/i.test(href)) {
      event.preventDefault();
      window.open(link.href, "_blank", "noopener,noreferrer");
    }
    return;
  }
  const toggleButton = target.closest("[data-svg-mode-button]") as HTMLButtonElement | null;
  if (toggleButton) {
    const wrapper = toggleButton.closest(".code-block--svg") as HTMLElement | null;
    const mode = toggleButton.dataset.svgModeButton;
    if (!wrapper || (mode !== "preview" && mode !== "code")) return;
    event.preventDefault();
    event.stopPropagation();
    wrapper.dataset.svgMode = mode;
    wrapper.querySelectorAll<HTMLButtonElement>("[data-svg-mode-button]").forEach((button) => {
      const active = button.dataset.svgModeButton === mode;
      button.setAttribute("aria-pressed", active ? "true" : "false");
      button.classList.toggle("code-block__toggle--active", active);
    });
    return;
  }
  const button = target.closest("[data-copy-code]") as HTMLButtonElement | null;
  if (!button) return;
  const wrapper = button.closest(".code-block");
  const codeEl = wrapper?.querySelector("pre code") as HTMLElement | null;
  if (!codeEl) return;
  event.preventDefault();
  event.stopPropagation();
  const text = codeEl.textContent ?? "";
  const flash = (label: string, modifier: string) => {
    button.textContent = label;
    button.classList.add(modifier);
    setTimeout(() => {
      button.textContent = "Copy";
      button.classList.remove(modifier);
    }, 1800);
  };
  writeClipboard(text).then(
    () => flash("Copied", "code-block__copy--copied"),
    () => flash("Failed", "code-block__copy--failed"),
  );
}

async function downloadAttachment(attachment: ChatAttachment, archive = false): Promise<void> {
  if (attachment.relativePath) {
    await gateway.downloadWorkspaceArtifact(attachment.relativePath, {
      archive,
      suggestedFilename: archive ? `${attachment.filename}.zip` : attachment.filename,
    });
    return;
  }

  if (!attachment.dataUrl) return;
  const anchor = document.createElement("a");
  anchor.href = attachment.dataUrl;
  anchor.download = attachment.filename;
  anchor.click();
}

// ── Rendered markdown (composables/markdown) ─────────────────────────────────
const renderedContent = computed(() => {
  const raw = mainContent.value;
  if (!raw) return "";
  return memoizedRenderMarkdown(props.message.id, raw);
});

const renderedStreamingContent = computed(() => {
  const raw = mainStreamingText.value;
  if (!raw) return "<span class=\"cursor-blink\"></span>";
  // Render streamed text with the same Markdown pipeline as completed messages
  // so users see formatted output as it arrives instead of literal **bold**.
  // The cursor blink follows the rendered HTML rather than living inside it,
  // because the last block-level element (e.g. </p>) is the natural anchor.
  return `${renderStreamingMarkdown(raw)}<span class="cursor-blink"></span>`;
});

watch(
  [renderedContent, renderedStreamingContent, () => props.isStreaming],
  () => {
    // Not while the text is still arriving: v-html rebuilds the DOM every frame, so each frame
    // re-ran mermaid on a half-written diagram — burning CPU and flashing "Diagram preview
    // failed" until the source was complete. The finished message renders it once.
    if (props.isStreaming) return;
    void renderInlineMermaidBlocks();
  },
  { immediate: true, flush: "post" },
);

// ── Per-message export ────────────────────────────────────────────────────────
function exportMessageMarkdown(): void {
  const role = props.message.role === "user" ? "You" : props.message.role === "system" ? "System" : product.name;
  const time = formatTime(props.message.timestamp);
  const content = mainContent.value;
  const md = `# ${role} — ${time}\n\n${content}\n`;
  const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${role.toLowerCase().replace(" ", "-")}-${time.replace(/[: ]/g, "-")}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

function exportMessagePDF(): void {
  const role = props.message.role === "user" ? "You" : props.message.role === "system" ? "System" : product.name;
  const time = formatTime(props.message.timestamp);
  const bodyHtml = renderedContent.value;
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${role} — ${time}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 13px; color: #1a1a2e; max-width: 860px; margin: 2rem auto; padding: 0 1.5rem; }
    .header { font-size: 0.8rem; color: #6d28d9; font-weight: 700; margin-bottom: 0.5rem; }
    .time { font-size: 0.72rem; color: #9ca3af; margin-left: 0.5rem; font-weight: 400; }
    p { margin: 0 0 0.4rem; }
    p:last-child { margin-bottom: 0; }
    code { background: #f3f4f6; padding: 0.1em 0.3em; border-radius: 3px; font-size: 0.85em; }
    pre { background: #1e1e2e; color: #e2e8f0; padding: 0.75rem; border-radius: 6px; overflow-x: auto; font-size: 0.82em; }
    pre code { background: none; color: inherit; padding: 0; }
    ul, ol { padding-left: 1.25rem; margin: 0.25rem 0; }
    h1, h2, h3 { margin: 0.5rem 0 0.25rem; }
    table { border-collapse: collapse; width: 100%; }
    th, td { border: 1px solid #d1d5db; padding: 0.3rem 0.5rem; }
    th { background: #f3f4f6; font-weight: 600; }
    @media print { body { margin: 0; } }
  </style>
</head>
<body>
  <div class="header">${role}<span class="time">${time}</span></div>
  ${bodyHtml}
</body>
</html>`;
  const win = window.open("", "_blank");
  if (!win) return;
  win.document.write(html);
  win.document.close();
  win.focus();
  setTimeout(() => { win.print(); }, 300);
}

function formatTime(date: Date): string {
  return new Date(date).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60000).toFixed(1)}m`;
}

/**
 * Whether the turn's figures count every agent's model calls (allModelCalls), not only the main
 * assistant's. They used to be the main assistant's alone: a turn that delegated read "LLM time
 * 20.5 s" over a 4.9-minute turn whose researcher spent most of it in its own model calls.
 */
const allAgentsCounted = computed(() => typeof props.message.perf?.allModelCalls === "number" && props.message.perf.allModelCalls > 0);
/** The turn's tokens: every agent's when the gateway counted them, else the main assistant's. */
const turnTokens = computed(() => {
  const perf = props.message.perf;
  if (allAgentsCounted.value && perf) return (perf.allPromptTokens ?? 0) + (perf.allCompletionTokens ?? 0);
  return props.message.usage?.totalTokens ?? 0;
});
/** The turn's model calls: every agent's when the gateway counted them, else the main assistant's. */
const turnModelCalls = computed(() => {
  const perf = props.message.perf;
  if (!perf) return 0;
  return allAgentsCounted.value ? perf.allModelCalls ?? 0 : perf.llmCalls;
});

const plural = (count: number, word: string): string => `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;

// Per-turn cost / perf chip tooltip — full breakdown for operators who care
// about prompt vs completion tokens, model time vs total turn time, etc.
const usageTooltip = computed(() => {
  const parts: string[] = [];
  const usage = props.message.usage;
  const perf = props.message.perf;
  if (perf && allAgentsCounted.value) {
    const prompt = perf.allPromptTokens ?? 0;
    const completion = perf.allCompletionTokens ?? 0;
    parts.push(`Tokens, all agents: ${(prompt + completion).toLocaleString()} (prompt ${prompt.toLocaleString()}, completion ${completion.toLocaleString()})`);
    if (usage) parts.push(`  main assistant: ${usage.totalTokens.toLocaleString()} (prompt ${usage.promptTokens.toLocaleString()}, completion ${usage.completionTokens.toLocaleString()})`);
  } else if (usage) {
    parts.push(`Prompt tokens: ${usage.promptTokens.toLocaleString()}`);
    parts.push(`Completion tokens: ${usage.completionTokens.toLocaleString()}`);
    parts.push(`Total tokens: ${usage.totalTokens.toLocaleString()}`);
  }
  if (perf) {
    if (parts.length > 0) parts.push("");
    parts.push(`Turn duration: ${formatDuration(perf.turnDurationMs)}`);
    if (allAgentsCounted.value) {
      parts.push(`Model time, all agents: ${formatDuration(perf.allModelTimeMs ?? 0)} over ${plural(perf.allModelCalls ?? 0, "call")} (calls that ran side by side each count)`);
      parts.push(`  main assistant: ${formatDuration(perf.llmTimeMs)} over ${plural(perf.llmCalls, "call")}`);
    } else {
      parts.push(`Model time, main assistant: ${formatDuration(perf.llmTimeMs)} over ${plural(perf.llmCalls, "call")}`);
    }
    parts.push(`Tool iterations: ${perf.toolIterations}`);
    parts.push(`Finish: ${perf.finishReason}`);
  }
  return parts.join("\n");
});

// Highlight finish reasons that meant the turn didn't end on its own (the
// user usually wants to know about these).
const finishReasonNeedsAttention = computed(() => needsAttention(props.message.perf?.finishReason));

onBeforeUnmount(() => {
  closeArtifactPreview();
});
</script>

<style scoped>
/* ── Image attachments ───────────────────────────────────────────────────────── */
.message-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
  margin-bottom: 0.5rem;
}
.message-attachment-figure {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin: 0;
}
.message-attachment-img {
  max-width: 220px;
  max-height: 160px;
  object-fit: cover;
  border-radius: 0.5rem;
  cursor: zoom-in;
  border: 1px solid rgba(139, 92, 246, 0.25);
  transition: opacity 0.15s;
}
.message-attachment-img:hover { opacity: 0.85; }
.message-attachment-caption {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}
.message-attachment-name {
  color: #cdbce6;
  font-size: 0.72rem;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.artifact-diagrams {
  display: grid;
  gap: 0.5rem;
  margin-top: 0.6rem;
}

.artifact-diagram {
  padding: 0.5rem;
  background: rgba(0, 0, 0, 0.2);
  border: 1px solid rgba(168, 85, 247, 0.18);
  border-radius: 0.6rem;
  /* Bounded like everything else in the bubble; the full-size view is the preview/side panel. */
  max-height: 420px;
  overflow: auto;
}

.artifact-diagram__placeholder {
  font-size: 0.75rem;
  color: #8b7fa8;
}

.artifact-diagram__placeholder--error {
  color: #fca5a5;
}

/* Artifact links — one compact row per file, under the answer. The card version of this sat above
   the reply with an inline preview each, which is what pushed the actual response off-screen. */
.artifact-links {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-top: 0.5rem;
}

.artifact-link {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  max-width: 100%;
  padding: 0.25rem 0.55rem;
  font-size: 0.75rem;
  color: #c4b5fd;
  background: rgba(168, 85, 247, 0.08);
  border: 1px solid rgba(168, 85, 247, 0.22);
  border-radius: 0.5rem;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.artifact-link:hover:not(:disabled) {
  background: rgba(168, 85, 247, 0.16);
  border-color: rgba(168, 85, 247, 0.4);
}

.artifact-link:disabled {
  opacity: 0.6;
  cursor: progress;
}

.artifact-link__icon {
  flex: none;
  opacity: 0.8;
}

.artifact-link__title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.artifact-link__size {
  flex: none;
  font-variant-numeric: tabular-nums;
  color: #8b7fa8;
}

.mermaid-inline-diagram :deep(svg) {
  width: 100%;
  height: auto;
  display: block;
}

.artifact-action {
  border: 1px solid rgba(125, 211, 252, 0.24);
  background: rgba(125, 211, 252, 0.08);
  color: #dff7ff;
  border-radius: 999px;
  padding: 0.28rem 0.7rem;
  font-size: 0.72rem;
  transition: background 0.15s, border-color 0.15s;
}

.artifact-action:hover:not(:disabled) {
  background: rgba(125, 211, 252, 0.16);
  border-color: rgba(125, 211, 252, 0.4);
}

.artifact-action:disabled {
  opacity: 0.5;
  cursor: wait;
}

.artifact-preview-modal {
  width: min(92vw, 1080px);
  max-height: 88vh;
  background: rgba(13, 17, 29, 0.96);
  border: 1px solid rgba(125, 211, 252, 0.2);
  border-radius: 1.2rem;
  overflow: hidden;
  box-shadow: 0 24px 80px rgba(0, 0, 0, 0.45);
}

.message-streaming-text {
  white-space: pre-wrap;
}

.artifact-preview-modal__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.1rem 0.85rem;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

.artifact-preview-modal__eyebrow {
  color: #7dd3fc;
  font-size: 0.7rem;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.artifact-preview-modal__title {
  color: #f4f0ff;
  font-size: 1rem;
  font-weight: 600;
}

.artifact-preview-modal__actions {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex: none;
}
.artifact-preview-modal__close {
  width: 2.5rem;
  height: 2.5rem;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  color: #d6c8ff;
}

.artifact-preview-modal__body {
  padding: 1rem 1.1rem 1.1rem;
}

.artifact-preview-modal__body pre {
  margin: 0;
  max-height: 68vh;
  overflow: auto;
  padding: 1rem;
  border-radius: 0.9rem;
  background: rgba(5, 8, 18, 0.86);
  color: #d7efff;
  white-space: pre-wrap;
  word-break: break-word;
}

.artifact-preview-markdown {
  max-height: 68vh;
  overflow: auto;
  padding-right: 0.25rem;
}

.artifact-preview-mermaid {
  display: grid;
  gap: 1rem;
}

.artifact-preview-mermaid__canvas {
  padding: 1rem;
  border-radius: 0.9rem;
  background: rgba(250, 252, 255, 0.98);
}

.artifact-preview-mermaid__canvas :deep(svg) {
  width: 100%;
  height: auto;
  display: block;
}

.artifact-preview-frame {
  width: 100%;
  height: 68vh;
  border: none;
  border-radius: 0.9rem;
  background: white;
}

.artifact-preview-website {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.artifact-preview-website__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.78rem;
  color: rgb(209 213 219);
}

.artifact-preview-website__chip {
  display: inline-flex;
  align-items: center;
  padding: 0.18rem 0.55rem;
  border-radius: 999px;
  background: rgba(56, 189, 248, 0.16);
  color: rgb(186 230 253);
  border: 1px solid rgba(56, 189, 248, 0.32);
  font-weight: 500;
}

.artifact-preview-website__chip--warn {
  background: rgba(251, 191, 36, 0.16);
  color: rgb(252 211 77);
  border-color: rgba(251, 191, 36, 0.36);
}

.artifact-preview-website__note {
  flex: 1 1 220px;
  color: rgb(156 163 175);
  font-style: italic;
}

.artifact-preview-video {
  display: block;
  width: 100%;
  max-height: 75vh;
  background: #000;
  border-radius: 0.5rem;
}

.artifact-preview-audio {
  width: 100%;
}

/* ── Layout ──────────────────────────────────────────────────────────────────── */
.message-row {
  display: flex;
  margin-bottom: 1rem;
}
.message-row--user { justify-content: flex-end; }
.message-row--ai   { justify-content: flex-start; }
.message-row--system { justify-content: center; }

/* ── Bubble ──────────────────────────────────────────────────────────────────── */
.message-bubble {
  max-width: 80%;
  padding: 0.75rem 1rem;
  font-size: 0.875rem;
  line-height: 1.6;
  backdrop-filter: blur(8px);
  position: relative;
}

.message-bubble--user {
  background: rgba(168, 85, 247, 0.15);
  border: 1px solid rgba(168, 85, 247, 0.35);
  box-shadow: 0 0 16px rgba(168, 85, 247, 0.2);
  border-radius: 1.25rem 1.25rem 0.25rem 1.25rem;
  color: #f3e8ff;
}

.message-bubble--ai {
  background: rgba(30, 27, 46, 0.7);
  border: 1px solid rgba(168, 85, 247, 0.12);
  box-shadow: 0 2px 20px rgba(0, 0, 0, 0.3);
  border-radius: 1.25rem 1.25rem 1.25rem 0.25rem;
  color: #e8e3f5;
}

/* A progress message: the assistant's own words while it works, quieter than its answer. */
.message-bubble--progress {
  background: rgba(30, 27, 46, 0.45);
  border-color: rgba(168, 85, 247, 0.08);
  box-shadow: none;
  font-size: 0.92em;
  color: #d6d0e6;
}

/* The plan's steps are numbered: a later message says "step 2 of 4". The base styles take every
   list marker away, an answer's too. */
.message-bubble--progress :deep(ol) {
  list-style: decimal;
}

.progress-eyebrow {
  font-size: 0.68rem;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: rgba(196, 181, 253, 0.7);
  margin-bottom: 0.25rem;
}

.follow-up-eyebrow {
  display: flex;
  align-items: baseline;
  gap: 0.4rem;
  font-size: 0.7rem;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: rgb(var(--accent-rgb, 103 232 249) / 0.85);
  margin-bottom: 0.4rem;
  overflow-wrap: anywhere;
}
.follow-up-eyebrow--failed { color: #fca5a5; }

.message-bubble--system {
  max-width: min(82%, 42rem);
  background: rgba(120, 113, 108, 0.12);
  border: 1px solid rgba(251, 191, 36, 0.22);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  border-radius: 1rem;
  color: #f8e7b9;
}

.message-bubble--error {
  background: rgba(220, 38, 38, 0.08);
  border-color: rgba(220, 38, 38, 0.3);
  box-shadow: 0 0 16px rgba(220, 38, 38, 0.15);
}

/* ── Guardrail badges ─────────────────────────────────────────────────────────── */
.guardrail-badge {
  font-size: 0.75rem;
  padding: 0.25rem 0.5rem;
  border-radius: 0.375rem;
  margin-bottom: 0.5rem;
}
.guardrail-badge--blocked { color: #f87171; background: rgba(239, 68, 68, 0.12); border: 1px solid rgba(239,68,68,0.25); }
.guardrail-badge--warn    { color: #fbbf24; background: rgba(251, 191, 36, 0.08); border: 1px solid rgba(251,191,36,0.2); }
.guardrail-badge--stopped { color: rgb(203 213 225); background: rgba(148, 163, 184, 0.1); border: 1px solid rgba(148, 163, 184, 0.22); }
.guardrail-events { margin-bottom: 0.5rem; display: flex; flex-direction: column; gap: 0.25rem; }

/* ── Tool status ─────────────────────────────────────────────────────────────── */

/* The summary row is no longer itself a button — only the trailing count opens the panel,
   so clicking the sentence does not fire a navigation the reader did not ask for. */

/* ── Thinking section ────────────────────────────────────────────────────────── */
.thinking-section {
  border-left: 2px solid rgba(168, 85, 247, 0.4);
  background: rgba(168, 85, 247, 0.04);
  border-radius: 0 0.5rem 0.5rem 0;
  margin-bottom: 0.625rem;
  overflow: hidden;
}
.thinking-header {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  width: 100%;
  padding: 0.35rem 0.625rem;
  border: 0;
  background: none;
  font: inherit;
  text-align: left;
  cursor: pointer;
  font-size: 0.75rem;
  color: #a78bfa;
  user-select: none;
}
.thinking-toggle-label { flex: 1; font-style: italic; opacity: 0.8; }
.thinking-chevron { font-size: 0.6rem; opacity: 0.5; }

.thinking-indicators { display: flex; gap: 3px; align-items: center; }
.thinking-dot {
  color: #c084fc;
  font-weight: 900;
  font-size: 1.2rem;
  line-height: 1;
  animation: thinking-jump 1.2s ease-in-out infinite;
}
.thinking-dot:nth-child(2) { animation-delay: 0.15s; }
.thinking-dot:nth-child(3) { animation-delay: 0.3s; }

.thinking-body {
  padding: 0.5rem 0.625rem;
  font-size: 0.75rem;
  color: #9ca3af;
  font-style: italic;
  max-height: 300px;
  overflow-y: auto;
  white-space: pre-wrap;
}

/* Sub-agent reasoning uses a cooler accent to distinguish it from the main
   assistant's thinking. */
.thinking-section--subagent {
  border-left-color: rgba(56, 189, 248, 0.4);
  background: rgba(56, 189, 248, 0.04);
}
.thinking-section--subagent .thinking-header { color: #38bdf8; }
.subagent-reasoning__entry { margin-bottom: 0.5rem; }
.subagent-reasoning__entry:last-child { margin-bottom: 0; }
.subagent-reasoning__agent {
  font-style: normal;
  font-weight: 600;
  font-size: 0.7rem;
  color: #7dd3fc;
  margin-bottom: 0.2rem;
}
.subagent-reasoning__text { white-space: pre-wrap; }

/* ── Content collapse ────────────────────────────────────────────────────────── */
.message-content-wrapper { position: relative; }
.message-content-wrapper--collapsed {
  max-height: 150px;
  overflow: hidden;
}
.message-content-wrapper--collapsed::after {
  content: '';
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  height: 60px;
  background: linear-gradient(transparent, rgba(30, 27, 46, 0.95));
  pointer-events: none;
}
.message-bubble--user .message-content-wrapper--collapsed::after {
  background: linear-gradient(transparent, rgba(48, 20, 80, 0.95));
}
.collapse-toggle {
  display: block;
  width: 100%;
  margin-top: 0.25rem;
  padding: 0.2rem 0;
  background: none;
  border: none;
  font-size: 0.72rem;
  color: #a78bfa;
  cursor: pointer;
  text-align: center;
  opacity: 0.7;
  transition: opacity 0.12s;
}
.collapse-toggle:hover { opacity: 1; }

/* ── Message content ──────────────────────────────────────────────────────────── */
.message-content { white-space: pre-wrap; }
.message-content.prose-content { white-space: normal; }
/* A long URL, path or hash has no place to break: on a phone it ran past the bubble's edge and
   made the chat scroll sideways. */
.message-content { overflow-wrap: anywhere; }
.message-bubble { min-width: 0; }
/* A link in an answer opens in a new tab (onMessageContentClick): it says so. */
.prose-content :deep(a[href^="http"])::after {
  content: "↗";
  display: inline-block;
  margin-left: 0.15em;
  font-size: 0.75em;
  opacity: 0.6;
  text-decoration: none;
}

.prose-content :deep(p)           { margin: 0 0 0.5rem; }
.prose-content :deep(p:last-child){ margin-bottom: 0; }
.prose-content :deep(code)        { background: rgba(168,85,247,0.12); color: #d8b4fe; padding: 0.1em 0.35em; border-radius: 4px; font-size: 0.82em; border: 1px solid rgba(168,85,247,0.2); }
.prose-content :deep(pre)         { background: rgba(10, 7, 20, 0.8); border: 1px solid rgba(168,85,247,0.15); padding: 0.75rem; border-radius: 0.75rem; overflow-x: auto; margin: 0.5rem 0; }
.prose-content :deep(pre code)    { background: none; border: none; padding: 0; color: #e2d9f3; }
/* A generated image is 1024 px wide or more; keep an inline one inside the bubble. */
.prose-content :deep(img)         { max-width: 100%; height: auto; border-radius: 0.5rem; }
.prose-content :deep(.md-image-ref) { opacity: 0.7; font-style: italic; }

/* Code-block wrapper produced by the marked code renderer override.
   Header strip with language label + Copy button; pre/code styles inherit
   from the surrounding .prose-content rules above and the github-dark
   highlight.js theme imported in the script section. */
.prose-content :deep(.code-block) {
  margin: 0.6rem 0;
  border: 1px solid rgba(168, 85, 247, 0.18);
  border-radius: 0.85rem;
  overflow: hidden;
  background: rgba(10, 7, 20, 0.85);
}
.prose-content :deep(.code-block__header) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.35rem 0.7rem;
  background: rgba(31, 41, 55, 0.55);
  border-bottom: 1px solid rgba(168, 85, 247, 0.14);
  font-size: 0.72rem;
  letter-spacing: 0.02em;
}
.prose-content :deep(.code-block__lang) {
  text-transform: uppercase;
  color: rgb(196 181 253);
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-weight: 600;
}
.prose-content :deep(.code-block__lang--unknown) {
  text-transform: none;
  color: rgb(156 163 175);
  font-weight: 500;
}
.prose-content :deep(.code-block__actions) {
  display: flex;
  align-items: center;
  gap: 0.55rem;
}
.prose-content :deep(.code-block__toggle-group) {
  display: inline-flex;
  align-items: center;
  padding: 0.12rem;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.7);
  border: 1px solid rgba(168, 85, 247, 0.18);
}
.prose-content :deep(.code-block__toggle) {
  appearance: none;
  border: none;
  background: transparent;
  color: rgb(156 163 175);
  padding: 0.18rem 0.6rem;
  border-radius: 999px;
  font-size: 0.7rem;
  letter-spacing: 0.04em;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.prose-content :deep(.code-block__toggle:hover) {
  color: rgb(226 232 240);
}
.prose-content :deep(.code-block__toggle--active) {
  background: rgba(6, 182, 212, 0.18);
  color: rgb(165 243 252);
}
.prose-content :deep(.code-block__copy) {
  appearance: none;
  border: 1px solid rgba(168, 85, 247, 0.35);
  background: rgba(168, 85, 247, 0.12);
  color: rgb(216 180 254);
  padding: 0.18rem 0.65rem;
  border-radius: 999px;
  font-size: 0.7rem;
  letter-spacing: 0.05em;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease, transform 120ms ease;
}
.prose-content :deep(.code-block__copy:hover) {
  background: rgba(168, 85, 247, 0.22);
  color: rgb(243 232 255);
  border-color: rgba(168, 85, 247, 0.55);
}
.prose-content :deep(.code-block__copy:active) { transform: scale(0.96); }
.prose-content :deep(.code-block__copy:focus-visible) {
  outline: 2px solid rgb(196 181 253);
  outline-offset: 2px;
}
.prose-content :deep(.code-block__copy--copied) {
  background: rgba(34, 197, 94, 0.18);
  color: rgb(187 247 208);
  border-color: rgba(34, 197, 94, 0.55);
}
.prose-content :deep(.code-block__copy--failed) {
  background: rgba(248, 113, 113, 0.18);
  color: rgb(254 202 202);
  border-color: rgba(248, 113, 113, 0.55);
}
.prose-content :deep(.code-block__svg-preview) {
  display: grid;
  place-items: center;
  padding: 1rem;
  background:
    radial-gradient(circle at top, rgba(6, 182, 212, 0.14), transparent 52%),
    linear-gradient(180deg, rgba(15, 23, 42, 0.96), rgba(10, 7, 20, 0.88));
  border-bottom: 1px solid rgba(168, 85, 247, 0.14);
  overflow: auto;
}
.prose-content :deep(.code-block__svg-preview :is(svg, img)) {
  display: block;
  max-width: min(100%, 26rem);
  height: auto;
  max-height: 24rem;
  border-radius: 0;
}
.prose-content :deep(.code-block--svg[data-svg-mode='preview'] pre[data-svg-panel='code']) {
  display: none;
}
.prose-content :deep(.code-block--svg[data-svg-mode='code'] .code-block__svg-preview[data-svg-panel='preview']) {
  display: none;
}
.prose-content :deep(.code-block pre) {
  margin: 0;
  border: none;
  border-radius: 0;
  background: transparent;
}
/* Tone the github-dark hljs theme into the surrounding panel so it doesn't
   look like a foreign element pasted in. */
.prose-content :deep(.code-block .hljs) {
  background: transparent;
  color: #e2d9f3;
  padding: 0;
}
.prose-content :deep(ul), .prose-content :deep(ol) { padding-left: 1.25rem; margin: 0.25rem 0; }
/* The CSS reset takes every list's markers: a numbered list in an answer came out without its
   numbers, a bulleted one without bullets. */
.prose-content :deep(ul) { list-style: disc; }
.prose-content :deep(ol) { list-style: decimal; }
.prose-content :deep(ul ul) { list-style: circle; }
.prose-content :deep(li)::marker { color: rgba(var(--logo-cyan), 0.7); }
.prose-content :deep(li)          { margin: 0.15rem 0; }
.prose-content :deep(a)           { color: #a78bfa; text-decoration: underline; }
.prose-content :deep(a:hover)     { color: #c4b5fd; }
.prose-content :deep(strong)      { color: #f3e8ff; font-weight: 600; }
.prose-content :deep(em)          { color: #d8b4fe; font-style: italic; }
.prose-content :deep(blockquote)  { border-left: 2px solid rgba(168,85,247,0.4); padding-left: 0.75rem; color: #9ca3af; font-style: italic; margin: 0.5rem 0; }
/* Heading scale — must stay strictly monotonic (h1 > h2 > … > body) with steps
   big enough to survive a serif display face's smaller apparent size, and the
   display font on EVERY level so adjacent headings never mix serif/sans. */
.prose-content :deep(h1), .prose-content :deep(h2), .prose-content :deep(h3),
.prose-content :deep(h4), .prose-content :deep(h5), .prose-content :deep(h6) {
  font-family: var(--font-display);
  letter-spacing: var(--display-tracking);
  color: #f3e8ff; font-weight: 600; margin: 1.1rem 0 0.4rem; line-height: 1.25;
}
.prose-content :deep(h1) { font-size: 1.6em;  font-weight: 700; }
.prose-content :deep(h2) { font-size: 1.34em; font-weight: 700; border-bottom: 1px solid rgba(168,85,247,0.15); padding-bottom: 0.22rem; }
.prose-content :deep(h3) { font-size: 1.17em; color: #ede9fe; }
.prose-content :deep(h4) { font-size: 1.06em; color: #e9d5ff; }
.prose-content :deep(h5) { font-size: 0.96em; color: #d8b4fe; text-transform: uppercase; letter-spacing: 0.05em; }
.prose-content :deep(h6) { font-size: 0.88em; color: #c4b5fd; text-transform: uppercase; letter-spacing: 0.06em; }
/* The first block in a message shouldn't push down from the top edge. */
.prose-content :deep(> :first-child) { margin-top: 0; }
.prose-content :deep(hr) { border: none; border-top: 1px solid rgba(168,85,247,0.2); margin: 0.75rem 0; }
/* display:block + overflow-x lets wide tables scroll INSIDE the bubble
   instead of punching past its edge (tables can't shrink below their
   min-content width, so width:100% alone doesn't contain them). */
.prose-content :deep(table)       { display: block; max-width: 100%; width: 100%; overflow-x: auto; border-collapse: collapse; font-size: 0.82em; margin: 0.5rem 0; }
.prose-content :deep(th)          { background: rgba(168,85,247,0.12); color: #d8b4fe; font-weight: 600; text-align: left; padding: 0.35rem 0.6rem; border: 1px solid rgba(168,85,247,0.2); }
.prose-content :deep(td)          { padding: 0.3rem 0.6rem; border: 1px solid rgba(168,85,247,0.12); color: #e2d9f3; }
.prose-content :deep(tr:nth-child(even) td) { background: rgba(168,85,247,0.04); }

/* ── Cursor ───────────────────────────────────────────────────────────────────── */
.cursor-blink {
  display: inline-block;
  width: 2px; height: 16px;
  background: linear-gradient(to bottom, #a855f7, #ec4899);
  margin-left: 2px;
  vertical-align: middle;
  border-radius: 1px;
  animation: pulse 0.9s infinite;
}

/* ── Mid-turn message status ─────────────────────────────────────────────────── */
.steer-status {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
  margin-top: 0.4rem;
  font-size: 0.68rem;
  letter-spacing: 0.01em;
}
.steer-status--pending { color: rgba(216, 180, 254, 0.8); }
.steer-status--read    { color: rgba(216, 180, 254, 0.5); }
.steer-status--error   { color: #fbbf24; }

/* ── Footer (timestamp + usage) ──────────────────────────────────────────────── */
.message-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 0.4rem;
  gap: 0.5rem;
}

.message-export-actions {
  display: flex;
  gap: 0.25rem;
  opacity: 0;
  transition: opacity 0.15s;
}
.message-bubble:hover .message-export-actions,
/* The keyboard gets them too: Tab used to land on buttons nobody could see. */
.message-bubble:focus-within .message-export-actions { opacity: 1; }
/* A touch screen has no hover: there the actions simply stand, at a size a finger can hit. */
@media (hover: none) {
  .message-export-actions { opacity: 0.85; gap: 0.4rem; }
  .message-export-actions .export-btn { min-height: 2rem; padding-inline: 0.6rem; }
}
.export-btn--done { color: rgb(110 231 183) !important; border-color: rgba(110, 231, 183, 0.4) !important; }
.export-btn--failed { color: rgb(252 165 165) !important; border-color: rgba(252, 165, 165, 0.4) !important; }

.export-btn {
  font-size: 0.62rem;
  padding: 0.15rem 0.45rem;
  border-radius: 0.375rem;
  border: 1px solid rgba(168, 85, 247, 0.25);
  background: rgba(168, 85, 247, 0.08);
  color: #a78bfa;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s;
  line-height: 1.4;
}
.export-btn:hover {
  background: rgba(168, 85, 247, 0.18);
  border-color: rgba(168, 85, 247, 0.45);
  color: #c4b5fd;
}
.message-time {
  font-size: 0.68rem;
  color: rgba(255,255,255,0.2);
}
.message-usage {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem;
  font-size: 0.7rem;
  color: rgba(216, 180, 254, 0.75);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.01em;
  cursor: help;
}

.message-usage__chip {
  display: inline-flex;
  align-items: baseline;
  gap: 0.25rem;
  padding: 0.1rem 0.45rem;
  border-radius: 999px;
  border: 1px solid rgba(168, 85, 247, 0.22);
  background: rgba(168, 85, 247, 0.08);
  color: rgba(216, 180, 254, 0.85);
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}

.message-usage__chip:hover {
  background: rgba(168, 85, 247, 0.18);
  color: rgb(243 232 255);
  border-color: rgba(168, 85, 247, 0.42);
}

.message-usage__value {
  font-weight: 600;
}

.message-usage__label {
  font-size: 0.6rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: rgba(196, 181, 253, 0.65);
}

.message-usage__chip--warn {
  border-color: rgba(251, 191, 36, 0.45);
  background: rgba(251, 191, 36, 0.14);
  color: rgb(252 211 77);
  font-size: 0.62rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  font-weight: 600;
}

/* ── Animations ───────────────────────────────────────────────────────────────── */
@keyframes thinking-jump {
  0%, 100% { transform: translateY(0); opacity: 0.4; }
  50%       { transform: translateY(-5px); opacity: 1; }
}
@keyframes pulse {
  0%, 100% { opacity: 1; }
  50%       { opacity: 0.2; }
}
.export-btn:focus-visible {
  outline: 2px solid rgba(var(--logo-cyan), 0.75);
  outline-offset: 1px;
}

/* Motion on request only: the thinking dots and the streaming cursor stand still. */
@media (prefers-reduced-motion: reduce) {
  .message-bubble *,
  .message-bubble *::before,
  .message-bubble *::after {
    animation-duration: 1ms !important;
    animation-iteration-count: 1 !important;
  }
}
.message-attachment-btn {
  display: block;
  padding: 0;
  border: none;
  background: none;
  border-radius: 0.6rem;
  cursor: zoom-in;
}
.message-attachment-btn:focus-visible {
  outline: 2px solid rgba(var(--logo-cyan), 0.8);
  outline-offset: 2px;
}
.retry-btn { margin: 0.1rem 0 0.4rem; font-size: 0.72rem; padding: 0.3rem 0.7rem; opacity: 1; }
</style>
